import { parseCodemodeCapFromCode } from "./codemode-compactor.ts";
import type { GuardConfig } from "./config.ts";

export interface ToolCallGuardDecision {
	action: "allow" | "block" | "patch";
	rule?: string;
	reason?: string;
	detail?: string;
}

export function evaluateToolCallGuard(
	toolName: string,
	input: Record<string, unknown>,
	config: GuardConfig,
): ToolCallGuardDecision {
	if (!config.enabled) return { action: "allow" };

	// 1. Block codemode max_output_tokens inflation (> maxCodemodeTokens)
	if (toolName === "codemode" && typeof input.code === "string") {
		const cap = parseCodemodeCapFromCode(input.code);
		if (cap !== null && cap > config.maxCodemodeTokens) {
			return {
				action: "block",
				rule: "codemode_cap_ceiling",
				reason: `Blocked by pi-guard: max_output_tokens (${cap}) exceeds ${config.maxCodemodeTokens}. Project/slice the result inside JS instead of inflating the output ceiling.`,
			};
		}
		return { action: "allow" };
	}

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
	}

	return { action: "allow" };
}
