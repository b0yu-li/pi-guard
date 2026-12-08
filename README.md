# pi-guard

Active runtime behavioral middleware for [Pi](https://pi.dev). Stops silent context degradation and repetitive tool thrash *inside* the agent loop — without modifying read-only observability extensions.

## What It Does

1. **JSON-Aware `codemode` Structural Compactor (`tool_result`)**
   - Intercepts Pi's middle-sliced `Warning: truncated output` results, reads the saved full output file, and replaces mangled mid-string JSON with **valid, shape-preserving compacted JSON** (preserving 100% of top-level keys and array lengths while trimming oversized leaf strings/arrays).
   - Prepends an explicit manifest listing the top heaviest keys by byte size and the exact full-output file path.
   - Escalates severe overshoots (`>2x` cap or `>4,000` original tokens, configurable) to `isError: true` so agents cannot silently reason over missing data.
2. **Large `bash` Output Spiller (`tool_result`)**
   - Spills any `bash` result exceeding `8,000` chars (minified bundle `rg` matches, verbose deploy event logs, `ps` dumps) to `/tmp/pi-bash-spilled-<id>.txt` and returns a clean head + tail window plus the saved file handle.
3. **`edit` Self-Healing Recovery Hints (`tool_result`)**
   - When `edit` fails with `Could not find`, reads the target file from disk, locates the closest matching region, and appends the exact current lines with line numbers so the next edit succeeds in one turn.
4. **Pre-Execution `tool_call` Guards**
   - Blocks `codemode` calls inflating `max_output_tokens > 2000`.
   - Caps blocking `gh pr checks --watch` / `gh run watch` bash timeouts at `180s`.
   - Injects `--max-columns 200 --max-columns-preview` on `rg` invocations targeting `dist/` or `node_modules/`.
5. **Live Run Evidence Ledger & Automated In-Loop Challenger (`agent_before_settle`)**
   - Builds a per-turn evidence ledger (`filesRead`, `filesModified`, `commandsRun`, `urlsProbed`, `unresolvedErrors`, `truncations`) as tools run.
   - Runs `<5ms` deterministic checks right before settling (`maxRetries = 1`, abort-safe, `$0` on clean turns): persisted-file existence proof, post-edit test/build verification, post-deploy live probe, HTTP 200 proof for URLs in drafts, unread severe truncation warning, and removed-heading/invariant diff check on constitution/skill docs.
   - Dynamically loads optional workspace-private rules from `<cwd>/.pi/guard.rules.mjs` (`onToolCall` & `onBeforeSettle`).
6. **Closed-Loop Intervention Ledger (`.pi/pi-guard/events.jsonl`)**
   - Logs every compaction, spill, recovery hint, blocked call, and settle challenge so you can measure exact context saved and prune noisy rules.

## Install

Add to `~/.pi/agent/settings.json` under `"packages"`, then run `/reload`:

```json
{
  "packages": [
    "/path/to/pi-guard"
  ]
}
```

## Commands

- `/guard` or `/guard status` — Show active guardrails and session intervention counts (bytes saved, compactions, spills, blocks).
- `/guard on` / `/guard off` — Toggle active interception for the current session.
- `/guard strict on|off` — Toggle `isError: true` escalation on severe `codemode` overshoots (`>2x` cap).
- `/guard challenge on|off` — Toggle the `agent_before_settle` automated in-loop challenger.
- `/guard reload` — Reload `~/.pi/agent/pi-guard.json` and `<cwd>/.pi/guard.rules.mjs`.

## Configuration (`~/.pi/agent/pi-guard.json`)

```json
{
  "enabled": true,
  "maxCodemodeTokens": 2000,
  "severeOvershootMultiplier": 2,
  "severeOvershootAbsoluteTokens": 4000,
  "escalateSevereOvershoot": false,
  "bashSpillThresholdChars": 8000,
  "bashHeadLines": 35,
  "bashTailLines": 35,
  "watchTimeoutCapSeconds": 180,
  "enableEditRecoveryHints": true,
  "enableRgColumnGuard": true,
  "logEvents": true
}
```

## Testing

```bash
npm test
```
