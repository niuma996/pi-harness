import type { AssistantMessageFrame } from "../../shims/assistant-message-frame.ts";
import type { AgentToolResult } from "../../types.ts";
import type { Context } from "../context.ts";
import type { SessionReader, Write } from "../session/types.ts";
import { appendList, pendingAssistantFrames, pendingToolOutput, setValue } from "../session/values.ts";
import type { Lane } from "./lane.ts";
import type { Drive, LaneState } from "./types.ts";

export interface ProgressChannel<T> {
	write(item: T): void;
	seal(): void;
	drain(): Promise<void>;
}

export async function readAssistantFrames(
	reader: SessionReader,
	operationId: string,
	responseEntryId: string,
	context: Context,
): Promise<AssistantMessageFrame[]> {
	const frames: AssistantMessageFrame[] = [];
	let cursor: { seq: number } | undefined;
	for (;;) {
		const page = await reader.readList(
			pendingAssistantFrames(operationId, responseEntryId),
			{ order: "asc", limit: 1_000, ...(cursor === undefined ? {} : { cursor }) },
			context,
		);
		frames.push(...page.map(({ value }) => value));
		if (page.length < 1_000) return frames;
		cursor = { seq: page[page.length - 1]!.seq };
	}
}

/** Upper bound on items per batch before a flush is forced; does not cap the total queued commits. */
const MAX_PENDING_PROGRESS_ITEMS = 1_000;

interface ProgressBufferOptions {
	/** Keep only the newest item while buffered (full-snapshot update semantics). */
	coalesce?: boolean;
	/**
	 * Timed batching window for assistant frames. Defaults to 0: idle writes commit
	 * immediately and writes arriving during an in-flight commit batch into the next one.
	 * Values above 0 defer every write, including the first, behind a fixed non-resetting
	 * trailing window. Tool snapshots never use a timer: the first snapshot commits
	 * immediately and updates arriving while it is in flight coalesce to the latest snapshot.
	 */
	intervalMs?: number;
}

