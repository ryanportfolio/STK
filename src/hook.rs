//! PreToolUse hook: stdin JSON -> decision.
//!
//! Allow = exit 0, no stdout (passthrough).
//! Clamp = exit 0, stdout JSON with hookSpecificOutput: by default a changed
//!         Read input plus the outline as added context, or a deny whose
//!         reason is the outline (`clamp_delivery = "deny"`, auto mode).
//! Never exit non-zero for policy decisions; on ANY internal error: allow
//! (fail-open — the hook must never block a read it cannot analyze).

use crate::config::{Config, Delivery};
use crate::outline;
use crate::store::{self, SessionRecord, StatRecord, Store};
use serde::Deserialize;
use serde_json::json;
use std::fs;
use std::io::Read as _;
use std::path::PathBuf;

#[derive(Debug, Deserialize)]
struct HookInput {
    #[serde(default)]
    session_id: String,
    #[serde(default)]
    tool_name: String,
    #[serde(default)]
    permission_mode: Option<String>,
    #[serde(default)]
    tool_input: ToolInput,
}

#[derive(Debug, Default, Deserialize)]
struct ToolInput {
    #[serde(default)]
    file_path: Option<String>,
    #[serde(default)]
    offset: Option<serde_json::Value>,
    #[serde(default)]
    limit: Option<serde_json::Value>,
}

/// Hard cap for the rule-6 outline read. Files larger than this are allowed
/// through untouched (fail-open) so the hook never allocates unboundedly or
/// stalls on a multi-hundred-MB text file.
pub const OUTLINE_MAX_BYTES: u64 = 8 * 1024 * 1024;

/// Codex has no same-session repeat layer (subagents share the session id), so
/// a second whole-file read gets the outline again. The one case that is safe
/// to let through is an immediate retry: the same unchanged file, read whole
/// again within this many seconds of its clamp.
pub const CODEX_REPEAT_SECS: u64 = 120;

/// A big file at first sight: what the agent gets in place of it.
pub struct Clamp {
    pub file_path: String,
    /// Header + outline + how to fetch ranges.
    pub text: String,
    /// `Some(n)`: let the Read go ahead for lines 1..=n and send `text` beside
    /// its result. `None`: refuse the call with `text` as the reason.
    pub head: Option<usize>,
}

/// Deny payload: the tool call is refused and the reason is the outline.
pub fn deny_json(reason: &str) -> String {
    json!({
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": reason
        }
    })
    .to_string()
}

/// Result payload: the Read runs for the first `head` lines and the outline
/// arrives as context beside its result, so the call is not an error. No
/// permission decision is sent: the read keeps its normal permission flow.
pub fn result_json(file_path: &str, head: usize, context: &str) -> String {
    json!({
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "updatedInput": { "file_path": file_path, "limit": head },
            "additionalContext": context
        }
    })
    .to_string()
}

/// Claude decision: `None` = allow (no stdout), `Some(json)` = clamp payload.
pub fn decide(raw_input: &str, config: &Config, store_root: PathBuf) -> Option<String> {
    let clamp = clamp(raw_input, config, store_root, false)?;
    Some(match clamp.head {
        Some(head) => result_json(&clamp.file_path, head, &clamp.text),
        None => deny_json(&clamp.text),
    })
}

