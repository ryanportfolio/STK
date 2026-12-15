# Dual-client verification

## Client accounting and site update

Verified on Windows on 2026-09-12:

- 41 unit tests and 5 CLI integration tests pass, including mixed Claude, Codex,
  and legacy records, aggregate reconciliation, and backward-compatible parsing.
- `scripts/test-publisher.ps1` preserves all three client buckets through the
  production snapshot writer. Its test data stays in a temporary store.
- `scripts/test-site.mjs` checks mixed-client, legacy, zero, and failed-fetch states.
- The actual installed Codex hook passes `scripts/test-codex-runtime.py` with
  `--installed-home`: persisted trust, no hook-trust bypass, local provider,
  exact range retrieval, and one tagged Codex clamp in an isolated store.
- The page renders without horizontal overflow at 1440px and 390px. New statistics
  are attributed by client; older records remain legacy/unattributed.

These checks verify collection and publication plumbing, not net session savings.

Verified on Windows on 2026-09-12 with Codex CLI 0.154.0, Claude Code 2.1.268,
and Rust 1.96.1. The same optimized STK executable passed both runtime tests.

## Checks

- `cargo test --offline`: 41 unit tests and 4 executable-level tests passed.
- `cargo clippy --offline --all-targets -- -D warnings`: passed.
- `cargo build --release --offline`: passed.
- `git diff --check`: passed.
- `scripts/test-codex-runtime.py --stk target/release/stk.exe`: passed against
  the actual Codex CLI with installer-generated hooks.
- `scripts/test-claude-runtime.py --stk target/release/stk.exe`: passed against
  the actual Claude Code CLI with installer-generated hooks.

The runtime fixtures use local scripted model endpoints. They verify hook
registration, execution, and feedback handling without paid model calls. They
do not measure how an autonomous model chooses follow-up reads. Codex may
contact its plugin registry during startup.

Both clients attempted a whole-file read of a 3,000-line Rust fixture. STK
blocked that read and returned an outline. The next tool call recovered lines
2100 and 2101, without line 2102. The executable and fixture paths included
spaces. The Windows Codex check caught a missing `commandWindows` entry during
development; the installer now emits it explicitly.

Executable tests also verify byte-preserving range recovery, Claude repeat reads,
Codex repeated outlines, scoped reads, exclusions, binary pass-through,
malformed settings, backups, preservation of other hooks, idempotent setup,
and uninstall.

## Result delivery (2026-12-15)

Verified on Windows with Claude Code 2.1.347, Codex CLI 0.177.4, and Rust 1.96.1,
using the same local scripted endpoints:

- `scripts/test-claude-runtime.py`: the whole-file `Read` returned lines 1 to 40 as
  a normal result (no error flag), the outline reached the model beside it, and
  the next call recovered lines 2100 and 2101.
- `scripts/test-codex-runtime.py`: Codex ran its own `Get-Content` on the
  outline file in place of the whole read and the outline came back with exit
  code 0. With `--deny` (`clamp_delivery = "deny"`) the outline arrived as
  "Command blocked by PreToolUse hook", as before.
- `cargo test --offline`: 47 unit tests and 6 executable-level tests passed.
  `cargo clippy --offline --all-targets -- -D warnings`: passed.

Not verified: Claude Code's auto mode (the hook falls back to a refusal there by
reading `permission_mode`; no live run), a Codex older than 0.131, and how an
autonomous model uses the head-plus-outline result.

## Boundaries

Codex interception covers the simple shell reads listed in the README. It
passes through unfamiliar commands and keeps dedup disabled because shared
session IDs and compaction do not reliably identify retained context.

Live user settings and the globally installed STK executable were not changed.
Codex requires review and trust of its newly installed hook. macOS and Linux
runtime behavior has not been exercised in this verification.
