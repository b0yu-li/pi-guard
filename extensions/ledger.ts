import path from "node:path";

export type FileKind = "code" | "test" | "doc" | "draft" | "other";
export type CommandKind = "test" | "build" | "deploy" | "db" | "http" | "git" | "other";

export interface ModifiedFileRecord {
	path: string;
	kind: FileKind;
	seq: number;
}

export interface CommandRecord {
	cmd: string;
	exitCode: number;
	kind: CommandKind;
	seq: number;
}

export interface UnresolvedErrorRecord {
	toolName: string;
	key: string;
	kind: CommandKind | "tool";
	summary: string;
	seq: number;
}

export interface ReadRange {
	path: string;
	offset?: number;
	limit?: number;
}

export interface TruncationRecord {
	id: string;
	origTokens: number;
	severe: boolean;
	fullOutputPath: string | null;
	readBack: boolean;
	heaviestKeys: string[];
	inputPaths?: string[];
	inputReadRanges?: ReadRange[];
	seq?: number;
	rereadReported?: boolean;
	spillReadReported?: boolean;
}

export interface CompactionFollowUp {
	kind: "reread" | "spill_read";
	truncationId: string;
	origTokens: number;
	matchedPath: string;
}

export function extractReadRangesFromCodemode(code: string | undefined): ReadRange[] {
	if (!code) return [];
	const ranges: ReadRange[] = [];
	for (const m of code.matchAll(/tools\.read\(\s*\{([^}]*)\}/g)) {
		const body = m[1] ?? "";
		const pathM = body.match(/path:\s*["'`]([^"'`]+)["'`]/);
		if (!pathM?.[1]) continue;
		const offsetM = body.match(/offset:\s*(\d+)/);
		const limitM = body.match(/limit:\s*(\d+)/);
		ranges.push({
			path: pathM[1],
			...(offsetM ? { offset: Number(offsetM[1]) } : {}),
			...(limitM ? { limit: Number(limitM[1]) } : {}),
		});
	}
	return ranges.slice(0, 16);
}

function readRangesOverlap(prev: ReadRange, next: ReadRange): boolean {
	// If either side has no explicit offset+limit, conservatively treat as overlapping
	if (typeof prev.offset !== "number" || typeof prev.limit !== "number") return true;
	if (typeof next.offset !== "number" || typeof next.limit !== "number") return true;
	const prevEnd = prev.offset + prev.limit - 1;
	const nextEnd = next.offset + next.limit - 1;
	return prev.offset <= nextEnd && next.offset <= prevEnd;
}

export function extractInputPathsFromCodemode(code: string | undefined): string[] {
	if (!code) return [];
	const paths = new Set<string>();
	for (const m of code.matchAll(/tools\.read\(\s*\{[^}]*path:\s*["'`]([^"'`]+)["'`]/g)) {
		if (m[1]) paths.add(m[1]);
	}
	for (const m of code.matchAll(/["']([\w./-]+\.(?:ts|tsx|js|mjs|cjs|md|sql|json|yml|yaml))["']/g)) {
		if (m[1] && !m[1].startsWith("http")) paths.add(m[1]);
	}
	return [...paths].slice(0, 16);
}

export interface RunEvidenceSnapshot {
	userPrompt: string;
	filesRead: string[];
	filesModified: ModifiedFileRecord[];
	commandsRun: CommandRecord[];
	urlsProbed: Record<string, number>;
	webVerified: boolean;
	unresolvedErrors: UnresolvedErrorRecord[];
	truncations: TruncationRecord[];
	assistantTexts: string[];
}

export function classifyFileKind(filePath: string): FileKind {
	const norm = filePath.replace(/\\/g, "/");
	if (/(?:^|\/)drafts\/(?!public\/)/.test(norm)) return "draft";
	if (/\.(?:test|spec|eval)\.[a-z]+$/i.test(norm) || /(?:^|\/)(?:test|tests|__tests__)\//.test(norm)) return "test";
	if (/\.(?:md|txt|rst)$/i.test(norm)) return "doc";
	if (/\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|sql|sh|json|ya?ml)$/i.test(norm)) return "code";
	return "other";
}

export function classifyCommandKind(cmd: string): CommandKind {
	if (
		/\b(?:vitest|jest|pytest|cargo\s+test|go\s+test|node\s+(?:[^\n]*\s)?--test|pnpm\s+(?:-\S+\s+)*test|npm\s+(?:--\S+\s+\S+\s+)*test|maestro(?:-run\.sh|\s+[^\n]*\btest\b)|doctor\.mjs|eval\.mjs|\.test\.[cm]?[jt]s)\b/i.test(
			cmd,
		)
	) {
		return "test";
	}
	if (
		/\b(?:tsc|typecheck|expo\s+lint|pnpm\s+(?:-\S+\s+)*(?:build|lint|typecheck)|npm\s+run\s+(?:build|lint|typecheck)|vite\s+build|next\s+build)\b/i.test(
			cmd,
		)
	) {
		return "build";
	}
	if (/\bgh\s+workflow\s+run\b[^\n]*deploy|\bdeploy\.yml\b/i.test(cmd)) {
		return "deploy";
	}
	if (/\b(?:curl|http|wget)\b/i.test(cmd)) {
		return "http";
	}
	if (/\b(?:psql|sqlite3|mysql|mongosh)\b/i.test(cmd)) {
		return "db";
	}
	if (/\bgit\b/.test(cmd)) {
		return "git";
	}
	return "other";
}

export function extractUrlsFromText(text: string): string[] {
	const matches = text.match(/https?:\/\/[^\s"'<>)\]]+/g) ?? [];
	return [...new Set(matches.map((u) => u.replace(/[.,;:!?]+$/, "")))];
}

function parseHttpStatusFromOutput(output: string): number {
	const statusLine = output.match(/HTTP\/[\d.]+\s+(\d{3})/i);
	if (statusLine) return Number(statusLine[1]);
	const bareCode = output.trim().match(/^(\d{3})$/);
	if (bareCode) return Number(bareCode[1]);
	return 200;
}

export class RunEvidenceLedger {
	private userPrompt = "";
	private seq = 0;
	private filesRead = new Set<string>();
	private filesModified: ModifiedFileRecord[] = [];
	private commandsRun: CommandRecord[] = [];
	private urlsProbed = new Map<string, number>();
	private webVerified = false;
	private unresolvedErrors: UnresolvedErrorRecord[] = [];
	private truncations: TruncationRecord[] = [];
	private assistantTexts: string[] = [];

	reset(userPrompt = ""): void {
		this.userPrompt = userPrompt;
		this.seq = 0;
		this.filesRead.clear();
		this.filesModified = [];
		this.commandsRun = [];
		this.urlsProbed.clear();
		this.webVerified = false;
		this.unresolvedErrors = [];
		this.truncations = [];
		this.assistantTexts = [];
	}

	setUserPrompt(prompt: string): void {
		this.userPrompt = prompt;
	}

	recordAssistantText(text: string): void {
		if (text.trim()) this.assistantTexts.push(text);
	}

	recordToolCall(toolName: string, input: Record<string, unknown>, cwd = process.cwd()): void {
		this.seq++;

		// Check if any previously truncated temp file is being read back
		const serializedInput = JSON.stringify(input ?? {});
		for (const trunc of this.truncations) {
			if (trunc.fullOutputPath && !trunc.readBack && serializedInput.includes(trunc.fullOutputPath)) {
				trunc.readBack = true;
			}
		}

		if (toolName === "read" && typeof input.path === "string") {
			this.filesRead.add(this.normalizePath(input.path, cwd));
		}

		if (toolName === "codemode" && typeof input.code === "string") {
			const code = input.code;
			if (/tools\.(?:web_search|fetch_content|source_check)\s*\(/.test(code)) {
				this.webVerified = true;
			}
			for (const m of code.matchAll(/tools\.read\(\s*\{[^}]*path:\s*["'`]([^"'`]+)["'`]/g)) {
				this.filesRead.add(this.normalizePath(m[1], cwd));
			}
			for (const m of code.matchAll(/tools\.(?:write|edit)\(\s*\{[^}]*path:\s*["'`]([^"'`]+)["'`]/g)) {
				this.recordFileModified(m[1], cwd);
			}
			for (const m of code.matchAll(/tools\.bash\(\s*\{[^}]*command:\s*["'`]([^"'`]+)["'`]/g)) {
				const kind = classifyCommandKind(m[1]);
				if (kind === "http") {
					for (const url of extractUrlsFromText(m[1])) {
						if (!this.urlsProbed.has(url)) this.urlsProbed.set(url, 200);
					}
				}
			}
		}

		if (toolName === "web_search" || toolName === "source_check") {
			this.webVerified = true;
		}

		if (toolName === "fetch_content") {
			this.webVerified = true;
			if (typeof input.url === "string") this.urlsProbed.set(input.url, 200);
			if (Array.isArray(input.urls)) {
				for (const u of input.urls) {
					if (typeof u === "string") this.urlsProbed.set(u, 200);
				}
			}
		}
	}

	recordToolResult(
		toolName: string,
		input: Record<string, unknown>,
		resultText: string,
		isError: boolean,
		cwd = process.cwd(),
	): void {
		this.seq++;

		if ((toolName === "write" || toolName === "edit") && typeof input.path === "string") {
			if (!isError) {
				this.recordFileModified(input.path, cwd);
				this.resolveError(toolName, this.normalizePath(input.path, cwd));
			} else {
				this.addUnresolvedError(toolName, this.normalizePath(input.path, cwd), "tool", resultText.slice(0, 140));
			}
			return;
		}

		if (toolName === "bash" && typeof input.command === "string") {
			const cmd = input.command;
			const kind = classifyCommandKind(cmd);
			const exitMatch = resultText.match(/Command exited with code (\d+)/i);
			const exitCode = isError ? (exitMatch ? Number(exitMatch[1]) : 1) : 0;
			this.commandsRun.push({ cmd: cmd.slice(0, 240), exitCode, kind, seq: this.seq });

			if (kind === "http" && exitCode === 0) {
				const status = parseHttpStatusFromOutput(resultText);
				for (const url of extractUrlsFromText(cmd)) {
					this.urlsProbed.set(url, status);
				}
			}

			const errKey = `${kind}:${cmd.split(/\s+/).slice(0, 3).join(" ")}`;
			if (exitCode !== 0) {
				this.addUnresolvedError("bash", errKey, kind, resultText.slice(0, 140));
			} else {
				this.resolveError("bash", errKey);
				if (kind === "test" || kind === "build" || kind === "deploy") {
					this.unresolvedErrors = this.unresolvedErrors.filter((e) => e.kind !== kind);
				}
			}
			return;
		}

		if (toolName === "codemode") {
			if (isError) {
				this.addUnresolvedError("codemode", "codemode", "tool", resultText.slice(0, 140));
			} else {
				this.resolveError("codemode", "codemode");
				const code = typeof input.code === "string" ? input.code : "";
				if (code) {
					for (const m of code.matchAll(/tools\.bash\(\s*\{[^}]*command:\s*["'`]([^"'`]+)["'`]/g)) {
						const kind = classifyCommandKind(m[1]);
						this.commandsRun.push({ cmd: m[1].slice(0, 240), exitCode: 0, kind, seq: this.seq });
						if (kind === "test" || kind === "build" || kind === "deploy") {
							this.unresolvedErrors = this.unresolvedErrors.filter((e) => e.kind !== kind);
						}
					}
				}
			}
		}
	}

	recordTruncation(record: Omit<TruncationRecord, "readBack">): void {
		this.truncations.push({
			...record,
			readBack: false,
			seq: this.seq,
			rereadReported: false,
			spillReadReported: false,
		});
	}

	/**
	 * Detect whether a follow-up tool call right after a codemode compaction
	 * either opened the spilled temp file (`spill_read`) or had to re-read one
	 * of the exact same input file paths that was just compacted (`reread`).
	 */
	detectCompactionFollowUp(
		toolName: string,
		input: Record<string, unknown>,
		cwd = process.cwd(),
	): CompactionFollowUp | null {
		if (this.truncations.length === 0) return null;
		const candidateReads: ReadRange[] = [];
		const candidatePaths: string[] = [];
		let rawBlob = "";

		if (toolName === "read" && typeof input.path === "string") {
			const offset = typeof input.offset === "number" ? input.offset : undefined;
			const limit = typeof input.limit === "number" ? input.limit : undefined;
			const norm = this.normalizePath(input.path, cwd);
			candidateReads.push({ path: input.path, offset, limit }, { path: norm, offset, limit });
			candidatePaths.push(input.path, norm);
			rawBlob = input.path;
		} else if (toolName === "codemode" && typeof input.code === "string") {
			rawBlob = input.code;
			for (const rr of extractReadRangesFromCodemode(input.code)) {
				const norm = this.normalizePath(rr.path, cwd);
				candidateReads.push(rr, { ...rr, path: norm });
			}
			for (const p of extractInputPathsFromCodemode(input.code)) {
				candidatePaths.push(p, this.normalizePath(p, cwd));
			}
		} else if (toolName === "bash" && typeof input.command === "string") {
			rawBlob = input.command;
		} else {
			return null;
		}

		// Inspect recent compactions within the last 4 tool operations
		for (let i = this.truncations.length - 1; i >= 0; i--) {
			const rec = this.truncations[i];
			if (typeof rec.seq === "number" && this.seq - rec.seq > 4) break;

			if (rec.fullOutputPath && rawBlob.includes(rec.fullOutputPath)) {
				rec.readBack = true;
				if (!rec.spillReadReported) {
					rec.spillReadReported = true;
					return {
						kind: "spill_read",
						truncationId: rec.id,
						origTokens: rec.origTokens,
						matchedPath: rec.fullOutputPath,
					};
				}
			}

			if (!rec.rereadReported && rec.inputPaths && rec.inputPaths.length > 0 && candidatePaths.length > 0) {
				const recNorms = new Set(rec.inputPaths.flatMap((p) => [p, this.normalizePath(p, cwd)]));
				const prevRangesByPath = new Map<string, ReadRange[]>();
				for (const rr of rec.inputReadRanges ?? []) {
					for (const key of [rr.path, this.normalizePath(rr.path, cwd)]) {
						const arr = prevRangesByPath.get(key) ?? [];
						arr.push(rr);
						prevRangesByPath.set(key, arr);
					}
				}
				const nextRangesByPath = new Map<string, ReadRange[]>();
				for (const rr of candidateReads) {
					const arr = nextRangesByPath.get(rr.path) ?? [];
					arr.push(rr);
					nextRangesByPath.set(rr.path, arr);
				}

				for (const p of candidatePaths) {
					if (!recNorms.has(p)) continue;
					// Ignore normal sequential paging (e.g. offset 1..120 -> offset 121..240)
					const prevRanges = prevRangesByPath.get(p);
					const nextRanges = nextRangesByPath.get(p);
					if (prevRanges && prevRanges.length > 0 && nextRanges && nextRanges.length > 0) {
						const anyOverlap = nextRanges.some((nr) => prevRanges.some((pr) => readRangesOverlap(pr, nr)));
						if (!anyOverlap) continue;
					}
					rec.rereadReported = true;
					return {
						kind: "reread",
						truncationId: rec.id,
						origTokens: rec.origTokens,
						matchedPath: p,
					};
				}
			}
		}
		return null;
	}

	private recordFileModified(rawPath: string, cwd: string): void {
		const norm = this.normalizePath(rawPath, cwd);
		this.filesModified.push({ path: norm, kind: classifyFileKind(norm), seq: this.seq });
	}

	private addUnresolvedError(
		toolName: string,
		key: string,
		kind: CommandKind | "tool",
		summary: string,
	): void {
		this.unresolvedErrors = this.unresolvedErrors.filter((e) => !(e.toolName === toolName && e.key === key));
		this.unresolvedErrors.push({ toolName, key, kind, summary, seq: this.seq });
	}

	private resolveError(toolName: string, key: string): void {
		this.unresolvedErrors = this.unresolvedErrors.filter((e) => !(e.toolName === toolName && e.key === key));
	}

	private normalizePath(rawPath: string, cwd: string): string {
		if (!rawPath) return "";
		const abs = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
		const rel = path.relative(cwd, abs);
		return rel && !rel.startsWith("..") ? rel.replace(/\\/g, "/") : abs.replace(/\\/g, "/");
	}

	snapshot(): RunEvidenceSnapshot {
		return {
			userPrompt: this.userPrompt,
			filesRead: [...this.filesRead],
			filesModified: [...this.filesModified],
			commandsRun: [...this.commandsRun],
			urlsProbed: Object.fromEntries(this.urlsProbed.entries()),
			webVerified: this.webVerified,
			unresolvedErrors: [...this.unresolvedErrors],
			truncations: this.truncations.map((t) => ({ ...t })),
			assistantTexts: [...this.assistantTexts],
		};
	}
}
