/**
 * pi-guard — Active runtime behavioral middleware & Automated In-Loop Challenger for Pi.
 *
 * Layer 0 portable OSS extension (zero workspace/employer dependencies).
 * Optional workspace-specific rules load dynamically from `<cwd>/.pi/guard.rules.mjs`.
 *
 * Hooks:
 * - `input`               : resets per-turn Evidence Ledger and bounded settle retry counter
 * - `tool_call`           : blocks >2000 codemode cap inflation, caps blocking gh watch timeouts, guards minified rg, runs workspace plugin rules
 * - `tool_result`         : JSON-aware codemode structural compactor, >8KB bash spiller, edit recovery hints, updates Evidence Ledger
 * - `agent_end`           : captures final assistant reply text for settle verification
 * - `agent_before_settle` : deterministic Tier A Evidence-vs-Claim challenger + workspace plugin rules (strict maxRetries = 1, abort-safe)
 *
 * Commands:
 *   /guard [status]
 *   /guard on|off
 *   /guard strict on|off
 *   /guard challenge on|off
 *   /guard reload
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { spillLargeBashOutput } from "./bash-spiller.ts";
import { evaluateTierAChallenger, formatChallengePrompt, type ChallengeFinding } from "./challenger.ts";
import { classifyCodemodeError, compactCodemodeResult, rebuildCompactedContentBlocks } from "./codemode-compactor.ts";
import { loadGuardConfig, type GuardConfig } from "./config.ts";
import { buildEditRecoveryHint, type EditRecoveryInput } from "./edit-recovery.ts";
import { appendGuardEvent, readRecentGuardEvents, summarizeGuardEvents } from "./events.ts";
import { extractInputPathsFromCodemode, extractReadRangesFromCodemode, RunEvidenceLedger } from "./ledger.ts";
import { loadWorkspacePlugin, type GuardWorkspacePlugin } from "./plugin-loader.ts";
import { evaluateToolCallGuard } from "./tool-guards.ts";

const STATUS_KEY = "pi-guard";

function extractTextContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.filter((c): c is { type: "text"; text: string } => Boolean(c && c.type === "text" && typeof c.text === "string"))
			.map((c) => c.text)
			.join("\n");
	}
	return "";
}

function formatKb(bytes: number): string {
	return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${bytes}B`;
}

/**
 * Nested tool calls invoked from inside `codemode` (`ctx.executeTool`) carry `parentToolCallId`
 * and do NOT appear in the LLM transcript. Output-spilling hooks must skip them so `codemode`
 * scripts retain full raw `structuredContent` (e.g. `bash` `{ output, exit_code }` up to 1 MiB).
 */
export function isNestedToolCall(event: unknown): boolean {
	return Boolean(
		event &&
			typeof event === "object" &&
			typeof (event as { parentToolCallId?: unknown }).parentToolCallId === "string" &&
			(event as { parentToolCallId: string }).parentToolCallId.length > 0,
	);
}

