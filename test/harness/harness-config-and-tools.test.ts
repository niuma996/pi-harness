import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import {
	AgentHarness,
	type AgentHarnessTool,
	BACKGROUND_CONTEXT,
	createReadTool,
	DEFAULT_TOOL_RESULT_CAP_SETTINGS,
	type ExecutionEnv,
	type HarnessEvent,
	InvalidLane,
	MemorySessionRepo,
	ok,
	type ToolResultTruncatedEvent,
} from "../../src/index.ts";

function makeTool(name: string, text = "ok"): AgentHarnessTool<object | undefined> {
	return {
		name,
		label: name,
		description: `tool:${name}`,
		parameters: Type.Object({}),
		async execute() {
			return { content: [{ type: "text", text }], details: {} };
		},
	};
}

describe("AgentHarness.setToolConfiguration and setSystemPrompt", () => {
	it("commits tools, activeTools, and systemPrompt atomically and persists activeTools across reopen", async () => {
		const faux = fauxProvider({ provider: "faux", tokensPerSecond: 0 });
		faux.setResponses([fauxAssistantMessage([fauxText("done")])]);
		const models = createModels();
		models.setProvider(faux.provider);

		const repo = new MemorySessionRepo();
		const session = await repo.create({}, BACKGROUND_CONTEXT);
		const readTool = makeTool("read");
		const shellTool = makeTool("shell");

		const { harness } = await AgentHarness.create(
			{
				session,
				models,
				model: faux.getModel(),
				systemPrompt: "prompt-v1",
				tools: [readTool],
			},
			BACKGROUND_CONTEXT,
		);
		const lane = await harness.lane("main", BACKGROUND_CONTEXT);
		const events: HarnessEvent[] = [];
		harness.events.on("config_update", (event) => {
			events.push(event);
		});

		await harness.setToolConfiguration(
			{
				tools: [readTool, shellTool],
				systemPrompt: "prompt-v2",
				activeTools: { main: ["read", "shell"] },
			},
			BACKGROUND_CONTEXT,
		);

		expect((await harness.getTools(BACKGROUND_CONTEXT)).map((t) => t.name)).toEqual(["read", "shell"]);
		expect(await harness.getSystemPrompt(BACKGROUND_CONTEXT)).toBe("prompt-v2");
		expect(await lane.getActiveTools(BACKGROUND_CONTEXT)).toEqual(["read", "shell"]);
		expect(
			events.map((e) => (e.type === "config_update" ? e.property : e.type)),
		).toEqual(["tools", "systemPrompt", "activeTools"]);

		await harness.setSystemPrompt("prompt-v3", BACKGROUND_CONTEXT);
		expect(await harness.getSystemPrompt(BACKGROUND_CONTEXT)).toBe("prompt-v3");

		// Compile-time check: AgentHarness<SubContext> must remain assignable to AgentHarness<BaseContext>.
		interface BaseCtx {
			cwd: string;
		}
		interface SubCtx extends BaseCtx {
			extra: string;
		}
		const widen = (h: AgentHarness<SubCtx>): AgentHarness<BaseCtx> => h;
		expect(typeof widen).toBe("function");

		// Explicit systemPrompt: undefined clears the system prompt.
		await harness.setToolConfiguration({ systemPrompt: undefined }, BACKGROUND_CONTEXT);
		expect(await harness.getSystemPrompt(BACKGROUND_CONTEXT)).toBeUndefined();

		// Reject unknown lane without mutating tools/prompt or faulting harness.
		await expect(
			harness.setToolConfiguration(
				{
					tools: [readTool],
					systemPrompt: "prompt-bad",
					activeTools: { missing: ["read"] },
				},
				BACKGROUND_CONTEXT,
			),
		).rejects.toBeInstanceOf(InvalidLane);
		expect((await harness.getTools(BACKGROUND_CONTEXT)).map((t) => t.name)).toEqual(["read", "shell"]);
		expect(await harness.getSystemPrompt(BACKGROUND_CONTEXT)).toBeUndefined();

		const meta = session.metadata;
		await harness.close(BACKGROUND_CONTEXT);

		const reopened = await repo.open(meta, BACKGROUND_CONTEXT);
		const { harness: harness2 } = await AgentHarness.create(
			{
				session: reopened,
				models,
				model: faux.getModel(),
				systemPrompt: "prompt-v3",
				tools: [readTool, shellTool],
			},
			BACKGROUND_CONTEXT,
		);
		const lane2 = await harness2.lane("main", BACKGROUND_CONTEXT);
		expect(await lane2.getActiveTools(BACKGROUND_CONTEXT)).toEqual(["read", "shell"]);
		await harness2.close(BACKGROUND_CONTEXT);
	});

	it("waits for an active runWhenIdle window before committing lane activeTools", async () => {
		const faux = fauxProvider({ provider: "faux", tokensPerSecond: 0 });
		const models = createModels();
		models.setProvider(faux.provider);

		const repo = new MemorySessionRepo();
		const session = await repo.create({}, BACKGROUND_CONTEXT);
		const readTool = makeTool("read");
		const shellTool = makeTool("shell");
		const { harness } = await AgentHarness.create(
			{ session, models, model: faux.getModel(), tools: [readTool, shellTool] },
			BACKGROUND_CONTEXT,
		);
		const lane = await harness.lane("main", BACKGROUND_CONTEXT);

		const order: string[] = [];
		let enteredIdle!: () => void;
		let releaseIdle!: () => void;
		const idleEntered = new Promise<void>((r) => {
			enteredIdle = r;
		});
		const idleGate = new Promise<void>((r) => {
			releaseIdle = r;
		});
		harness.events.on("config_update", (e) => {
			if (e.type === "config_update" && e.property === "activeTools") order.push("config_update");
		});

		const idlePromise = lane.runWhenIdle(async () => {
			order.push("idle_start");
			enteredIdle();
			await idleGate;
			order.push("idle_end");
		}, BACKGROUND_CONTEXT);
		await idleEntered;

		const updatePromise = harness
			.setToolConfiguration({ activeTools: { main: ["read"] } }, BACKGROUND_CONTEXT)
			.then(() => {
				order.push("update_resolved");
			});
		await new Promise((r) => setTimeout(r, 20));
		expect(order).toEqual(["idle_start"]);
		expect(await lane.getActiveTools(BACKGROUND_CONTEXT)).toEqual(["read", "shell"]);

		releaseIdle();
		await Promise.all([idlePromise, updatePromise]);
		expect(order).toEqual(["idle_start", "idle_end", "config_update", "update_resolved"]);
		expect(await lane.getActiveTools(BACKGROUND_CONTEXT)).toEqual(["read"]);
		await harness.close(BACKGROUND_CONTEXT);
	});
});

