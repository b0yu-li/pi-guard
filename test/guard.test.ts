import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { spillLargeBashOutput } from "../extensions/bash-spiller.ts";
import {
	compactCodemodeResult,
	measureTopLevelWeights,
	parseCodemodeCapFromCode,
	parseCodemodeTruncation,
} from "../extensions/codemode-compactor.ts";
import { DEFAULT_GUARD_CONFIG, loadGuardConfig } from "../extensions/config.ts";
import { buildEditRecoveryHint } from "../extensions/edit-recovery.ts";
import { appendGuardEvent, readRecentGuardEvents, summarizeGuardEvents } from "../extensions/events.ts";
import { evaluateToolCallGuard } from "../extensions/tool-guards.ts";

describe("pi-guard: codemode JSON-aware structural compactor", () => {
	it("parses Pi truncation header and full output path", () => {
		const raw = [
			"Script completed",
			"Wall time 0.8 seconds",
			"Output:",
			"",
			"Warning: truncated output (original token count: 3352)",
			"Total output lines: 1",
			"",
			'{"a":1…truncated…}',
			"",
			"[Full output: /tmp/pi-codemode-abc123.txt (read with offset/limit)]",
		].join("\n");
		const parsed = parseCodemodeTruncation(raw);
		assert.ok(parsed);
		assert.equal(parsed.originalTokens, 3352);
		assert.equal(parsed.fullOutputPath, "/tmp/pi-codemode-abc123.txt");
	});

	it("preserves 100% of top-level keys, returns valid JSON, and lists heaviest keys", () => {
		const tmpFile = path.join(os.tmpdir(), `pi-guard-cm-${process.pid}-${Date.now()}.txt`);
		const bigPayload = {
			summary: "ok",
			rawDiff: "x".repeat(12000),
			items: Array.from({ length: 25 }, (_, i) => ({ id: i, text: `row-${i}-${"y".repeat(200)}` })),
			meta: { count: 25, status: "green" },
		};
		fs.writeFileSync(tmpFile, JSON.stringify(bigPayload), "utf8");

		try {
			const truncatedOutput = [
				"Script completed",
				"Wall time 0.5 seconds",
				"Output:",
				"",
				"Warning: truncated output (original token count: 3050)",
				"Total output lines: 1",
				"",
				'{"summary":"ok","rawDiff":"xxxx…1250 tokens truncated…',
				"",
				`[Full output: ${tmpFile} (read with offset/limit)]`,
			].join("\n");

			const res = compactCodemodeResult(truncatedOutput, DEFAULT_GUARD_CONFIG, {
				code: '// @options: {"max_output_tokens": 1800}\nreturn big;',
			});
			assert.ok(res);
			assert.equal(res.compacted, true);
			assert.equal(res.severe, false);
			assert.equal(res.heaviestKeys[0].key, "rawDiff");
			assert.ok(res.savedBytes > 10000);
			assert.ok(res.text.includes("0/4 top-level keys dropped"));
			assert.ok(res.text.includes("Heaviest keys: rawDiff"));

			// Extract trailing JSON line and verify 100% valid JSON with all 4 top-level keys preserved
			const jsonLine = res.text.trim().split("\n").at(-1) ?? "";
			const compactedObj = JSON.parse(jsonLine);
			assert.deepEqual(Object.keys(compactedObj).sort(), ["items", "meta", "rawDiff", "summary"]);
			assert.equal(compactedObj.summary, "ok");
			assert.equal(compactedObj.meta.count, 25);
			assert.ok(String(compactedObj.rawDiff).includes("chars]"));
			assert.ok(Array.isArray(compactedObj.items));
			assert.ok(String(compactedObj.items.at(-1)).includes("omitted items; total=25"));
		} finally {
			fs.unlinkSync(tmpFile);
		}
	});

	it("escalates severe >2x overshoot to isError when escalateSevereOvershoot is enabled", () => {
		const tmpFile = path.join(os.tmpdir(), `pi-guard-cm-sev-${process.pid}-${Date.now()}.txt`);
		fs.writeFileSync(tmpFile, JSON.stringify({ huge: "z".repeat(20000) }), "utf8");
		try {
			const trunc = `Script completed\nOutput:\n\nWarning: truncated output (original token count: 5200)\n[Full output: ${tmpFile} (read with offset/limit)]`;
			const res = compactCodemodeResult(
				trunc,
				{ ...DEFAULT_GUARD_CONFIG, escalateSevereOvershoot: true },
				{ code: '// @options: {"max_output_tokens": 1500}\nreturn x;' },
			);
			assert.ok(res);
			assert.equal(res.severe, true);
			assert.equal(res.isError, true);
			assert.ok(res.text.includes("SEVERE OVERSHOOT"));
		} finally {
			fs.unlinkSync(tmpFile);
		}
	});

	it("handles non-JSON text payloads cleanly with head/tail and read handle", () => {
		const tmpFile = path.join(os.tmpdir(), `pi-guard-cm-txt-${process.pid}-${Date.now()}.txt`);
		const lines = Array.from({ length: 120 }, (_, i) => `log line ${i + 1}`);
		fs.writeFileSync(tmpFile, lines.join("\n"), "utf8");
		try {
			const trunc = `Script completed\nOutput:\n\nWarning: truncated output (original token count: 2400)\n[Full output: ${tmpFile} (read with offset/limit)]`;
			const res = compactCodemodeResult(trunc, DEFAULT_GUARD_CONFIG);
			assert.ok(res);
			assert.ok(res.text.includes("non-JSON"));
			assert.ok(res.text.includes("70 middle lines omitted"));
			assert.ok(res.text.includes("log line 1"));
			assert.ok(res.text.includes("log line 120"));
		} finally {
			fs.unlinkSync(tmpFile);
		}
	});

	it("parses @options cap and measures top-level weights accurately", () => {
		assert.equal(parseCodemodeCapFromCode('// @options: {"max_output_tokens": 1500}\nreturn 1;'), 1500);
		assert.equal(parseCodemodeCapFromCode("return 1;"), null);
		const w = measureTopLevelWeights({ small: "a", big: "b".repeat(500) });
		assert.equal(w[0].key, "big");
	});
});

