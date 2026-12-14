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

export interface TruncationRecord {
	id: string;
	origTokens: number;
	severe: boolean;
	fullOutputPath: string | null;
	readBack: boolean;
	heaviestKeys: string[];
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
		this.truncations.push({ ...record, readBack: false });
	}

	markTruncationReadBack(toolName: string, input: Record<string, unknown>): void {
		if (this.truncations.length === 0) return;
		const rawBlob =
			toolName === "read" && typeof input.path === "string"
				? input.path
				: toolName === "codemode" && typeof input.code === "string"
					? input.code
					: toolName === "bash" && typeof input.command === "string"
						? input.command
						: "";
		if (!rawBlob) return;
		for (const rec of this.truncations) {
			if (rec.fullOutputPath && rawBlob.includes(rec.fullOutputPath)) {
				rec.readBack = true;
			}
		}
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
