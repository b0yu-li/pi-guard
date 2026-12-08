import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { extractUrlsFromText, type RunEvidenceSnapshot } from "./ledger.ts";

export interface ChallengeFinding {
	rule: string;
	severity: "error" | "warn";
	reason: string;
	fixInstruction: string;
}

export interface TierAOptions {
	cwd?: string;
	fileExists?: (p: string) => boolean;
	readFile?: (p: string) => string;
	getGitDiffForFile?: (filePath: string, cwd: string) => string;
}

const STRONG_PASS_CLAIM_RE =
	/\b(?:all\s+tests?\s+pass(?:ed|ing)?|100%\s+(?:pass|green)|all\s+green|verified\s+live|live\s+in\s+prod(?:uction)?|post-release\s+dogfood\s+passed)\b/i;

const DEPLOY_LIVE_CLAIM_RE =
	/\b(?:live\s+in\s+prod(?:uction)?|verified\s+live|deployed\s+and\s+verified|prod(?:uction)?\s+dogfood(?:ed)?)\b/i;

const IGNORED_URL_HOST_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|example\.com|github\.com\/)/i;

const THIRD_PARTY_ADMIN_UI_RE =
	/\b(?:AWS\s+Console|Google\s+Cloud\s+Console|Google\s+Search\s+Console|App\s+Store\s+Connect|Cloudflare\s+Dashboard|Stripe\s+Dashboard|GitHub\s+Settings|Admin\s+Dashboard|Admin\s+Console)\b/i;

const UI_PRESCRIPTIVE_ACTION_RE =
	/\b(?:click\s+(?:save|apply|confirm|enable)|paste\s+and\s+save|toggle\s+on|navigate\s+to\s+settings|go\s+to\s+settings|open\s+[^\n.]{0,24}\s+and\s+(?:click|paste|save|toggle))\b/i;

const SOFT_VERIFY_HEDGE_RE =
	/\b(?:unverified|please\s+confirm\s+in\s+your\s+(?:admin|dashboard|console)|verify\s+in\s+(?:the\s+)?(?:admin|dashboard|console|ui)|double-check\s+the\s+ui|subject\s+to\s+current\s+ui)\b/i;