export default function piGuard(pi: ExtensionAPI) {
	let config: GuardConfig = loadGuardConfig();
	let workspacePlugin: GuardWorkspacePlugin | null = null;
	const ledger = new RunEvidenceLedger();
	let settleRetries = 0;
	let lastAssistantReply = "";
	let sessionInterventions = 0;
	let sessionSavedBytes = 0;
	let lastChallengedRules = "";

	const getSessionId = (ctx: ExtensionContext): string | null =>
		ctx.sessionManager?.getSessionId?.() ?? null;

	const updateStatus = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		if (!config.enabled) {
			ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("dim", "guard:off"));
			return;
		}
		const savedStr = sessionSavedBytes > 0 ? ` -${formatKb(sessionSavedBytes)}` : "";
		const pluginTag = workspacePlugin ? "+ws" : "";
		const strictTag = config.escalateSevereOvershoot ? " strict" : "";
		ctx.ui.setStatus(
			STATUS_KEY,
			ctx.ui.theme.fg("dim", `guard:${sessionInterventions}${savedStr}${pluginTag}${strictTag}`),
		);
	};

	pi.on("session_start", async (_event, ctx) => {
		config = loadGuardConfig();
		workspacePlugin = await loadWorkspacePlugin(ctx.cwd);
		ledger.reset();
		settleRetries = 0;
		lastAssistantReply = "";
		sessionInterventions = 0;
		sessionSavedBytes = 0;
		updateStatus(ctx);
	});

	pi.on("input", (event) => {
		const text = typeof (event as { text?: unknown }).text === "string" ? String((event as { text?: string }).text) : "";
		ledger.reset(text);
		settleRetries = 0;
		lastChallengedRules = "";
		lastAssistantReply = "";
	});

	async function resolveConfirmDecision(
		decision: { rule?: string; title?: string; message?: string; reason?: string },
		toolName: string,
		ctx: ExtensionContext,
	): Promise<{ block: true; reason: string } | null> {
		const rule = decision.rule ?? "confirm_gate";
		const blockReason = decision.reason ?? "Blocked by pi-guard confirmation gate.";
		const canConfirm = Boolean(ctx.hasUI && typeof ctx.ui?.confirm === "function");
		if (canConfirm) {
			const approved = await ctx.ui.confirm(
				decision.title ?? "Confirm guarded action?",
				decision.message ?? blockReason,
			);
			if (approved) {
				sessionInterventions++;
				if (config.logEvents) {
					appendGuardEvent(
						{
							sessionId: getSessionId(ctx),
							hook: "tool_call",
							rule,
							toolName,
							outcome: "confirmed",
							detail: decision.title ?? "User approved guarded action",
						},
						ctx.cwd,
					);
				}
				updateStatus(ctx);
				return null;
			}
		}

		sessionInterventions++;
		if (config.logEvents) {
			appendGuardEvent(
				{
					sessionId: getSessionId(ctx),
					hook: "tool_call",
					rule,
					toolName,
					outcome: "blocked",
					detail: canConfirm ? "User declined confirmation" : "No interactive UI available (fail-closed)",
				},
				ctx.cwd,
			);
		}
		updateStatus(ctx);
		return { block: true, reason: blockReason };
	}

	pi.on("tool_call", async (event, ctx) => {
		if (!config.enabled) return;
		const input = (event.input ?? {}) as Record<string, unknown>;
		if (!isNestedToolCall(event)) {
			const followUp = ledger.detectCompactionFollowUp(event.toolName, input, ctx.cwd);
			if (followUp && config.logEvents) {
				appendGuardEvent(
					{
						sessionId: getSessionId(ctx),
						hook: "tool_call",
						rule: "codemode_compaction_followup",
						toolName: event.toolName,
						outcome: followUp.kind === "spill_read" ? "compaction_spill_read" : "compaction_reread",
						detail: `${followUp.kind}: ${followUp.matchedPath}`,
						metrics: {
							origTok: followUp.origTokens,
							truncationId: followUp.truncationId,
						},
					},
					ctx.cwd,
				);
			}
		}
		ledger.recordToolCall(event.toolName, input, ctx.cwd);

		const decision = evaluateToolCallGuard(event.toolName, input, config);
		if (decision.action === "block") {
			sessionInterventions++;
			if (config.logEvents) {
				appendGuardEvent(
					{
						sessionId: getSessionId(ctx),
						hook: "tool_call",
						rule: decision.rule ?? "blocked",
						toolName: event.toolName,
						outcome: "blocked",
						detail: decision.reason,
					},
					ctx.cwd,
				);
			}
			updateStatus(ctx);
			return { block: true, reason: decision.reason };
		}

		if (decision.action === "confirm") {
			const blocked = await resolveConfirmDecision(decision, event.toolName, ctx);
			if (blocked) return blocked;
		}

		if (decision.action === "patch") {
			sessionInterventions++;
			if (config.logEvents) {
				appendGuardEvent(
					{
						sessionId: getSessionId(ctx),
						hook: "tool_call",
						rule: decision.rule ?? "patched",
						toolName: event.toolName,
						outcome: "patched",
						detail: decision.detail,
					},
					ctx.cwd,
				);
			}
			updateStatus(ctx);
		}

		if (workspacePlugin?.onToolCall) {
			try {
				const wsDecision = workspacePlugin.onToolCall({ toolName: event.toolName, input, cwd: ctx.cwd });
				if (wsDecision?.action === "block") {
					sessionInterventions++;
					if (config.logEvents) {
						appendGuardEvent(
							{
								sessionId: getSessionId(ctx),
								hook: "tool_call",
								rule: wsDecision.rule,
								toolName: event.toolName,
								outcome: "blocked",
								detail: wsDecision.reason,
							},
							ctx.cwd,
						);
					}
					updateStatus(ctx);
					return { block: true, reason: wsDecision.reason };
				}
				if (wsDecision?.action === "confirm") {
					const blocked = await resolveConfirmDecision(wsDecision, event.toolName, ctx);
					if (blocked) return blocked;
				}
				if (wsDecision?.action === "patch") {
					sessionInterventions++;
					if (config.logEvents) {
						appendGuardEvent(
							{
								sessionId: getSessionId(ctx),
								hook: "tool_call",
								rule: wsDecision.rule,
								toolName: event.toolName,
								outcome: "patched",
								detail: wsDecision.detail,
							},
							ctx.cwd,
						);
					}
					updateStatus(ctx);
				}
			} catch {
				// Never crash Pi if a workspace plugin throws
			}
		}
	});

	pi.on("tool_result", (event, ctx) => {
		if (!config.enabled) return;
		const text = extractTextContent(event.content);
		const input = (event.input ?? {}) as Record<string, unknown>;
		ledger.recordToolResult(event.toolName, input, text, Boolean(event.isError), ctx.cwd);
		if (!text) return;

		// 1. JSON-aware codemode structural compactor (water-filling proportional budgeting)
		if (event.toolName === "codemode") {
			// Record lightweight error telemetry so pi-doctor S7 detects middleware corruption or error spikes
			if (
				config.logEvents &&
				(event.isError || text.startsWith("Script failed") || text.includes("Script error:"))
			) {
				const errInfo = classifyCodemodeError(text);
				appendGuardEvent(
					{
						sessionId: getSessionId(ctx),
						hook: "tool_result",
						rule: "codemode_runtime_error",
						toolName: "codemode",
						outcome: "codemode_error",
						detail: `${errInfo.kind}${errInfo.spillCorruption ? " (structuredContent corrupted)" : ""}`,
						metrics: {
							kind: errInfo.kind,
							spillCorruption: errInfo.spillCorruption,
						},
					},
					ctx.cwd,
				);
			}

			const codeStr = typeof input.code === "string" ? input.code : undefined;
			const detailsObj = event.details && typeof event.details === "object"
				? (event.details as Record<string, unknown>)
				: null;
			const explicitFullOutputPath =
				detailsObj && typeof detailsObj.fullOutputPath === "string" ? detailsObj.fullOutputPath : undefined;

			const compacted = compactCodemodeResult(text, config, {
				code: codeStr,
				explicitFullOutputPath,
			});
			if (compacted) {
				ledger.recordTruncation({
					id: event.toolCallId,
					origTokens: compacted.originalTokens,
					severe: compacted.severe,
					fullOutputPath: compacted.fullOutputPath,
					heaviestKeys: compacted.heaviestKeys.map((k) => k.key),
					inputPaths: extractInputPathsFromCodemode(codeStr),
					inputReadRanges: extractReadRangesFromCodemode(codeStr),
				});
				sessionInterventions++;
				sessionSavedBytes += compacted.savedBytes;
				if (config.logEvents) {
					appendGuardEvent(
						{
							sessionId: getSessionId(ctx),
							hook: "tool_result",
							rule: compacted.severe ? "codemode_severe_compaction" : "codemode_json_compaction",
							toolName: "codemode",
							savedBytes: compacted.savedBytes,
							outcome: "compacted",
							detail: `origTok=${compacted.originalTokens} compTok=${compacted.compactedTokens} budgetUtil=${compacted.budgetUtilPct}% intact=${compacted.keysIntact}/${compacted.keysTotal} severe=${compacted.severe}`,
							metrics: {
								origTok: compacted.originalTokens,
								compTok: compacted.compactedTokens,
								targetTok: compacted.targetTokens,
								budgetUtilPct: compacted.budgetUtilPct,
								keysTotal: compacted.keysTotal,
								keysIntact: compacted.keysIntact,
								keysTrimmed: compacted.keysTrimmed,
								severe: compacted.severe,
							},
						},
						ctx.cwd,
					);
				}
				updateStatus(ctx);
				return {
					content: rebuildCompactedContentBlocks(event.content, compacted.text) as any,
					...(typeof compacted.isError === "boolean" ? { isError: compacted.isError } : {}),
				};
			}
		}

		// 2. Large >8KB bash output spiller (top-level model calls ONLY — NEVER spill nested
		// `tools.bash()` calls inside `codemode`, which carry `parentToolCallId`, stay out of
		// the LLM transcript, and require intact `structuredContent` `{ output, exit_code }`.)
		if (event.toolName === "bash" && !isNestedToolCall(event)) {
			const spilled = spillLargeBashOutput(text, config, { toolCallId: event.toolCallId });
			if (spilled) {
				sessionInterventions++;
				sessionSavedBytes += spilled.savedBytes;
				if (config.logEvents) {
					appendGuardEvent(
						{
							sessionId: getSessionId(ctx),
							hook: "tool_result",
							rule: "bash_large_output_spill",
							toolName: "bash",
							savedBytes: spilled.savedBytes,
							outcome: "spilled",
							detail: `${spilled.totalLines}L -> ${spilled.spillPath}`,
						},
						ctx.cwd,
					);
				}
				updateStatus(ctx);
				return {
					content: [{ type: "text", text: spilled.text }],
				};
			}
		}

		// 3. Self-healing edit mismatch recovery hint
		if (event.toolName === "edit" && event.isError && config.enableEditRecoveryHints) {
			const hint = buildEditRecoveryHint(text, input as EditRecoveryInput, ctx.cwd);
			if (hint) {
				sessionInterventions++;
				if (config.logEvents) {
					appendGuardEvent(
						{
							sessionId: getSessionId(ctx),
							hook: "tool_result",
							rule: "edit_recovery_hint",
							toolName: "edit",
							outcome: "hinted",
							detail: `${String(input.path ?? "")}:${hint.startLine}-${hint.endLine}`,
						},
						ctx.cwd,
					);
				}
				updateStatus(ctx);
				return {
					content: [{ type: "text", text: `${text}\n${hint.hintText}` }],
					isError: true,
				};
			}
		}
	});

	pi.on("agent_end", (event) => {
		const msgs = (event as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? [];
		for (const m of msgs) {
			if (m?.role === "assistant") {
				const txt = extractTextContent(m.content);
				if (txt.trim()) {
					lastAssistantReply = txt;
					ledger.recordAssistantText(txt);
				}
			}
		}
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		if (!config.enabled || !config.enableBeforeSettleChallenger) return;
		if (ctx.signal?.aborted) return;
		if (!lastAssistantReply.trim()) return;

		const snap = ledger.snapshot();
		const findings: ChallengeFinding[] = evaluateTierAChallenger(snap, lastAssistantReply, { cwd: ctx.cwd });

		if (workspacePlugin?.onBeforeSettle) {
			try {
				const wsFindings = await workspacePlugin.onBeforeSettle({
					ledger: snap,
					finalReply: lastAssistantReply,
					cwd: ctx.cwd,
				});
				if (Array.isArray(wsFindings) && wsFindings.length > 0) {
					findings.push(...wsFindings);
				}
			} catch {
				// Never crash settle on workspace plugin failure
			}
		}

		// Only trigger continuation on concrete error-severity findings (warn-only stays silent unless paired)
		const actionable = findings.filter((f) => f.severity === "error");

		// On retry turn (maxSettleRetries reached), log post-challenge outcome without looping
		if (settleRetries >= config.maxSettleRetries) {
			if (lastChallengedRules && config.logEvents) {
				appendGuardEvent(
					{
						sessionId: getSessionId(ctx),
						hook: "agent_before_settle",
						rule: lastChallengedRules,
						outcome: actionable.length === 0 ? "challenge_resolved" : "challenge_unresolved",
						detail:
							actionable.length === 0
								? "Resolved on retry turn"
								: `Still failing: ${actionable.map((f) => f.rule).join("+")}`,
					},
					ctx.cwd,
				);
				lastChallengedRules = "";
			}
			return;
		}

		if (actionable.length === 0) return;

		settleRetries++;
		sessionInterventions++;
		lastChallengedRules = actionable.map((f) => f.rule).join("+");
		if (config.logEvents) {
			appendGuardEvent(
				{
					sessionId: getSessionId(ctx),
					hook: "agent_before_settle",
					rule: lastChallengedRules,
					outcome: "challenged",
					detail: actionable.map((f) => f.reason).join(" | ").slice(0, 260),
				},
				ctx.cwd,
			);
		}
		updateStatus(ctx);

		const existingEntries = Array.isArray((event as { entries?: unknown[] }).entries)
			? (event as { entries: unknown[] }).entries
			: [];

		return {
			entries: [
				...existingEntries,
				{
					type: "custom_message",
					customType: "pi-guard-challenge",
					content: formatChallengePrompt(actionable),
					display: false,
				},
			],
			continue: true,
		};
	});

	pi.registerCommand("guard", {
		description: "Inspect or toggle pi-guard runtime middleware (/guard [status|on|off|strict on|off|challenge on|off|reload])",
		handler: async (args, ctx) => {
			const parts = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
			const sub = parts[0] ?? "status";

			if (sub === "on") {
				config.enabled = true;
				updateStatus(ctx);
				ctx.ui.notify("pi-guard enabled", "info");
				return;
			}
			if (sub === "off") {
				config.enabled = false;
				updateStatus(ctx);
				ctx.ui.notify("pi-guard paused for this session", "info");
				return;
			}
			if (sub === "strict") {
				config.escalateSevereOvershoot = parts[1] !== "off";
				updateStatus(ctx);
				ctx.ui.notify(
					`pi-guard severe codemode overshoot escalation: ${config.escalateSevereOvershoot ? "ON (isError)" : "OFF (warn)"}`,
					"info",
				);
				return;
			}
			if (sub === "challenge") {
				config.enableBeforeSettleChallenger = parts[1] !== "off";
				updateStatus(ctx);
				ctx.ui.notify(
					`pi-guard agent_before_settle challenger: ${config.enableBeforeSettleChallenger ? "ON" : "OFF"}`,
					"info",
				);
				return;
			}
			if (sub === "reload") {
				config = loadGuardConfig();
				workspacePlugin = await loadWorkspacePlugin(ctx.cwd);
				updateStatus(ctx);
				ctx.ui.notify(
					`pi-guard config reloaded (workspace plugin: ${workspacePlugin ? workspacePlugin.name ?? "loaded" : "none"})`,
					"info",
				);
				return;
			}

			const recent = readRecentGuardEvents(ctx.cwd, 3);
			const sum = summarizeGuardEvents(recent);
			const ruleList = Object.entries(sum.byRule)
				.map(([k, v]) => `${k}=${v}`)
				.join(", ");
			ctx.ui.notify(
				`pi-guard ${config.enabled ? "ON" : "OFF"} (challenger:${config.enableBeforeSettleChallenger ? "ON" : "OFF"}, ws:${workspacePlugin?.name ?? "none"}) | session: ${sessionInterventions} (-${formatKb(sessionSavedBytes)}) | 3d: ${sum.total} (-${formatKb(sum.savedBytes)})${ruleList ? ` [${ruleList}]` : ""}`,
				"info",
			);
		},
	});
}
