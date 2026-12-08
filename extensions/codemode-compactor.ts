import fs from "node:fs";
import type { GuardConfig } from "./config.ts";

export interface TruncationHeaderInfo {
	originalTokens: number;
	fullOutputPath: string | null;
	prefixHeader: string;
}

export interface KeyWeight {
	key: string;
	bytes: number;
}

export interface CompactionResult {
	compacted: boolean;
	text: string;
	isError?: boolean;
	originalTokens: number;
	originalBytes: number;
	compactedBytes: number;
	savedBytes: number;
	severe: boolean;
	heaviestKeys: KeyWeight[];
	fullOutputPath: string | null;
}

export function parseCodemodeTruncation(text: string): TruncationHeaderInfo | null {
	const tokMatch = text.match(/Warning:\s*truncated output\s*\(original token count:\s*(\d+)\)/i);
	if (!tokMatch) return null;
	const originalTokens = Number(tokMatch[1]);
	const pathMatch = text.match(/\[Full output:\s+([^\s\]]+)/);
	const fullOutputPath = pathMatch ? pathMatch[1] : null;
	const outIdx = text.indexOf("Output:");
	const prefixHeader = outIdx >= 0 ? text.slice(0, outIdx + "Output:".length).trim() : "Script completed";
	return { originalTokens, fullOutputPath, prefixHeader };
}