describe("toolResultCap.onTruncate", () => {
	it("invokes onTruncate with original and capped content and appends note", async () => {
		const raw = `HEAD_${"x".repeat(150_000)}_TAIL`;
		const faux = fauxProvider({ provider: "faux", tokensPerSecond: 0 });
		faux.setResponses([
			fauxAssistantMessage([{ type: "toolCall", id: "tc-1", name: "big", arguments: {} }]),
			fauxAssistantMessage([fauxText("done")]),
		]);
		const models = createModels();
		models.setProvider(faux.provider);

		let seen: ToolResultTruncatedEvent | undefined;
		const repo = new MemorySessionRepo();
		const session = await repo.create({}, BACKGROUND_CONTEXT);
		const { harness } = await AgentHarness.create(
			{
				session,
				models,
				model: faux.getModel(),
				systemPrompt: "test",
				tools: [makeTool("big", raw)],
				toolResultCap: {
					...DEFAULT_TOOL_RESULT_CAP_SETTINGS,
					onTruncate: async (event) => {
						seen = event;
						return { note: "[spilled to /tmp/tc-1.txt]" };
					},
				},
			},
			BACKGROUND_CONTEXT,
		);

		const lane = await harness.lane("main", BACKGROUND_CONTEXT);
		const result = await lane.prompt("go", undefined, BACKGROUND_CONTEXT);
		expect(result.ok).toBe(true);
		expect(seen?.toolCallId).toBe("tc-1");
		expect(seen?.toolName).toBe("big");
		expect(seen?.originalChars).toBe(raw.length);
		expect((seen?.cappedChars ?? raw.length) < raw.length).toBe(true);
		expect(seen?.originalContent[0]).toEqual({ type: "text", text: raw });

		const entries = await session.findEntries({ type: "message" }, BACKGROUND_CONTEXT);
		const toolEntry = entries.find((e) => e.type === "message" && e.message.role === "toolResult");
		expect(toolEntry?.type).toBe("message");
		if (toolEntry?.type === "message" && toolEntry.message.role === "toolResult") {
			const text = toolEntry.message.content.map((p) => (p.type === "text" ? p.text : "")).join("");
			expect(text).toContain("chars omitted");
			expect(text).toContain("[spilled to /tmp/tc-1.txt]");
		}
		await harness.close(BACKGROUND_CONTEXT);
	});

	it("emits handler_error and preserves capped content when onTruncate throws", async () => {
		const raw = `HEAD_${"y".repeat(150_000)}_TAIL`;
		const faux = fauxProvider({ provider: "faux", tokensPerSecond: 0 });
		faux.setResponses([
			fauxAssistantMessage([{ type: "toolCall", id: "tc-err", name: "big", arguments: {} }]),
			fauxAssistantMessage([fauxText("done")]),
		]);
		const models = createModels();
		models.setProvider(faux.provider);

		const errors: HarnessEvent[] = [];
		const repo = new MemorySessionRepo();
		const session = await repo.create({}, BACKGROUND_CONTEXT);
		const { harness } = await AgentHarness.create(
			{
				session,
				models,
				model: faux.getModel(),
				systemPrompt: "test",
				tools: [makeTool("big", raw)],
				toolResultCap: {
					...DEFAULT_TOOL_RESULT_CAP_SETTINGS,
					onTruncate: () => {
						throw new Error("disk full");
					},
				},
			},
			BACKGROUND_CONTEXT,
		);
		harness.events.on("handler_error", (e) => {
			errors.push(e);
		});

		const lane = await harness.lane("main", BACKGROUND_CONTEXT);
		const result = await lane.prompt("go", undefined, BACKGROUND_CONTEXT);
		expect(result.ok).toBe(true);
		expect(errors.length).toBe(1);
		expect(
			errors[0]?.type === "handler_error" && errors[0].kind === "hook"
				? errors[0].hook
				: undefined,
		).toBe("tool_result_cap");

		const entries = await session.findEntries({ type: "message" }, BACKGROUND_CONTEXT);
		const toolEntry = entries.find((e) => e.type === "message" && e.message.role === "toolResult");
		if (toolEntry?.type === "message" && toolEntry.message.role === "toolResult") {
			const text = toolEntry.message.content.map((p) => (p.type === "text" ? p.text : "")).join("");
			expect(text).toContain("chars omitted");
		}
		await harness.close(BACKGROUND_CONTEXT);
	});

	it("re-caps replacement content and appends note even when both are returned", async () => {
		const raw = `HEAD_${"z".repeat(150_000)}_TAIL`;
		const replacement = `NEW_${"q".repeat(150_000)}_END`;
		const faux = fauxProvider({ provider: "faux", tokensPerSecond: 0 });
		faux.setResponses([
			fauxAssistantMessage([{ type: "toolCall", id: "tc-recap", name: "big", arguments: {} }]),
			fauxAssistantMessage([fauxText("done")]),
		]);
		const models = createModels();
		models.setProvider(faux.provider);

		const repo = new MemorySessionRepo();
		const session = await repo.create({}, BACKGROUND_CONTEXT);
		const { harness } = await AgentHarness.create(
			{
				session,
				models,
				model: faux.getModel(),
				systemPrompt: "test",
				tools: [makeTool("big", raw)],
				toolResultCap: {
					...DEFAULT_TOOL_RESULT_CAP_SETTINGS,
					onTruncate: () => ({
						content: [{ type: "text", text: replacement }],
						note: "[both-applied]",
					}),
				},
			},
			BACKGROUND_CONTEXT,
		);

		const lane = await harness.lane("main", BACKGROUND_CONTEXT);
		const result = await lane.prompt("go", undefined, BACKGROUND_CONTEXT);
		expect(result.ok).toBe(true);

		const entries = await session.findEntries({ type: "message" }, BACKGROUND_CONTEXT);
		const toolEntry = entries.find((e) => e.type === "message" && e.message.role === "toolResult");
		expect(toolEntry?.type).toBe("message");
		if (toolEntry?.type === "message" && toolEntry.message.role === "toolResult") {
			const text = toolEntry.message.content.map((p) => (p.type === "text" ? p.text : "")).join("");
			expect(text.startsWith("NEW_")).toBe(true);
			expect(text).toContain("chars omitted");
			expect(text).toContain("[both-applied]");
			expect(text.length).toBeLessThan(101_000);
		}
		await harness.close(BACKGROUND_CONTEXT);
	});

	it("abandons a slow onTruncate callback when the operation aborts without emitting handler_error", async () => {
		const raw = `HEAD_${"a".repeat(150_000)}_TAIL`;
		const faux = fauxProvider({ provider: "faux", tokensPerSecond: 0 });
		faux.setResponses([
			fauxAssistantMessage([{ type: "toolCall", id: "tc-abort", name: "big", arguments: {} }]),
			fauxAssistantMessage([fauxText("never")]),
		]);
		const models = createModels();
		models.setProvider(faux.provider);

		let enteredTruncate!: () => void;
		const truncateEntered = new Promise<void>((r) => {
			enteredTruncate = r;
		});
		let seenSignalAborted = false;
		const errors: HarnessEvent[] = [];

		const repo = new MemorySessionRepo();
		const session = await repo.create({}, BACKGROUND_CONTEXT);
		const { harness } = await AgentHarness.create(
			{
				session,
				models,
				model: faux.getModel(),
				systemPrompt: "test",
				tools: [makeTool("big", raw)],
				toolResultCap: {
					...DEFAULT_TOOL_RESULT_CAP_SETTINGS,
					onTruncate: async (_event, context) => {
						enteredTruncate();
						await new Promise<void>(() => {
							context.abortSignal?.addEventListener("abort", () => {
								seenSignalAborted = true;
							});
						});
					},
				},
			},
			BACKGROUND_CONTEXT,
		);
		harness.events.on("handler_error", (e) => {
			errors.push(e);
		});

		const lane = await harness.lane("main", BACKGROUND_CONTEXT);
		const runPromise = lane.prompt("go", undefined, BACKGROUND_CONTEXT);
		await truncateEntered;
		const aborted = await lane.abort(BACKGROUND_CONTEXT);
		expect(aborted.ok).toBe(true);
		const run = await runPromise;
		expect(run.ok).toBe(true);
		if (run.ok) expect(run.value.status).toBe("aborted");
		expect(seenSignalAborted).toBe(true);
		expect(errors).toEqual([]);
		await harness.close(BACKGROUND_CONTEXT);
	});

	it("applies per-tool toolResultCap.tools overrides and rejects invalid override configs", async () => {
		const raw = `HEAD_${"m".repeat(2_000)}_TAIL`;
		const faux = fauxProvider({ provider: "faux", tokensPerSecond: 0 });
		faux.setResponses([
			fauxAssistantMessage([
				{ type: "toolCall", id: "tc-read", name: "read", arguments: {} },
				{ type: "toolCall", id: "tc-noisy", name: "noisy", arguments: {} },
				{ type: "toolCall", id: "tc-other", name: "other", arguments: {} },
			]),
			fauxAssistantMessage([fauxText("done")]),
		]);
		const models = createModels();
		models.setProvider(faux.provider);

		const repo = new MemorySessionRepo();
		const session = await repo.create({}, BACKGROUND_CONTEXT);
		const { harness } = await AgentHarness.create(
			{
				session,
				models,
				model: faux.getModel(),
				tools: [makeTool("read", raw), makeTool("noisy", raw), makeTool("other", raw)],
				toolResultCap: {
					maxWeightedChars: 1_500,
					smallPartChars: 100,
					tools: {
						read: { enabled: false },
						noisy: { maxWeightedChars: 500, smallPartChars: 50 },
					},
				},
			},
			BACKGROUND_CONTEXT,
		);
		const lane = await harness.lane("main", BACKGROUND_CONTEXT);
		const result = await lane.prompt("go", undefined, BACKGROUND_CONTEXT);
		expect(result.ok).toBe(true);

		const entries = await session.findEntries({ type: "message" }, BACKGROUND_CONTEXT);
		const byTool = new Map<string, string>();
		for (const entry of entries) {
			if (entry.type === "message" && entry.message.role === "toolResult") {
				const text = entry.message.content.map((p) => (p.type === "text" ? p.text : "")).join("");
				byTool.set(entry.message.toolName, text);
			}
		}
		expect(byTool.get("read")).toBe(raw);
		expect(byTool.get("noisy")!.length).toBeLessThanOrEqual(500);
		expect(byTool.get("noisy")).toContain("chars omitted");
		expect(byTool.get("other")!.length).toBeLessThanOrEqual(1_500);
		expect(byTool.get("other")).toContain("chars omitted");
		await harness.close(BACKGROUND_CONTEXT);

		const badSession = await repo.create({}, BACKGROUND_CONTEXT);
		await expect(
			AgentHarness.create(
				{
					session: badSession,
					models,
					model: faux.getModel(),
					toolResultCap: { tools: { noisy: { maxWeightedChars: 0 } } },
				},
				BACKGROUND_CONTEXT,
			),
		).rejects.toThrow(RangeError);
		await expect(
			AgentHarness.create(
				{
					session: badSession,
					models,
					model: faux.getModel(),
					toolResultCap: { tools: { noisy: null as never } },
				},
				BACKGROUND_CONTEXT,
			),
		).rejects.toThrow(TypeError);
		await badSession.close(BACKGROUND_CONTEXT);
	});
});

