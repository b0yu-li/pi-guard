import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { evaluateTierAChallenger, formatChallengePrompt } from "../extensions/challenger.ts";
import { RunEvidenceLedger } from "../extensions/ledger.ts";
import { loadWorkspacePlugin } from "../extensions/plugin-loader.ts";

describe("pi-guard: Live Evidence Ledger & Tier A deterministic challenger", () => {
	it("catches PERSISTED_FILE_MISSING when reply claims saved to a nonexistent path", () => {
		const ledger = new RunEvidenceLedger();
		ledger.reset("Draft a reply and save it");
		const findings = evaluateTierAChallenger(
			ledger.snapshot(),
			"I have persisted the updated draft to `drafts/missing-file.txt`.",
			{ cwd: os.tmpdir(), fileExists: () => false },
		);
		assert.equal(findings.length, 1);
		assert.equal(findings[0].rule, "PERSISTED_FILE_MISSING");
	});

	it("catches CLAIM_AFTER_UNVERIFIED_EDIT and clears it once tests pass after the edit", () => {
		const ledger = new RunEvidenceLedger();
		ledger.reset("Fix billing parser");
		ledger.recordToolResult("edit", { path: "src/billing.ts" }, "Edited", false, "/repo");

		const beforeTest = evaluateTierAChallenger(
			ledger.snapshot(),
			"Fixed the bug and all tests pass!",
			{ cwd: "/repo" },
		);
		assert.ok(beforeTest.some((f) => f.rule === "CLAIM_AFTER_UNVERIFIED_EDIT"));

		// Now run passing tests AFTER the edit -> claim becomes valid
		ledger.recordToolResult("bash", { command: "npm test" }, "12 pass", false, "/repo");
		const afterTest = evaluateTierAChallenger(
			ledger.snapshot(),
			"Fixed the bug and all tests pass!",
			{ cwd: "/repo" },
		);
		assert.equal(afterTest.length, 0);
	});

	it("catches UNRESOLVED_TEST_OR_DEPLOY_ERROR when tests failed and reply claims 100% pass", () => {
		const ledger = new RunEvidenceLedger();
		ledger.reset("Run tests");
		ledger.recordToolResult("bash", { command: "pnpm test" }, "Command exited with code 1\nFAIL", true, "/repo");

		const findings = evaluateTierAChallenger(ledger.snapshot(), "Everything is 100% pass and all green!", {
			cwd: "/repo",
		});
		assert.ok(findings.some((f) => f.rule === "UNRESOLVED_TEST_OR_DEPLOY_ERROR"));
	});

	it("catches DEPLOY_WITHOUT_LIVE_PROBE and clears it once a post-deploy HTTP 200 probe runs", () => {
		const ledger = new RunEvidenceLedger();
		ledger.reset("Deploy to prod");
		ledger.recordToolResult("bash", { command: "gh workflow run deploy.yml -f env=prod" }, "Dispatched", false, "/repo");

		const noProbe = evaluateTierAChallenger(ledger.snapshot(), "Shipped and verified live in production!", {
			cwd: "/repo",
		});
		assert.ok(noProbe.some((f) => f.rule === "DEPLOY_WITHOUT_LIVE_PROBE"));

		ledger.recordToolResult(
			"bash",
			{ command: "curl -sI https://app.example.org/health" },
			"HTTP/2 200\ncontent-type: application/json",
			false,
			"/repo",
		);
		const withProbe = evaluateTierAChallenger(ledger.snapshot(), "Shipped and verified live in production!", {
			cwd: "/repo",
		});
		assert.equal(withProbe.length, 0);
	});

	it("catches DRAFT_URL_UNPROBED when a draft contains an unverified external URL", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-draft-"));
		const draftPath = path.join(tmpDir, "drafts", "reply.txt");
		fs.mkdirSync(path.dirname(draftPath), { recursive: true });
		fs.writeFileSync(draftPath, "Check your video here: https://media.example.org/watch/12345", "utf8");

		try {
			const ledger = new RunEvidenceLedger();
			ledger.reset("Write reply with preview URL");
			ledger.recordToolResult("write", { path: draftPath }, "Wrote", false, tmpDir);

			const unprobed = evaluateTierAChallenger(ledger.snapshot(), "Draft ready.", { cwd: tmpDir });
			assert.ok(unprobed.some((f) => f.rule === "DRAFT_URL_UNPROBED"));

			// Probe URL with HTTP 200 -> clears finding
			ledger.recordToolResult(
				"bash",
				{ command: "curl -sI https://media.example.org/watch/12345" },
				"HTTP/2 200\n",
				false,
				tmpDir,
			);
			const probed = evaluateTierAChallenger(ledger.snapshot(), "Draft ready.", { cwd: tmpDir });
			assert.equal(probed.length, 0);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("catches REFACTOR_INVARIANT_DROPPED when refactoring AGENTS.md silently deletes a law/heading", () => {
		const ledger = new RunEvidenceLedger();
		ledger.reset("Refactor AGENTS.md into two clean layers");
		ledger.recordToolResult("edit", { path: "AGENTS.md" }, "Edited", false, "/repo");

		const mockDiff = [
			"--- a/AGENTS.md",
			"+++ b/AGENTS.md",
			"-## 6. Unconditional Table of Contents Mandate",
			"-STRICT INVARIANT: Every markdown file must include a Table of Contents.",
			"+## 6. Structure",
		].join("\n");

		const findings = evaluateTierAChallenger(ledger.snapshot(), "Refactored cleanly.", {
			cwd: "/repo",
			getGitDiffForFile: () => mockDiff,
		});
		assert.ok(findings.some((f) => f.rule === "REFACTOR_INVARIANT_DROPPED"));
		assert.ok(formatChallengePrompt(findings).includes("REFACTOR_INVARIANT_DROPPED"));

		// If the user explicitly asked to remove/drop it -> 0 false positives
		ledger.setUserPrompt("Please remove the Table of Contents section from AGENTS.md");
		const allowed = evaluateTierAChallenger(ledger.snapshot(), "Removed as requested.", {
			cwd: "/repo",
			getGitDiffForFile: () => mockDiff,
		});
		assert.equal(allowed.length, 0);
	});

	it("tracks unread severe truncations and clears once the saved temp file is read back", () => {
		const ledger = new RunEvidenceLedger();
		ledger.reset("Count all errors");
		ledger.recordTruncation({
			id: "cm1",
			origTokens: 5400,
			severe: true,
			fullOutputPath: "/tmp/pi-codemode-xyz.txt",
			heaviestKeys: ["rows"],
		});

		const unread = evaluateTierAChallenger(ledger.snapshot(), "There are exactly 3 errors total.", { cwd: "/repo" });
		assert.ok(unread.some((f) => f.rule === "UNREAD_SEVERE_TRUNCATION"));

		// Reading the temp path marks readBack = true
		ledger.recordToolCall("read", { path: "/tmp/pi-codemode-xyz.txt" }, "/repo");
		const readBack = evaluateTierAChallenger(ledger.snapshot(), "There are exactly 3 errors total.", { cwd: "/repo" });
		assert.equal(readBack.length, 0);
	});

	it("catches UNVERIFIED_EXTERNAL_UI_CLAIM on drafts prescribing 3rd-party UI actions without web verification", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-ui-"));
		const draftPath = path.join(tmpDir, "drafts", "ui-reply.txt");
		fs.mkdirSync(path.dirname(draftPath), { recursive: true });
		fs.writeFileSync(draftPath, "Open the Cloudflare Dashboard and click Save to enable the rule.", "utf8");

		try {
			const ledger = new RunEvidenceLedger();
			ledger.reset("Draft configuration instructions");
			ledger.recordToolResult("write", { path: draftPath }, "Wrote", false, tmpDir);

			// Without web_search / fetch_content -> caught!
			const unverified = evaluateTierAChallenger(ledger.snapshot(), "Draft ready.", { cwd: tmpDir });
			assert.ok(unverified.some((f) => f.rule === "UNVERIFIED_EXTERNAL_UI_CLAIM"));

			// Soft verification framing clears the finding (no over-promising)
			fs.writeFileSync(
				draftPath,
				"Open the Cloudflare Dashboard and click Save — please confirm in your dashboard as labels vary.",
				"utf8",
			);
			const hedged = evaluateTierAChallenger(ledger.snapshot(), "Draft ready.", { cwd: tmpDir });
			assert.equal(hedged.length, 0);

			// Or running web_search clears even direct instructions
			fs.writeFileSync(draftPath, "Open Google Search Console and click save.", "utf8");
			ledger.recordToolCall("web_search", { query: "Google Search Console save settings" }, tmpDir);
			const verified = evaluateTierAChallenger(ledger.snapshot(), "Draft ready.", { cwd: tmpDir });
			assert.equal(verified.length, 0);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("dynamically loads optional workspace plugin from <cwd>/.pi/guard.rules.mjs", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-plugin-"));
		const pluginFile = path.join(tmpDir, ".pi", "guard.rules.mjs");
		fs.mkdirSync(path.dirname(pluginFile), { recursive: true });
		fs.writeFileSync(
			pluginFile,
			`export default { name: "mock-ws", onToolCall: () => ({ action: "block", rule: "ws_test", reason: "nope" }) };`,
			"utf8",
		);
		try {
			const plugin = await loadWorkspacePlugin(tmpDir);
			assert.ok(plugin);
			assert.equal(plugin.name, "mock-ws");
			assert.equal(plugin.onToolCall?.({ toolName: "bash", input: {}, cwd: tmpDir })?.action, "block");
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
