import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { spillLargeBashOutput } from "../extensions/bash-spiller.ts";
import { classifyCodemodeError, parseCodemodeTruncation } from "../extensions/codemode-observer.ts";
import { DEFAULT_GUARD_CONFIG, loadGuardConfig } from "../extensions/config.ts";
import { buildEditRecoveryHint } from "../extensions/edit-recovery.ts";
import { appendGuardEvent, readRecentGuardEvents, summarizeGuardEvents } from "../extensions/events.ts";
import piGuard, { isNestedToolCall } from "../extensions/index.ts";
import { evaluateToolCallGuard } from "../extensions/tool-guards.ts";

describe("pi-guard: passive codemode observer & nested bash protection", () => {
	it("parses native Pi truncation header using LAST [Full output: ...] or explicit path", () => {
		const rawWithCodeDump = [
			"Script completed",
			"Output:",
			"",
			"Warning: truncated output (original token count: 14200)",
			'{"src":"? `[Full output: ${spilled.path} (read with offset/limit)]`"}',
			"",
			"[Full output: /tmp/real-pi-codemode-999.txt (read with offset/limit)]",
		].join("\n");
		const parsed = parseCodemodeTruncation(rawWithCodeDump);
		assert.ok(parsed);
		assert.equal(parsed.originalTokens, 14200);
		assert.equal(parsed.fullOutputPath, "/tmp/real-pi-codemode-999.txt");

		const explicit = parseCodemodeTruncation(rawWithCodeDump, "/tmp/from-details.txt");
		assert.equal(explicit?.fullOutputPath, "/tmp/from-details.txt");
	});

	it("never rewrites codemode tool_result and never spills nested tools.bash() calls inside codemode", () => {
		assert.equal(isNestedToolCall({ parentToolCallId: "cm_call_1" }), true);
		assert.equal(isNestedToolCall({ toolCallId: "call_1" }), false);

		const handlers = new Map<string, Function>();
		const mockPi = {
			on: (name: string, fn: Function) => handlers.set(name, fn),
			registerCommand: () => {},
		};
		piGuard(mockPi as any);
		const onToolResult = handlers.get("tool_result")!;
		const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-nest-"));
		const mockCtx = { cwd: tmpCwd, sessionManager: { getSessionId: () => "s-nest" }, ui: { setStatus: () => {} } };
		const bigBashJson = JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ id: i, v: "x".repeat(60) })));

		try {
			// 1. Codemode output MUST pass through untouched (returns undefined)
			const cmRes = onToolResult(
				{
					toolName: "codemode",
					toolCallId: "cm_1",
					input: { code: "return { ok: true };" },
					content: [{ type: "text", text: "Script completed\nOutput:\n\nWarning: truncated output (original token count: 12000)\n[Full output: /tmp/x.txt]" }],
					isError: false,
				},
				mockCtx,
			);
			assert.equal(cmRes, undefined);

			// 2. Nested bash inside codemode (carries parentToolCallId) -> MUST pass through untouched!
			const nestedRes = onToolResult(
				{
					toolName: "bash",
					toolCallId: "cm_1/1",
					parentToolCallId: "cm_1",
					input: { command: "dbq --json 'SELECT *'" },
					content: [{ type: "text", text: bigBashJson }],
					structuredContent: { output: bigBashJson, exit_code: 0 },
					isError: false,
				},
				mockCtx,
			);
			assert.equal(nestedRes, undefined);

			// 3. Top-level bash (no parentToolCallId) -> spills >8KB as usual
			const topRes = onToolResult(
				{
					toolName: "bash",
					toolCallId: "bash_top_1",
					input: { command: "cat huge.log" },
					content: [{ type: "text", text: bigBashJson }],
					isError: false,
				},
				mockCtx,
			);
			assert.ok(topRes && topRes.content[0].text.includes("BASH OUTPUT SPILLED"));

			// 4. Error classifier catches both ⚠️ JSON corruption and dropped structuredContent
			assert.equal(
				classifyCodemodeError("Script error:\nSyntaxError: Unexpected token '\\u26a0' in JSON").spillCorruption,
				true,
			);
			assert.equal(
				classifyCodemodeError(
					"Script error:\nTypeError: cannot read property 'slice' of undefined\nTool calls made before the failure: bash (ok)",
				).spillCorruption,
				true,
			);
			assert.equal(classifyCodemodeError("Script error:\nReferenceError: foo is not defined").spillCorruption, false);
		} finally {
			fs.rmSync(tmpCwd, { recursive: true, force: true });
		}
	});
});

