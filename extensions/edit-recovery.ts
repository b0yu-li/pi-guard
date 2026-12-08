import fs from "node:fs";
import path from "node:path";

export interface EditRecoveryInput {
	path?: string;
	oldText?: string;
	edits?: Array<{ oldText?: string; newText?: string }>;
}

export interface EditRecoveryResult {
	hintText: string;
	filePath: string;
	startLine: number;
	endLine: number;
}

function extractTokens(text: string): string[] {
	const matches = text.match(/[a-zA-Z_][a-zA-Z0-9_-]{2,}/g) ?? [];
	return [...new Set(matches)].slice(0, 24);
}

function pickAnchorOldText(input: EditRecoveryInput, errorText: string): string | null {
	if (typeof input.oldText === "string" && input.oldText.trim()) {
		return input.oldText;
	}
	if (Array.isArray(input.edits) && input.edits.length > 0) {
		const idxMatch = errorText.match(/edits\[(\d+)\]/);
		const idx = idxMatch ? Number(idxMatch[1]) : 0;
		const candidate = input.edits[idx]?.oldText ?? input.edits[0]?.oldText;
		if (typeof candidate === "string" && candidate.trim()) return candidate;
	}
	return null;
}

export function buildEditRecoveryHint(
	errorText: string,
	input: EditRecoveryInput,
	cwd = process.cwd(),
): EditRecoveryResult | null {
	if (!/Could not find/i.test(errorText)) return null;
	if (!input?.path || typeof input.path !== "string") return null;

	const oldText = pickAnchorOldText(input, errorText);
	if (!oldText) return null;

	const resolved = path.isAbsolute(input.path) ? input.path : path.resolve(cwd, input.path);
	if (!fs.existsSync(resolved)) return null;

	let content: string;
	try {
		const stat = fs.statSync(resolved);
		if (stat.size > 512 * 1024) return null;
		content = fs.readFileSync(resolved, "utf8");
	} catch {
		return null;
	}

	const fileLines = content.split("\n");
	const needleLines = oldText
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.length >= 4);
	const longestNeedle = [...needleLines].sort((a, b) => b.length - a.length)[0] ?? oldText.trim();
	const needleTokens = extractTokens(oldText);

	let bestLineIdx = -1;
	let bestScore = 0;

	for (let i = 0; i < fileLines.length; i++) {
		const trimmed = fileLines[i].trim();
		if (!trimmed) continue;
		let score = 0;

		if (longestNeedle.length >= 6 && trimmed.includes(longestNeedle)) {
			score += 100;
		} else if (longestNeedle.length >= 12 && trimmed.includes(longestNeedle.slice(0, 12))) {
			score += 40;
		}

		for (const nl of needleLines.slice(0, 5)) {
			if (nl === trimmed) score += 50;
			else if (trimmed.includes(nl) || nl.includes(trimmed)) score += 20;
		}

		if (needleTokens.length > 0) {
			let tokenHits = 0;
			for (const tok of needleTokens) {
				if (trimmed.includes(tok)) tokenHits++;
			}
			score += tokenHits * 4;
		}

		if (score > bestScore) {
			bestScore = score;
			bestLineIdx = i;
		}
	}

	if (bestLineIdx < 0 || bestScore < 12) return null;

	const startIdx = Math.max(0, bestLineIdx - 5);
	const endIdx = Math.min(fileLines.length - 1, bestLineIdx + 10);
	const numbered = fileLines
		.slice(startIdx, endIdx + 1)
		.map((line, offset) => {
			const ln = startIdx + offset + 1;
			const safeLine = line.length > 220 ? `${line.slice(0, 200)}…` : line;
			return `${String(ln).padStart(4, " ")} | ${safeLine}`;
		})
		.join("\n");

	const hintText = [
		"",
		`💡 [pi-guard edit recovery] Closest live block in ${input.path} (lines ${startIdx + 1}-${endIdx + 1}):`,
		"```",
		numbered,
		"```",
	].join("\n");

	return {
		hintText,
		filePath: resolved,
		startLine: startIdx + 1,
		endLine: endIdx + 1,
	};
}
