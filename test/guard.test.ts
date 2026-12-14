import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { spillLargeBashOutput } from "../extensions/bash-spiller.ts";
import {
	classifyCodemodeError,
	compactCodemodeResult,
	measureTopLevelWeights,
	parseCodemodeCapFromCode,
	parseCodemodeTruncation,
	rebuildCompactedContentBlocks,
} from "../extensions/codemode-compactor.ts";
import { DEFAULT_GUARD_CONFIG, loadGuardConfig } from "../extensions/config.ts";
import { buildEditRecoveryHint } from "../extensions/edit-recovery.ts";
import { appendGuardEvent, readRecentGuardEvents, summarizeGuardEvents } from "../extensions/events.ts";
import piGuard, { isNestedToolCall } from "../extensions/index.ts";
import {
	extractInputPathsFromCodemode,
	extractReadRangesFromCodemode,
	RunEvidenceLedger,
} from "../extensions/ledger.ts";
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

	it("water-fills budget so small keys stay 100% intact and oversized keys keep 65/35 head+tail (1637-tok regression)", () => {
		const tmpFile = path.join(os.tmpdir(), `pi-guard-cm-wf-${process.pid}-${Date.now()}.txt`);
		const coreCounts = [
			"373 MD013/line-length",
			"100 MD060/table-column-style",
			" 55 MD032/blanks-around-lists",
			" 53 MD022/blanks-around-headings",
			" 40 MD051/link-fragments",
			" 12 MD004/ul-style",
			"  9 MD031/blanks-around-fences",
			"  5 MD038/no-space-in-code",
			"  2 MD040/fenced-code-language",
		].join("\n");
		const brokenStructSample =
			"HEAD_LINE_1: first lint error\n" +
			Array.from({ length: 120 }, (_, i) => `file-${i}.md:${i + 1} error MD040 missing language tag`).join("\n") +
			"\nTAIL_VERDICT: 122 structural violations across 14 files";
		fs.writeFileSync(tmpFile, JSON.stringify({ coreCounts, brokenStructSample }), "utf8");
		try {
			const trunc = `Script completed\nOutput:\n\nWarning: truncated output (original token count: 1637)\n[Full output: ${tmpFile} (read with offset/limit)]`;
			const res = compactCodemodeResult(trunc, DEFAULT_GUARD_CONFIG, {
				code: '// @options: {"max_output_tokens": 1500}\nreturn { coreCounts, brokenStructSample };',
			});
			assert.ok(res);
			const jsonLine = res.text.trim().split("\n").at(-1) ?? "";
			const obj = JSON.parse(jsonLine);
			// Small key MUST remain 100% intact (0 chars lost)
			assert.equal(obj.coreCounts, coreCounts);
			assert.equal(res.keysIntact, 1);
			assert.equal(res.keysTrimmed, 1);
			// Budget utilization MUST be healthy (>= 70%), not crushed down to 9%
			assert.ok(res.budgetUtilPct >= 70, `expected budgetUtilPct >= 70, got ${res.budgetUtilPct}`);
			// Oversized string MUST preserve BOTH head and tail
			assert.ok(String(obj.brokenStructSample).includes("HEAD_LINE_1"));
			assert.ok(String(obj.brokenStructSample).includes("TAIL_VERDICT: 122 structural violations"));
		} finally {
			fs.unlinkSync(tmpFile);
		}
	});

	it("anchors [Full output: ...] to the LAST occurrence and prefers explicitFullOutputPath", () => {
		const rawWithCodeDump = [
			"Script completed",
			"Output:",
			"",
			"Warning: truncated output (original token count: 2423)",
			'{"src":"? `[Full output: ${spilled.path} (read with offset/limit)]`"}',
			"",
			"[Full output: /tmp/real-pi-codemode-999.txt (read with offset/limit)]",
		].join("\n");
		const parsed = parseCodemodeTruncation(rawWithCodeDump);
		assert.ok(parsed);
		assert.equal(parsed.fullOutputPath, "/tmp/real-pi-codemode-999.txt");

		const explicit = parseCodemodeTruncation(rawWithCodeDump, "/tmp/from-details.txt");
		assert.equal(explicit?.fullOutputPath, "/tmp/from-details.txt");
	});

	it("detects next-turn same-file re-reads and spill-file reads in RunEvidenceLedger", () => {
		const ledger = new RunEvidenceLedger("inspect foo.ts");
		const code = 'const a = await tools.read({ path: "src/foo.ts" }); return { a };';
		const inputPaths = extractInputPathsFromCodemode(code);
		assert.ok(inputPaths.includes("src/foo.ts"));

		ledger.recordToolCall("codemode", { code }, "/repo");
		ledger.recordTruncation({
			id: "call_1",
			origTokens: 2500,
			severe: false,
			fullOutputPath: "/tmp/pi-codemode-123.txt",
			heaviestKeys: ["a"],
			inputPaths,
		});

		const reread = ledger.detectCompactionFollowUp("read", { path: "src/foo.ts" }, "/repo");
		assert.ok(reread);
		assert.equal(reread.kind, "reread");
		assert.equal(reread.truncationId, "call_1");

		const spill = ledger.detectCompactionFollowUp("read", { path: "/tmp/pi-codemode-123.txt" }, "/repo");
		assert.ok(spill);
		assert.equal(spill.kind, "spill_read");
		assert.equal(ledger.snapshot().truncations[0].readBack, true);
	});

	it("preserves water-filled JSON + <console_output> and Script failed + Script error trailers", () => {
		const tmpFile = path.join(os.tmpdir(), `pi-guard-cm-tr-${process.pid}-${Date.now()}.txt`);
		const payload = [
			JSON.stringify({ okCount: 42, bigDump: "A".repeat(12000) + "END_SENTINEL" }),
			"",
			"<console_output>",
			"step 1: fetched 42 rows",
			"step 2: warning rate limit approaching",
			"</console_output>",
			"",
			"Script error:",
			"TypeError: cannot read properties of undefined (reading 'id')",
		].join("\n");
		fs.writeFileSync(tmpFile, payload, "utf8");
		try {
			const trunc = `Script failed\nWall time 1.2 seconds\nOutput:\n\nWarning: truncated output (original token count: 3200)\n[Full output: ${tmpFile} (read with offset/limit)]`;
			const res = compactCodemodeResult(trunc, DEFAULT_GUARD_CONFIG);
			assert.ok(res);
			assert.ok(res.text.includes("0/2 top-level keys dropped"));
			assert.ok(res.text.includes('"okCount":42'));
			assert.ok(res.text.includes("END_SENTINEL"));
			assert.ok(res.text.includes("<console_output>"));
			assert.ok(res.text.includes("step 2: warning rate limit approaching"));
			assert.ok(res.text.includes("Script error:"));
			assert.ok(res.text.includes("TypeError: cannot read properties of undefined"));
		} finally {
			fs.unlinkSync(tmpFile);
		}
	});

	it("water-fills multi-item ==> text N/M <== output and bounds single-line 40KB non-JSON blobs", () => {
		const tmpMulti = path.join(os.tmpdir(), `pi-guard-cm-mt-${process.pid}-${Date.now()}.txt`);
		const tmpBlob = path.join(os.tmpdir(), `pi-guard-cm-blob-${process.pid}-${Date.now()}.txt`);
		const multiPayload = [
			"==> text 1/3 <==",
			"SUMMARY: all 5 services healthy",
			"",
			"==> text 2/3 <==",
			"START_DOC\n" + "line of markdown documentation\n".repeat(400) + "END_DOC_MARKER",
			"",
			"==> text 3/3 <==",
			"NEXT_STEP: deploy staging",
		].join("\n");
		fs.writeFileSync(tmpMulti, multiPayload, "utf8");
		fs.writeFileSync(tmpBlob, "HEAD_BLOB_" + "x".repeat(40000) + "_TAIL_BLOB", "utf8");
		try {
			const resMulti = compactCodemodeResult(
				`Script completed\nOutput:\n\nWarning: truncated output (original token count: 3600)\n[Full output: ${tmpMulti} (read with offset/limit)]`,
				DEFAULT_GUARD_CONFIG,
			);
			assert.ok(resMulti);
			assert.ok(resMulti.text.includes("multi-text"));
			assert.ok(resMulti.text.includes("SUMMARY: all 5 services healthy"));
			assert.ok(resMulti.text.includes("NEXT_STEP: deploy staging"));
			assert.ok(resMulti.text.includes("START_DOC"));
			assert.ok(resMulti.text.includes("END_DOC_MARKER"));
			assert.equal(resMulti.keysIntact, 2);
			assert.equal(resMulti.keysTrimmed, 1);

			const resBlob = compactCodemodeResult(
				`Script completed\nOutput:\n\nWarning: truncated output (original token count: 10000)\n[Full output: ${tmpBlob} (read with offset/limit)]`,
				DEFAULT_GUARD_CONFIG,
			);
			assert.ok(resBlob);
			assert.ok(resBlob.compactedBytes < 6000, `expected bounded < 6KB, got ${resBlob.compactedBytes}`);
			assert.ok(resBlob.text.includes("HEAD_BLOB_"));
			assert.ok(resBlob.text.includes("_TAIL_BLOB"));
		} finally {
			fs.unlinkSync(tmpMulti);
			fs.unlinkSync(tmpBlob);
		}
	});

	it("preserves image blocks and their saved-path labels when rebuilding compacted content", () => {
		const originalContent = [
			{ type: "text", text: "Script completed\nWall time 2.1 seconds\nOutput:\n" },
			{ type: "text", text: "Warning: truncated output (original token count: 3000)\n..." },
			{ type: "text", text: "[Image saved to: /tmp/pi-img-1.png]" },
			{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
		];
		const rebuilt = rebuildCompactedContentBlocks(originalContent, "⚠️ CODEMODE COMPACTED\n{\"ok\":true}");
		assert.equal(rebuilt.length, 3);
		assert.equal(rebuilt[0].type, "text");
		assert.ok(String(rebuilt[1].text).includes("/tmp/pi-img-1.png"));
		assert.equal(rebuilt[2].type, "image");
		assert.equal(rebuilt[2].mimeType, "image/png");
	});

	it("enforces hard ceiling on 120KB deeply nested objects (32k->4.1k regression)", () => {
		const tmpFile = path.join(os.tmpdir(), `pi-guard-cm-deep-${process.pid}-${Date.now()}.txt`);
		const deepJobs: Record<string, unknown> = {};
		for (let i = 0; i < 30; i++) {
			const sub: Record<string, unknown> = {};
			for (let j = 0; j < 20; j++) {
				sub[`field_${j}`] = `value_${i}_${j}_${"z".repeat(180)}`;
			}
			deepJobs[`job_${i}`] = sub;
		}
		fs.writeFileSync(tmpFile, JSON.stringify({ jobsParsed: deepJobs, status: "ok" }), "utf8");
		try {
			const trunc = `Script completed\nOutput:\n\nWarning: truncated output (original token count: 32751)\n[Full output: ${tmpFile} (read with offset/limit)]`;
			const res = compactCodemodeResult(trunc, DEFAULT_GUARD_CONFIG);
			assert.ok(res);
			assert.ok(
				res.compactedTokens <= res.targetTokens + 50,
				`expected compactedTokens (${res.compactedTokens}) <= targetTokens (${res.targetTokens}) + 50`,
			);
			const jsonLine = res.text.trim().split("\n").at(-1) ?? "";
			const parsed = JSON.parse(jsonLine);
			assert.equal(parsed.status, "ok");
			assert.equal(parsed.jobsParsed.__compacted, "object");
		} finally {
			fs.unlinkSync(tmpFile);
		}
	});

	it("ignores non-overlapping sequential read(offset) paging while still catching true overlapping re-reads", () => {
		const ledger = new RunEvidenceLedger("inspect prepaid-video.ts");
		const code = 'const a = await tools.read({ path: "src/billing.ts", offset: 1, limit: 120 }); return { a };';
		ledger.recordToolCall("codemode", { code }, "/repo");
		ledger.recordTruncation({
			id: "cm_1",
			origTokens: 2400,
			severe: false,
			fullOutputPath: "/tmp/pi-cm-1.txt",
			heaviestKeys: ["a"],
			inputPaths: extractInputPathsFromCodemode(code),
			inputReadRanges: extractReadRangesFromCodemode(code),
		});

		// Non-overlapping next page (lines 121..240) -> NOT a compaction re-read!
		assert.equal(
			ledger.detectCompactionFollowUp("read", { path: "src/billing.ts", offset: 121, limit: 120 }, "/repo"),
			null,
		);
		// Overlapping range (lines 40..80) -> TRUE re-read!
		const overlap = ledger.detectCompactionFollowUp("read", { path: "src/billing.ts", offset: 40, limit: 40 }, "/repo");
		assert.ok(overlap);
		assert.equal(overlap.kind, "reread");
	});

	it("never spills nested tools.bash() calls inside codemode (preserves structuredContent) and classifies spill corruption", () => {
		assert.equal(isNestedToolCall({ parentToolCallId: "cm_call_1" }), true);
		assert.equal(isNestedToolCall({ toolCallId: "call_1" }), false);

		// Wire real piGuard extension handlers on a minimal mock ExtensionAPI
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
			// Nested bash inside codemode (carries parentToolCallId) -> MUST pass through untouched!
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

			// Top-level bash (no parentToolCallId) -> MUST spill >8KB as usual!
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

			// Error classifier catches both ⚠️ JSON corruption and dropped structuredContent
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
