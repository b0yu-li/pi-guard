import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ChallengeFinding } from "./challenger.ts";
import type { RunEvidenceSnapshot } from "./ledger.ts";

export interface WorkspaceToolCallDecision {
	action: "block" | "patch" | "confirm";
	rule: string;
	title?: string;
	message?: string;
	reason?: string;
	detail?: string;
}

export interface GuardWorkspacePlugin {
	name?: string;
	onToolCall?: (ctx: {
		toolName: string;
		input: Record<string, unknown>;
		cwd: string;
	}) => WorkspaceToolCallDecision | null | undefined;
	onBeforeSettle?: (ctx: {
		ledger: RunEvidenceSnapshot;
		finalReply: string;
		cwd: string;
	}) => ChallengeFinding[] | Promise<ChallengeFinding[]>;
}

export function resolveWorkspacePluginPath(cwd = process.cwd()): string {
	return path.join(cwd, ".pi", "guard.rules.mjs");
}

export async function loadWorkspacePlugin(cwd = process.cwd()): Promise<GuardWorkspacePlugin | null> {
	const pluginPath = resolveWorkspacePluginPath(cwd);
	if (!fs.existsSync(pluginPath)) return null;
	try {
		const realPath = fs.realpathSync(pluginPath);
		const url = `${pathToFileURL(realPath).href}?t=${Date.now()}`;
		const mod = await import(url);
		const plugin = (mod.default ?? mod) as GuardWorkspacePlugin;
		if (!plugin || typeof plugin !== "object") return null;
		return plugin;
	} catch {
		return null;
	}
}