describe("pi-guard: large bash output spiller", () => {
	it("passes through bash outputs <= 8KB untouched", () => {
		const res = spillLargeBashOutput("ok\n".repeat(100), DEFAULT_GUARD_CONFIG);
		assert.equal(res, null);
	});

	it("spills 51KB multi-line deploy stream and single-line minified bundle to temp file", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-bash-"));
		try {
			const deployLines = Array.from({ length: 400 }, (_, i) => `DEPLOY_EVENT={"step":${i},"msg":"${"a".repeat(110)}"}`);
			const spilled = spillLargeBashOutput(deployLines.join("\n"), DEFAULT_GUARD_CONFIG, {
				toolCallId: "call_deploy_1",
				tmpDir,
			});
			assert.ok(spilled);
			assert.equal(spilled.spilled, true);
			assert.ok(fs.existsSync(spilled.spillPath));
			assert.ok(spilled.savedBytes > 30000);
			assert.ok(spilled.text.includes("middle lines omitted"));
			assert.ok(spilled.text.includes(spilled.spillPath));

			// Single-line 51KB minified JS bomb
			const minified = `dist/bundle/chunk.js:1:${"function a(){return 1;}".repeat(2300)}`;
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
	it("blocks codemode max_output_tokens > 2000", () => {
		const dec = evaluateToolCallGuard(
			"codemode",
			{ code: '// @options: {"max_output_tokens": 4000}\nreturn 1;' },
			DEFAULT_GUARD_CONFIG,
		);
		assert.equal(dec.action, "block");
		assert.equal(dec.rule, "codemode_cap_ceiling");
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
		const prMerge = evaluateToolCallGuard("bash", { command: "gh pr merge 1839 --squash --delete-branch" }, DEFAULT_GUARD_CONFIG);
		assert.equal(prMerge.action, "confirm");
		assert.equal(prMerge.rule, "main_merge_confirm_gate");
		assert.ok(prMerge.title?.includes("PR Merge"));

		const mainPush = evaluateToolCallGuard("bash", { command: "git push origin main" }, DEFAULT_GUARD_CONFIG);
		assert.equal(mainPush.action, "confirm");
		assert.equal(mainPush.rule, "main_merge_confirm_gate");

		const refspecPush = evaluateToolCallGuard("bash", { command: "git -C repo push origin HEAD:main" }, DEFAULT_GUARD_CONFIG);
		assert.equal(refspecPush.action, "confirm");
		assert.equal(refspecPush.rule, "main_merge_confirm_gate");

		// Clean feature-branch pushes and dry-runs pass without friction
		const featurePush = evaluateToolCallGuard("bash", { command: "git push -u origin feat-ux-polish" }, DEFAULT_GUARD_CONFIG);
		assert.equal(featurePush.action, "allow");

		const dryRunPush = evaluateToolCallGuard("bash", { command: "git push --dry-run origin main" }, DEFAULT_GUARD_CONFIG);
		assert.equal(dryRunPush.action, "allow");

		// Respects explicit config opt-out
		const optOut = evaluateToolCallGuard(
			"bash",
			{ command: "gh pr merge 1839 --squash" },
			{ ...DEFAULT_GUARD_CONFIG, requireConfirmOnMainMerge: false },
		);
		assert.equal(optOut.action, "allow");
	});

	it("appends and summarizes .pi/pi-guard/events.jsonl and loads defaults safely", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-ev-"));
		try {
			assert.deepEqual(loadGuardConfig(path.join(tmpDir, "missing.json")), DEFAULT_GUARD_CONFIG);
			appendGuardEvent({ sessionId: "sess-1", hook: "tool_result", rule: "bash_large_output_spill", savedBytes: 42000, outcome: "spilled" }, tmpDir);
			appendGuardEvent({ sessionId: "sess-1", hook: "tool_call", rule: "codemode_cap_ceiling", outcome: "blocked" }, tmpDir);
			appendGuardEvent({ sessionId: "sess-1", hook: "agent_before_settle", rule: "PERSISTED_FILE_MISSING", outcome: "challenge_resolved" }, tmpDir);
			const events = readRecentGuardEvents(tmpDir, 3);
			const sum = summarizeGuardEvents(events);
			assert.equal(sum.total, 3);
			assert.equal(events[0].sessionId, "sess-1");
			assert.equal(sum.savedBytes, 42000);
			assert.equal(sum.byRule.bash_large_output_spill, 1);
			assert.equal(sum.byOutcome.blocked, 1);
			assert.equal(sum.byOutcome.challenge_resolved, 1);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
