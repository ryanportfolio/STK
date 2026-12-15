# stk: Session Token Killer

Sibling to RTK (Rust Token Killer). RTK compresses shell command output; stk clamps the
fattest remaining context stream: the native `Read` tool. Measured on 250 real Claude Code
sessions: 85% of oversized (>8KB) tool-result bytes came from `Read` (9.1MB of 10.7MB),
which RTK's Bash hook can never see.

## Dual-client support

One binary exposes `stk hook claude`, `stk hook codex`, and `stk read`.
Codex adapts literal
whole-file shell reads into the same engine, using shell-appropriate recovery
instructions. It accepts `PreToolUse` events with `tool_name: "Bash"` and
`tool_input.command`, resolves relative paths against the event's absolute
`cwd`, and canonicalizes existing file paths.

Recognized commands are single-file `cat`, `rtk read`, and `Get-Content`
(with optional `-Path`, `-LiteralPath`, or `-Raw`). Interpolation, operators,
provider paths, drive-relative paths, globs, multiple paths, and unsupported
flags pass through. The hook never runs a shell command to resolve its input.

Codex disables hash-based dedup because subagents can share session IDs and
compaction can remove previous context; only an immediate retry passes through. Its records use a `codex-` session
prefix; stats remain shared. Direct `stk read` calls do not record savings.
Explicit offsets are 1-based; either range flag bypasses outlining and returns
file bytes for the selected lines, preserving original line endings.

`stk init --auto` configures clients with existing settings directories;
`--claude` and `--codex` explicitly select clients. It honors client directory
environment overrides and supports `--home`, `--dry-run`, and `--uninstall`.
Setup validates selected JSON files before writing, preserves unrelated
handlers, backs up existing files, and replaces changed files through a
same-directory temporary file. It emits both `command` and `commandWindows`.
Codex hook trust remains a separate client-managed step. Bare `stk init`
continues to print the legacy Claude snippet without writing settings.

## Mechanism

Claude Code `PreToolUse` hook matched on `Read`. The hook receives JSON on stdin:

```json
{
  "session_id": "abc123",
  "tool_name": "Read",
  "tool_input": { "file_path": "C:\\path\\to\\file.ts", "offset": 100, "limit": 50 }
}
```

Decision logic (in order):

1. `tool_input` has `offset` or `limit` → **allow** (model already scoping; never fight it).
2. File missing / unreadable / not a regular file → **allow** (let Read produce its own error).
3. File is binary (NUL byte in first 8KB) or an image/PDF/notebook extension → **allow**.
4. File size ≤ `clamp_threshold` (default 16 KiB; Markdown uses `markdown_clamp_threshold`,
   default 50 KiB), or fewer than `clamp_min_lines` lines (default 200) and size ≤ four times
   the threshold (and ≤ 4 MiB, the largest file read for this check) → **allow** + record hash
   in session store.
5. The agent already holds the file → **allow**: it wrote or edited the file in this session
   (the hook also matches `Write` and `Edit`, only to note the path, and the file must have
   changed since that attempt); or the same `file_path` +
   same content hash is already recorded this `session_id` (it got the outline and still asks
   for the whole file, or lost it to compaction; disabled when `dedup = false`); or, in Codex,
   the same unchanged file was clamped at most 120 seconds ago.
6. Else (big file, first sight) → **clamp**: generated **outline** + footer.

Allow = exit 0, no stdout (passthrough). Clamp = exit 0, stdout JSON. Default delivery
(`clamp_delivery = "result"`) keeps the call a success. Claude: the Read input is changed to
the first lines and the outline is added context, with no permission decision:

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "updatedInput": { "file_path": "<same path>", "limit": 40 },
    "additionalContext": "<outline text>"
  }
}
```

A file whose first line alone exceeds the 2 KB preview gets deny delivery. Codex: the outline
is written to `<store>/outlines/<sha1>.txt` and the agent's own read command is pointed at it:

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "allow",
    "updatedInput": { "command": "Get-Content -LiteralPath '<outline file>'" }
  }
}
```

