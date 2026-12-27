import type { AgentToolResult } from "../../types.ts";
import type { Context } from "../context.ts";

/** Payload passed to `ToolResultCapSettings.onTruncate` after capping oversized output. */
export interface ToolResultTruncatedEvent {
	readonly lane: string;
	readonly runId: string;
	readonly toolCallId: string;
	readonly toolName: string;
	readonly originalContent: AgentToolResult<unknown>["content"];
	readonly cappedContent: AgentToolResult<unknown>["content"];
	readonly originalChars: number;
	readonly originalWeightedChars: number;
	readonly cappedChars: number;
}

/** Optional adjustment returned by `ToolResultCapSettings.onTruncate`. */
export interface ToolResultTruncateEffect {
	/** Optional trailing note appended after capping (applied even when `content` is also provided). */
	readonly note?: string;
	/** Optional replacement content; re-capped against `ToolResultCapSettings` before persistence so the size backstop cannot be bypassed. */
	readonly content?: AgentToolResult<unknown>["content"];
}

/** Overridable tool-result cap settings (used globally and per tool). */
export interface ToolResultCapOverride {
	/** Whether to enforce the backstop before persisting tool results. Defaults to `true`. */
	enabled?: boolean;
	/** Combined CJK-aware weighted character budget (ASCII weight 1, non-ASCII weight 5). */
	maxWeightedChars?: number;
	/** Fraction of each clipped text block retained from the start (remainder from the end). */
	headShare?: number;
	/** Text parts at or below this weighted size are never clipped unless small parts alone exceed budget. */
	smallPartChars?: number;
}

/** Configuration for the pre-persistence tool result size backstop. */
export interface ToolResultCapSettings extends ToolResultCapOverride {
	/** Optional per-tool overrides keyed by tool name (`enabled: false` disables capping for that tool). */
	tools?: Readonly<Record<string, ToolResultCapOverride>>;
	/**
	 * Optional callback invoked when a tool result is truncated (e.g. to spill full output or log).
	 * `context.abortSignal` is bound to the active drive's cancellation signal; slow callbacks are
	 * abandoned on operation abort (falling back to the capped content).
	 */
	onTruncate?: (
		event: ToolResultTruncatedEvent,
		context: Context,
	) =>
		| Promise<ToolResultTruncateEffect | undefined | void>
		| ToolResultTruncateEffect
		| undefined
		| void;
}

/** Resolve effective cap settings for one tool name, returning `undefined` when capping is disabled. */
export function resolveToolResultCapSettings(
	settings: ToolResultCapSettings | undefined,
	toolName: string,
): ToolResultCapSettings | undefined {
	if (settings === undefined) return undefined;
	const override = settings.tools && Object.hasOwn(settings.tools, toolName) ? settings.tools[toolName] : undefined;
	const merged: ToolResultCapSettings = { ...settings, ...override, tools: undefined };
	return merged.enabled === false ? undefined : merged;
}

/** Default tool-result size backstop (~25k CJK-aware estimated tokens). */
export const DEFAULT_TOOL_RESULT_CAP_SETTINGS = {
	enabled: true,
	maxWeightedChars: 100_000,
	headShare: 0.4,
	smallPartChars: 1_000,
} as const;

/** Diagnostic size measurements for a tool result's text content. */
export interface ToolResultMeasurement {
	chars: number;
	charsDiv4Tokens: number;
	cjkEstimatedTokens: number;
}

/** Result of applying the tool-result size cap to a content array. */
export interface ToolResultCapResult {
	content: AgentToolResult<unknown>["content"];
	truncated: boolean;
	originalChars: number;
	originalWeightedChars: number;
}

const NON_ASCII_WEIGHT = 5;

function charWeight(text: string, index: number): number {
	return text.charCodeAt(index) < 128 ? 1 : NON_ASCII_WEIGHT;
}

function weightedLength(text: string): number {
	let weight = 0;
	for (let i = 0; i < text.length; i += 1) {
		weight += charWeight(text, i);
	}
	return weight;
}

function sliceHeadTail(text: string, contentBudget: number, headShare: number): { headEnd: number; tailStart: number } {
	const headBudget = Math.floor(contentBudget * headShare);
	const tailBudget = contentBudget - headBudget;

	let headEnd = 0;
	let headWeight = 0;
	while (headEnd < text.length) {
		const w = charWeight(text, headEnd);
		if (headWeight + w > headBudget) break;
		headWeight += w;
		headEnd += 1;
	}
	if (headEnd > 0 && headEnd < text.length) {
		const prev = text.charCodeAt(headEnd - 1);
		if (prev >= 0xd800 && prev <= 0xdbff) headEnd -= 1;
	}

	let tailStart = text.length;
	let tailWeight = 0;
	while (tailStart > headEnd) {
		const w = charWeight(text, tailStart - 1);
		if (tailWeight + w > tailBudget) break;
		tailWeight += w;
		tailStart -= 1;
	}
	if (tailStart < text.length && tailStart > headEnd) {
		const curr = text.charCodeAt(tailStart);
		if (curr >= 0xdc00 && curr <= 0xdfff) tailStart += 1;
	}

	return { headEnd, tailStart };
}

