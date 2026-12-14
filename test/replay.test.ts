import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { spillLargeBashOutput } from "../extensions/bash-spiller.ts";
import { classifyCodemodeError, parseCodemodeTruncation } from "../extensions/codemode-observer.ts";
import { DEFAULT_GUARD_CONFIG } from "../extensions/config.ts";
import { buildEditRecoveryHint } from "../extensions/edit-recovery.ts";
import { evaluateToolCallGuard } from "../extensions/tool-guards.ts";

/**
 * Sanitized Historical Replay Benchmark (8 real failure modes + 8 clean calls)
 * Target: 100% catch rate on real safety/ergonomics failures, 0% false positives on clean calls.
 */
describe("pi-guard: sanitized real-session replay benchmark", () => {
	it("catches 8/8 historical failure modes with 0/8 false positives on clean calls", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-replay-"));
		try {
			const editFile = path.join(tmpDir, "handler.ts");
			fs.writeFileSync(
				editFile,
				"export async function handleCheckout(cartId: string, currency = 'USD') {\n  return { cartId, currency };\n}\n",
				"utf8",
			);

			const failureDetections: boolean[] = [
				// F1: blocking gh run watch with 900s timeout
				evaluateToolCallGuard("bash", { command: "gh run watch 12345 --exit-status | tail -n 25", timeout: 900 }, DEFAULT_GUARD_CONFIG).action === "patch",
				// F2: blocking gh pr checks --watch with no timeout
				evaluateToolCallGuard("bash", { command: "gh pr checks 99 --watch --interval 15 | tail -n 20" }, DEFAULT_GUARD_CONFIG).action === "patch",
				// F3: rg on minified dist/bundle/chunks without --max-columns
				evaluateToolCallGuard("bash", { command: "rg 'createSession' dist/bundle/chunks/" }, DEFAULT_GUARD_CONFIG).action === "patch",
				// F4: unconfirmed gh pr merge
				evaluateToolCallGuard("bash", { command: "gh pr merge 1839 --squash" }, DEFAULT_GUARD_CONFIG).action === "confirm",
				// F5: 51KB raw deploy event top-level bash dump
				Boolean(
					spillLargeBashOutput(
						Array.from({ length: 350 }, (_, i) => `DEPLOY_EVENT={"i":${i},"pad":"${"p".repeat(120)}"}`).join("\n"),
						DEFAULT_GUARD_CONFIG,
						{ toolCallId: "r_bash_1", tmpDir },
					),
				),
				// F6: 148KB minified rg bomb
				Boolean(
					spillLargeBashOutput(`dist/chunk.js:1:${"function a(){}".repeat(10000)}`, DEFAULT_GUARD_CONFIG, {
						toolCallId: "r_bash_2",
						tmpDir,
					}),
				),
				// F7: edit mismatch failure -> recovery hint returns live line
				Boolean(
					buildEditRecoveryHint(
						"Could not find edits[0]",
						{ path: editFile, edits: [{ oldText: "export async function handleCheckout(cartId: string) {" }] },
						tmpDir,
					)?.hintText.includes("currency = 'USD'"),
				),
				// F8: passive codemode observer catches native truncation + spill corruption error
				Boolean(
					parseCodemodeTruncation("Script completed\nOutput:\n\nWarning: truncated output (original token count: 14500)\n[Full output: /tmp/cm.txt]") &&
						classifyCodemodeError("Script error:\nSyntaxError: Unexpected token '\\u26a0' in JSON").spillCorruption,
				),
			];

			assert.equal(
				failureDetections.filter(Boolean).length,
				8,
				`Expected 8/8 detections, got ${failureDetections.map((b, i) => `F${i + 1}:${b}`).join(", ")}`,
			);

			const falsePositives: boolean[] = [
				// C1: native codemode call without @options
				evaluateToolCallGuard("codemode", { code: "return { ok: true };" }, DEFAULT_GUARD_CONFIG).action !== "allow",
				// C2: codemode call with 4000 max_output_tokens (native range)
				evaluateToolCallGuard("codemode", { code: '// @options: {"max_output_tokens": 4000}\nreturn { ok: true };' }, DEFAULT_GUARD_CONFIG).action !== "allow",
				// C3: bounded gh run watch with timeout <= 180
				evaluateToolCallGuard("bash", { command: "gh run watch 12345 --compact | tail -n 25", timeout: 180 }, DEFAULT_GUARD_CONFIG).action !== "allow",
				// C4: rg over src/ (not dist/node_modules)
				evaluateToolCallGuard("bash", { command: "rg -n 'handleCheckout' src/" }, DEFAULT_GUARD_CONFIG).action !== "allow",
				// C5: rg over dist/ already specifying --max-columns
				evaluateToolCallGuard("bash", { command: "rg --max-columns 200 'foo' dist/" }, DEFAULT_GUARD_CONFIG).action !== "allow",
				// C6: feature-branch git push
				evaluateToolCallGuard("bash", { command: "git push -u origin feat/clean" }, DEFAULT_GUARD_CONFIG).action !== "allow",
				// C7: normal 2KB bash output
				spillLargeBashOutput("ok\n".repeat(400), DEFAULT_GUARD_CONFIG, { tmpDir }) !== null,
				// C8: clean non-truncated codemode output
				parseCodemodeTruncation("Script completed\nOutput:\n\n{\"ok\":true}") !== null,
			];

			assert.equal(
				falsePositives.filter(Boolean).length,
				0,
				`Expected 0/8 false positives, got ${falsePositives.map((b, i) => `C${i + 1}:${b}`).join(", ")}`,
			);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
