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
	compactedTokens: number;
	targetTokens: number;
	budgetUtilPct: number;
	originalBytes: number;
	compactedBytes: number;
	savedBytes: number;
	severe: boolean;
	heaviestKeys: KeyWeight[];
	keysTotal: number;
	keysIntact: number;
	keysTrimmed: number;
	fullOutputPath: string | null;
}

export function parseCodemodeTruncation(
	text: string,
	explicitFullOutputPath?: string | null,
): TruncationHeaderInfo | null {
	const tokMatch = text.match(/Warning:\s*truncated output\s*\(original token count:\s*(\d+)\)/i);
	if (!tokMatch) return null;
	const originalTokens = Number(tokMatch[1]);
	let fullOutputPath = explicitFullOutputPath?.trim() || null;
	if (!fullOutputPath) {
		// Use the LAST [Full output: ...] marker (Pi appends it at the very end;
		// earlier occurrences can appear inside code/source dumps read by the script).
		const matches = [...text.matchAll(/\[Full output:\s+([^\s\]]+)/g)];
		if (matches.length > 0) {
			fullOutputPath = matches[matches.length - 1][1];
		}
	}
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
	const m = raw.match(/^Script (?:completed|failed)[\s\S]*?Output:\s*\n+/);
	return m ? raw.slice(m[0].length).trim() : raw.trim();
}

/**
 * Peels official Pi codemode trailers (`Script error: ...` and `<console_output>...</console_output>`)
 * from the primary output body so JSON payloads followed by `console.log()` or partial-failure errors
 * still receive full water-filling JSON compaction while preserving diagnostics.
 */
export function splitCodemodeTrailers(payload: string): {
	body: string;
	consoleOutput: string | null;
	scriptError: string | null;
} {
	let rest = payload.trim();
	let scriptError: string | null = null;
	let consoleOutput: string | null = null;

	const errMatch = rest.match(/\n+Script error:\s*([\s\S]+)$/);
	if (errMatch && typeof errMatch.index === "number") {
		scriptError = errMatch[1].trim();
		rest = rest.slice(0, errMatch.index).trim();
	}

	const consoleMatch = rest.match(/(?:^|\n+)<console_output>\n?([\s\S]*?)\n?<\/console_output>\s*$/);
	if (consoleMatch && typeof consoleMatch.index === "number") {
		consoleOutput = consoleMatch[1].trim();
		rest = rest.slice(0, consoleMatch.index).trim();
	}

	return { body: rest, consoleOutput, scriptError };
}

/**
 * Water-fills multi-item `==> text N/M <==` codemode output so small sections stay 100% intact
 * and oversized sections get 65/35 head+tail slicing within `targetMaxChars`.
 */
