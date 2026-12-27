import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { AgentHarness, type HarnessEvent } from "../../src/harness/agent-harness.ts";
import {
	compactWithRequest,
	DEFAULT_COMPACTION_SETTINGS,
	estimateCjkAwareTextTokens,
	estimateCjkAwareTokens,
	estimateContextTokens,
	findCutPoint,
	generateSummaryWithRequest,
	prepareCompaction,
	resolveCompactionReasoning,
	serializeConversation,
	shouldCompact,
} from "../../src/harness/compaction/compaction.ts";
import { validateCompactionSettings } from "../../src/harness/config.ts";
import { BACKGROUND_CONTEXT } from "../../src/harness/context.ts";
import { MemorySessionRepo } from "../../src/harness/session/memory.ts";
import type { Entry, Session } from "../../src/harness/session/types.ts";
import { capToolResultContent, measureToolResultContent } from "../../src/harness/utils/tool-result-cap.ts";
import { getOrThrow } from "../../src/harness/types.ts";

const sessions: Session[] = [];

afterEach(async () => {
	for (const session of sessions.splice(0)) await session.close(BACKGROUND_CONTEXT);
});

describe("compaction and tool-result cap", () => {
	it("estimates CJK-aware tokens consistently across text, messages, context, and cut points", () => {
		expect(estimateCjkAwareTextTokens("abcd")).toBe(1);
		expect(estimateCjkAwareTextTokens("你好世界")).toBe(5);
		expect(estimateCjkAwareTextTokens("abcd你好")).toBe(Math.ceil(1 + 2.5));

		const cjkMsg = { role: "user" as const, content: "你好世界".repeat(100), timestamp: 1 };
		expect(estimateCjkAwareTokens(cjkMsg)).toBe(500);
		expect(estimateContextTokens([cjkMsg], "cjk-aware").tokens).toBe(500);
		expect(estimateContextTokens([cjkMsg], "default").tokens).toBe(100);

		const entries: Entry[] = [
			{ id: "e1", parentId: null, seq: 1, timestamp: 1, type: "message", message: cjkMsg },
			{ id: "e2", parentId: "e1", seq: 2, timestamp: 2, type: "message", message: cjkMsg },
		];
		const cutDefault = findCutPoint(entries, 0, 2, 250, "default");
		const cutCjk = findCutPoint(entries, 0, 2, 250, "cjk-aware");
		expect(cutDefault.firstKeptEntryIndex).toBe(0);
		expect(cutCjk.firstKeptEntryIndex).toBe(1);

		const prep = getOrThrow(
			prepareCompaction(entries, {
				...DEFAULT_COMPACTION_SETTINGS,
				keepRecentTokens: 250,
				tokenEstimator: "cjk-aware",
			}),
		);
		expect(prep?.tokensBefore).toBe(1000);
		expect(prep?.messagesToSummarize).toHaveLength(1);
		expect(prep?.retainedTail).toHaveLength(1);
	});

	it("decouples triggerTokens and thresholdRatio from reserveTokens and validates settings", () => {
		const base = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 4_000 };
		expect(shouldCompact(70_000, 100_000, { ...base, thresholdRatio: 0.7 })).toBe(true);
		expect(shouldCompact(69_999, 100_000, { ...base, thresholdRatio: 0.7 })).toBe(false);
		expect(shouldCompact(50_000, 100_000, { ...base, triggerTokens: 50_000, thresholdRatio: 0.9 })).toBe(true);
		expect(shouldCompact(49_999, 100_000, { ...base, triggerTokens: 50_000, thresholdRatio: 0.9 })).toBe(false);
		expect(shouldCompact(83_617, 100_000, base)).toBe(true);
		expect(shouldCompact(83_616, 100_000, base)).toBe(false);

		expect(() => validateCompactionSettings({ ...base, thresholdRatio: 0 })).toThrow(RangeError);
		expect(() => validateCompactionSettings({ ...base, thresholdRatio: 1.1 })).toThrow(RangeError);
		expect(() => validateCompactionSettings({ ...base, triggerTokens: 0 })).toThrow(RangeError);
		expect(() => validateCompactionSettings({ ...base, summaryMaxTokens: -1 })).toThrow(RangeError);
	});

	it("supports per-call keepRecentTokens override without mutating settings and emits inline compaction_end metadata", async () => {
		const session = await new MemorySessionRepo().create({}, BACKGROUND_CONTEXT);
		sessions.push(session);
		const faux = fauxProvider();
		faux.setResponses([fauxAssistantMessage("summary text")]);
		const models = createModels();
		models.setProvider(faux.provider);

		const { harness } = await AgentHarness.create(
			{
				session,
				models,
				model: faux.getModel(),
				compaction: { enabled: true, reserveTokens: 4_000, keepRecentTokens: 50_000 },
			},
			BACKGROUND_CONTEXT,
		);
		const lane = await harness.lane("main", BACKGROUND_CONTEXT);
		const events: HarnessEvent[] = [];
		harness.events.on("config_update", (e) => {
			events.push(e);
		});
		harness.events.on("compaction_start", (e) => {
			events.push(e);
		});
		harness.events.on("compaction_end", (e) => {
			events.push(e);
		});

		// Empty lane refusal must not emit compaction_start.
		const refused = await lane.compact(undefined, BACKGROUND_CONTEXT);
		expect(refused.ok).toBe(false);
		expect(events.filter((e) => e.type === "compaction_start")).toHaveLength(0);

		for (let i = 0; i < 6; i += 1) {
			await lane.appendMessage(
				{ role: "user", content: "alpha ".repeat(100), timestamp: i + 1 },
				BACKGROUND_CONTEXT,
			);
		}
		const res = await lane.compact({ keepRecentTokens: 100 }, BACKGROUND_CONTEXT);
		expect(res.ok).toBe(true);
		expect(events.some((e) => e.type === "config_update")).toBe(false);
		expect((await harness.getCompactionSettings(BACKGROUND_CONTEXT)).keepRecentTokens).toBe(50_000);

		const end = events.find((e) => e.type === "compaction_end");
		expect(end).toMatchObject({
			type: "compaction_end",
			status: "completed",
			fromHook: false,
		});
		if (end?.type === "compaction_end" && end.status === "completed") {
			expect(end.tokensBefore).toBeGreaterThan(0);
			expect(end.summaryChars).toBeGreaterThan(0);
		}
		await harness.close(BACKGROUND_CONTEXT);
	});

	it("forwards compactionReasoningMode: 'auto' so non-adaptive reasoning models omit reasoning during lane compaction", async () => {
		const session = await new MemorySessionRepo().create({}, BACKGROUND_CONTEXT);
		sessions.push(session);
		const faux = fauxProvider({
			models: [{ id: "reasoning-model", reasoning: true, contextWindow: 200_000, maxTokens: 8_192 }],
		});
		const reasoningModel = faux.getModel();
		const models = createModels();
		models.setProvider(faux.provider);
		let seenReasoning: unknown = "unset";
		faux.setResponses([
			(_ctx, options) => {
				seenReasoning = options?.reasoning;
				return fauxAssistantMessage("auto mode summary");
			},
		]);

		const { harness } = await AgentHarness.create(
			{
				session,
				models,
				model: reasoningModel,
				thinkingLevel: "high",
				compactionReasoningMode: "auto",
			},
			BACKGROUND_CONTEXT,
		);
		const lane = await harness.lane("main", BACKGROUND_CONTEXT);
		for (let i = 0; i < 6; i += 1) {
			await lane.appendMessage(
				{ role: "user", content: "alpha ".repeat(100), timestamp: i + 1 },
				BACKGROUND_CONTEXT,
			);
		}
		const res = await lane.compact({ keepRecentTokens: 100 }, BACKGROUND_CONTEXT);
		expect(res.ok).toBe(true);
		expect(seenReasoning).toBeUndefined();
		await harness.close(BACKGROUND_CONTEXT);
	});

	it("truncates oversized tool results in serializeConversation using head+tail while keeping surrogate pairs intact", () => {
		const content = `HEAD_${"x".repeat(4980)}_TAIL_ERROR`;
		const serialized = serializeConversation([
			{
				role: "toolResult",
				toolCallId: "tc1",
				toolName: "bash",
				content: [{ type: "text", text: content }],
				isError: true,
				timestamp: 1,
			},
		]);
		expect(serialized).toContain("HEAD_");
		expect(serialized).toContain("_TAIL_ERROR");
		expect(serialized).toContain("more characters truncated");
	});

	it("chunks oversized histories in generateSummaryWithRequest, supports custom prompts, caps adaptive reasoning, and runs split-turn summaries concurrently", async () => {
		const faux = fauxProvider();
		const baseModel = faux.getModel();
		const adaptiveModel = {
			...baseModel,
			reasoning: true,
			contextWindow: 10_000,
			thinkingLevelMap: { off: null },
		};
		expect(resolveCompactionReasoning(adaptiveModel, "off", "preserve")).toBe("low");
		expect(resolveCompactionReasoning(adaptiveModel, "high", "auto")).toBe("low");
		expect(resolveCompactionReasoning({ ...baseModel, reasoning: false }, "high", "preserve")).toBeUndefined();

		const seenPrompts: string[] = [];
		const seenReasoning: Array<unknown> = [];
		const res = getOrThrow(
			await generateSummaryWithRequest(
				[
					{ role: "user", content: "a".repeat(25_000), timestamp: 1 },
					{ role: "user", content: "b".repeat(25_000), timestamp: 2 },
				],
				{
					model: adaptiveModel,
					reserveTokens: 4_000,
					summaryMaxTokens: 1_024,
					prompts: { systemPrompt: "CUSTOM_SYS", summarizationPrompt: "CUSTOM_INIT" },
				},
				async (aiContext, options) => {
					expect(aiContext.systemPrompt).toBe("CUSTOM_SYS");
					expect(options.maxTokens).toBe(1_024);
					seenReasoning.push(options.reasoning);
					seenPrompts.push(String(aiContext.messages[0]?.content));
					return {
						...fauxAssistantMessage(`chunk-${seenPrompts.length}`),
						usage: {
							input: 10,
							output: 5,
							cacheRead: 0,
							cacheWrite: 0,
							cacheWrite1h: 2,
							reasoning: 3,
							totalTokens: 15,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					};
				},
				BACKGROUND_CONTEXT,
			),
		);
		expect(seenPrompts.length).toBeGreaterThanOrEqual(2);
		expect(seenReasoning.every((r) => r === "low")).toBe(true);
		expect(res.usage.cacheWrite1h).toBe(seenPrompts.length * 2);
		expect(res.usage.reasoning).toBe(seenPrompts.length * 3);

		let inFlight = 0;
		let maxInFlight = 0;
		const prep = getOrThrow(
			prepareCompaction(
				[
					{
						id: "e1",
						parentId: null,
						seq: 1,
						timestamp: 1,
						type: "message",
						message: { role: "user", content: "old", timestamp: 1 },
					},
					{
						id: "e2",
						parentId: "e1",
						seq: 2,
						timestamp: 2,
						type: "message",
						message: { role: "user", content: "turn start", timestamp: 2 },
					},
					{
						id: "e3",
						parentId: "e2",
						seq: 3,
						timestamp: 3,
						type: "message",
						message: fauxAssistantMessage("a".repeat(200)),
					},
					{
						id: "e4",
						parentId: "e3",
						seq: 4,
						timestamp: 4,
						type: "message",
						message: fauxAssistantMessage("b".repeat(200)),
					},
				],
				{ ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 40 },
			),
		)!;
		expect(prep.isSplitTurn).toBe(true);
		await compactWithRequest(
			prep,
			{ model: baseModel },
			async () => {
				inFlight += 1;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await new Promise((resolve) => setTimeout(resolve, 10));
				inFlight -= 1;
				return fauxAssistantMessage("ok");
			},
			BACKGROUND_CONTEXT,
		);
		expect(maxInFlight).toBe(2);
	});

	it("caps tool results after after_tool hooks and before JSONL persistence, preserving small parts, images, and surrogate pairs", async () => {
		const content = [
			{ type: "text" as const, text: "SHORT_HEADER" },
			{ type: "text" as const, text: `START_${"😀".repeat(200)}_END_MARKER` },
			{ type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" },
		];
		const measured = measureToolResultContent(content);
		expect(measured.cjkEstimatedTokens).toBeGreaterThan(measured.charsDiv4Tokens);
		const capped = capToolResultContent(content, { maxWeightedChars: 1_200, smallPartChars: 100, headShare: 0.4 });
		expect(capped.truncated).toBe(true);
		expect(capped.content[0]).toEqual(content[0]);
		expect(capped.content[2]).toEqual(content[2]);
		const clippedText = (capped.content[1] as { type: "text"; text: string }).text;
		expect(clippedText).toContain("START_");
		expect(clippedText).toContain("_END_MARKER");
		expect(clippedText).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);

		const session = await new MemorySessionRepo().create({}, BACKGROUND_CONTEXT);
		sessions.push(session);
		const faux = fauxProvider();
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("emit", {})]),
			fauxAssistantMessage("done"),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const { harness } = await AgentHarness.create(
			{
				session,
				models,
				model: faux.getModel(),
				toolResultCap: { enabled: true, maxWeightedChars: 1_200, smallPartChars: 100 },
				tools: [
					{
						name: "emit",
						label: "Emit",
						description: "emit small text",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "small" }], details: undefined }),
					},
				],
			},
			BACKGROUND_CONTEXT,
		);
		harness.hooks.on("after_tool", () => ({
			content: [{ type: "text", text: `HOOK_HEAD_${"z".repeat(4_000)}_HOOK_TAIL` }],
		}));
		const lane = await harness.lane("main", BACKGROUND_CONTEXT);
		const result = await lane.prompt("go", undefined, BACKGROUND_CONTEXT);
		expect(result.ok).toBe(true);
		const entries = await lane.findEntries({ order: "oldestFirst" }, BACKGROUND_CONTEXT);
		const toolEntry = entries.find((e) => e.type === "message" && e.message.role === "toolResult");
		expect(toolEntry?.type).toBe("message");
		if (toolEntry?.type === "message" && toolEntry.message.role === "toolResult") {
			const text = (toolEntry.message.content[0] as { type: "text"; text: string }).text;
			expect(text).toContain("HOOK_HEAD_");
			expect(text).toContain("_HOOK_TAIL");
			expect(text).toContain("chars omitted");
			expect(text.length).toBeLessThan(2_000);
		}
		await harness.close(BACKGROUND_CONTEXT);
	});

	it("caps many small text blocks whose combined weight exceeds maxWeightedChars", () => {
		const content = Array.from({ length: 200 }, (_, i) => ({
			type: "text" as const,
			text: `${i.toString().padStart(3, "0")}_${"a".repeat(796)}`,
		}));
		const capped = capToolResultContent(content, { maxWeightedChars: 100_000, smallPartChars: 1_000 });
		expect(capped.truncated).toBe(true);
		const totalAfter = capped.content.reduce(
			(sum, part) => sum + (part.type === "text" ? part.text.length : 0),
			0,
		);
		expect(totalAfter).toBeLessThanOrEqual(100_000);
	});

	it("caps within budget when small parts alone exceed maxWeightedChars alongside a large part", () => {
		const content = [
			...Array.from({ length: 110 }, () => ({ type: "text" as const, text: "b".repeat(1_000) })),
			{ type: "text" as const, text: "c".repeat(2_000) },
		];
		const capped = capToolResultContent(content, { maxWeightedChars: 100_000, smallPartChars: 1_000 });
		expect(capped.truncated).toBe(true);
		const totalAfter = capped.content.reduce(
			(sum, part) => sum + (part.type === "text" ? part.text.length : 0),
			0,
		);
		expect(totalAfter).toBeLessThanOrEqual(100_000);
	});

	it("never exceeds tiny maxWeightedChars budgets or splits UTF-16 surrogate pairs", () => {
		const ascii = "A".repeat(400);
		const unicode = `头${"😀中".repeat(60)}尾`;
		const weightOf = (s: string) => {
			let w = 0;
			for (let i = 0; i < s.length; i += 1) w += s.charCodeAt(i) < 128 ? 1 : 5;
			return w;
		};
		for (const budget of [20, 60, 150]) {
			for (const text of [ascii, unicode]) {
				const capped = capToolResultContent([{ type: "text", text }], { maxWeightedChars: budget });
				expect(capped.truncated).toBe(true);
				const out = (capped.content[0] as { type: "text"; text: string }).text;
				expect(weightOf(out)).toBeLessThanOrEqual(budget);
				expect(weightOf(out)).toBeLessThan(weightOf(text));
				expect(out).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
			}
		}
	});
});