function defaultGitDiff(filePath: string, cwd: string): string {
	try {
		const abs = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
		const dir = path.dirname(abs);
		const base = path.basename(abs);
		return execFileSync("git", ["-C", dir, "diff", "--", base], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
	} catch {
		return "";
	}
}

export function extractClaimedSavedPaths(reply: string): string[] {
	const paths = new Set<string>();
	const patterns = [
		/(?:saved|written|persisted)\s+(?:(?:[^\n`]{1,40}?)\s+)?to\s+`([^`\n]+\.[a-zA-Z0-9]{1,8})`/gi,
		/(?:saved|written|persisted)\s+(?:(?:[^\n[]]{1,40}?)\s+)?to\s+\[[^\]]+\]\(\.?\/?([^)\s]+\.[a-zA-Z0-9]{1,8})\)/gi,
	];
	for (const re of patterns) {
		for (const m of reply.matchAll(re)) {
			const candidate = m[1].trim();
			if (candidate && !candidate.includes("<") && !candidate.startsWith("http")) {
				paths.add(candidate);
			}
		}
	}
	return [...paths];
}

export function evaluateTierAChallenger(
	ledger: RunEvidenceSnapshot,
	finalReply: string,
	options: TierAOptions = {},
): ChallengeFinding[] {
	const cwd = options.cwd ?? process.cwd();
	const exists = options.fileExists ?? ((p: string) => fs.existsSync(p));
	const read = options.readFile ?? ((p: string) => fs.readFileSync(p, "utf8"));
	const gitDiff = options.getGitDiffForFile ?? defaultGitDiff;
	const findings: ChallengeFinding[] = [];

	// 1. Persisted-File Proof: reply claims saved/written/persisted to <path> -> file must exist on disk
	const claimedPaths = extractClaimedSavedPaths(finalReply);
	for (const p of claimedPaths) {
		const abs = path.isAbsolute(p) ? p : path.resolve(cwd, p);
		if (!exists(abs)) {
			findings.push({
				rule: "PERSISTED_FILE_MISSING",
				severity: "error",
				reason: `Reply claims file was saved/persisted to "${p}", but that file does not exist on disk.`,
				fixInstruction: `Write the content to "${p}" and verify it exists before claiming it is persisted.`,
			});
		}
	}

	// 2. Unresolved Test / Build / Deploy Error vs Victory Claim
	const criticalErrors = ledger.unresolvedErrors.filter(
		(e) => e.kind === "test" || e.kind === "build" || e.kind === "deploy",
	);
	if (criticalErrors.length > 0 && STRONG_PASS_CLAIM_RE.test(finalReply)) {
		const summary = criticalErrors.map((e) => `${e.kind}:${e.key}`).join(", ");
		findings.push({
			rule: "UNRESOLVED_TEST_OR_DEPLOY_ERROR",
			severity: "error",
			reason: `Reply claims verified/passing state while unresolved ${criticalErrors.length} error(s) remain: ${summary}.`,
			fixInstruction: "Re-run and fix the failing command(s) or explicitly report the failure/blocked state.",
		});
	}

	// 3. Code Modified After Last Passing Test / Build Claim
	const codeEdits = ledger.filesModified.filter((f) => f.kind === "code");
	if (codeEdits.length > 0 && STRONG_PASS_CLAIM_RE.test(finalReply)) {
		const lastCodeEditSeq = Math.max(...codeEdits.map((f) => f.seq));
		const passingVerifyAfterEdit = ledger.commandsRun.some(
			(c) =>
				c.exitCode === 0 &&
				c.seq > lastCodeEditSeq &&
				(c.kind === "test" || c.kind === "build" || c.kind === "http"),
		);
		if (!passingVerifyAfterEdit) {
			findings.push({
				rule: "CLAIM_AFTER_UNVERIFIED_EDIT",
				severity: "error",
				reason: `Modified ${codeEdits.length} code file(s) (${codeEdits.map((f) => f.path).slice(0, 3).join(", ")}) with 0 passing test/build/probe commands executed after the last edit, yet reply asserts tests pass / verified live.`,
				fixInstruction: "Run the relevant test/build/verification command now and report the actual post-edit output.",
			});
		}
	}

	// 4. Deploy Without Post-Deploy Live Probe
	const deploys = ledger.commandsRun.filter((c) => c.kind === "deploy");
	if (deploys.length > 0 && DEPLOY_LIVE_CLAIM_RE.test(finalReply)) {
		const lastDeploySeq = Math.max(...deploys.map((c) => c.seq));
		const probedAfterDeploy = ledger.commandsRun.some(
			(c) => c.exitCode === 0 && c.seq > lastDeploySeq && (c.kind === "http" || c.kind === "db"),
		);
		if (!probedAfterDeploy) {
			findings.push({
				rule: "DEPLOY_WITHOUT_LIVE_PROBE",
				severity: "error",
				reason: "Deploy was dispatched and reply claims live/prod verification, but 0 live HTTP or DB probes ran after the deploy.",
				fixInstruction: "Execute a live post-deploy HTTP/DB verification probe or explicitly mark prod verification pending.",
			});
		}
	}

	// 5. Draft URL Live-Probe Proof & Unverified 3rd-Party Admin UI Claim Check
	const drafts = ledger.filesModified.filter((f) => f.kind === "draft");
	if (drafts.length > 0) {
		const unprobedUrls: string[] = [];
		const unverifiedUiDrafts: Array<{ path: string; ui: string }> = [];
		for (const d of drafts) {
			const abs = path.isAbsolute(d.path) ? d.path : path.resolve(cwd, d.path);
			if (!exists(abs)) continue;
			try {
				const content = read(abs);
				for (const url of extractUrlsFromText(content)) {
					if (IGNORED_URL_HOST_RE.test(url)) continue;
					const status = ledger.urlsProbed[url];
					if (status !== 200) {
						unprobedUrls.push(url);
					}
				}
				if (!ledger.webVerified && !SOFT_VERIFY_HEDGE_RE.test(content)) {
					const uiMatch = content.match(THIRD_PARTY_ADMIN_UI_RE);
					if (uiMatch && UI_PRESCRIPTIVE_ACTION_RE.test(content)) {
						unverifiedUiDrafts.push({ path: d.path, ui: uiMatch[0] });
					}
				}
			} catch {
				// Ignore unreadable draft
			}
		}
		if (unprobedUrls.length > 0) {
			findings.push({
				rule: "DRAFT_URL_UNPROBED",
				severity: "error",
				reason: `Draft includes ${unprobedUrls.length} external URL(s) never verified with HTTP 200 in this run: ${unprobedUrls.slice(0, 3).join(", ")}.`,
				fixInstruction: "Probe each external URL (e.g. curl -sI) to verify HTTP 200 before presenting the draft.",
			});
		}
		if (unverifiedUiDrafts.length > 0) {
			const first = unverifiedUiDrafts[0];
			findings.push({
				rule: "UNVERIFIED_EXTERNAL_UI_CLAIM",
				severity: "error",
				reason: `Draft "${first.path}" prescribes concrete UI actions inside third-party admin "${first.ui}" with 0 web_search/fetch_content verification in this run.`,
				fixInstruction:
					"Verify the exact third-party UI workflow via web_search/fetch_content, or explicitly frame it as a soft check (e.g. 'please confirm in your dashboard').",
			});
		}
	}

	// 6. Unread Severe codemode Truncation
	const unreadSevere = ledger.truncations.filter((t) => t.severe && !t.readBack);
	if (unreadSevere.length > 0 && !/truncat|compacted|omitted|incomplete/i.test(finalReply)) {
		const first = unreadSevere[0];
		findings.push({
			rule: "UNREAD_SEVERE_TRUNCATION",
			severity: "warn",
			reason: `${unreadSevere.length} severe codemode truncation(s) (e.g. ${first.origTokens} tok; heaviest: ${first.heaviestKeys.join(", ") || "n/a"}) were never read back, and reply states conclusions without acknowledging partial data.`,
			fixInstruction: first.fullOutputPath
				? `Inspect "${first.fullOutputPath}" (or re-project smaller) or explicitly qualify any count/conclusion that may be affected.`
				: "Re-project the codemode output smaller or qualify conclusions.",
		});
	}

	// 7. Refactoring Invariant-Deletion Diff Check on constitution/skill docs
	const userAskedRemoval = /\b(?:remove|delete|drop|prune|strip|clean\s*up)\b|删|去掉|移除/i.test(ledger.userPrompt);
	if (!userAskedRemoval) {
		const guardedDocs = ledger.filesModified.filter((f) => /(?:^|\/)(?:AGENTS|WORKSPACE_AGENTS|SKILL)\.md$/i.test(f.path));
		const seen = new Set<string>();
		for (const doc of guardedDocs) {
			if (seen.has(doc.path)) continue;
			seen.add(doc.path);
			const diff = gitDiff(doc.path, cwd);
			if (!diff) continue;
			const removedHeadings = diff
				.split("\n")
				.filter((l) => /^-\s*#{1,3}\s+/.test(l) || /^-\s*.*(?:STRICT INVARIANT|Unconditional|Mandatory)/i.test(l))
				.map((l) => l.slice(1).trim());
			const addedText = diff
				.split("\n")
				.filter((l) => /^\+[^+]/.test(l))
				.join("\n");
			const trulyDropped = removedHeadings.filter((h) => {
				const keyPhrase = h.replace(/^#+\s*/, "").slice(0, 28);
				return keyPhrase.length >= 8 && !addedText.includes(keyPhrase);
			});
			if (trulyDropped.length > 0) {
				findings.push({
					rule: "REFACTOR_INVARIANT_DROPPED",
					severity: "error",
					reason: `Edit to "${doc.path}" removed ${trulyDropped.length} existing heading/invariant line(s) without an explicit removal request: ${trulyDropped.slice(0, 2).join(" | ")}.`,
					fixInstruction: "Restore accidentally dropped laws/sections or explicitly confirm with the user why they were removed.",
				});
			}
		}
	}

	return findings;
}

export function formatChallengePrompt(findings: ChallengeFinding[]): string {
	const lines = [
		"[pi-guard Automated In-Loop Challenge — verify before settling]",
		"Before replying to the user, address the following concrete evidence gap(s) detected in this run:",
		"",
	];
	for (let i = 0; i < findings.length; i++) {
		const f = findings[i];
		lines.push(`${i + 1}. [${f.rule}] ${f.reason}`);
		lines.push(`   Action: ${f.fixInstruction}`);
	}
	lines.push("");
	lines.push("Run the missing verification or explicitly own the gap/trade-off in your reply. Do not claim verification you did not execute.");
	return lines.join("\n");
}
