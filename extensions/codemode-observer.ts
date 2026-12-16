/**
 * Read-only passive observer for Pi's native `codemode` tool results.
 * Never mutates or rewrites `codemode` output — Pi handles truncation/spilling natively.
 */

export interface TruncationHeaderInfo {
	originalTokens: number;
	fullOutputPath: string | null;
}

export function parseCodemodeTruncation(
	text: string,
	explicitFullOutputPath?: string | null,
): TruncationHeaderInfo | null {
	const preamble = text.slice(0, 400);
	const tokMatch = preamble.match(/Warning:\s*truncated output\s*\(original token count:\s*(\d+)\)/i);
	if (!tokMatch) return null;
	const originalTokens = Number(tokMatch[1]);
	let fullOutputPath = explicitFullOutputPath?.trim() || null;
	if (!fullOutputPath) {
		const matches = [...text.matchAll(/\[Full output:\s+([^\s\]]+)/g)];
		if (matches.length > 0) {
			fullOutputPath = matches[matches.length - 1][1];
		}
	}
	return { originalTokens, fullOutputPath };
}

/**
 * Classifies a failed codemode script output for passive pi-guard / pi-doctor telemetry,
 * flagging middleware `structuredContent` corruption (`⚠️` / `\u26a0` or dropped `bash.output`).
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
