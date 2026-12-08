import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GuardConfig } from "./config.ts";

export interface BashSpillResult {
	spilled: boolean;
	text: string;
	spillPath: string;
	originalBytes: number;
	compactedBytes: number;
	savedBytes: number;
	totalLines: number;
}

function sanitizeId(id: string): string {
	return id.replace(/[^a-zA-Z0-9_-]/g, "").slice(-16) || `${Date.now()}`;
}

export function spillLargeBashOutput(
	outputText: string,
	config: GuardConfig,
	options: { toolCallId?: string; tmpDir?: string } = {},
): BashSpillResult | null {
	if (outputText.length <= config.bashSpillThresholdChars) return null;

	const tmpDir = options.tmpDir ?? os.tmpdir();
	const id = sanitizeId(options.toolCallId ?? `${process.pid}-${Date.now()}`);
	const spillPath = path.join(tmpDir, `pi-bash-spilled-${id}.txt`);
	const originalBytes = Buffer.byteLength(outputText, "utf8");

	try {
		fs.writeFileSync(spillPath, outputText, "utf8");
	} catch {
		return null;
	}

	const lines = outputText.split("\n");
	const headLimit = config.bashHeadLines;
	const tailLimit = config.bashTailLines;

	// Guard against single-line minified JS / giant JSON dumps where line count is small but line length is 50KB
	const trimLongLine = (line: string): string =>
		line.length > 320 ? `${line.slice(0, 240)}…[+${line.length - 240} chars]` : line;

	let body: string;
	if (lines.length <= headLimit + tailLimit) {
		body = lines.map(trimLongLine).join("\n");
	} else {
		const head = lines.slice(0, headLimit).map(trimLongLine).join("\n");
		const tail = lines.slice(-tailLimit).map(trimLongLine).join("\n");
		const omitted = lines.length - headLimit - tailLimit;
		body = `${head}\n\n… [${omitted} middle lines omitted] …\n\n${tail}`;
	}

	const text = [
		`⚠️ BASH OUTPUT SPILLED (${(originalBytes / 1024).toFixed(1)}KB, ${lines.length} lines > ${(config.bashSpillThresholdChars / 1024).toFixed(1)}KB threshold)`,
		`Full output saved to: ${spillPath} (use read with offset/limit or rg on that file)`,
		"",
		body,
	].join("\n");

	const compactedBytes = Buffer.byteLength(text, "utf8");
	return {
		spilled: true,
		text,
		spillPath,
		originalBytes,
		compactedBytes,
		savedBytes: Math.max(0, originalBytes - compactedBytes),
		totalLines: lines.length,
	};
}
