import type { GuardConfig } from "./config.ts";

export interface ToolCallGuardDecision {
	action: "allow" | "block" | "patch" | "confirm";
	rule?: string;
	title?: string;
	message?: string;
	reason?: string;
	detail?: string;
}

/**
 * Strip heredoc bodies (`<<'EOF' ... EOF`, `<<EOF ... EOF`) so prose inside PR bodies
 * or commit messages cannot trigger shell command guards, then join backslash line
 * continuations and split into individual command segments.
 */
export function extractShellCommandSegments(cmd: string): string[] {
	const lines = cmd.split(/\r?\n/);
	const keptLines: string[] = [];
	let activeHeredocDelim: string | null = null;

	for (const line of lines) {
		if (activeHeredocDelim !== null) {
			if (line.trim() === activeHeredocDelim) {
				activeHeredocDelim = null;
			}
			continue;
		}
		// Detect heredoc opener (e.g. `cat <<'EOF'`, `<<-EOF`, `<<"END"`)
		const hdMatch = line.match(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/);
		if (hdMatch) {
			activeHeredocDelim = hdMatch[2];
			keptLines.push(line.slice(0, hdMatch.index ?? line.length));
			continue;
		}
		keptLines.push(line);
	}

	// Join backslash line continuations before splitting on command separators
	const joined = keptLines.join("\n").replace(/\\\n/g, " ");
	return joined
		.split(/\n|&&|\|\||;|\|/)
		.map((seg) => seg.trim())
		.filter(Boolean);
}

function isPrMergeSegment(seg: string): boolean {
	// Matches `gh pr merge ...` as well as `gh -R owner/repo pr merge ...` or `gh --repo=... pr merge ...`
	return /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?gh\b(?:\s+(?:-[A-Za-z]\s+\S+|--[a-z-]+(?:=\S+|\s+\S+)))*\s+pr\s+merge\b/.test(
		seg,
	);
}

function isMainPushSegment(seg: string): boolean {
	// Must be an actual `git ... push ...` command in this exact segment
	const m = seg.match(
		/^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?git\b(?:\s+(?:-[A-Za-z]\s+\S+|--[a-z-]+(?:=\S+|\s+\S+)))*\s+push\b(.*)$/,
	);
	if (!m) return false;
	const pushArgs = m[1] ?? "";
	// Honor --dry-run / -n strictly on THIS git push segment
	if (/(?:^|\s)(?:--dry-run|-n)(?:\s|$)/.test(pushArgs)) return false;
	// Match explicit target ref `main` or `master` (e.g. `origin main`, `HEAD:main`, `refs/heads/main`)
	return /(?:^|\s|:|refs\/heads\/)(?:main|master)(?:\s|$)/.test(pushArgs);
}

export function evaluateToolCallGuard(
	toolName: string,
	input: Record<string, unknown>,
	config: GuardConfig,
): ToolCallGuardDecision {
	if (!config.enabled) return { action: "allow" };

	if (toolName === "bash" && typeof input.command === "string") {
		const cmd = input.command;

		// 2. Cap blocking gh pr checks --watch / gh run watch timeouts to prevent 300s-900s stalls
		if (/\bgh\s+(?:pr\s+checks\b[^\n]*--watch|run\s+watch)\b/.test(cmd)) {
			const currentTimeout = typeof input.timeout === "number" ? input.timeout : null;
			if (currentTimeout === null || currentTimeout > config.watchTimeoutCapSeconds) {
				input.timeout = config.watchTimeoutCapSeconds;
				return {
					action: "patch",
					rule: "watch_timeout_cap",
					detail: `Capped blocking gh watch timeout (${currentTimeout ?? "none"}s -> ${config.watchTimeoutCapSeconds}s)`,
				};
			}
		}

		// 3. Inject --max-columns on simple rg invocations targeting minified dist/ or node_modules/
		if (
			config.enableRgColumnGuard &&
			/(?:^|\s)rg\s+/.test(cmd) &&
			/(?:node_modules|\/dist\/|dist\/|chunks\/)/.test(cmd) &&
			!/--max-columns\b/.test(cmd) &&
			!/--files-with-matches|-l\b/.test(cmd)
		) {
			input.command = cmd.replace(/(^|\s)rg(\s+)/, "$1rg --max-columns 200 --max-columns-preview$2");
			return {
				action: "patch",
				rule: "rg_minified_column_guard",
				detail: "Injected --max-columns 200 --max-columns-preview on rg over dist/node_modules",
			};
		}

		// 4. Require explicit interactive human confirmation before merging PRs or pushing directly to main/master
		// Evaluated strictly per command segment (heredocs stripped) to avoid cross-line false positives.
		if (config.requireConfirmOnMainMerge) {
			const segments = extractShellCommandSegments(cmd);
			const matchedPrMerge = segments.find(isPrMergeSegment);
			const matchedMainPush = segments.find(isMainPushSegment);
			if (matchedPrMerge || matchedMainPush) {
				const snippet = (matchedPrMerge ?? matchedMainPush ?? cmd).trim().replace(/\s+/g, " ").slice(0, 260);
				return {
					action: "confirm",
					rule: "main_merge_confirm_gate",
					title: matchedPrMerge ? "Approve PR Merge to main?" : "Approve Direct Push to main?",
					message: `Command:\n${snippet}\n\nConfirm visual/dogfood verification is complete and you want to update main.`,
					reason:
						"Blocked by pi-guard: merging PRs or pushing directly to main/master requires explicit human confirmation (confirm visually before updating main).",
				};
			}
		}
	}

	return { action: "allow" };
}