function tryNoticeClip(
	text: string,
	originalWeight: number,
	maxWeight: number,
	headShare: number,
	formatNotice: (omitted: number) => string,
): string | undefined {
	const estimatedNoticeWeight = weightedLength(formatNotice(text.length));
	const contentBudget = maxWeight - estimatedNoticeWeight;
	if (contentBudget <= 0) return undefined;
	const { headEnd, tailStart } = sliceHeadTail(text, contentBudget, headShare);
	if (headEnd >= tailStart) return undefined;
	const candidate = `${text.slice(0, headEnd)}${formatNotice(tailStart - headEnd)}${text.slice(tailStart)}`;
	const candidateWeight = weightedLength(candidate);
	return candidateWeight <= maxWeight && candidateWeight < originalWeight ? candidate : undefined;
}

function clipByWeight(text: string, maxWeight: number, headShare: number): string {
	const originalWeight = weightedLength(text);
	if (originalWeight <= maxWeight) return text;
	if (maxWeight <= 0) return "";

	const full = tryNoticeClip(
		text,
		originalWeight,
		maxWeight,
		headShare,
		(omitted) =>
			`\n\n… [${omitted} chars omitted: tool output exceeded ` +
			`${maxWeight} weighted chars. Narrow the command or query to see the middle.]\n\n`,
	);
	if (full !== undefined) return full;

	const compact = tryNoticeClip(
		text,
		originalWeight,
		maxWeight,
		headShare,
		(omitted) => `\n…[${omitted} chars omitted]\n`,
	);
	if (compact !== undefined) return compact;

	const { headEnd, tailStart } = sliceHeadTail(text, maxWeight, headShare);
	return `${text.slice(0, headEnd)}${text.slice(tailStart)}`;
}

/** Measure raw character length and token estimates for text blocks in a tool result. */
export function measureToolResultContent(content: AgentToolResult<unknown>["content"]): ToolResultMeasurement {
	let chars = 0;
	let weight = 0;
	for (const part of content) {
		if (part.type !== "text") continue;
		chars += part.text.length;
		weight += weightedLength(part.text);
	}
	return {
		chars,
		charsDiv4Tokens: Math.ceil(chars / 4),
		cjkEstimatedTokens: Math.ceil(weight / 4),
	};
}

/**
 * Cap text blocks in a tool result so their combined CJK-aware weighted length stays within
 * `maxWeightedChars`. Small text parts survive whole; large text parts share the remaining
 * budget proportionally with UTF-16 surrogate-pair-safe head+tail clipping. Images pass through.
 */
export function capToolResultContent(
	content: AgentToolResult<unknown>["content"],
	settings?: ToolResultCapSettings,
): ToolResultCapResult {
	let originalChars = 0;
	let totalWeight = 0;
	let smallWeight = 0;
	const smallPartChars = settings?.smallPartChars ?? DEFAULT_TOOL_RESULT_CAP_SETTINGS.smallPartChars;
	const maxWeightedChars = settings?.maxWeightedChars ?? DEFAULT_TOOL_RESULT_CAP_SETTINGS.maxWeightedChars;
	const headShare = settings?.headShare ?? DEFAULT_TOOL_RESULT_CAP_SETTINGS.headShare;

	const weights = new Map<object, number>();
	for (const part of content) {
		if (part.type !== "text") continue;
		originalChars += part.text.length;
		const w = weightedLength(part.text);
		weights.set(part, w);
		totalWeight += w;
		if (w <= smallPartChars) smallWeight += w;
	}

	if (settings?.enabled === false || totalWeight <= maxWeightedChars) {
		return {
			content,
			truncated: false,
			originalChars,
			originalWeightedChars: totalWeight,
		};
	}

	const largeWeight = totalWeight - smallWeight;
	const preserveSmallParts = largeWeight > 0 && smallWeight < maxWeightedChars;
	const budget = preserveSmallParts ? maxWeightedChars - smallWeight : maxWeightedChars;
	const weightBase = preserveSmallParts ? largeWeight : totalWeight;
	let truncated = false;
	const nextContent = content.map((part) => {
		if (part.type !== "text") return part;
		const w = weights.get(part) ?? 0;
		if (preserveSmallParts && w <= smallPartChars) return part;
		const share = Math.floor((budget * w) / weightBase);
		if (w <= share) return part;
		const clipped = clipByWeight(part.text, share, headShare);
		if (clipped !== part.text) truncated = true;
		return clipped === part.text ? part : { ...part, text: clipped };
	});

	return {
		content: nextContent,
		truncated,
		originalChars,
		originalWeightedChars: totalWeight,
	};
}

/** Append a trailing text note to tool result content (joining onto the last text block when present). */
export function appendToolResultNote(
	content: AgentToolResult<unknown>["content"],
	note: string,
): AgentToolResult<unknown>["content"] {
	const next = [...content];
	for (let i = next.length - 1; i >= 0; i -= 1) {
		const part = next[i];
		if (part?.type === "text") {
			next[i] = { ...part, text: `${part.text}\n\n${note}` };
			return next;
		}
	}
	next.push({ type: "text", text: note });
	return next;
}