function openProgress<TContext extends object | undefined, T>(
	lane: Lane<TContext>,
	drive: Drive,
	commitWrite: (item: T) => Write,
	stillOwns: (state: LaneState) => boolean,
	options: ProgressBufferOptions = {},
): ProgressChannel<T> {
	const coalesce = options.coalesce === true;
	const intervalMs = coalesce ? 0 : (options.intervalMs ?? 0);
	const windowed = intervalMs > 0;
	let sealed = false;
	let pending: T[] = [];
	let timer: ReturnType<typeof setTimeout> | undefined;
	let chain: Promise<void> = Promise.resolve();
	/** Commits queued or running; zero means the progress channel is idle. */
	let inFlight = 0;
	let hasFailure = false;
	let failure: unknown;

	const clearTimer = (): void => {
		if (timer === undefined) return;
		clearTimeout(timer);
		timer = undefined;
	};
	const recordFailure = (error: unknown): void => {
		if (hasFailure) return;
		hasFailure = true;
		failure = error;
		clearTimer();
		pending = [];
	};
	const commitBatch = (batch: T[]): void => {
		const writes = batch.map((item) => commitWrite(item));
		inFlight++;
		chain = chain.then(async () => {
			try {
				if (hasFailure) return;
				await lane.command(
					(projection) => {
						if (!stillOwns(projection)) return { kind: "return", result: undefined };
						return {
							kind: "commit",
							writes,
							next: projection,
							materialize: () => undefined,
						};
					},
					drive.context,
				);
			} catch (error) {
				recordFailure(error);
			} finally {
				inFlight--;
			}
		});
	};
	/** After every commit settles, drain queued items (or schedule the next window when idle). */
	const continueAfterCommits = (): void => {
		chain = chain.then(() => {
			if (hasFailure || inFlight > 0 || pending.length === 0) return;
			if (!windowed) {
				startCycle();
			} else if (sealed) {
				flushPending();
			} else {
				scheduleWindow();
			}
		});
	};

	/** Take the buffered batch and chain a commit behind any in-flight commit. */
	const flushPending = (): void => {
		clearTimer();
		if (pending.length === 0 || hasFailure) return;
		const batch = pending;
		pending = [];
		commitBatch(batch);
		continueAfterCommits();
	};

	/**
	 * Leading-edge cycle: idle writes start a commit immediately; writes arriving while it
	 * is in flight stay buffered and drain as soon as every queued commit completes.
	 */
	const startCycle = (): void => {
		if (windowed) return;
		if (inFlight > 0 || hasFailure || pending.length === 0) return;
		const batch = pending;
		pending = [];
		commitBatch(batch);
		continueAfterCommits();
	};
	const scheduleWindow = (): void => {
		if (timer !== undefined) return;
		timer = setTimeout(() => {
			timer = undefined;
			flushPending();
		}, intervalMs);
		// A pending progress flush must not keep a Node.js process alive on its own.
		(timer as unknown as { unref?: () => void }).unref?.();
	};
	return {
		write(item) {
			if (sealed || hasFailure) return;
			if (coalesce) pending = [item];
			else pending.push(item);
			if (windowed) {
				if (pending.length >= MAX_PENDING_PROGRESS_ITEMS) flushPending();
				else if (inFlight === 0) scheduleWindow();
				return;
			}
			if (inFlight === 0) startCycle();
			else if (pending.length >= MAX_PENDING_PROGRESS_ITEMS) flushPending();
		},
		seal() {
			if (sealed) return;
			sealed = true;
			clearTimer();
			if (inFlight === 0) {
				if (windowed) flushPending();
				else startCycle();
			}
			// While commits are in flight, continueAfterCommits() drains the remaining batch.
		},
		/**
		 * Flush buffered items immediately (ignoring any window timer) and wait until nothing is
		 * pending or in flight. Writes arriving while draining are flushed the same way, so drain
		 * does not depend on the window timer firing. Callers normally seal before draining.
		 */
		async drain() {
			clearTimer();
			while (!hasFailure && (pending.length > 0 || inFlight > 0)) {
				if (inFlight === 0 && pending.length > 0) {
					// A windowed channel must still make progress here: awaiting an already-settled
					// chain would spin on microtasks and starve the window timer that would flush.
					if (windowed) flushPending();
					else startCycle();
				}
				await chain;
			}
			await chain;
			if (hasFailure) throw failure;
		},
	};
}

export function openFrameProgress<TContext extends object | undefined>(
	lane: Lane<TContext>,
	drive: Drive,
	responseEntryId: string,
): ProgressChannel<AssistantMessageFrame> {
	const address = pendingAssistantFrames(drive.operationId, responseEntryId);
	return openProgress(
		lane,
		drive,
		(frame) => appendList(address, frame),
		(state) => {
			const run = state.operation?.state;
			if (run === undefined) return false;
			return (
				(run.at === "assistant.effect_pending" || run.at === "deferred.effect_pending") &&
				run.responseEntryId === responseEntryId
			);
		},
		{ intervalMs: lane.readConfig().assistantProgressCommitIntervalMs },
	);
}

export function openToolProgress<TContext extends object | undefined>(
	lane: Lane<TContext>,
	drive: Drive,
	turnId: string,
	sourceIndex: number,
	invocationId: string,
): ProgressChannel<AgentToolResult<unknown>> {
	const address = pendingToolOutput(drive.operationId, invocationId);
	return openProgress(
		lane,
		drive,
		(snapshot) => setValue(address, snapshot),
		(state) => {
			const operation = state.operation;
			if (operation?.state.at !== "tools") return false;
			const batch = operation.state.batch;
			return (
				batch.turnId === turnId &&
				batch.calls.some(
					(call) =>
						call.sourceIndex === sourceIndex &&
						call.resultEntryId === invocationId &&
						call.status === "effect_pending",
				)
			);
		},
		// Deliberate relaxation of upstream pi 0.99.2's "no checkpoint write is dropped or
		// coalesced" contract: tool progress writes are complete snapshots (setValue), so
		// updates arriving while a commit is in flight collapse to the latest snapshot without
		// changing the persisted final state. The tool still controls its own update cadence.
		{ coalesce: true },
	);
}