export function compactMultiTextSections(
	body: string,
	targetMaxChars: number,
): { text: string; sectionsTotal: number; sectionsIntact: number; sectionsTrimmed: number; trimmedLabels: string[] } | null {
	const headerRe = /^==> text (\d+\/\d+) <==$/gm;
	const matches = [...body.matchAll(headerRe)];
	if (matches.length < 2) return null;

	const sections: Array<{ label: string; content: string }> = [];
	for (let i = 0; i < matches.length; i++) {
		const m = matches[i];
		const start = (m.index ?? 0) + m[0].length;
		const end = i + 1 < matches.length ? (matches[i + 1].index ?? body.length) : body.length;
		sections.push({
			label: `text ${m[1]}`,
			content: body.slice(start, end).replace(/^\n+|\n+$/g, ""),
		});
	}

	const overhead = sections.reduce((sum, s) => sum + s.label.length + 14, 16);
	const availBudget = Math.max(300, targetMaxChars - overhead);
	const { budgets, intactKeys } = allocateWaterFillBudgets(
		sections.map((s) => ({ key: s.label, len: s.content.length })),
		availBudget,
	);

	let sectionsIntact = 0;
	let sectionsTrimmed = 0;
	const trimmedLabels: string[] = [];
	const rendered: string[] = [];

	for (const s of sections) {
		if (intactKeys.has(s.label)) {
			sectionsIntact++;
			rendered.push(`==> ${s.label} <==\n${s.content}`);
		} else {
			sectionsTrimmed++;
			trimmedLabels.push(s.label);
			const b = budgets.get(s.label) ?? Math.max(120, Math.floor(availBudget / sections.length));
			rendered.push(`==> ${s.label} <==\n${compactStringHeadTail(s.content, b)}`);
		}
	}

	return {
		text: rendered.join("\n\n"),
		sectionsTotal: sections.length,
		sectionsIntact,
		sectionsTrimmed,
		trimmedLabels,
	};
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

/**
 * Rebuilds a Pi tool_result `content` array after text compaction while preserving
 * every `{ type: "image" }` block (and any immediately preceding image-path label
 * emitted by Pi's `saveImages()`).
 */
export function rebuildCompactedContentBlocks(
	originalContent: unknown,
	compactedText: string,
): Array<Record<string, unknown>> {
	const result: Array<Record<string, unknown>> = [{ type: "text", text: compactedText }];
	if (!Array.isArray(originalContent)) return result;

	const firstImageIdx = originalContent.findIndex(
		(block) => Boolean(block && typeof block === "object" && (block as { type?: string }).type === "image"),
	);
	if (firstImageIdx === -1) return result;

	// Pi's `saveImages()` places a text path label immediately before each image block
	// and places all image blocks after the truncated text block.
	const startIdx =
		firstImageIdx > 0 &&
		originalContent[firstImageIdx - 1] &&
		typeof originalContent[firstImageIdx - 1] === "object" &&
		(originalContent[firstImageIdx - 1] as { type?: string; text?: string }).type === "text" &&
		!/Warning:\s*truncated output|Script (?:completed|failed)/i.test(
			String((originalContent[firstImageIdx - 1] as { text?: string }).text ?? ""),
		)
			? firstImageIdx - 1
			: firstImageIdx;

	for (let i = startIdx; i < originalContent.length; i++) {
		const block = originalContent[i];
		if (block && typeof block === "object") {
			result.push(block as Record<string, unknown>);
		}
	}
	return result;
}

/**
 * Slice an oversized string keeping 65% head + 35% tail so stack traces,
 * error codes, exit summaries, and bottom-line totals survive compaction.
 */
export function compactStringHeadTail(value: string, maxChars: number): string {
	if (value.length <= maxChars) return value;
	const safeMax = Math.max(48, maxChars);
	const markerSample = safeMax >= 200 ? `\n…[+${value.length} chars]…\n` : `…[+${value.length} chars]…`;
	const avail = Math.max(24, safeMax - markerSample.length);
	const headLen = Math.max(16, Math.floor(avail * 0.65));
	const tailLen = Math.max(8, avail - headLen);
	const omitted = Math.max(1, value.length - headLen - tailLen);
	const marker = safeMax >= 200 ? `\n…[+${omitted} chars]…\n` : `…[+${omitted} chars]…`;
	return `${value.slice(0, headLen)}${marker}${value.slice(value.length - tailLen)}`;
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
			if (fieldPath && trimmedFields.length < 12) trimmedFields.push(fieldPath);
			return compactStringHeadTail(value, leafMaxChars);
		}
		return value;
	}
	if (value === null || typeof value !== "object") return value;

	if (Array.isArray(value)) {
		const limit = Math.max(2, depth === 0 ? arrayMaxItems : Math.min(arrayMaxItems, 8));
		if (value.length <= limit) {
			return value.map((item, idx) =>
				compactValue(
					item,
					leafMaxChars,
					arrayMaxItems,
					depth + 1,
					trimmedFields,
					fieldPath ? `${fieldPath}[${idx}]` : `[${idx}]`,
				),
			);
		}
		const sliced = value
			.slice(0, limit)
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
		const omitted = value.length - limit;
		if (fieldPath && trimmedFields.length < 12) {
			trimmedFields.push(`${fieldPath}[${limit}..${value.length - 1}]`);
		}
		sliced.push(`… (+${omitted} omitted items; total=${value.length})`);
		return sliced;
	}

	const entries = Object.entries(value as Record<string, unknown>);
	const out: Record<string, unknown> = {};
	// Preserve 100% of top-level keys (depth === 0); cap deeply nested objects only if huge
	const maxKeys = depth === 0 ? entries.length : depth === 1 ? 30 : 20;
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

/**
 * Water-filling proportional budget allocator:
 * Keys already under the fair share stay 100% intact (0 bytes lost);
 * all remaining budget flows exclusively to the oversized key(s).
 */
