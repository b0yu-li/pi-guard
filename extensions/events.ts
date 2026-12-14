import fs from "node:fs";
import path from "node:path";

export interface GuardEvent {
	ts: string;
	sessionId?: string | null;
	hook: "tool_call" | "tool_result" | "agent_before_settle";
	rule: string;
	toolName?: string;
	savedBytes?: number;
	outcome:
		| "blocked"
		| "confirmed"
		| "patched"
		| "compacted"
		| "compaction_reread"
		| "compaction_spill_read"
		| "codemode_error"
		| "spilled"
		| "hinted"
		| "challenged"
		| "challenge_resolved"
		| "challenge_unresolved";
	detail?: string;
	metrics?: Record<string, number | string | boolean>;
}

export interface GuardSummary {
	total: number;
	savedBytes: number;
	byRule: Record<string, number>;
	byOutcome: Record<string, number>;
}

export function resolveEventsPath(cwd = process.cwd()): string {
	return path.join(cwd, ".pi", "pi-guard", "events.jsonl");
}

export function appendGuardEvent(
	event: Omit<GuardEvent, "ts"> & { ts?: string },
	cwd = process.cwd(),
): void {
	try {
		const filePath = resolveEventsPath(cwd);
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		const entry: GuardEvent = {
			ts: event.ts ?? new Date().toISOString(),
			...(event.sessionId ? { sessionId: event.sessionId } : {}),
			hook: event.hook,
			rule: event.rule,
			...(event.toolName ? { toolName: event.toolName } : {}),
			...(typeof event.savedBytes === "number" ? { savedBytes: event.savedBytes } : {}),
			outcome: event.outcome,
			...(event.detail ? { detail: event.detail } : {}),
			...(event.metrics && Object.keys(event.metrics).length > 0 ? { metrics: event.metrics } : {}),
		};
		fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, "utf8");
	} catch {
		// Never break tool execution due to telemetry I/O errors
	}
}

export function summarizeGuardEvents(events: GuardEvent[]): GuardSummary {
	const byRule: Record<string, number> = {};
	const byOutcome: Record<string, number> = {};
	let savedBytes = 0;

	for (const ev of events) {
		byRule[ev.rule] = (byRule[ev.rule] ?? 0) + 1;
		byOutcome[ev.outcome] = (byOutcome[ev.outcome] ?? 0) + 1;
		if (typeof ev.savedBytes === "number" && ev.savedBytes > 0) {
			savedBytes += ev.savedBytes;
		}
	}

	return {
		total: events.length,
		savedBytes,
		byRule,
		byOutcome,
	};
}

export function readRecentGuardEvents(
	cwd = process.cwd(),
	days = 3,
	nowMs = Date.now(),
): GuardEvent[] {
	const filePath = resolveEventsPath(cwd);
	if (!fs.existsSync(filePath)) return [];
	const cutoffMs = nowMs - days * 24 * 60 * 60 * 1000;
	const out: GuardEvent[] = [];
	try {
		const lines = fs.readFileSync(filePath, "utf8").split("\n").filter(Boolean);
		for (const line of lines) {
			try {
				const parsed = JSON.parse(line) as GuardEvent;
				const tsMs = Date.parse(parsed.ts);
				if (!Number.isNaN(tsMs) && tsMs >= cutoffMs) {
					out.push(parsed);
				}
			} catch {
				// Ignore malformed JSONL rows
			}
		}
	} catch {
		return [];
	}
	return out;
}
