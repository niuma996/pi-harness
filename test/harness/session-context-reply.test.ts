import { InMemoryTelemetryContext } from "@earendil-works/pi-telemetry";
import { describe, expect, it } from "vitest";
import {
	BACKGROUND_CONTEXT,
	buildContextEntries,
	buildSessionContext,
	type Entry,
	isContextMessage,
	isOperationReplyEntry,
	resolveOperationReplyEntry,
	sessionEntryToContextMessages,
	withModelTelemetry,
	withTelemetryContext,
} from "../../src/index.ts";
import {
	buildContextEntries as sessionBuildContextEntries,
	buildSessionContext as sessionBuildSessionContext,
	isContextMessage as sessionIsContextMessage,
	isOperationReplyEntry as sessionIsOperationReplyEntry,
	resolveOperationReplyEntry as sessionResolveOperationReplyEntry,
	sessionEntryToContextMessages as sessionEntryToMessages,
} from "../../src/harness/session/index.ts";
import type { AgentMessage } from "../../src/types.ts";

const baseUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const assistantMessage = (
	stopReason: "stop" | "length" | "error" | "aborted" | "deferred" = "stop",
): AgentMessage => ({
	role: "assistant",
	content: [{ type: "text", text: "ok" }],
	api: "faux",
	provider: "faux",
	model: "faux-1",
	usage: baseUsage,
	stopReason,
	timestamp: 1,
});

const userMessage: AgentMessage = {
	role: "user",
	content: [{ type: "text", text: "hello" }],
	timestamp: 0,
};

const toolResultMessage: AgentMessage = {
	role: "toolResult",
	toolCallId: "tc-1",
	toolName: "askUser",
	content: [{ type: "text", text: "question" }],
	isError: false,
	timestamp: 2,
};

describe("public session context exports", () => {
	it("re-exports the same helpers from root and ./harness/session", () => {
		expect(buildContextEntries).toBe(sessionBuildContextEntries);
		expect(buildSessionContext).toBe(sessionBuildSessionContext);
		expect(isContextMessage).toBe(sessionIsContextMessage);
		expect(sessionEntryToContextMessages).toBe(sessionEntryToMessages);
		expect(resolveOperationReplyEntry).toBe(sessionResolveOperationReplyEntry);
		expect(isOperationReplyEntry).toBe(sessionIsOperationReplyEntry);
	});

	it("filters non-context assistant stop reasons", () => {
		expect(isContextMessage(userMessage)).toBe(true);
		expect(isContextMessage(assistantMessage("stop"))).toBe(true);
		expect(isContextMessage(assistantMessage("error"))).toBe(false);
		expect(isContextMessage(assistantMessage("aborted"))).toBe(false);
		expect(isContextMessage(assistantMessage("deferred"))).toBe(false);
	});

	it("cuts history at the newest compaction and projects entries with custom projectors", async () => {
		const entries: Entry[] = [
			{ id: "u0", parentId: null, seq: 1, timestamp: 1, type: "message", message: userMessage },
			{
				id: "c1",
				parentId: "u0",
				seq: 2,
				timestamp: 2,
				type: "compaction",
				summary: "summary",
				retainedTail: [assistantMessage("stop"), assistantMessage("error")],
				tokensBefore: 100,
				fromHook: false,
			},
			{
				id: "b1",
				parentId: "c1",
				seq: 3,
				timestamp: 3,
				type: "branch_summary",
				fromId: "u0",
				summary: "branch",
				fromHook: false,
			},
			{
				id: "x1",
				parentId: "b1",
				seq: 4,
				timestamp: 4,
				type: "custom",
				customType: "note",
				data: "hello note",
			},
			{ id: "a1", parentId: "x1", seq: 5, timestamp: 5, type: "message", message: assistantMessage("aborted") },
		];

		expect(buildContextEntries(entries).map((entry) => entry.id)).toEqual(["c1", "b1", "x1", "a1"]);
		expect(sessionEntryToContextMessages(entries[1]!)).toHaveLength(2);
		expect(sessionEntryToContextMessages(entries[2]!)).toHaveLength(1);
		expect(sessionEntryToContextMessages(entries[3]!)).toEqual([]);
		expect(sessionEntryToContextMessages(entries[4]!)).toEqual([]);

		const projected = await buildSessionContext(
			entries,
			{
				entryProjectors: {
					note: (entry) => [{ role: "user", content: String(entry.data), timestamp: entry.timestamp }],
				},
			},
			BACKGROUND_CONTEXT,
		);
		expect(projected).toHaveLength(4);
		expect(projected[0]?.role).toBe("compactionSummary");
		expect(projected[1]?.role).toBe("assistant");
		expect(projected[2]?.role).toBe("branchSummary");
		expect(projected[3]).toEqual({ role: "user", content: "hello note", timestamp: 4 });
	});
});

describe("withModelTelemetry", () => {
	it("passes through unchanged when no recorder is attached", async () => {
		const seen = await withModelTelemetry(BACKGROUND_CONTEXT, async (ctx) => ctx);
		expect(seen).toBe(BACKGROUND_CONTEXT);
	});

	it("opens a pi.harness.model_request span when a recorder is attached", async () => {
		const recorder = new InMemoryTelemetryContext();
		const ctx = withTelemetryContext(recorder, BACKGROUND_CONTEXT);
		const result = await withModelTelemetry(ctx, async (requestCtx) => {
			expect(requestCtx.telemetry).not.toBe(ctx.telemetry);
			return "done";
		});
		expect(result).toBe("done");
		expect(recorder.getSpans().map((span) => span.name)).toContain("pi.harness.model_request");
	});
});

