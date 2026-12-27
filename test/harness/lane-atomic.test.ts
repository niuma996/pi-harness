import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { AgentHarness, type HarnessEvent } from "../../src/harness/agent-harness.ts";
import { BACKGROUND_CONTEXT, withAbortSignal } from "../../src/harness/context.ts";
import { MemorySessionRepo } from "../../src/harness/session/memory.ts";
import type { Session } from "../../src/harness/session/types.ts";
import { deferred } from "./runtime/test-utils.ts";

const sessions: Session[] = [];

afterEach(async () => {
	for (const session of sessions.splice(0)) await session.close(BACKGROUND_CONTEXT);
});

async function makeHarness(options?: {
	maxTurns?: number;
	tools?: Parameters<typeof AgentHarness.create>[0]["tools"];
}) {
	const session = await new MemorySessionRepo().create({}, BACKGROUND_CONTEXT);
	sessions.push(session);
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const { harness } = await AgentHarness.create(
		{
			session,
			models,
			model: faux.getModel(),
			...options,
		},
		BACKGROUND_CONTEXT,
	);
	const lane = await harness.lane("main", BACKGROUND_CONTEXT);
	return { harness, lane, faux, session };
}

describe("lane atomic primitives", () => {
	it("steerIfRunning and followUpIfRunning enqueue only when a run is active", async () => {
		const { harness, lane, faux } = await makeHarness();
		const events: HarnessEvent[] = [];
		harness.events.on("queue_update", (e) => {
			events.push(e);
		});
		harness.events.on("queue_item_settled", (e) => {
			events.push(e);
		});

		// Idle lane -> queued: false, no queue_update
		const idleSteer = await lane.steerIfRunning("hi", undefined, BACKGROUND_CONTEXT);
		expect(idleSteer.ok && idleSteer.value).toEqual({ queued: false });
		const idleFollow = await lane.followUpIfRunning("later", undefined, BACKGROUND_CONTEXT);
		expect(idleFollow.ok && idleFollow.value).toEqual({ queued: false });
		expect(events).toHaveLength(0);

		// Compaction occupies lane but is not a run -> queued: false
		await lane.appendMessage({ role: "user", content: "old", timestamp: 1 }, BACKGROUND_CONTEXT);
		const comp = await lane.accept({ kind: "compaction" }, BACKGROUND_CONTEXT);
		expect(comp.ok).toBe(true);
		const duringComp = await lane.steerIfRunning("nope", undefined, BACKGROUND_CONTEXT);
		expect(duringComp.ok && duringComp.value).toEqual({ queued: false });
		await lane.abort(BACKGROUND_CONTEXT);

		// Active run -> queued: true, then cancelQueued emits queue_item_settled(cancelled)
		const runStarted = deferred();
		const releaseRun = deferred();
		faux.setResponses([
			async () => {
				runStarted.resolve();
				await releaseRun.promise;
				return fauxAssistantMessage("done");
			},
		]);
		const running = lane.prompt("go", undefined, BACKGROUND_CONTEXT);
		await runStarted.promise;

		const queued = await lane.steerIfRunning("cancel-me", undefined, BACKGROUND_CONTEXT);
		expect(queued.ok && queued.value.queued).toBe(true);
		const entryId = queued.ok && queued.value.queued ? queued.value.entryId : "";
		const cancelled = await lane.cancelQueued(entryId, BACKGROUND_CONTEXT);
		expect(cancelled.ok && cancelled.value).toEqual({ kind: "cancelled" });
		expect(events).toContainEqual(
			expect.objectContaining({ type: "queue_item_settled", entryId, outcome: "cancelled" }),
		);

		releaseRun.resolve();
		expect((await running).ok).toBe(true);
		await harness.close(BACKGROUND_CONTEXT);
	});

	it("interruptAndPromoteSteer aborts active run preserving queue and promotes steer atomically", async () => {
		const { harness, lane, faux } = await makeHarness();
		const events: HarnessEvent[] = [];
		harness.events.on("queue_item_settled", (e) => {
			events.push(e);
		});

		// Idle -> no_active_run
		const idle = await lane.interruptAndPromoteSteer(["missing"], BACKGROUND_CONTEXT);
		expect(idle.ok && idle.value).toEqual({ promoted: false, reason: "no_active_run" });

		const firstStarted = deferred();
		const releaseFirst = deferred();
		faux.setResponses([
			async (_ctx, opts) => {
				firstStarted.resolve();
				await new Promise<void>((resolve) => {
					opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
					void releaseFirst.promise.then(resolve);
				});
				return fauxAssistantMessage("", {
					stopReason: opts?.signal?.aborted ? "aborted" : "stop",
					errorMessage: opts?.signal?.aborted ? "cancelled" : undefined,
				});
			},
			fauxAssistantMessage("promoted reply"),
		]);

		const runPromise = lane.prompt("first", undefined, BACKGROUND_CONTEXT);
		await firstStarted.promise;

		const stale = await lane.interruptAndPromoteSteer(["nonexistent"], BACKGROUND_CONTEXT);
		expect(stale.ok && stale.value).toEqual({ promoted: false, reason: "stale_steer" });

		const steered = await lane.steerIfRunning("urgent steer", undefined, BACKGROUND_CONTEXT);
		expect(steered.ok && steered.value.queued).toBe(true);
		const steerId = steered.ok && steered.value.queued ? steered.value.entryId : "";

		const promoted = await lane.interruptAndPromoteSteer([steerId], BACKGROUND_CONTEXT);
		releaseFirst.resolve();
		expect((await runPromise).ok).toBe(true);
		expect(promoted.ok && promoted.value.promoted).toBe(true);
		if (promoted.ok && promoted.value.promoted) {
			expect(events).toContainEqual(
				expect.objectContaining({
					type: "queue_item_settled",
					entryId: steerId,
					outcome: "placed",
					operationId: promoted.value.admission.operationId,
				}),
			);
			const driven = await lane.drive(
				{ operationId: promoted.value.admission.operationId, waitForRetry: true },
				BACKGROUND_CONTEXT,
			);
			expect(driven.ok && driven.value.kind === "settled" && driven.value.outcome.status).toBe("completed");
		}
		await harness.close(BACKGROUND_CONTEXT);
	});

	it("acceptIdempotent returns admitted, active, and settled without duplicating operations", async () => {
		const { harness, lane, faux } = await makeHarness();
		const started = deferred();
		const release = deferred();
		faux.setResponses([
			async () => {
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("done");
			},
		]);

		const first = await lane.acceptIdempotent(
			{ kind: "prompt", operationId: "op-1", prompt: "hello" },
			BACKGROUND_CONTEXT,
		);
		expect(first.ok && first.value.status).toBe("admitted");

		const drivePromise = lane.drive({ operationId: "op-1", waitForRetry: true }, BACKGROUND_CONTEXT);
		await started.promise;

		const second = await lane.acceptIdempotent(
			{ kind: "prompt", operationId: "op-1", prompt: "hello again" },
			BACKGROUND_CONTEXT,
		);
		expect(second.ok && second.value.status).toBe("active");

		const busy = await lane.acceptIdempotent(
			{ kind: "prompt", operationId: "op-2", prompt: "other" },
			BACKGROUND_CONTEXT,
		);
		expect(!busy.ok && busy.error._tag).toBe("LaneBusy");

		release.resolve();
		await drivePromise;

		const third = await lane.acceptIdempotent(
			{ kind: "prompt", operationId: "op-1", prompt: "after settle" },
			BACKGROUND_CONTEXT,
		);
		expect(third.ok && third.value.status === "settled" && third.value.outcome.status).toBe("completed");
		await harness.close(BACKGROUND_CONTEXT);
	});

	it("enforces durable run-level maxTurns at checkpoint boundary without extra LLM calls", async () => {
		let calls = 0;
		const { harness, lane, faux } = await makeHarness({
			tools: [
				{
					name: "ping",
					label: "Ping",
					description: "ping",
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "pong" }], details: undefined }),
				},
			],
		});
		const events: HarnessEvent[] = [];
		harness.events.on("run_end", (e) => {
			events.push(e);
		});
		faux.setResponses([
			() => {
				calls += 1;
				return fauxAssistantMessage([fauxToolCall("ping", {})]);
			},
			() => {
				calls += 1;
				return fauxAssistantMessage([fauxToolCall("ping", {})]);
			},
			() => {
				calls += 1;
				return fauxAssistantMessage("should not run");
			},
		]);

		const admitted = await lane.accept({ kind: "prompt", prompt: "loop", maxTurns: 2 }, BACKGROUND_CONTEXT);
		expect(admitted.ok).toBe(true);
		const opId = admitted.ok ? admitted.value.operationId : "";
		const driven = await lane.drive({ operationId: opId, waitForRetry: true }, BACKGROUND_CONTEXT);
		expect(driven.ok && driven.value.kind === "settled").toBe(true);
		if (driven.ok && driven.value.kind === "settled") {
			expect(driven.value.outcome.status).toBe("completed");
			expect(driven.value.outcome.maxTurnsReached).toBe(true);
		}
		expect(calls).toBe(2);
		expect(events).toContainEqual(
			expect.objectContaining({ type: "run_end", runId: opId, status: "completed", maxTurnsReached: true }),
		);
		await harness.close(BACKGROUND_CONTEXT);
	});

	it("DriveOptions.abortOnSignal triggers durable abort and waits for settlement", async () => {
		const { harness, lane, faux } = await makeHarness();
		const started = deferred();
		faux.setResponses([
			async (_ctx, opts) => {
				started.resolve();
				await new Promise<void>((resolve) => {
					opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return fauxAssistantMessage("", { stopReason: "aborted", errorMessage: "cancelled" });
			},
		]);

		const admitted = await lane.accept({ kind: "prompt", prompt: "wait" }, BACKGROUND_CONTEXT);
		expect(admitted.ok).toBe(true);
		const opId = admitted.ok ? admitted.value.operationId : "";

		const controller = new AbortController();
		const drivePromise = lane.drive(
			{ operationId: opId, waitForRetry: true, abortOnSignal: true },
			withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
		);
		await started.promise;
		controller.abort();

		const driven = await drivePromise;
		expect(driven.ok && driven.value.kind === "settled").toBe(true);
		if (driven.ok && driven.value.kind === "settled") {
			expect(driven.value.outcome.status).toBe("aborted");
		}
		await harness.close(BACKGROUND_CONTEXT);
	});

	it("preserves observer-only abort when abortOnSignal is false and emits queue_item_settled(aborted) on lane.abort", async () => {
		const { harness, lane, faux } = await makeHarness();
		const events: HarnessEvent[] = [];
		harness.events.on("queue_item_settled", (e) => {
			events.push(e);
		});
		const started = deferred();
		const release = deferred();
		faux.setResponses([
			async (_ctx, opts) => {
				started.resolve();
				await new Promise<void>((resolve) => {
					opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
					void release.promise.then(resolve);
				});
				return fauxAssistantMessage(opts?.signal?.aborted ? "" : "completed", {
					stopReason: opts?.signal?.aborted ? "aborted" : "stop",
					errorMessage: opts?.signal?.aborted ? "cancelled" : undefined,
				});
			},
		]);

		const admitted = await lane.accept({ kind: "prompt", prompt: "observe" }, BACKGROUND_CONTEXT);
		expect(admitted.ok).toBe(true);
		const opId = admitted.ok ? admitted.value.operationId : "";

		const controller = new AbortController();
		const observerDrive = lane.drive(
			{ operationId: opId, waitForRetry: true },
			withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
		);
		await started.promise;

		const queued = await lane.followUpIfRunning("queued-during-abort", undefined, BACKGROUND_CONTEXT);
		expect(queued.ok && queued.value.queued).toBe(true);
		const entryId = queued.ok && queued.value.queued ? queued.value.entryId : "";

		// Observer-only abort rejects drive() without aborting the operation.
		controller.abort();
		await expect(observerDrive).rejects.toThrow();
		const info = await lane.inspectExecution(BACKGROUND_CONTEXT);
		expect(info.current?.id).toBe(opId);
		expect(info.current?.status).toBe("open");

		// Explicit lane.abort() settles the queued item with outcome: "aborted".
		const aborted = await lane.abort(BACKGROUND_CONTEXT);
		expect(aborted.ok).toBe(true);
		expect(events).toContainEqual(
			expect.objectContaining({
				type: "queue_item_settled",
				entryId,
				outcome: "aborted",
				operationId: opId,
			}),
		);
		release.resolve();
		await harness.close(BACKGROUND_CONTEXT);
	});

	it("does not set maxTurnsReached on natural completion and respects before_run_end and queued followUps", async () => {
		// Case 1: maxTurns: 1 natural single-turn reply runs before_run_end and omits maxTurnsReached.
		{
			const { harness, lane, faux } = await makeHarness();
			let beforeRunEndCalls = 0;
			harness.hooks.on("before_run_end", () => {
				beforeRunEndCalls += 1;
				return undefined;
			});
			const events: HarnessEvent[] = [];
			harness.events.on("run_end", (e) => {
				events.push(e);
			});
			faux.setResponses([fauxAssistantMessage("natural reply")]);
			const admitted = await lane.accept({ kind: "prompt", prompt: "hi", maxTurns: 1 }, BACKGROUND_CONTEXT);
			expect(admitted.ok).toBe(true);
			const opId = admitted.ok ? admitted.value.operationId : "";
			const driven = await lane.drive({ operationId: opId, waitForRetry: true }, BACKGROUND_CONTEXT);
			expect(driven.ok && driven.value.kind === "settled").toBe(true);
			if (driven.ok && driven.value.kind === "settled") {
				expect(driven.value.outcome.status).toBe("completed");
				expect(driven.value.outcome.maxTurnsReached).toBeUndefined();
			}
			expect(beforeRunEndCalls).toBe(1);
			const runEnd = events.find((e) => e.type === "run_end");
			expect(runEnd?.type === "run_end" && runEnd.status === "completed" && runEnd.maxTurnsReached).toBeFalsy();
			await harness.close(BACKGROUND_CONTEXT);
		}

		// Case 2: maxTurns: 1 where before_run_end injects a followUp stops with maxTurnsReached: true.
		{
			const { harness, lane, faux } = await makeHarness();
			let calls = 0;
			harness.hooks.on("before_run_end", () => ({ followUp: "keep going" }));
			faux.setResponses([
				() => {
					calls += 1;
					return fauxAssistantMessage("turn 1");
				},
				() => {
					calls += 1;
					return fauxAssistantMessage("should not run");
				},
			]);
			const admitted = await lane.accept({ kind: "prompt", prompt: "hi", maxTurns: 1 }, BACKGROUND_CONTEXT);
			const opId = admitted.ok ? admitted.value.operationId : "";
			const driven = await lane.drive({ operationId: opId, waitForRetry: true }, BACKGROUND_CONTEXT);
			expect(calls).toBe(1);
			expect(driven.ok && driven.value.kind === "settled" && driven.value.outcome.maxTurnsReached).toBe(true);
			await harness.close(BACKGROUND_CONTEXT);
		}

		// Case 3: maxTurns: 1 with queued followUp stops with maxTurnsReached: true and preserves inbox.
		{
			const { harness, lane, faux } = await makeHarness();
			const started = deferred();
			const release = deferred();
			faux.setResponses([
				async () => {
					started.resolve();
					await release.promise;
					return fauxAssistantMessage("turn 1");
				},
				fauxAssistantMessage("should not run"),
			]);
			const admitted = await lane.accept({ kind: "prompt", prompt: "hi", maxTurns: 1 }, BACKGROUND_CONTEXT);
			const opId = admitted.ok ? admitted.value.operationId : "";
			const drivePromise = lane.drive({ operationId: opId, waitForRetry: true }, BACKGROUND_CONTEXT);
			await started.promise;
			const queued = await lane.followUpIfRunning("queued followup", undefined, BACKGROUND_CONTEXT);
			expect(queued.ok && queued.value.queued).toBe(true);
			const followUpId = queued.ok && queued.value.queued ? queued.value.entryId : "";
			release.resolve();
			const driven = await drivePromise;
			expect(driven.ok && driven.value.kind === "settled" && driven.value.outcome.maxTurnsReached).toBe(true);
			const watch = await lane.watch(BACKGROUND_CONTEXT);
			expect(watch.snapshot.queues.some((item) => item.entryId === followUpId)).toBe(true);
			watch.unsubscribe();
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	it("acceptIdempotent rejects reusing an active or settled operationId with a different kind", async () => {
		const { harness, lane, faux } = await makeHarness();
		const started = deferred();
		const release = deferred();
		faux.setResponses([
			async () => {
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("done");
			},
		]);

		const first = await lane.acceptIdempotent(
			{ kind: "prompt", operationId: "op-kind", prompt: "hello" },
			BACKGROUND_CONTEXT,
		);
		expect(first.ok && first.value.status).toBe("admitted");

		const drivePromise = lane.drive({ operationId: "op-kind", waitForRetry: true }, BACKGROUND_CONTEXT);
		await started.promise;

		const activeMismatch = await lane.acceptIdempotent(
			{ kind: "compaction", operationId: "op-kind" },
			BACKGROUND_CONTEXT,
		);
		expect(!activeMismatch.ok && activeMismatch.error._tag).toBe("OperationMismatch");

		release.resolve();
		await drivePromise;

		const settledMismatch = await lane.acceptIdempotent(
			{ kind: "compaction", operationId: "op-kind" },
			BACKGROUND_CONTEXT,
		);
		expect(!settledMismatch.ok && settledMismatch.error._tag).toBe("OperationMismatch");
		await harness.close(BACKGROUND_CONTEXT);
	});
});
