import { DEFAULT_MAX_AGENT_RETRY_DELAY_MS, type RetryPolicy } from "@earendil-works/pi-ai";
import type { CompactionSettings } from "./compaction/compaction.ts";
import type { ToolResultCapOverride, ToolResultCapSettings } from "./utils/tool-result-cap.ts";

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
	enabled: true,
	maxRetries: 3,
	baseDelayMs: 1_000,
	maxAgentDelayMs: DEFAULT_MAX_AGENT_RETRY_DELAY_MS,
};

export function validateToolNames(tools: readonly { name: string }[]): void {
	const names = new Set<string>();
	for (const tool of tools) {
		if (names.has(tool.name)) throw new TypeError(`Duplicate tool name: ${JSON.stringify(tool.name)}`);
		names.add(tool.name);
	}
}

export function validateRetryPolicy(policy: RetryPolicy): void {
	if (
		!Number.isSafeInteger(policy.maxRetries) ||
		policy.maxRetries < 0 ||
		policy.maxRetries === Number.MAX_SAFE_INTEGER ||
		!Number.isSafeInteger(policy.baseDelayMs) ||
		policy.baseDelayMs < 0 ||
		(policy.maxAgentDelayMs !== undefined &&
			(!Number.isSafeInteger(policy.maxAgentDelayMs) || policy.maxAgentDelayMs < 0))
	) {
		throw new RangeError("Retry policy values must be finite non-negative safe integers");
	}
}

export function validateCompactionSettings(settings: CompactionSettings): void {
	if (
		!Number.isSafeInteger(settings.reserveTokens) ||
		settings.reserveTokens < 0 ||
		!Number.isSafeInteger(settings.keepRecentTokens) ||
		settings.keepRecentTokens < 0
	) {
		throw new RangeError("Compaction token counts must be finite non-negative safe integers");
	}
	if (
		settings.thresholdRatio !== undefined &&
		(!Number.isFinite(settings.thresholdRatio) || settings.thresholdRatio <= 0 || settings.thresholdRatio > 1)
	) {
		throw new RangeError("Compaction thresholdRatio must be a finite number in (0, 1]");
	}
	if (
		settings.triggerTokens !== undefined &&
		(!Number.isSafeInteger(settings.triggerTokens) || settings.triggerTokens <= 0)
	) {
		throw new RangeError("Compaction triggerTokens must be a positive safe integer");
	}
	if (
		settings.summaryMaxTokens !== undefined &&
		(!Number.isSafeInteger(settings.summaryMaxTokens) || settings.summaryMaxTokens <= 0)
	) {
		throw new RangeError("Compaction summaryMaxTokens must be a positive safe integer");
	}
	if (
		settings.tokenEstimator !== undefined &&
		settings.tokenEstimator !== "default" &&
		settings.tokenEstimator !== "cjk-aware"
	) {
		throw new TypeError(`Invalid compaction tokenEstimator: ${JSON.stringify(settings.tokenEstimator)}`);
	}
}

function validateToolResultCapFields(fields: ToolResultCapOverride, prefix: string): void {
	if (fields.enabled !== undefined && typeof fields.enabled !== "boolean") {
		throw new TypeError(`${prefix}.enabled must be a boolean`);
	}
	if (
		fields.maxWeightedChars !== undefined &&
		(!Number.isSafeInteger(fields.maxWeightedChars) || fields.maxWeightedChars <= 0)
	) {
		throw new RangeError(`${prefix}.maxWeightedChars must be a positive safe integer`);
	}
	if (
		fields.headShare !== undefined &&
		(!Number.isFinite(fields.headShare) || fields.headShare < 0 || fields.headShare > 1)
	) {
		throw new RangeError(`${prefix}.headShare must be a finite number in [0, 1]`);
	}
	if (
		fields.smallPartChars !== undefined &&
		(!Number.isSafeInteger(fields.smallPartChars) || fields.smallPartChars < 0)
	) {
		throw new RangeError(`${prefix}.smallPartChars must be a non-negative safe integer`);
	}
}

export function validateToolResultCapSettings(settings: ToolResultCapSettings | undefined): void {
	if (settings === undefined) return;
	validateToolResultCapFields(settings, "toolResultCap");
	if (settings.onTruncate !== undefined && typeof settings.onTruncate !== "function") {
		throw new TypeError("toolResultCap.onTruncate must be a function");
	}
	if (settings.tools !== undefined) {
		if (typeof settings.tools !== "object" || settings.tools === null || Array.isArray(settings.tools)) {
			throw new TypeError("toolResultCap.tools must be a plain object keyed by tool name");
		}
		for (const [toolName, override] of Object.entries(settings.tools)) {
			if (typeof override !== "object" || override === null || Array.isArray(override)) {
				throw new TypeError(`toolResultCap.tools[${JSON.stringify(toolName)}] must be an object`);
			}
			validateToolResultCapFields(override, `toolResultCap.tools[${JSON.stringify(toolName)}]`);
		}
	}
}

export function validateMaxTurns(maxTurns: number | undefined): void {
	if (maxTurns !== undefined && (!Number.isSafeInteger(maxTurns) || maxTurns < 1)) {
		throw new RangeError("maxTurns must be a positive safe integer");
	}
}
