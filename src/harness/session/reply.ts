import type { Context } from "../context.ts";
import { isContextMessage } from "./context.ts";
import type { Entry, MessageEntry } from "./types.ts";

/** Minimal single-entry lookup surface accepted by `resolveOperationReplyEntry`. */
export interface SessionEntryLookup {
	getEntry(id: string, context: Context): Promise<Entry | undefined>;
}

export interface OperationReplyBounds {
	readonly tipId: string | null | undefined;
	readonly fromTipId?: string | null | undefined;
}

const DEFAULT_MAX_COMPACTION_HOPS = 16;

/**
 * Walk back from an operation's `tipId` across any trailing `compaction` entries
 * committed during the run (e.g. an in-run threshold compaction at `may_finish`),
 * stopping before `fromTipId` so a no-op turn never returns an earlier turn's entry.
 * `branch_summary` entries are not skipped because prompt runs never commit one.
 */
export async function resolveOperationReplyEntry(
	session: SessionEntryLookup,
	bounds: OperationReplyBounds,
	context: Context,
	options?: { maxCompactionHops?: number },
): Promise<Entry | undefined> {
	const { tipId, fromTipId } = bounds;
	if (!tipId || tipId === fromTipId) return undefined;
	const maxHops = options?.maxCompactionHops ?? DEFAULT_MAX_COMPACTION_HOPS;
	let currentId: string | null = tipId;
	let hops = 0;
	while (currentId !== null && currentId !== fromTipId) {
		const entry = await session.getEntry(currentId, context);
		if (entry === undefined) return undefined;
		if (entry.type !== "compaction") return entry;
		hops += 1;
		if (hops > maxHops) return undefined;
		currentId = entry.parentId;
	}
	return undefined;
}

type AssistantReplyMessage = Extract<MessageEntry["message"], { role: "assistant" }> & {
	stopReason: Exclude<
		Extract<MessageEntry["message"], { role: "assistant" }>["stopReason"],
		"error" | "aborted" | "deferred"
	>;
};

export type OperationReplyEntry =
	| (MessageEntry & { message: AssistantReplyMessage })
	| (MessageEntry & {
			terminate: true;
			message: Extract<MessageEntry["message"], { role: "toolResult" }>;
	  });

/**
 * Whether `entry` is a valid completed prompt-run reply: either a context-eligible
 * assistant message entry (excluding `error`, `aborted`, and `deferred` stop reasons),
 * or a `toolResult` message entry marked `terminate: true`.
 */
export function isOperationReplyEntry(entry: Entry | undefined): entry is OperationReplyEntry {
	if (entry?.type !== "message") return false;
	if (entry.message.role === "assistant") return isContextMessage(entry.message);
	return entry.terminate === true && entry.message.role === "toolResult";
}
