import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface GuardConfig {
	enabled: boolean;
	bashSpillThresholdChars: number;
	bashHeadLines: number;
	bashTailLines: number;
	watchTimeoutCapSeconds: number;
	enableEditRecoveryHints: boolean;
	enableRgColumnGuard: boolean;
	requireConfirmOnMainMerge: boolean;
	enableBeforeSettleChallenger: boolean;
	maxSettleRetries: number;
	logEvents: boolean;
}

export const DEFAULT_GUARD_CONFIG: GuardConfig = {
	enabled: true,
	bashSpillThresholdChars: 8000,
	bashHeadLines: 35,
	bashTailLines: 35,
	watchTimeoutCapSeconds: 180,
	enableEditRecoveryHints: true,
	enableRgColumnGuard: true,
	requireConfirmOnMainMerge: true,
	enableBeforeSettleChallenger: true,
	maxSettleRetries: 1,
	logEvents: true,
};

export function resolveConfigPath(homeDir = os.homedir()): string {
	return path.join(homeDir, ".pi", "agent", "pi-guard.json");
}

export function loadGuardConfig(configPath = resolveConfigPath()): GuardConfig {
	if (!fs.existsSync(configPath)) {
		return { ...DEFAULT_GUARD_CONFIG };
	}
	try {
		const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { ...DEFAULT_GUARD_CONFIG };
		}
		return { ...DEFAULT_GUARD_CONFIG, ...parsed };
	} catch {
		return { ...DEFAULT_GUARD_CONFIG };
	}
}
