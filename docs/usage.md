# Using STK

STK supports Claude Code and Codex with one binary. For the quick start, see the [README](../README.md).

## Setup

STK is a single binary with no runtime dependencies.

```bash
cargo install --path .
```

Configure both detected clients:

```bash
stk init --auto
```

Detection checks for `.claude` and `.codex` settings directories. You can select either client explicitly:

```bash
stk init --claude
stk init --codex
stk init --auto --dry-run
stk init --auto --uninstall
```

Setup merges STK handlers into Claude's `settings.json` and Codex's `hooks.json`, preserves unrelated settings, and backs up existing files before changing them. Repeating setup is safe. Uninstall removes only STK's handlers. `CLAUDE_CONFIG_DIR` and `CODEX_HOME` are honored; `--home <directory>` uses an alternate home for testing or portable setup.

Restart the clients after setup. In Codex, review and trust the generated hook through `/hooks`. Installing a hook does not grant trust. Codex must support `PreToolUse` for shell commands; see the [Codex hook documentation](https://learn.chatgpt.com/docs/hooks).

Install the binary in its permanent location before setup. The generated hook uses that executable's absolute path. If you move it, run setup again. Put `stk` on PATH so agents can run range reads.

Running `stk init` without flags retains the legacy Claude snippet-only behavior.

### Codex coverage

The Codex adapter recognizes single-file `cat`, `rtk read`, and `Get-Content` calls, including literal quoted paths and PowerShell `-Path`, `-LiteralPath`, and `-Raw`. Hooks report these shell calls as `Bash`, including on Windows.

Pipelines, compound commands, shell wrappers, interpolation, globs, multiple paths, and unfamiliar options pass through. Scoped reads such as `Get-Content -TotalCount` also pass through. This release does not intercept Python reads, arbitrary scripts, or MCP reads.

Codex receives an outline and instructions to recover content. The hook writes the outline to a file under STK's data directory and has Codex run the same read command on that file, so the outline is the command's normal output (Codex 0.131 or later; an older client ignores the change and runs the original read). If that file cannot be written or its path cannot be quoted, the outline arrives as a blocked command.

```bash
stk read src/pipeline.ts --offset 143 --limit 40
stk read src/pipeline.ts --offset 1
```

Offsets are 1-based. Either range flag bypasses outlining; `--offset 1` returns the entire file. Small and excluded files are returned unchanged. Binary or oversized files that cannot be outlined also pass through. Missing files and zero offsets or limits produce an error. An offset beyond the end of the file returns empty output.

Codex dedup is disabled: subagents can share a session ID, and compaction can discard an earlier outline. Returning the map again preserves access. The one exception is an immediate retry: the same unchanged file read whole again within two minutes of its outline passes through. In Claude, the first whole-file `Read` of a large file gets the outline; asking again for the same unchanged file in the same session returns the whole file. This needs `dedup = true` (the default) and applies to files up to 4 MiB, the hashing limit; larger files get the outline every time, and a `Read` with `offset` and `limit` recovers their content. A scoped read always bypasses the outline.

## Usage

| Command | What it does |
|---|---|
| `stk hook claude` | Claude native Read hook. |
| `stk hook codex` | Codex shell-read hook. |
| `stk read <path>` | Read a small file or outline a large file. |
| `stk read <path> --offset 100 --limit 40` | Return an exact line range. |
| `stk outline <path>` | Print the outline for a file by hand. |
| `stk gain` | Savings so far: clamps, dedup hits (from older versions), bytes avoided, estimated tokens. |
| `stk gain --json` | Same, machine-readable (totals + per-day series) for dashboards. |
| `stk config` | Show active config and store location. |

### Configuration

All optional, via `stk`'s config file (path shown by `stk config`):

```toml
clamp_threshold   = 16384      # bytes; files at or below this always pass through
markdown_clamp_threshold = 51200  # bytes for .md/.markdown; never below clamp_threshold
clamp_min_lines   = 200        # files with fewer lines pass through, up to 4x their threshold; 0 = off
clamp_delivery    = "result"   # "result": a normal tool result; "deny": a refused call whose reason is the outline
outline_max_lines = 80         # cap on outline length
dedup             = true       # Claude: a repeated whole-file Read passes through; disabled for Codex
exclude           = ["*.lock"] # globs that always pass through untouched
```

`STK_CONFIG_FILE` overrides the configuration file; `STK_DATA_DIR` overrides the session and stats directory. Both support isolated tests.

### How the outline arrives

In Claude Code the hook changes the `Read` so it returns the file's first lines (about 2 KB, at most 40 lines) and adds the outline as context beside that result. The call succeeds; nothing is refused. A file whose first line alone is over 2 KB (a minified bundle) has no usable first lines, so it is refused with the outline as the reason. The hook sends no permission decision, so the read keeps its normal permission flow. In auto mode, which can refuse a read whose input a hook changed, STK falls back to refusing the call with the outline as the reason. `clamp_delivery = "deny"` selects that older behavior everywhere.

The Claude hook is installed for `Read`, `Write`, and `Edit`. It never changes a write or an edit; it only notes the path, so that a whole read of a file the session wrote or edited passes through. The file must also have changed since the attempt, so a failed edit grants nothing. Run `stk init --auto` (or `stk init --claude`) again to pick up the wider matcher; with the old `Read`-only hook everything else still works.

## Honest limitations

Both hooks write to the same local stats store. `stk gain --json` includes combined totals and `clients.claude`, `clients.codex`, and `clients.legacy` totals. Older records without client tags remain unattributed; they are never reassigned.

STK reports **bytes avoided**: the file bytes it kept out of context minus the small outline it sent. That number is real, but read it as an **upper bound**. Here is what it does not capture:

- Net session savings remain unmeasured. Follow-up reads cost tokens and can reduce or erase the bytes avoided.
- Claude coverage is the native `Read` tool; Codex coverage is the conservative command subset above. Other command output remains [RTK](https://github.com/rtk-ai/rtk)'s job.
- Stats cover hook decisions. Direct `stk read` calls and follow-up range reads are not counted.
- With result delivery, `sent_bytes` counts the outline plus the first lines Claude Code reads. Tools that find clamps by looking for refused `Read` calls in transcripts no longer see them.

### The figures on the public page

The page shows percentages, not token or byte totals: totals from one person's sessions say nothing about yours. `scripts/publish-stats.ps1` writes them to `docs/data/gain.json`. All are estimates from one person's sessions.

- **Outline size** (`outline.reduction_median`): the median of `1 - sent_bytes / file_bytes` over the clamp records in `stats.jsonl`, with an outline larger than its file counted as 0. `outline.under_32kb_share` is the share of those clamps that hit a file under 32 KB.
- **What stays out in the end** (`read_back.kept_out_mean`): per clamp, `1` minus the share of the file's lines the agent read back afterwards, minus the outline's share of the file; then the mean. A clamp followed by a full read-back counts below zero. `read_back.read_most_back_share` is the share of clamps where the agent read 60% or more of the file back. Both are worked out from Claude Code transcripts by [savetokens.tips](https://savetokens.tips/) and copied from its public snapshot; STK does not read transcripts, and Codex sessions are not covered.

None of these is a saving on the bill. Nobody has measured STK's effect on the bill, and none of the figures counts the extra turn a clamp costs.

## Build and test

```bash
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
cargo build --locked --release
node scripts/readme/build.mjs --check
```

The optional runtime fixtures drive installed clients with local scripted model endpoints:

```bash
python scripts/test-codex-runtime.py --stk target/release/stk.exe
python scripts/test-claude-runtime.py --stk target/release/stk.exe
```

On Unix, use `target/release/stk`. These checks use temporary settings and make no paid model calls. Codex may contact its plugin registry during startup. A nested Windows sandbox may prevent the Codex fixture from launching its own sandbox.

The [verification record](dual-client-verification.md) distinguishes tested Windows behavior from untested platforms. See [SPEC.md](../SPEC.md) for the decision matrix and storage format.

## README artwork

The Markdown stays hand-maintained. `node scripts/readme/build.mjs` rebuilds four theme and viewport variants of the hero from the client enum, default threshold, and declaration lines in the source. CI checks for stale art, missing links, missing assets, and a missing installation section.