Deny delivery (`clamp_delivery = "deny"`, Claude auto mode, an unusable preview or outline file):

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "deny",
    "permissionDecisionReason": "<outline text>"
  }
}
```

Never exit non-zero for policy decisions (non-zero = hook error, pollutes context).
On ANY internal error: allow (fail-open). The hook must never block a read it cannot analyze.

## Outline format (the deny payload)

Header + structure map + retrieval instructions. Target ≤ 60 lines / ≤ 2.5KB. Example:

```
stk clamp: C:\repo\src\big.ts, 84.3 KB, 2140 lines (threshold 16 KB). Outline below;
fetch only what you need with Read(file_path, offset, limit).

   1  import { … } (12 import lines)
  40  export interface Config
  92  export class Pipeline
 118    constructor(opts: PipelineOpts)
 143    async run(input: Stream): Promise<Result>
 402    private flush()
 ...
2101  export function main()

Re-read a symbol's body: Read with offset=<line>, limit=<span>. Whole file only if truly
needed: re-Read with offset=1, limit=2140.
```

Outline generator (deterministic, no model):
- Line-numbered skeleton: lines matching structural patterns per extension family.
  - code (rs/ts/js/py/go/java/cs/c/cpp/rb/php…): top-level + indented decl lines
    (fn/class/struct/impl/interface/def/export/pub/function), attribute of `#[test]`-style
    lines skipped; collapse consecutive imports to one count line.
  - markdown: heading lines (`#`…), fenced-code-block count.
  - json: top-level keys (+ child keys to depth 2), array lengths, never values.
  - other text: first 10 lines + last 5 lines + total count.
- Hard cap: if outline would exceed 80 lines, keep first 60 + `… (+N more entries)`.
- Always include exact total line count so `offset=1, limit=N` full fetch is expressible.

## Session store

`%LOCALAPPDATA%\stk\sessions\<session_id>.jsonl` (append-only records):
`{"ts":…,"file":…,"size":…,"hash":"sha1 of content","action":"allow|clamp|repeat|wrote"}`
(older stores may also contain `dup` records from the earlier deny behavior).
Hash computed only for files ≤ 4 MiB (else skip dup layer). Store read = scan lines for
latest record per path. Prune: on startup, delete session files older than 14 days.

`%LOCALAPPDATA%\stk\stats.jsonl` (one record per clamp/dup):
`{"ts":…,"file":…,"file_bytes":…,"sent_bytes":<outline len>,"kind":"clamp|dup"}`

## CLI surface

```
stk hook claude        # stdin JSON → decision JSON (the hook entry point)
stk outline <path>     # print outline for a file (manual/debug)
stk gain               # aggregate stats: clamps, dup hits, bytes avoided, est. tokens (bytes/4)
stk init               # print the settings.json hook snippet + install instructions (does NOT edit settings)
stk config             # print active config (TOML at %APPDATA%\stk\config.toml, all keys optional)
```

Config keys: `clamp_threshold` (bytes, default 16384), `markdown_clamp_threshold` (bytes for
`.md`/`.markdown`, default 51200, never below `clamp_threshold`), `clamp_min_lines` (200),
`clamp_delivery` (`"result"` or `"deny"`), `outline_max_lines` (80),
`dedup` (bool, true: a repeated whole-file read of an unchanged file passes through), `exclude`
(glob list, e.g. `["*.lock"]` always allowed through).

## Non-goals (v1)

- No Bash/shell output filtering (RTK owns that).
- No diff/delta emission (measured repeat rate 3.2%, not worth a diff engine).
- No PostToolUse rewriting (platform doesn't support output replacement).
- No editing of user settings files; `stk init` prints, user installs.

## Engineering constraints

- Rust 2021, single binary, clap for CLI, serde/serde_json, sha1 or sha2 crate, toml, glob.
  No async runtime (hook path must be <10ms typical; plain std).
- Windows-first (dev box) but cross-platform paths via `dirs` crate; no unix-only calls.
- `cargo test` covers: decision matrix (all 6 rules), outline generation per file family,
  JSON in/out contract (golden samples), store dup detection, fail-open on malformed stdin.
- Honest metric: `gain` reports bytes-avoided = file_bytes − sent_bytes per clamp, and
  separately counts "re-fetch follow-ups not measurable from here" caveat in output.
```