describe("pi-guard: large bash output spiller", () => {
	it("passes through bash outputs <= 8KB untouched", () => {
		const res = spillLargeBashOutput("hello\nworld\n", DEFAULT_GUARD_CONFIG);
		assert.equal(res, null);
	});

	it("spills 51KB multi-line deploy stream and single-line minified bundle to temp file", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-bash-"));
		try {
			const deployLines = Array.from({ length: 400 }, (_, i) => `DEPLOY_EVENT={"step":${i},"msg":"${"a".repeat(100)}"}`);
			const spilled = spillLargeBashOutput(deployLines.join("\n"), DEFAULT_GUARD_CONFIG, {
				toolCallId: "call_deploy_1",
				tmpDir,
			});
			assert.ok(spilled);
			assert.ok(fs.existsSync(spilled.spillPath));
			assert.ok(spilled.savedBytes > 30000);
			assert.ok(spilled.text.includes("BASH OUTPUT SPILLED"));
			assert.ok(spilled.text.includes("DEPLOY_EVENT={\"step\":0"));
			assert.ok(spilled.text.includes("DEPLOY_EVENT={\"step\":399"));

			const minified = `dist/chunk.js:1:${"var a=1;".repeat(20000)}`;
			const spilledMin = spillLargeBashOutput(minified, DEFAULT_GUARD_CONFIG, {
				toolCallId: "call_min_1",
				tmpDir,
			});
			assert.ok(spilledMin);
			assert.ok(spilledMin.text.length < 1000, `Minified bomb should be compacted <1KB, got ${spilledMin.text.length}`);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

describe("pi-guard: edit self-healing recovery hints", () => {
	it("returns exact line-numbered closest block when edit fails with Could not find", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-edit-"));
		const target = path.join(tmpDir, "service.ts");
		fs.writeFileSync(
			target,
			[
				"export function alpha() {",
				"  return 1;",
				"}",
				"",
				"export function processOrder(orderId: string, retryCount = 3) {",
				"  const normalized = orderId.trim();",
				"  if (!normalized) throw new Error('Missing orderId');",
				"  return { normalized, retryCount };",
				"}",
				"",
				"export function omega() {",
				"  return 2;",
				"}",
			].join("\n"),
			"utf8",
		);
		try {
			const hint = buildEditRecoveryHint(
				"Could not find edits[0] in service.ts. The oldText must match exactly.",
				{
					path: target,
					edits: [{ oldText: "export function processOrder(orderId: string) {\n  const normalized = orderId.trim();" }],
				},
				tmpDir,
			);
			assert.ok(hint);
			assert.ok(hint.hintText.includes("processOrder(orderId: string, retryCount = 3)"));
			assert.ok(hint.hintText.includes("5 |"));
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

describe("pi-guard: tool_call pre-execution guards & telemetry ledger", () => {
	it("allows native codemode max_output_tokens without artificial >2000 blocking", () => {
		const dec = evaluateToolCallGuard(
			"codemode",
			{ code: '// @options: {"max_output_tokens": 6000}\nreturn 1;' },
			DEFAULT_GUARD_CONFIG,
		);
		assert.equal(dec.action, "allow");
	});

	it("caps blocking gh watch timeout at 180s in-place", () => {
		const input: Record<string, unknown> = { command: "gh pr checks 42 --watch | tail -n 25", timeout: 420 };
		const dec = evaluateToolCallGuard("bash", input, DEFAULT_GUARD_CONFIG);
		assert.equal(dec.action, "patch");
		assert.equal(dec.rule, "watch_timeout_cap");
		assert.equal(input.timeout, 180);
	});

	it("injects --max-columns 200 on rg over dist/node_modules", () => {
		const input: Record<string, unknown> = { command: "rg 'registerTool' dist/bundle/chunks/" };
		const dec = evaluateToolCallGuard("bash", input, DEFAULT_GUARD_CONFIG);
		assert.equal(dec.action, "patch");
		assert.equal(dec.rule, "rg_minified_column_guard");
		assert.ok(String(input.command).includes("--max-columns 200 --max-columns-preview"));
	});

	it("requires interactive confirmation on gh pr merge and direct pushes to main/master without false positives on feature branches", () => {
		const prMerge = evaluateToolCallGuard("bash", { command: "gh pr merge 42 --squash --delete-branch" }, DEFAULT_GUARD_CONFIG);
		assert.equal(prMerge.action, "confirm");
		assert.equal(prMerge.rule, "main_merge_confirm_gate");
		assert.ok(prMerge.title?.includes("PR Merge"));

		const mainPush = evaluateToolCallGuard("bash", { command: "git push origin main" }, DEFAULT_GUARD_CONFIG);
		assert.equal(mainPush.action, "confirm");
		assert.equal(mainPush.rule, "main_merge_confirm_gate");

		const refspecPush = evaluateToolCallGuard("bash", { command: "git -C repo push origin HEAD:main" }, DEFAULT_GUARD_CONFIG);
		assert.equal(refspecPush.action, "confirm");
		assert.equal(refspecPush.rule, "main_merge_confirm_gate");

		const featurePush = evaluateToolCallGuard("bash", { command: "git push -u origin feat-ux-polish" }, DEFAULT_GUARD_CONFIG);
		assert.equal(featurePush.action, "allow");

		const dryRunPush = evaluateToolCallGuard("bash", { command: "git push --dry-run origin main" }, DEFAULT_GUARD_CONFIG);
		assert.equal(dryRunPush.action, "allow");

		const optOut = evaluateToolCallGuard(
			"bash",
			{ command: "gh pr merge 42 --squash" },
			{ ...DEFAULT_GUARD_CONFIG, requireConfirmOnMainMerge: false },
		);
		assert.equal(optOut.action, "allow");

		// Multi-line feature branch push + gh pr create --base main + heredoc MUST NOT false-positive
		const multiLinePrCreate = [
			"set -euo pipefail",
			"cd repo/.worktrees/feat-loading",
			"git add src/app.ts",
			'git commit -m "feat: add loading pill"',
			"git push -u origin feat/loading-indicator",
			'DIFF="$(git diff --name-only origin/main...HEAD || true)"',
			"gh -R acme/webapp pr create \\",
			"  --head feat/loading-indicator \\",
			"  --base main \\",
			'  --title "feat: loading indicator" \\',
			'  --body "$(cat <<\'EOF\'',
			"## Summary",
			"Prepares branch before running gh pr merge or updating main.",
			"EOF",
			')"',
		].join("\n");
		assert.equal(evaluateToolCallGuard("bash", { command: multiLinePrCreate }, DEFAULT_GUARD_CONFIG).action, "allow");

		// gh -R owner/repo pr merge MUST still require confirmation (no flag bypass)
		const repoFlagMerge = evaluateToolCallGuard(
			"bash",
			{ command: "gh -R acme/webapp pr merge 42 --squash --delete-branch" },
			DEFAULT_GUARD_CONFIG,
		);
		assert.equal(repoFlagMerge.action, "confirm");
		assert.equal(repoFlagMerge.rule, "main_merge_confirm_gate");

		// Unrelated -n flag on earlier line MUST NOT bypass git push origin main on a later line
		const crossLineFlagBypass = evaluateToolCallGuard(
			"bash",
			{ command: "grep -n foo src/app.ts\ngit push origin main" },
			DEFAULT_GUARD_CONFIG,
		);
		assert.equal(crossLineFlagBypass.action, "confirm");
		assert.equal(crossLineFlagBypass.rule, "main_merge_confirm_gate");

		// Feature branch named main-fix MUST NOT false-positive as main
		assert.equal(
			evaluateToolCallGuard("bash", { command: "git push -u origin main-fix" }, DEFAULT_GUARD_CONFIG).action,
			"allow",
		);
	});

	it("appends and summarizes .pi/pi-guard/events.jsonl including metrics and loads defaults safely", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-ev-"));
		try {
			assert.deepEqual(loadGuardConfig(path.join(tmpDir, "missing.json")), DEFAULT_GUARD_CONFIG);
			appendGuardEvent({ sessionId: "sess-1", hook: "tool_result", rule: "bash_large_output_spill", savedBytes: 42000, outcome: "spilled" }, tmpDir);
			appendGuardEvent({ sessionId: "sess-1", hook: "tool_result", rule: "codemode_runtime_error", outcome: "codemode_error", metrics: { kind: "js_type_error", spillCorruption: false } }, tmpDir);
			appendGuardEvent({ sessionId: "sess-1", hook: "agent_before_settle", rule: "PERSISTED_FILE_MISSING", outcome: "challenge_resolved" }, tmpDir);
			const events = readRecentGuardEvents(tmpDir, 3);
			const sum = summarizeGuardEvents(events);
			assert.equal(sum.total, 3);
			assert.equal(events[0].sessionId, "sess-1");
			assert.equal(events[1].metrics?.kind, "js_type_error");
			assert.equal(sum.savedBytes, 42000);
			assert.equal(sum.byRule.bash_large_output_spill, 1);
			assert.equal(sum.byOutcome.codemode_error, 1);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