export function allocateWaterFillBudgets(
	sizes: Array<{ key: string; len: number }>,
	totalValueBudget: number,
): { budgets: Map<string, number>; intactKeys: Set<string> } {
	const budgets = new Map<string, number>();
	const intactKeys = new Set<string>();
	let remaining = [...sizes];
	let budgetLeft = Math.max(200, totalValueBudget);

	while (remaining.length > 0) {
		const fairShare = Math.floor(budgetLeft / remaining.length);
		const fit = remaining.filter((item) => item.len <= fairShare);
		if (fit.length === 0) break;
		for (const item of fit) {
			budgets.set(item.key, item.len);
			intactKeys.add(item.key);
			budgetLeft = Math.max(0, budgetLeft - item.len);
		}
		remaining = remaining.filter((item) => item.len > fairShare);
	}

	if (remaining.length > 0) {
		const perOversized = Math.max(120, Math.floor(budgetLeft / remaining.length));
		for (const item of remaining) {
			budgets.set(item.key, perOversized);
		}
	}

	return { budgets, intactKeys };
}

function compactOversizedEntry(
	key: string,
	value: unknown,
	budgetChars: number,
	defaultArrayMax: number,
	trimmedFields: string[],
): unknown {
	if (typeof value === "string") {
		// Account for JSON quotes + ~5% escape overhead
		const maxStrLen = Math.max(60, Math.floor(budgetChars * 0.92) - 2);
		if (value.length > maxStrLen) {
			if (trimmedFields.length < 12) trimmedFields.push(key);
			return compactStringHeadTail(value, maxStrLen);
		}
		return value;
	}

	let leafMax = Math.max(160, Math.min(2400, Math.floor(budgetChars * 0.45)));
	let arrayMax = Math.max(defaultArrayMax, Math.min(20, Math.floor(budgetChars / 220)));
	let candidate: unknown = value;

	for (let pass = 0; pass < 6; pass++) {
		const passTrimmed: string[] = [];
		candidate = compactValue(value, leafMax, arrayMax, 1, passTrimmed, key);
		const serializedLen = JSON.stringify(candidate).length;
		if (serializedLen <= budgetChars) {
			for (const f of passTrimmed) {
				if (trimmedFields.length < 12 && !trimmedFields.includes(f)) trimmedFields.push(f);
			}
			return candidate;
		}
		const ratio = Math.max(0.35, Math.min(0.75, budgetChars / Math.max(1, serializedLen)));
		leafMax = Math.max(60, Math.floor(leafMax * ratio));
		arrayMax = Math.max(2, Math.floor(arrayMax * 0.7));
	}
	if (trimmedFields.length < 12 && !trimmedFields.includes(key)) trimmedFields.push(key);
	// Hard-ceiling fallback: if a deeply nested 100KB+ object/array still exceeds budgetChars
	// after 6 structural passes, collapse it to a strictly bounded structural preview so
	// compactedTokens NEVER escapes targetMaxChars.
	const finalSerialized = JSON.stringify(candidate);
	if (finalSerialized.length > budgetChars) {
		const previewBudget = Math.max(80, Math.floor(budgetChars * 0.85) - 96);
		if (Array.isArray(value)) {
			return {
				__compacted: "array",
				totalItems: value.length,
				preview: compactStringHeadTail(finalSerialized, previewBudget),
			};
		}
		if (value && typeof value === "object") {
			const keys = Object.keys(value as Record<string, unknown>);
			return {
				__compacted: "object",
				totalKeys: keys.length,
				sampleKeys: keys.slice(0, 8),
				preview: compactStringHeadTail(finalSerialized, previewBudget),
			};
		}
		return compactStringHeadTail(finalSerialized, Math.max(60, budgetChars - 16));
	}
	return candidate;
}

/**
 * Classifies a failed codemode script output for pi-guard / pi-doctor telemetry,
 * specifically flagging middleware structuredContent corruption (`⚠️` / `\u26a0` or
 * `r.output` becoming `undefined` when a tool_result hook drops `structuredContent`).
 */