/// The decision matrix. `None` = allow.
pub fn clamp(raw_input: &str, config: &Config, store_root: PathBuf, codex: bool) -> Option<Clamp> {
    // Fail-open: malformed stdin -> allow.
    let input: HookInput = serde_json::from_str(raw_input).ok()?;
    let file_path = input.tool_input.file_path.clone()?;

    // A file the agent writes or edits in this session is one it already
    // knows: note it, so a later whole read passes through (rule 5).
    if !codex && matches!(input.tool_name.as_str(), "Write" | "Edit") {
        let _ = Store::new(store_root).record_session(
            &input.session_id,
            &SessionRecord {
                ts: store::now_ts(),
                file: file_path,
                size: 0,
                hash: String::new(),
                action: "wrote".into(),
            },
        );
        return None;
    }
    if input.tool_name != "Read" {
        return None;
    }

    // Rule 1: model already scoping with offset/limit — never fight it.
    if input.tool_input.offset.is_some() || input.tool_input.limit.is_some() {
        return None;
    }

    // Rule 2: missing / unreadable / not a regular file -> allow.
    let meta = fs::metadata(&file_path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let size = meta.len();

    // Exclude globs: always allowed through.
    if config.is_excluded(&file_path) {
        return None;
    }

    // Rule 3: binary or image/PDF/notebook extension -> allow.
    if outline::is_image_pdf_or_notebook(&file_path) {
        return None;
    }
    let head = read_head(&file_path, 8192)?;
    if head.contains(&0u8) {
        return None;
    }

    let store = Store::new(store_root);
    store.prune_old_sessions();

    // Hash computed only for files <= 4 MiB (else skip dup layer).
    let content: Option<String> = if size <= store::HASH_MAX_BYTES {
        fs::read_to_string(&file_path).ok()
    } else {
        None
    };
    let mut hash = content
        .as_deref()
        .map(|c| store::sha1_hex(c.as_bytes()))
        .unwrap_or_default();
    // Codex only needs to tell an immediate retry from a changed file, so a
    // file too big to hash is identified by its size and modified time.
    if codex && hash.is_empty() {
        if let Some(modified) = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()) {
            hash = format!("size-{size}-modified-{}", modified.as_nanos());
        }
    }
    let note = |action: &str| {
        let _ = store.record_session(
            &input.session_id,
            &SessionRecord {
                ts: store::now_ts(),
                file: file_path.clone(),
                size,
                hash: hash.clone(),
                action: action.into(),
            },
        );
    };

    // Rule 4: small file -> allow + record hash. Small in bytes, or short in
    // lines and under four times the threshold: an outline of a short file
    // saves little. The byte ceiling keeps minified one-line files clamped.
    let threshold = config.threshold_for(&file_path);
    let short = config.clamp_min_lines > 0
        && size <= threshold.saturating_mul(4)
        && content
            .as_deref()
            .is_some_and(|c| c.lines().count() < config.clamp_min_lines);
    if size <= threshold || short {
        note("allow");
        return None;
    }

    // Rule 5: the agent already holds this file, or insists on it -> allow.
    // (a) It wrote or edited the file in this session.
    // (b) Same path + same content hash already recorded this session: it got
    //     the outline and still asks for the whole file, or lost it to
    //     compaction; another outline would only cost a call.
    // (c) Codex, where (b) is off: an immediate retry of a clamped read.
    //     The hook saw the attempt, not its outcome, so the file must also
    //     have changed since: a failed edit leaves the old modified time.
    if let Some(started) = store.wrote_at(&input.session_id, &file_path) {
        let modified = meta
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|age| age.as_secs());
        if modified.is_some_and(|modified| modified >= started) {
            note("allow");
            return None;
        }
    }
    if !hash.is_empty() {
        let repeat = if config.dedup {
            store.latest_hash(&input.session_id, &file_path).as_deref() == Some(hash.as_str())
        } else {
            codex
                && store.latest(&input.session_id, &file_path).is_some_and(|last| {
                    last.action == "clamp"
                        && last.hash == hash
                        && store::now_ts().saturating_sub(last.ts) <= CODEX_REPEAT_SECS
                })
        };
        if repeat {
            note("repeat");
            return None;
        }
    }

    // Rule 6: big file, first sight -> outline.
    // Never read unboundedly: above OUTLINE_MAX_BYTES, allow (fail-open).
    let text = match content.as_deref() {
        Some(c) => std::borrow::Cow::Borrowed(c),
        None if size <= OUTLINE_MAX_BYTES => std::borrow::Cow::Owned(fs::read_to_string(&file_path).ok()?),
        None => return None,
    };
    // Auto mode can refuse a Read whose input a hook changed, so there the
    // outline still travels as the deny reason.
    let head = (!codex
        && config.clamp_delivery == Delivery::Result
        && input.permission_mode.as_deref() != Some("auto"))
    .then(|| outline::head_lines(&text))
    .flatten();
    let reason = outline::generate_for(
        &file_path,
        &text,
        size,
        threshold,
        config.outline_max_lines,
        codex,
        head,
    );
    let head_bytes: usize = text.lines().take(head.unwrap_or(0)).map(|line| line.len() + 1).sum();
    note("clamp");
    let _ = store.record_stat(&StatRecord {
        client: if codex { "codex" } else { "claude" }.into(),
        ts: store::now_ts(),
        file: file_path.clone(),
        file_bytes: size,
        sent_bytes: (reason.len() + head_bytes) as u64,
        kind: "clamp".into(),
    });
    Some(Clamp { file_path, text: reason, head })
}