describe("resolveOperationReplyEntry and isOperationReplyEntry", () => {
	const storeReader = (entries: Record<string, Entry>) => ({
		getEntry: async (id: string) => entries[id],
	});

	it("classifies valid and invalid reply entries", () => {
		const base = { id: "e1", parentId: null, seq: 1, timestamp: 1 } as const;
		expect(isOperationReplyEntry({ ...base, type: "message", message: assistantMessage("stop") })).toBe(true);
		expect(isOperationReplyEntry({ ...base, type: "message", message: assistantMessage("length") })).toBe(true);
		expect(isOperationReplyEntry({ ...base, type: "message", message: assistantMessage("error") })).toBe(false);
		expect(isOperationReplyEntry({ ...base, type: "message", message: assistantMessage("aborted") })).toBe(false);
		expect(isOperationReplyEntry({ ...base, type: "message", message: assistantMessage("deferred") })).toBe(false);
		expect(
			isOperationReplyEntry({ ...base, type: "message", message: toolResultMessage, terminate: true }),
		).toBe(true);
		expect(isOperationReplyEntry({ ...base, type: "message", message: toolResultMessage })).toBe(false);
		expect(isOperationReplyEntry({ ...base, type: "message", message: userMessage })).toBe(false);
		expect(
			isOperationReplyEntry({
				...base,
				type: "compaction",
				summary: "s",
				retainedTail: [],
				tokensBefore: 10,
				fromHook: false,
			}),
		).toBe(false);
		expect(isOperationReplyEntry(undefined)).toBe(false);
	});

	it("walks back across compaction tips without crossing fromTipId", async () => {
		const assistantEntry: Entry = {
			id: "a1",
			parentId: "u1",
			seq: 2,
			timestamp: 2,
			type: "message",
			message: assistantMessage("stop"),
		};
		const comp1: Entry = {
			id: "c1",
			parentId: "a1",
			seq: 3,
			timestamp: 3,
			type: "compaction",
			summary: "s1",
			retainedTail: [],
			tokensBefore: 100,
			fromHook: true,
		};
		const comp2: Entry = {
			id: "c2",
			parentId: "c1",
			seq: 4,
			timestamp: 4,
			type: "compaction",
			summary: "s2",
			retainedTail: [],
			tokensBefore: 100,
			fromHook: true,
		};
		const reader = storeReader({ a1: assistantEntry, c1: comp1, c2: comp2 });

		expect((await resolveOperationReplyEntry(reader, { tipId: "a1", fromTipId: "u1" }, BACKGROUND_CONTEXT))?.id).toBe(
			"a1",
		);
		expect((await resolveOperationReplyEntry(reader, { tipId: "c2", fromTipId: "u1" }, BACKGROUND_CONTEXT))?.id).toBe(
			"a1",
		);
		expect(await resolveOperationReplyEntry(reader, { tipId: "c2", fromTipId: "a1" }, BACKGROUND_CONTEXT)).toBeUndefined();
		expect(await resolveOperationReplyEntry(reader, { tipId: "a1", fromTipId: "a1" }, BACKGROUND_CONTEXT)).toBeUndefined();
		expect(await resolveOperationReplyEntry(reader, { tipId: null, fromTipId: "a1" }, BACKGROUND_CONTEXT)).toBeUndefined();
		expect(
			await resolveOperationReplyEntry(
				reader,
				{ tipId: "c2", fromTipId: "u1" },
				BACKGROUND_CONTEXT,
				{ maxCompactionHops: 1 },
			),
		).toBeUndefined();
	});

	it("returns terminating toolResult, user, and branch_summary entries behind compaction", async () => {
		const terminatingEntry: Entry = {
			id: "tr1",
			parentId: "prev",
			seq: 2,
			timestamp: 2,
			type: "message",
			message: toolResultMessage,
			terminate: true,
		};
		const userEntry: Entry = {
			id: "u1",
			parentId: "prev",
			seq: 2,
			timestamp: 2,
			type: "message",
			message: userMessage,
		};
		const branchEntry: Entry = {
			id: "b1",
			parentId: "prev",
			seq: 2,
			timestamp: 2,
			type: "branch_summary",
			fromId: "other",
			summary: "branch",
			fromHook: false,
		};
		const reader = storeReader({
			tr1: terminatingEntry,
			u1: userEntry,
			b1: branchEntry,
			ct: {
				id: "ct",
				parentId: "tr1",
				seq: 3,
				timestamp: 3,
				type: "compaction",
				summary: "s",
				retainedTail: [],
				tokensBefore: 10,
				fromHook: false,
			},
			cu: {
				id: "cu",
				parentId: "u1",
				seq: 3,
				timestamp: 3,
				type: "compaction",
				summary: "s",
				retainedTail: [],
				tokensBefore: 10,
				fromHook: false,
			},
			cb: {
				id: "cb",
				parentId: "b1",
				seq: 3,
				timestamp: 3,
				type: "compaction",
				summary: "s",
				retainedTail: [],
				tokensBefore: 10,
				fromHook: false,
			},
		});

		const tr = await resolveOperationReplyEntry(reader, { tipId: "ct", fromTipId: "prev" }, BACKGROUND_CONTEXT);
		expect(tr?.id).toBe("tr1");
		expect(isOperationReplyEntry(tr)).toBe(true);

		const u = await resolveOperationReplyEntry(reader, { tipId: "cu", fromTipId: "prev" }, BACKGROUND_CONTEXT);
		expect(u?.id).toBe("u1");
		expect(isOperationReplyEntry(u)).toBe(false);

		const b = await resolveOperationReplyEntry(reader, { tipId: "cb", fromTipId: "prev" }, BACKGROUND_CONTEXT);
		expect(b?.id).toBe("b1");
		expect(isOperationReplyEntry(b)).toBe(false);
	});
});
