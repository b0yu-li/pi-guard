import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { spillLargeBashOutput } from "../extensions/bash-spiller.ts";
import { compactCodemodeResult } from "../extensions/codemode-compactor.ts";
import { DEFAULT_GUARD_CONFIG } from "../extensions/config.ts";
import { buildEditRecoveryHint } from "../extensions/edit-recovery.ts";
import { evaluateToolCallGuard } from "../extensions/tool-guards.ts";

/**
 * Sanitized Historical Replay Benchmark (10 failure cases + 10 clean cases)
 * Target: 10/10 catch rate on real historical failure modes, 0/10 false positives on clean calls.
 */
describe("pi-guard: 20-case sanitized real-session replay benchmark", () => {
	it("catches 10/10 historical failure modes with 0/10 false positives on clean calls", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-replay-"));
		try {
			const cmJsonPath = path.join(tmpDir, "cm-json.txt");
			fs.writeFileSync(
				cmJsonPath,
				JSON.stringify({
					commits: Array.from({ length: 30 }, (_, i) => `commit-${i} ${"x".repeat(120)}`),
					doctor: "ok",
					files: Array.from({ length: 40 }, (_, i) => `src/file-${i}.ts`),
				}),
				"utf8",
			);

			const cmSeverePath = path.join(tmpDir, "cm-severe.txt");
			fs.writeFileSync(cmSeverePath, JSON.stringify({ dump: "d".repeat(26000) }), "utf8");

			const editFile = path.join(tmpDir, "handler.ts");
			fs.writeFileSync(
				editFile,
				"export async function handleCheckout(cartId: string, currency = 'USD') {\n  return { cartId, currency };\n}\n",
				"utf8",
			);

			// 10 Failure Cases (must ALL trigger intervention)
			const failureDetections: boolean[] = [
				// F1: codemode cap inflation > 2000
				evaluateToolCallGuard("codemode", { code: '// @options: {"max_output_tokens": 4500}\nreturn 1;' }, DEFAULT_GUARD_CONFIG).action === "block",
				// F2: codemode cap inflation = 2500
				evaluateToolCallGuard("codemode", { code: '// @options: {"max_output_tokens": 2500}\nreturn 1;' }, DEFAULT_GUARD_CONFIG).action === "block",
				// F3: blocking gh run watch with 900s timeout
				evaluateToolCallGuard("bash", { command: "gh run watch 12345 --exit-status | tail -n 25", timeout: 900 }, DEFAULT_GUARD_CONFIG).action === "patch",
				// F4: blocking gh pr checks --watch with no timeout
				evaluateToolCallGuard("bash", { command: "gh pr checks 99 --watch --interval 15 | tail -n 20" }, DEFAULT_GUARD_CONFIG).action === "patch",
				// F5: rg on minified dist/bundle/chunks without --max-columns
				evaluateToolCallGuard("bash", { command: "rg 'createSession' dist/bundle/chunks/" }, DEFAULT_GUARD_CONFIG).action === "patch",
				// F6: codemode truncated JSON (3,352 tok) -> valid compacted JSON preserving all keys
				Boolean(
					compactCodemodeResult(
						`Script completed\nOutput:\n\nWarning: truncated output (original token count: 3352)\n[Full output: ${cmJsonPath} (read with offset/limit)]`,
						DEFAULT_GUARD_CONFIG,
						{ code: '// @options: {"max_output_tokens": 1800}\nreturn x;' },
					)?.compacted,
				),
				// F7: codemode severe >2x overshoot (6,000 tok vs 1,500 cap) -> flagged severe
				Boolean(
					compactCodemodeResult(
						`Script completed\nOutput:\n\nWarning: truncated output (original token count: 6000)\n[Full output: ${cmSeverePath} (read with offset/limit)]`,
						DEFAULT_GUARD_CONFIG,
						{ code: '// @options: {"max_output_tokens": 1500}\nreturn x;' },
					)?.severe,
				),
				// F8: 51KB raw deploy event bash dump
				Boolean(
					spillLargeBashOutput(
						Array.from({ length: 350 }, (_, i) => `DEPLOY_EVENT={"i":${i},"pad":"${"p".repeat(130)}"}`).join("\n"),
						DEFAULT_GUARD_CONFIG,
						{ toolCallId: "f8", tmpDir },
					)?.spilled,
				),
				// F9: 51KB single-line minified JS bash dump
				Boolean(
					spillLargeBashOutput(`bundle.js:1:${"var a=1;".repeat(6500)}`, DEFAULT_GUARD_CONFIG, {
						toolCallId: "f9",
						tmpDir,
					})?.spilled,
				),
				// F10: edit Could not find oldText -> self-healing snippet returned
				Boolean(
					buildEditRecoveryHint(
						"Could not find edits[0] in handler.ts",
						{ path: editFile, edits: [{ oldText: "export async function handleCheckout(cartId: string) {" }] },
						tmpDir,
					)?.hintText.includes("currency = 'USD'"),
				),
			];

			const failureCaught = failureDetections.filter(Boolean).length;
			assert.equal(failureCaught, 10, `Expected 10/10 historical failure catches, got ${failureCaught}/10`);

			// 10 Clean Cases (must ALL produce 0 false positives)
			const cleanFalsePositives: boolean[] = [
				// C1: codemode within 1500 cap
				evaluateToolCallGuard("codemode", { code: '// @options: {"max_output_tokens": 1500}\nreturn 1;' }, DEFAULT_GUARD_CONFIG).action !== "allow",
				// C2: codemode at exact 2000 ceiling
				evaluateToolCallGuard("codemode", { code: '// @options: {"max_output_tokens": 2000}\nreturn 1;' }, DEFAULT_GUARD_CONFIG).action !== "allow",
				// C3: gh pr checks snapshot (not --watch)
				evaluateToolCallGuard("bash", { command: "gh pr checks 99 | tail -n 20", timeout: 30 }, DEFAULT_GUARD_CONFIG).action !== "allow",
				// C4: gh run watch already capped at 120s
				evaluateToolCallGuard("bash", { command: "gh run watch 12345 --compact | tail -n 25", timeout: 120 }, DEFAULT_GUARD_CONFIG).action !== "allow",
				// C5: rg in src/ (not dist/node_modules)
				evaluateToolCallGuard("bash", { command: "rg 'handleCheckout' src/" }, DEFAULT_GUARD_CONFIG).action !== "allow",
				// C6: rg in dist/ already passing --max-columns
				evaluateToolCallGuard("bash", { command: "rg --max-columns 200 'foo' dist/" }, DEFAULT_GUARD_CONFIG).action !== "allow",
				// C7: rg in dist/ passing -l (files only)
				evaluateToolCallGuard("bash", { command: "rg -l 'foo' dist/" }, DEFAULT_GUARD_CONFIG).action !== "allow",
				// C8: non-truncated codemode output
				compactCodemodeResult('Script completed\nOutput:\n\n{"ok":true}', DEFAULT_GUARD_CONFIG) !== null,
				// C9: normal 2KB bash output
				spillLargeBashOutput("PASS test/a.test.ts\n".repeat(80), DEFAULT_GUARD_CONFIG, { tmpDir }) !== null,
				// C10: edit error unrelated to Could not find (e.g. overlapping edits)
				buildEditRecoveryHint("Overlapping edits detected", { path: editFile, edits: [{ oldText: "handleCheckout" }] }, tmpDir) !== null,
			];

			const fpCount = cleanFalsePositives.filter(Boolean).length;
			assert.equal(fpCount, 0, `Expected 0/10 false positives on clean calls, got ${fpCount}/10`);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