describe("createReadTool contentDecoders", () => {
	const envFor = (bytes: Uint8Array) =>
		({
			cwd: "/ws",
			absolutePath: async (p: string) => ok(p.startsWith("/") ? p : `/ws/${p}`),
			exists: async () => ok(true),
			readBinaryFile: async () => ok(bytes),
		}) as unknown as ExecutionEnv;

	it("runs decoders in order after image detection and falls through to UTF-8 text", async () => {
		const calls: string[] = [];
		const tool = createReadTool({
			contentDecoders: [
				(bytes, info) => {
					calls.push(`d1:${info.path}`);
					if (bytes[0] === 0x25) {
						return { content: [{ type: "text", text: "decoded-pdf" }], details: undefined };
					}
					return undefined;
				},
				() => {
					calls.push("d2");
					return undefined;
				},
			],
		});

		const pdf = await tool.execute(
			"c1",
			{ path: "doc.pdf" },
			() => {},
			{ env: envFor(new TextEncoder().encode("%PDF-1.7")) },
			undefined as never,
			BACKGROUND_CONTEXT,
		);
		expect(pdf.content).toEqual([{ type: "text", text: "decoded-pdf" }]);
		expect(calls).toEqual(["d1:doc.pdf"]);

		calls.length = 0;
		const txt = await tool.execute(
			"c2",
			{ path: "note.txt" },
			() => {},
			{ env: envFor(new TextEncoder().encode("hello world")) },
			undefined as never,
			BACKGROUND_CONTEXT,
		);
		expect(txt.content).toEqual([{ type: "text", text: "hello world" }]);
		expect(calls).toEqual(["d1:note.txt", "d2"]);

		// PNG magic still routes to the built-in image path without calling decoders.
		calls.length = 0;
		const pngBytes = new Uint8Array([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
			0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
		]);
		const img = await tool.execute(
			"c3",
			{ path: "pic.png" },
			() => {},
			{ env: envFor(pngBytes) },
			undefined as never,
			BACKGROUND_CONTEXT,
		);
		expect(img.content.some((b) => b.type === "image")).toBe(true);
		expect(calls).toEqual([]);
	});
});
