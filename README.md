# pi-guard

Non-interactive runtime safety middleware and automated in-loop challenger for [Pi](https://pi.dev). Stops runaway watch timeouts, context-blowing top-level bash outputs, repetitive edit misses, and unverified settlement claims — with **zero modal confirmation popups** (aligned with Pi's autonomous design; use platform branch protection for hard repository boundaries).

## What It Does

1. **Silent Pre-Execution `tool_call` Guards**
   - **`watch_timeout_cap`**: Caps blocking `gh pr checks --watch` / `gh run watch` timeouts at `180s`.
   - **`rg_minified_column_guard`**: Injects `--max-columns 200 --max-columns-preview` on `rg` invocations targeting `dist/` or `node_modules/`.
   - **Workspace Plugin (`<cwd>/.pi/guard.rules.mjs`)**: Optional deterministic `block` / `patch` rules for project-specific hard invariants.
2. **Top-Level Large `bash` Output Spiller (`tool_result`)**
   - Spills any top-level `bash` result exceeding `8,000` chars to `/tmp/pi-bash-spilled-<id>.txt` and returns a clean head + tail window plus the saved file handle.
   - Automatically skips nested `tools.bash()` calls invoked inside `codemode` (`parentToolCallId`) so `structuredContent` stays intact.
3. **`edit` Self-Healing Recovery Hints (`tool_result`)**
   - When `edit` fails with `Could not find`, reads the target file from disk, locates the closest matching region, and appends the exact current lines with line numbers so the next edit succeeds in one turn.
4. **Read-Only Passive `codemode` Observer (`tool_result`)**
   - Never mutates or rewrites Pi's native `codemode` output; passively classifies runtime errors and tracks native `Warning: truncated output` handles in the evidence ledger.
5. **Live Run Evidence Ledger & Automated In-Loop Challenger (`agent_before_settle`)**
   - Builds a per-turn evidence ledger (`filesRead`, `filesModified`, `commandsRun`, `urlsProbed`, `unresolvedErrors`, `truncations`) as tools run.
   - Runs `<5ms` deterministic checks right before settling (`maxRetries = 1`, abort-safe, `$0` on clean turns): persisted-file existence proof, post-edit test/build verification, post-deploy live probe, HTTP 200 proof for URLs in drafts, unread severe truncation warning, and removed-heading/invariant diff check on constitution/skill docs.
   - Dynamically loads optional workspace-private rules from `<cwd>/.pi/guard.rules.mjs` (`onToolCall` & `onBeforeSettle`).
6. **Closed-Loop Intervention Ledger (`.pi/pi-guard/events.jsonl`)**
   - Logs every spill, patch, recovery hint, blocked call, and settle challenge so you can audit effectiveness and prune noisy rules.

## Install

Add to `~/.pi/agent/settings.json` under `"packages"`, then run `/reload`:

```json
{
  "packages": [
    "https://github.com/b0yu-li/pi-guard"
  ]
}
```

## Commands

- `/guard` or `/guard status` — Show active guardrails and session/3d intervention counts.
- `/guard on` / `/guard off` — Toggle active interception for the current session.
- `/guard challenge on|off` — Toggle the `agent_before_settle` automated in-loop challenger.
- `/guard reload` — Reload `~/.pi/agent/pi-guard.json` and `<cwd>/.pi/guard.rules.mjs`.

## Configuration (`~/.pi/agent/pi-guard.json`)

```json
{
  "enabled": true,
  "bashSpillThresholdChars": 8000,
  "bashHeadLines": 35,
  "bashTailLines": 35,
  "watchTimeoutCapSeconds": 180,
  "enableEditRecoveryHints": true,
  "enableRgColumnGuard": true,
  "enableBeforeSettleChallenger": true,
  "maxSettleRetries": 1,
  "logEvents": true
}
```

## Testing

```bash
npm test
```