fn read_head(path: &str, n: usize) -> Option<Vec<u8>> {
    let mut f = fs::File::open(path).ok()?;
    let mut buf = vec![0u8; n];
    let mut read = 0usize;
    loop {
        match std::io::Read::read(&mut f, &mut buf[read..]) {
            Ok(0) => break,
            Ok(k) => read += k,
            Err(_) => return None,
        }
        if read == n {
            break;
        }
    }
    buf.truncate(read);
    Some(buf)
}

/// Entry point for `stk hook claude`: read all of stdin, print the clamp JSON if any.
/// Always returns exit code 0.
pub fn run(codex: bool) -> i32 {
    let mut raw = String::new();
    if std::io::stdin().read_to_string(&mut raw).is_err() {
        return 0; // fail-open
    }
    // Fail-open is structural: any panic inside config/store/decide must not
    // escape as a nonzero exit or stderr noise.
    std::panic::set_hook(Box::new(|_| {}));
    let result = std::panic::catch_unwind(|| {
        let config = Config::load();
        if codex {
            crate::codex::decide(&raw, &config, crate::config::store_root())
        } else {
            decide(&raw, &config, crate::config::store_root())
        }
    });
    if let Ok(Some(payload)) = result {
        println!("{payload}");
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use crate::testutil::tempdir;

    fn write_file(dir: &std::path::Path, name: &str, bytes: &[u8]) -> String {
        let p = dir.join(name);
        let mut f = fs::File::create(&p).unwrap();
        f.write_all(bytes).unwrap();
        p.to_string_lossy().to_string()
    }

    fn input_json(session: &str, path: &str) -> String {
        json!({"session_id": session, "tool_name": "Read", "tool_input": {"file_path": path}})
            .to_string()
    }

    fn cfg() -> Config {
        Config::default()
    }

    fn deny_cfg() -> Config {
        Config { clamp_delivery: Delivery::Deny, ..Config::default() }
    }

    #[test]
    fn rule1_offset_or_limit_allows() {
        let dir = tempdir().unwrap();
        let big = "x\n".repeat(20000);
        let path = write_file(dir.path(), "big.txt", big.as_bytes());
        let raw = json!({"session_id":"s","tool_name":"Read",
            "tool_input":{"file_path": path, "offset": 100, "limit": 50}})
        .to_string();
        assert_eq!(decide(&raw, &cfg(), dir.path().join("store")), None);
    }

    #[test]
    fn rule2_missing_file_allows() {
        let dir = tempdir().unwrap();
        let raw = input_json("s", "C:\\definitely\\not\\a\\real\\file.xyz");
        assert_eq!(decide(&raw, &cfg(), dir.path().join("store")), None);
    }

    #[test]
    fn rule3_binary_and_image_ext_allow() {
        let dir = tempdir().unwrap();
        let mut bin = vec![b'a'; 30000];
        bin[5] = 0; // NUL in first 8KB
        let bin_path = write_file(dir.path(), "blob.dat", &bin);
        assert_eq!(decide(&input_json("s", &bin_path), &cfg(), dir.path().join("store")), None);

        let big_text = "y\n".repeat(20000);
        let img_path = write_file(dir.path(), "pic.png", big_text.as_bytes());
        assert_eq!(decide(&input_json("s", &img_path), &cfg(), dir.path().join("store")), None);
    }

    #[test]
    fn rule4_small_file_allows_and_records() {
        let dir = tempdir().unwrap();
        let path = write_file(dir.path(), "small.rs", b"fn main() {}\n");
        let root = dir.path().join("store");
        assert_eq!(decide(&input_json("s4", &path), &cfg(), root.clone()), None);
        let store = Store::new(root);
        assert!(store.latest_hash("s4", &path).is_some());
    }

    #[test]
    fn rule4_short_file_passes_until_four_times_the_threshold() {
        let dir = tempdir().unwrap();
        let root = dir.path().join("store");
        // 150 long lines, ~30 KiB: over the threshold in bytes, short in lines.
        let wide = format!("{}\n", "w".repeat(199)).repeat(150);
        let path = write_file(dir.path(), "wide.rs", wide.as_bytes());
        assert_eq!(decide(&input_json("s", &path), &cfg(), root.clone()), None);
        assert!(Store::new(root.clone()).latest_hash("s", &path).is_some());
        // The floor is a setting, and 0 turns it off.
        let no_floor = Config { clamp_min_lines: 0, ..Config::default() };
        assert!(decide(&input_json("off", &path), &no_floor, root.clone()).is_some());
        // 200 lines is not short.
        let exact = format!("{}\n", "w".repeat(199)).repeat(200);
        let path = write_file(dir.path(), "exact.rs", exact.as_bytes());
        assert!(decide(&input_json("s", &path), &cfg(), root.clone()).is_some());
        // One minified line over four times the threshold is still clamped, and
        // as a refusal: a Read cannot return less than that one huge line.
        let minified = "m".repeat(16384 * 4 + 1);
        let path = write_file(dir.path(), "bundle.js", minified.as_bytes());
        let out = decide(&input_json("s", &path), &cfg(), root.clone()).unwrap();
        assert!(out.contains("\"permissionDecision\":\"deny\""), "{out}");
        let stats = Store::new(root).read_stats();
        assert!(stats.iter().all(|stat| stat.sent_bytes < stat.file_bytes));
    }

    #[test]
    fn rule5_repeat_allows_whole_file() {
        let dir = tempdir().unwrap();
        let big = "fn main() {}\n".repeat(3000); // > 16 KiB
        let path = write_file(dir.path(), "big.rs", big.as_bytes());
        let root = dir.path().join("store");

        // First sight: clamp (outline).
        let first = decide(&input_json("s5", &path), &cfg(), root.clone()).unwrap();
        assert!(first.contains("stk clamp:"));
        // Second and later sights, unchanged: the whole file passes through.
        assert_eq!(decide(&input_json("s5", &path), &cfg(), root.clone()), None);
        assert_eq!(decide(&input_json("s5", &path), &cfg(), root.clone()), None);
        // Different session: back to outline clamp.
        let other = decide(&input_json("other", &path), &cfg(), root.clone()).unwrap();
        assert!(other.contains("stk clamp:"));

        // Changed content: hash differs -> outline again, not dup.
        let big2 = format!("{big}\n// changed\n");
        fs::write(&path, &big2).unwrap();
        let third = decide(&input_json("s5", &path), &cfg(), root).unwrap();
        assert!(third.contains("stk clamp:"), "{third}");
    }

    #[test]
    fn rule5_file_the_session_wrote_passes_through() {
        let dir = tempdir().unwrap();
        let big = "fn main() {}\n".repeat(3000);
        let path = write_file(dir.path(), "mine.rs", big.as_bytes());
        let other = write_file(dir.path(), "theirs.rs", big.as_bytes());
        let root = dir.path().join("store");
        for tool in ["Write", "Edit"] {
            let session = format!("w-{tool}");
            let wrote = json!({"session_id": session, "tool_name": tool,
                "tool_input": {"file_path": path, "content": "x"}})
            .to_string();
            assert_eq!(decide(&wrote, &cfg(), root.clone()), None, "{tool} itself is never touched");
            // The hook only saw the attempt. A failed edit leaves the file as
            // it was, older than the attempt, and that read is still clamped.
            let file = fs::File::options().append(true).open(&path).unwrap();
            file.set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(60)).unwrap();
            drop(file);
            assert!(decide(&input_json(&format!("{session}-failed"), &path), &cfg(), root.clone()).is_some());
            let failed = json!({"session_id": format!("{session}-failed"), "tool_name": tool,
                "tool_input": {"file_path": path}}).to_string();
            assert_eq!(decide(&failed, &cfg(), root.clone()), None);
            fs::write(&path, format!("{big}// {tool} failed\n")).unwrap();
            let file = fs::File::options().append(true).open(&path).unwrap();
            file.set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(60)).unwrap();
            drop(file);
            assert!(decide(&input_json(&format!("{session}-failed"), &path), &cfg(), root.clone()).is_some(), "{tool} failed");
            // The tool then runs and changes the file: the read passes.
            fs::write(&path, format!("{big}// {tool}\n")).unwrap();
            assert_eq!(decide(&input_json(&session, &path), &cfg(), root.clone()), None, "{tool}");
            // Only that file, and only that session.
            assert!(decide(&input_json(&session, &other), &cfg(), root.clone()).is_some());
        }
        assert!(decide(&input_json("someone-else", &path), &cfg(), root.clone()).is_some());
        assert!(Store::new(root).read_stats().iter().all(|stat| stat.file != path || stat.kind == "clamp"));
    }

    #[test]
    fn rule6_big_file_reads_its_head_with_the_outline_beside_it() {
        let dir = tempdir().unwrap();
        let big = "fn main() {}\n".repeat(3000);
        let path = write_file(dir.path(), "huge.rs", big.as_bytes());
        let root = dir.path().join("store");
        let out = decide(&input_json("s6", &path), &cfg(), root.clone()).unwrap();

        // Golden JSON contract: a changed input, context, and no permission decision.
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        let hso = &v["hookSpecificOutput"];
        assert_eq!(hso["hookEventName"], "PreToolUse");
        assert_eq!(hso["updatedInput"], json!({"file_path": path, "limit": 40}));
        let context = hso["additionalContext"].as_str().unwrap();
        assert!(context.starts_with("stk clamp:"));
        assert!(context.contains("This Read returned\nlines 1-40 only"));
        assert!(context.contains("offset=1, limit=3000"));
        assert!(context.chars().count() <= 10_000, "Claude Code caps added context at 10,000 characters");
        assert_eq!(v.as_object().unwrap().len(), 1);
        assert_eq!(hso.as_object().unwrap().len(), 3);

        // Stat recorded: the outline plus the lines the Read returns.
        let stats = Store::new(root).read_stats();
        assert_eq!(stats.len(), 1);
        assert_eq!(stats[0].kind, "clamp");
        assert_eq!(stats[0].sent_bytes as usize, context.len() + 40 * "fn main() {}\n".len());
        assert!(stats[0].file_bytes > stats[0].sent_bytes);
    }

    #[test]
    fn rule6_denies_with_outline_when_asked_or_in_auto_mode() {
        let dir = tempdir().unwrap();
        let big = "fn main() {}\n".repeat(3000);
        let path = write_file(dir.path(), "huge.rs", big.as_bytes());
        let root = dir.path().join("store");
        let auto = json!({"session_id": "auto", "tool_name": "Read", "permission_mode": "auto",
            "tool_input": {"file_path": path}})
        .to_string();
        for out in [
            decide(&input_json("s6", &path), &deny_cfg(), root.clone()).unwrap(),
            decide(&auto, &cfg(), root.clone()).unwrap(),
        ] {
            let v: serde_json::Value = serde_json::from_str(&out).unwrap();
            let hso = &v["hookSpecificOutput"];
            assert_eq!(hso["hookEventName"], "PreToolUse");
            assert_eq!(hso["permissionDecision"], "deny");
            let reason = hso["permissionDecisionReason"].as_str().unwrap();
            assert!(reason.starts_with("stk clamp:"));
            assert!(reason.contains("offset=1, limit=3000"));
            assert_eq!(v.as_object().unwrap().len(), 1);
            assert_eq!(hso.as_object().unwrap().len(), 3);
        }
        let stats = Store::new(root).read_stats();
        assert_eq!(stats.len(), 2);
        assert!(stats[0].file_bytes > stats[0].sent_bytes);
    }

    #[test]
    fn markdown_uses_markdown_threshold() {
        let dir = tempdir().unwrap();
        let root = dir.path().join("store");
        let md = "## Step\n\nDo the thing.\n".repeat(1200); // ~27 KiB
        let skill = write_file(dir.path(), "SKILL.md", md.as_bytes());
        assert_eq!(decide(&input_json("md", &skill), &cfg(), root.clone()), None);
        let big = "## Step\n\nDo the thing.\n".repeat(2500); // ~56 KiB
        let doc = write_file(dir.path(), "design.md", big.as_bytes());
        let out = decide(&input_json("md", &doc), &cfg(), root).unwrap();
        assert!(out.contains("(threshold 50 KB)"), "{out}");
    }

    #[test]
    fn rule6_oversized_text_file_allows() {
        let dir = tempdir().unwrap();
        let big = "x".repeat(OUTLINE_MAX_BYTES as usize + 1024);
        let path = write_file(dir.path(), "huge.log", big.as_bytes());
        assert_eq!(decide(&input_json("s", &path), &cfg(), dir.path().join("store")), None);
    }

    #[test]
    fn golden_json_exact() {
        let got = deny_json("why");
        let want = r#"{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"why"}}"#;
        assert_eq!(got, want);
        let got = result_json("a.rs", 3, "why");
        let want = r#"{"hookSpecificOutput":{"additionalContext":"why","hookEventName":"PreToolUse","updatedInput":{"file_path":"a.rs","limit":3}}}"#;
        assert_eq!(got, want);
    }

    #[test]
    fn fail_open_on_malformed_stdin() {
        let dir = tempdir().unwrap();
        for raw in ["", "not json", "{\"tool_name\":", "42", "{\"tool_name\":\"Read\"}", "{\"tool_name\":\"Write\"}"] {
            assert_eq!(decide(raw, &cfg(), dir.path().join("store")), None, "input: {raw:?}");
        }
    }

    #[test]
    fn non_read_tool_allows() {
        let dir = tempdir().unwrap();
        let raw = json!({"session_id":"s","tool_name":"Bash","tool_input":{"command":"ls"}}).to_string();
        assert_eq!(decide(&raw, &cfg(), dir.path().join("store")), None);
    }

    #[test]
    fn exclude_glob_allows_big_file() {
        let dir = tempdir().unwrap();
        let big = "l\n".repeat(20000);
        let path = write_file(dir.path(), "Cargo.lock", big.as_bytes());
        let config = Config { exclude: vec!["*.lock".into()], ..Config::default() };
        assert_eq!(decide(&input_json("s", &path), &config, dir.path().join("store")), None);
    }

    #[test]
    fn dedup_disabled_skips_dup_layer() {
        let dir = tempdir().unwrap();
        let big = "fn main() {}\n".repeat(3000);
        let path = write_file(dir.path(), "big.rs", big.as_bytes());
        let root = dir.path().join("store");
        let config = Config { dedup: false, ..Config::default() };
        let first = decide(&input_json("s", &path), &config, root.clone()).unwrap();
        let second = decide(&input_json("s", &path), &config, root).unwrap();
        assert!(first.contains("stk clamp:"));
        assert!(second.contains("stk clamp:"), "dup layer should be off: {second}");
    }
}
