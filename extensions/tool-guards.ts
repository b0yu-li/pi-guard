import type { GuardConfig } from "./config.ts";

export interface AppliedToolPatch {
	rule: string;
	detail: string;
}

export interface ToolCallGuardDecision {
	action: "allow" | "block" | "patch";
	rule?: string;
	reason?: string;
	detail?: string;
	patches?: AppliedToolPatch[];
}

export function evaluateToolCallGuard(
	toolName: string,
	input: Record<string, unknown>,
	config: GuardConfig,
): ToolCallGuardDecision {
	if (!config.enabled) return { action: "allow" };

	if (toolName === "bash" && typeof input.command === "string") {
		const patches: AppliedToolPatch[] = [];

		// 1. Cap blocking gh pr checks --watch / gh run watch timeouts to prevent 300s-900s stalls
		if (/\bgh\s+(?:pr\s+checks\b[^\n]*--watch|run\s+watch)\b/.test(input.command)) {
			const currentTimeout = typeof input.timeout === "number" ? input.timeout : null;
			if (currentTimeout === null || currentTimeout > config.watchTimeoutCapSeconds) {
				input.timeout = config.watchTimeoutCapSeconds;
				patches.push({
					rule: "watch_timeout_cap",
					detail: `Capped blocking gh watch timeout (${currentTimeout ?? "none"}s -> ${config.watchTimeoutCapSeconds}s)`,
				});
			}
		}

		// 2. Inject --max-columns on simple rg invocations targeting minified dist/ or node_modules/
		if (
			config.enableRgColumnGuard &&
			/(?:^|\s)rg\s+/.test(input.command) &&
			/(?:node_modules|\/dist\/|dist\/|chunks\/)/.test(input.command) &&
			!/--max-columns\b/.test(input.command) &&
			!/--files-with-matches|-l\b/.test(input.command)
		) {
			input.command = input.command.replace(/(^|\s)rg(\s+)/, "$1rg --max-columns 200 --max-columns-preview$2");
			patches.push({
				rule: "rg_minified_column_guard",
				detail: "Injected --max-columns 200 --max-columns-preview on rg over dist/node_modules",
			});
		}

		if (patches.length > 0) {
			return {
				action: "patch",
				rule: patches[0].rule,
				detail: patches.map((p) => p.detail).join("; "),
				patches,
			};
		}
	}

	return { action: "allow" };
}