export function parseCodemodeCapFromCode(code: string | undefined): number | null {
	if (!code) return null;
	const firstLine = code.split("\n", 1)[0] ?? "";
	const optM = firstLine.match(/\/\/\s*@options:\s*(\{.*\})/);
	if (!optM) return null;
	try {
		const parsed = JSON.parse(optM[1]);
		if (typeof parsed.max_output_tokens === "number" && Number.isFinite(parsed.max_output_tokens)) {
			return parsed.max_output_tokens;
		}
	} catch {
		const fallback = optM[1].match(/max_output_tokens["']?\s*:\s*(\d+)/);
		if (fallback) return Number(fallback[1]);
	}
	return null;
}

function stripScriptWrapper(raw: string): string {
	const m = raw.match(/^Script completed[\s\S]*?Output:\s*\n+/);
	return m ? raw.slice(m[0].length).trim() : raw.trim();
}

export function measureTopLevelWeights(parsed: unknown): KeyWeight[] {
	const weights: KeyWeight[] = [];
	if (Array.isArray(parsed)) {
		for (let i = 0; i < parsed.length; i++) {
			weights.push({ key: `[${i}]`, bytes: Buffer.byteLength(JSON.stringify(parsed[i]), "utf8") });
		}
	} else if (parsed && typeof parsed === "object") {
		for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
			weights.push({ key: k, bytes: Buffer.byteLength(JSON.stringify(v), "utf8") });
		}
	}
	return weights.sort((a, b) => b.bytes - a.bytes);
}

function formatKb(bytes: number): string {
	return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${bytes}B`;
}

function compactValue(
	value: unknown,
	leafMaxChars: number,
	arrayMaxItems: number,
	depth = 0,
	trimmedFields: string[] = [],
	fieldPath = "",
): unknown {
	if (typeof value === "string") {
		if (value.length > leafMaxChars) {
			const headLen = Math.max(40, leafMaxChars - 30);
			const omitted = value.length - headLen;
			if (fieldPath && trimmedFields.length < 12) trimmedFields.push(fieldPath);
			return `${value.slice(0, headLen)}…[+${omitted} chars]`;
		}
		return value;
	}
	if (value === null || typeof value !== "object") return value;

	if (Array.isArray(value)) {
		const headLimit = depth === 0 ? Math.min(arrayMaxItems, 8) : Math.min(arrayMaxItems, 5);
		const sliced = value
			.slice(0, headLimit)
			.map((item, idx) =>
				compactValue(
					item,
					leafMaxChars,
					arrayMaxItems,
					depth + 1,
					trimmedFields,
					fieldPath ? `${fieldPath}[${idx}]` : `[${idx}]`,
				),
			);
		if (value.length > headLimit) {
			const omitted = value.length - headLimit;
			if (fieldPath && trimmedFields.length < 12) {
				trimmedFields.push(`${fieldPath}[${headLimit}..${value.length - 1}]`);
			}
			sliced.push(`… (+${omitted} omitted items; total=${value.length})`);
		}
		return sliced;
	}

	const entries = Object.entries(value as Record<string, unknown>);
	const out: Record<string, unknown> = {};
	// Preserve 100% of top-level keys (depth === 0); cap deeply nested objects only if huge
	const maxKeys = depth === 0 ? entries.length : depth === 1 ? 25 : 15;
	for (let i = 0; i < Math.min(entries.length, maxKeys); i++) {
		const [k, v] = entries[i];
		const nextPath = fieldPath ? `${fieldPath}.${k}` : k;
		out[k] = compactValue(v, leafMaxChars, arrayMaxItems, depth + 1, trimmedFields, nextPath);
	}
	if (entries.length > maxKeys) {
		out.__omittedKeys = `+${entries.length - maxKeys} more keys (total=${entries.length})`;
	}
	return out;
}

function compactNonJsonText(raw: string, fullOutputPath: string | null, originalTokens: number): string {
	const lines = raw.split("\n");
	const head = lines.slice(0, 30).join("\n");
	const tail = lines.length > 50 ? lines.slice(-20).join("\n") : "";
	const omittedLines = Math.max(0, lines.length - 50);
	const handle = fullOutputPath
		? `Full file (${lines.length} lines): ${fullOutputPath} — use read({ path: "${fullOutputPath}", offset, limit })`
		: `Total lines: ${lines.length}`;

	return [
		`⚠️ CODEMODE COMPACTED (non-JSON | orig: ${originalTokens} tok | ${lines.length} lines)`,
		handle,
		"",
		head,
		...(tail ? [`\n… [${omittedLines} middle lines omitted] …\n`, tail] : []),
	].join("\n");
}

export function compactCodemodeResult(
	resultText: string,
	config: GuardConfig,
	options: { code?: string; readFileSync?: (p: string, enc: BufferEncoding) => string } = {},
): CompactionResult | null {
	const header = parseCodemodeTruncation(resultText);
	if (!header) return null;

	const reader = options.readFileSync ?? ((p: string, enc: BufferEncoding) => fs.readFileSync(p, enc));
	let fullRaw: string | null = null;
	if (header.fullOutputPath) {
		try {
			fullRaw = reader(header.fullOutputPath, "utf8");
		} catch {
			fullRaw = null;
		}
	}

	const cap = parseCodemodeCapFromCode(options.code) ?? config.maxCodemodeTokens;
	const severe =
		header.originalTokens > cap * config.severeOvershootMultiplier ||
		header.originalTokens > config.severeOvershootAbsoluteTokens;

	if (!fullRaw) {
		const banner = [
			`⚠️ CODEMODE TRUNCATED (orig: ${header.originalTokens} tok vs cap ${cap}; full file unavailable)`,
			"Do NOT treat truncated arrays/objects as complete — re-project smaller inside JS.",
		].join("\n");
		const nextText = `${banner}\n\n${resultText}`;
		return {
			compacted: true,
			text: nextText,
			...(severe && config.escalateSevereOvershoot ? { isError: true } : {}),
			originalTokens: header.originalTokens,
			originalBytes: Buffer.byteLength(resultText, "utf8"),
			compactedBytes: Buffer.byteLength(nextText, "utf8"),
			savedBytes: 0,
			severe,
			heaviestKeys: [],
			fullOutputPath: header.fullOutputPath,
		};
	}

	const originalBytes = Buffer.byteLength(fullRaw, "utf8");
	const payload = stripScriptWrapper(fullRaw);
	let parsed: unknown;
	let isJson = false;
	try {
		parsed = JSON.parse(payload);
		isJson = parsed !== null && typeof parsed === "object";
	} catch {
		isJson = false;
	}

	if (!isJson) {
		const compactedText = `${header.prefixHeader}\n\n${compactNonJsonText(
			payload,
			header.fullOutputPath,
			header.originalTokens,
		)}`;
		const compactedBytes = Buffer.byteLength(compactedText, "utf8");
		return {
			compacted: true,
			text: compactedText,
			...(severe && config.escalateSevereOvershoot ? { isError: true } : {}),
			originalTokens: header.originalTokens,
			originalBytes,
			compactedBytes,
			savedBytes: Math.max(0, originalBytes - compactedBytes),
			severe,
			heaviestKeys: [],
			fullOutputPath: header.fullOutputPath,
		};
	}

	const weights = measureTopLevelWeights(parsed);
	const topWeights = weights.slice(0, 3);
	const weightStr = topWeights.map((w) => `${w.key} (${formatKb(w.bytes)})`).join(", ");

	// Progressive tightening: keep 100% of top-level keys while fitting under codemodeTargetMaxChars
	let leafMax = config.codemodeLeafMaxChars;
	let arrayMax = config.codemodeArrayMaxItems;
	let trimmedFields: string[] = [];
	let jsonStr = "";

	for (let pass = 0; pass < 4; pass++) {
		trimmedFields = [];
		const compactedObj = compactValue(parsed, leafMax, arrayMax, 0, trimmedFields);
		jsonStr = JSON.stringify(compactedObj);
		if (jsonStr.length <= config.codemodeTargetMaxChars) break;
		leafMax = Math.max(60, Math.floor(leafMax * 0.55));
		arrayMax = Math.max(2, Math.floor(arrayMax * 0.6));
	}

	const estNewTokens = Math.ceil(jsonStr.length / 4);
	const shapeNote = Array.isArray(parsed)
		? `top-level array[${parsed.length}]`
		: `0/${Object.keys(parsed as Record<string, unknown>).length} top-level keys dropped`;
	const trimmedNote = trimmedFields.length > 0 ? `Trimmed: ${trimmedFields.slice(0, 6).join(", ")}` : "Trimmed: nested leaves";
	const severeLine = severe
		? `🚨 SEVERE OVERSHOOT (${header.originalTokens} tok > ${Math.min(cap * config.severeOvershootMultiplier, config.severeOvershootAbsoluteTokens)} tok): project the heaviest keys above or read the saved file before drawing final conclusions.`
		: "";

	const finalText = [
		header.prefixHeader,
		"",
		`⚠️ CODEMODE COMPACTED (orig: ${header.originalTokens} tok → ~${estNewTokens} tok | ${shapeNote})`,
		`Heaviest keys: ${weightStr || "n/a"} | ${trimmedNote}`,
		...(header.fullOutputPath ? [`Full output: ${header.fullOutputPath}`] : []),
		...(severeLine ? [severeLine] : []),
		"",
		jsonStr,
	].join("\n");

	const compactedBytes = Buffer.byteLength(finalText, "utf8");
	return {
		compacted: true,
		text: finalText,
		...(severe && config.escalateSevereOvershoot ? { isError: true } : {}),
		originalTokens: header.originalTokens,
		originalBytes,
		compactedBytes,
		savedBytes: Math.max(0, originalBytes - compactedBytes),
		severe,
		heaviestKeys: topWeights,
		fullOutputPath: header.fullOutputPath,
	};
}