export function classifyCodemodeError(text: string): { kind: string; spillCorruption: boolean } {
	const hasSpillGlyph = /Unexpected token\s*['"]?(?:\\u26a0|⚠)/i.test(text);
	const hasUndefinedOutputProp =
		/TypeError:\s*cannot read propert(?:y|ies)\s*['"](?:slice|replace|trim|split|match)['"]\s*of undefined/i.test(text) &&
		/bash\s*\(ok\)/i.test(text);
	const spillCorruption = hasSpillGlyph || hasUndefinedOutputProp;

	let kind = "other_error";
	if (hasSpillGlyph) kind = "spill_json_corruption";
	else if (hasUndefinedOutputProp) kind = "structured_content_dropped";
	else if (/JSON\.parse|Unexpected (?:token|end of JSON)|not valid JSON/i.test(text)) kind = "json_parse_error";
	else if (/SyntaxError/i.test(text)) kind = "js_syntax_error";
	else if (/ReferenceError/i.test(text)) kind = "js_reference_error";
	else if (/TypeError/i.test(text)) kind = "js_type_error";
	else if (/Script timed out|timeout/i.test(text)) kind = "timeout";
	else if (/worker|out of memory|never settle|sandbox failed/i.test(text)) kind = "sandbox_or_worker";
	else if (/options line/i.test(text)) kind = "options_line_error";
	else if (/Tool calls made before the failure|ENOENT|not found|beyond end of file/i.test(text)) kind = "nested_tool_error";

	return { kind, spillCorruption };
}

function compactNonJsonText(
	raw: string,
	fullOutputPath: string | null,
	originalTokens: number,
	targetMaxChars: number,
): { text: string; keysTotal: number; keysIntact: number; keysTrimmed: number; bodyLen: number } {
	const multi = compactMultiTextSections(raw, targetMaxChars);
	if (multi) {
		const handle = fullOutputPath
			? `Full output: ${fullOutputPath} — use read({ path: "${fullOutputPath}", offset, limit })`
			: `Sections: ${multi.sectionsTotal}`;
		const trimNote = multi.trimmedLabels.length > 0 ? ` | Trimmed: ${multi.trimmedLabels.join(", ")}` : "";
		const estTok = Math.ceil(multi.text.length / 4);
		const utilPct = Math.min(100, Math.round((multi.text.length / Math.max(1, targetMaxChars)) * 100));
		return {
			text: [
				`⚠️ CODEMODE COMPACTED (multi-text | orig: ${originalTokens} tok → ~${estTok} tok | intact: ${multi.sectionsIntact}/${multi.sectionsTotal} | budget: ${utilPct}%${trimNote})`,
				handle,
				"",
				multi.text,
			].join("\n"),
			keysTotal: multi.sectionsTotal,
			keysIntact: multi.sectionsIntact,
			keysTrimmed: multi.sectionsTrimmed,
			bodyLen: multi.text.length,
		};
	}

	const lines = raw.split("\n");
	let body: string;
	if (lines.length > 50) {
		const head = lines.slice(0, 30).join("\n");
		const tail = lines.slice(-20).join("\n");
		const omittedLines = lines.length - 50;
		const assembled = [head, `\n… [${omittedLines} middle lines omitted] …\n`, tail].join("\n");
		body = assembled.length > targetMaxChars ? compactStringHeadTail(assembled, targetMaxChars) : assembled;
	} else {
		// Strictly bound short-line-count / single-line minified blobs to targetMaxChars via 65/35 head+tail
		body = raw.length > targetMaxChars ? compactStringHeadTail(raw, targetMaxChars) : raw;
	}
	const estTok = Math.ceil(body.length / 4);
	const utilPct = Math.min(100, Math.round((body.length / Math.max(1, targetMaxChars)) * 100));
	const handle = fullOutputPath
		? `Full file (${lines.length} lines): ${fullOutputPath} — use read({ path: "${fullOutputPath}", offset, limit })`
		: `Total lines: ${lines.length}`;

	return {
		text: [
			`⚠️ CODEMODE COMPACTED (non-JSON | orig: ${originalTokens} tok → ~${estTok} tok | ${lines.length} lines | budget: ${utilPct}%)`,
			handle,
			"",
			body,
		].join("\n"),
		keysTotal: 1,
		keysIntact: body === raw ? 1 : 0,
		keysTrimmed: body === raw ? 0 : 1,
		bodyLen: body.length,
	};
}

export function compactCodemodeResult(
	resultText: string,
	config: GuardConfig,
	options: {
		code?: string;
		explicitFullOutputPath?: string | null;
		readFileSync?: (p: string, enc: BufferEncoding) => string;
	} = {},
): CompactionResult | null {
	const header = parseCodemodeTruncation(resultText, options.explicitFullOutputPath);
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
	const targetMaxChars = config.codemodeTargetMaxChars;
	const targetTokens = Math.ceil(targetMaxChars / 4);
	const severe =
		header.originalTokens > cap * config.severeOvershootMultiplier ||
		header.originalTokens > config.severeOvershootAbsoluteTokens;

	if (!fullRaw) {
		const banner = [
			`⚠️ CODEMODE TRUNCATED (orig: ${header.originalTokens} tok vs cap ${cap}; full file unavailable)`,
			"Do NOT treat truncated arrays/objects as complete — re-project smaller inside JS.",
		].join("\n");
		const nextText = `${banner}\n\n${resultText}`;
		const compactedBytes = Buffer.byteLength(nextText, "utf8");
		const compactedTokens = Math.ceil(nextText.length / 4);
		return {
			compacted: true,
			text: nextText,
			...(severe && config.escalateSevereOvershoot ? { isError: true } : {}),
			originalTokens: header.originalTokens,
			compactedTokens,
			targetTokens,
			budgetUtilPct: Math.min(100, Math.round((nextText.length / Math.max(1, targetMaxChars)) * 100)),
			originalBytes: Buffer.byteLength(resultText, "utf8"),
			compactedBytes,
			savedBytes: 0,
			severe,
			heaviestKeys: [],
			keysTotal: 0,
			keysIntact: 0,
			keysTrimmed: 0,
			fullOutputPath: header.fullOutputPath,
		};
	}

	const originalBytes = Buffer.byteLength(fullRaw, "utf8");
	const rawPayload = stripScriptWrapper(fullRaw);
	const { body: payload, consoleOutput, scriptError } = splitCodemodeTrailers(rawPayload);

	// Reserve bounded budget for preserved <console_output> and Script error: trailers
	const consoleRendered = consoleOutput
		? `<console_output>\n${compactStringHeadTail(consoleOutput, Math.min(600, Math.floor(targetMaxChars * 0.15)))}\n</console_output>`
		: null;
	const errorRendered = scriptError
		? `Script error:\n${compactStringHeadTail(scriptError, Math.min(900, Math.floor(targetMaxChars * 0.2)))}`
		: null;
	const trailerBudget =
		(consoleRendered ? consoleRendered.length + 2 : 0) + (errorRendered ? errorRendered.length + 2 : 0);
	const bodyTargetMaxChars = Math.max(600, targetMaxChars - trailerBudget);
	const trailerBlocks = [
		...(consoleRendered ? ["", consoleRendered] : []),
		...(errorRendered ? ["", errorRendered] : []),
	];

	let parsed: unknown;
	let isJson = false;
	try {
		parsed = JSON.parse(payload);
		isJson = parsed !== null && typeof parsed === "object";
	} catch {
		isJson = false;
	}

	if (!isJson) {
		const nonJson = compactNonJsonText(payload, header.fullOutputPath, header.originalTokens, bodyTargetMaxChars);
		const compactedText = [header.prefixHeader, "", nonJson.text, ...trailerBlocks].join("\n");
		const compactedBytes = Buffer.byteLength(compactedText, "utf8");
		const compactedTokens = Math.ceil((nonJson.bodyLen + trailerBudget) / 4);
		return {
			compacted: true,
			text: compactedText,
			...(severe && config.escalateSevereOvershoot ? { isError: true } : {}),
			originalTokens: header.originalTokens,
			compactedTokens,
			targetTokens,
			budgetUtilPct: Math.min(100, Math.round(((nonJson.bodyLen + trailerBudget) / Math.max(1, targetMaxChars)) * 100)),
			originalBytes,
			compactedBytes,
			savedBytes: Math.max(0, originalBytes - compactedBytes),
			severe,
			heaviestKeys: [],
			keysTotal: nonJson.keysTotal,
			keysIntact: nonJson.keysIntact,
			keysTrimmed: nonJson.keysTrimmed,
			fullOutputPath: header.fullOutputPath,
		};
	}

	const weights = measureTopLevelWeights(parsed);
	const topWeights = weights.slice(0, 3);
	const weightStr = topWeights.map((w) => `${w.key} (${formatKb(w.bytes)})`).join(", ");

	let trimmedFields: string[] = [];
	let jsonStr = "";
	let keysTotal = 0;
	let keysIntact = 0;
	let keysTrimmed = 0;

	if (Array.isArray(parsed)) {
		keysTotal = parsed.length;
		let leafMax = Math.max(config.codemodeLeafMaxChars, Math.floor(bodyTargetMaxChars / Math.min(parsed.length, 6)));
		let arrayMax = Math.max(config.codemodeArrayMaxItems, Math.min(40, Math.floor(bodyTargetMaxChars / 140)));
		let finalKept = parsed.length;
		for (let pass = 0; pass < 5; pass++) {
			trimmedFields = [];
			const compactedArr = compactValue(parsed, leafMax, arrayMax, 0, trimmedFields, "items") as unknown[];
			finalKept = Math.min(parsed.length, arrayMax);
			jsonStr = JSON.stringify(compactedArr);
			if (jsonStr.length <= bodyTargetMaxChars) break;
			const ratio = Math.max(0.4, Math.min(0.75, bodyTargetMaxChars / Math.max(1, jsonStr.length)));
			leafMax = Math.max(60, Math.floor(leafMax * ratio));
			arrayMax = Math.max(2, Math.floor(arrayMax * 0.7));
		}
		keysIntact = finalKept;
		keysTrimmed = Math.max(0, keysTotal - finalKept);
	} else {
		const entries = Object.entries(parsed as Record<string, unknown>);
		keysTotal = entries.length;
		const serializedSizes = entries.map(([key, v]) => ({
			key,
			len: JSON.stringify(v).length,
		}));
		const structuralOverhead = entries.reduce((sum, [k]) => sum + k.length + 5, 4);
		const valueBudget = Math.max(300, bodyTargetMaxChars - structuralOverhead);
		const { budgets, intactKeys } = allocateWaterFillBudgets(serializedSizes, valueBudget);

		const outObj: Record<string, unknown> = {};
		for (const [k, v] of entries) {
			if (intactKeys.has(k)) {
				outObj[k] = v;
				keysIntact++;
			} else {
				const keyBudget = budgets.get(k) ?? Math.max(160, Math.floor(valueBudget / Math.max(1, entries.length)));
				outObj[k] = compactOversizedEntry(k, v, keyBudget, config.codemodeArrayMaxItems, trimmedFields);
				keysTrimmed++;
			}
		}
		jsonStr = JSON.stringify(outObj);

		// Safety pass: if nested structural overhead pushed total slightly over bodyTargetMaxChars,
		// tighten ONLY oversized keys proportionally (never touch intact small keys unless still over).
		for (let pass = 0; pass < 3 && jsonStr.length > bodyTargetMaxChars; pass++) {
			const scale = Math.max(0.45, (bodyTargetMaxChars - structuralOverhead) / Math.max(1, jsonStr.length - structuralOverhead));
			const oversizedKeys = entries.filter(([k]) => !intactKeys.has(k));
			const targetEntries = oversizedKeys.length > 0 ? oversizedKeys : entries;
			for (const [k, v] of targetEntries) {
				const curLen = JSON.stringify(outObj[k]).length;
				const nextBudget = Math.max(100, Math.floor(curLen * scale * 0.92));
				outObj[k] = compactOversizedEntry(k, v, nextBudget, config.codemodeArrayMaxItems, trimmedFields);
			}
			jsonStr = JSON.stringify(outObj);
		}
	}

	const estNewTokens = Math.ceil((jsonStr.length + trailerBudget) / 4);
	const budgetUtilPct = Math.min(100, Math.round(((jsonStr.length + trailerBudget) / Math.max(1, targetMaxChars)) * 100));
	const shapeNote = Array.isArray(parsed)
		? `top-level array[${parsed.length}] | budget: ${budgetUtilPct}%`
		: `0/${keysTotal} top-level keys dropped | intact: ${keysIntact}/${keysTotal} | budget: ${budgetUtilPct}%`;
	const trimmedNote = trimmedFields.length > 0 ? `Trimmed: ${trimmedFields.slice(0, 6).join(", ")}` : "Trimmed: none";
	const severeLine = severe
		? `🚨 SEVERE OVERSHOOT (${header.originalTokens} tok > ${Math.min(cap * config.severeOvershootMultiplier, config.severeOvershootAbsoluteTokens)} tok): project heaviest keys, use store(key, val)/load(key), or read the saved file before drawing final conclusions.`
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
		...trailerBlocks,
	].join("\n");

	const compactedBytes = Buffer.byteLength(finalText, "utf8");
	return {
		compacted: true,
		text: finalText,
		...(severe && config.escalateSevereOvershoot ? { isError: true } : {}),
		originalTokens: header.originalTokens,
		compactedTokens: estNewTokens,
		targetTokens,
		budgetUtilPct,
		originalBytes,
		compactedBytes,
		savedBytes: Math.max(0, originalBytes - compactedBytes),
		severe,
		heaviestKeys: topWeights,
		keysTotal,
		keysIntact,
		keysTrimmed,
		fullOutputPath: header.fullOutputPath,
	};
}
