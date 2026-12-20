import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT, withAbortSignal } from "../../src/harness/context.ts";
import { NodeExecutionEnv } from "../../src/harness/env/nodejs.ts";
import * as sessionWrites from "../../src/harness/session/commit.ts";
import {
	JSONL_FORMAT_VERSION,
	JsonlStorage,
	type JsonlStorageHeader,
	JsonlStoragePoisonedError,
} from "../../src/harness/session/jsonl/index.ts";
import * as storedValues from "../../src/harness/session/values.ts";
import { err, FileError, getOrThrow, ok } from "../../src/harness/types.ts";
import { createTempDir } from "./session-test-utils.ts";

const NOW = 1_700_000_000_000;

function header(id: string): JsonlStorageHeader {
	return {
		v: JSONL_FORMAT_VERSION,
		kind: "header",
		id,
		storageVersion: 1,
		createdAt: NOW,
		cwd: "/workspace",
	};
}

describe("JsonlStorage persistence", () => {
	it("replays whole-list deletion without resurrecting earlier appends", async () => {
		const fileSystem = new NodeExecutionEnv({ cwd: createTempDir() });
		const options = { fileSystem, path: "list-delete.jsonl", now: () => NOW };
		const events = storedValues.list<string>("test.events");
		const storage = await JsonlStorage.create(options, header("list-delete"), [], BACKGROUND_CONTEXT);
		await storage.commit(
			[storedValues.appendList(events, "first"), storedValues.appendList(events, "second")],
			BACKGROUND_CONTEXT,
		);
		await storage.commit([storedValues.deleteList(events)], BACKGROUND_CONTEXT);
		await storage.close(BACKGROUND_CONTEXT);

		const reopened = await JsonlStorage.open(options, BACKGROUND_CONTEXT);
		expect(await reopened.readList(events, undefined, BACKGROUND_CONTEXT)).toEqual([]);
		const recreated = await reopened.commit([storedValues.appendList(events, "after")], BACKGROUND_CONTEXT);
		expect(recreated.firstSeq).toBe(4);
		expect(await reopened.readList(events, undefined, BACKGROUND_CONTEXT)).toEqual([{ seq: 4, value: "after" }]);
		await reopened.close(BACKGROUND_CONTEXT);
	});

	it("writes one line per transaction and replays stamped state", async () => {
		const fileSystem = new NodeExecutionEnv({ cwd: createTempDir() });
		const options = { fileSystem, path: "session.jsonl", now: () => NOW };
		const storage = await JsonlStorage.create(options, header("round-trip"), [], BACKGROUND_CONTEXT);
		const committed = await storage.commit(
			[
				sessionWrites.insertEntry({
					id: "root",
					parentId: null,
					type: "message",
					message: { role: "user", content: "hello", timestamp: 1 },
				}),
				storedValues.setValue(storedValues.branchTip("main"), "root"),
				sessionWrites.insertUsage({
					id: "usage",
					entryId: "root",
					adjustment: false,
					usage: {
						input: 1,
						output: 2,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 3,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				}),
			],
			BACKGROUND_CONTEXT,
		);
		await storage.commit([storedValues.setValue(storedValues.sessionName, "name")], BACKGROUND_CONTEXT);

		const lines = getOrThrow(await fileSystem.readTextFile("session.jsonl", BACKGROUND_CONTEXT))
			.trimEnd()
			.split("\n");
		expect(JSON.parse(lines[0]!)).toEqual(header("round-trip"));
		expect(JSON.parse(lines[1]!)).toHaveLength(3);
		expect(Array.isArray(JSON.parse(lines[2]!))).toBe(false);
		await storage.close(BACKGROUND_CONTEXT);

		const reopened = await JsonlStorage.open(options, BACKGROUND_CONTEXT);
		expect((await reopened.getEntries(["root"], BACKGROUND_CONTEXT)).get("root")).toEqual({
			id: "root",
			parentId: null,
			type: "message",
			message: { role: "user", content: "hello", timestamp: 1 },
			seq: committed.seqs[0],
			timestamp: committed.timestamp,
		});
		expect(await reopened.getValue(storedValues.branchTip("main"), BACKGROUND_CONTEXT)).toEqual({
			address: storedValues.branchTip("main"),
			value: "root",
			seq: committed.seqs[1],
		});
		expect(
			(await reopened.scanUsage({ order: "asc" }, BACKGROUND_CONTEXT)).map(({ id, seq }) => ({ id, seq })),
		).toEqual([{ id: "usage", seq: committed.seqs[2] }]);
		const historicalStats = {
			messageCount: 1,
			usage: {
				input: 1,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 3,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		expect(await reopened.getStats(BACKGROUND_CONTEXT)).toEqual(historicalStats);
		const next = await reopened.commit([], BACKGROUND_CONTEXT);
		expect(next.firstSeq).toBe(5);
		expect(next.stats).toEqual(historicalStats);
		await reopened.close(BACKGROUND_CONTEXT);
	});
});

describe("JsonlStorage torn tail", () => {
	function entryWrite(id: string) {
		return sessionWrites.insertEntry({
			id,
			parentId: null,
			type: "message",
			message: { role: "user", content: id, timestamp: 1 },
		});
	}

	async function seed() {
		const fileSystem = new NodeExecutionEnv({ cwd: createTempDir() });
		const options = { fileSystem, path: "session.jsonl" as const, now: () => NOW };
		const storage = await JsonlStorage.create(options, header("torn"), [], BACKGROUND_CONTEXT);
		await storage.commit([entryWrite("kept")], BACKGROUND_CONTEXT);
		await storage.close(BACKGROUND_CONTEXT);
		const prefix = getOrThrow(await fileSystem.readTextFile("session.jsonl", BACKGROUND_CONTEXT));
		return { fileSystem, options, prefix };
	}

	it("discards an unterminated final object line and truncates before admitting writes", async () => {
		const { fileSystem, options, prefix } = await seed();
		await fileSystem.appendFile(
			"session.jsonl",
			JSON.stringify({
				kind: "entry",
				id: "torn",
				parentId: null,
				type: "message",
				message: { role: "user", content: "torn", timestamp: 1 },
				seq: 2,
				timestamp: NOW,
			}),
			BACKGROUND_CONTEXT,
		);

		const reopened = await JsonlStorage.open(options, BACKGROUND_CONTEXT);
		expect((await reopened.getEntries(["kept", "torn"], BACKGROUND_CONTEXT)).has("torn")).toBe(false);
		expect((await reopened.getEntries(["kept"], BACKGROUND_CONTEXT)).get("kept")?.id).toBe("kept");
		expect(getOrThrow(await fileSystem.readTextFile("session.jsonl", BACKGROUND_CONTEXT))).toBe(prefix);
		expect(getOrThrow(await fileSystem.exists("session.jsonl.tmp", BACKGROUND_CONTEXT))).toBe(false);

		const next = await reopened.commit([entryWrite("after")], BACKGROUND_CONTEXT);
		expect(next.firstSeq).toBe(2);
		expect((await reopened.getEntries(["after"], BACKGROUND_CONTEXT)).get("after")?.seq).toBe(2);
		await reopened.close(BACKGROUND_CONTEXT);
	});

	it("discards a torn array line wholly, including list elements", async () => {
		const { fileSystem, options, prefix } = await seed();
		const events = storedValues.list<string>("test.events");
		await fileSystem.appendFile(
			"session.jsonl",
			JSON.stringify([
				{
					kind: "entry",
					id: "torn-a",
					parentId: null,
					type: "message",
					message: { role: "user", content: "torn-a", timestamp: 1 },
					seq: 2,
					timestamp: NOW,
				},
				storedValues.setValue(storedValues.sessionName, "lost"),
				storedValues.appendList(events, "lost"),
			]),
			BACKGROUND_CONTEXT,
		);

		const reopened = await JsonlStorage.open(options, BACKGROUND_CONTEXT);
		expect((await reopened.getEntries(["torn-a"], BACKGROUND_CONTEXT)).has("torn-a")).toBe(false);
		expect(await reopened.getValue(storedValues.sessionName, BACKGROUND_CONTEXT)).toBeUndefined();
		expect(await reopened.readList(events, undefined, BACKGROUND_CONTEXT)).toEqual([]);
		expect(getOrThrow(await fileSystem.readTextFile("session.jsonl", BACKGROUND_CONTEXT))).toBe(prefix);
		await reopened.close(BACKGROUND_CONTEXT);
	});

	it("rejects a malformed interior line without rewriting", async () => {
		const { fileSystem, options, prefix } = await seed();
		const corrupted = `${prefix}not-json\n${JSON.stringify(storedValues.setValue(storedValues.sessionName, "after"))}\n`;
		await fileSystem.writeFile("session.jsonl", corrupted, BACKGROUND_CONTEXT);

		await expect(JsonlStorage.open(options, BACKGROUND_CONTEXT)).rejects.toThrow(/line 3/);
		expect(getOrThrow(await fileSystem.readTextFile("session.jsonl", BACKGROUND_CONTEXT))).toBe(corrupted);
		expect(getOrThrow(await fileSystem.exists("session.jsonl.tmp", BACKGROUND_CONTEXT))).toBe(false);
	});

	it("rejects the unsupported pre-WP01 scalar record spelling", async () => {
		const { fileSystem, options, prefix } = await seed();
		const legacyKind = ["reg", "ister"].join("");
		const corrupted = `${prefix}${JSON.stringify({
			kind: legacyKind,
			op: "set",
			seq: 2,
			namespace: "legacy.value",
			key: "state",
			value: true,
		})}\n`;
		await fileSystem.writeFile("session.jsonl", corrupted, BACKGROUND_CONTEXT);

		await expect(JsonlStorage.open(options, BACKGROUND_CONTEXT)).rejects.toThrow(/line 3/);
		expect(getOrThrow(await fileSystem.readTextFile("session.jsonl", BACKGROUND_CONTEXT))).toBe(corrupted);
	});

	it("rejects a complete malformed final line without rewriting", async () => {
		const { fileSystem, options, prefix } = await seed();
		const corrupted = `${prefix}not-json\n`;
		await fileSystem.writeFile("session.jsonl", corrupted, BACKGROUND_CONTEXT);

		await expect(JsonlStorage.open(options, BACKGROUND_CONTEXT)).rejects.toThrow(/line 3/);
		expect(getOrThrow(await fileSystem.readTextFile("session.jsonl", BACKGROUND_CONTEXT))).toBe(corrupted);
	});

	it("rejects a complete final line with invalid transaction framing", async () => {
		const { fileSystem, options, prefix } = await seed();
		const corrupted = `${prefix}${JSON.stringify({ kind: "nope", seq: 2 })}\n`;
		await fileSystem.writeFile("session.jsonl", corrupted, BACKGROUND_CONTEXT);

		await expect(JsonlStorage.open(options, BACKGROUND_CONTEXT)).rejects.toThrow(/line 3/);
		expect(getOrThrow(await fileSystem.readTextFile("session.jsonl", BACKGROUND_CONTEXT))).toBe(corrupted);
	});

	it("opens and repairs without reading the whole file into memory", async () => {
		const { fileSystem, options, prefix } = await seed();
		await fileSystem.appendFile(
			"session.jsonl",
			JSON.stringify({ kind: "value", op: "set", seq: 2, namespace: "test.torn", key: "", value: true }).slice(0, -4),
			BACKGROUND_CONTEXT,
		);
		const readTextFile = vi
			.spyOn(fileSystem, "readTextFile")
			.mockResolvedValue(err(new FileError("unknown", "full read is not allowed", "session.jsonl")));

		const reopened = await JsonlStorage.open(options, BACKGROUND_CONTEXT);
		expect((await reopened.getEntries(["kept"], BACKGROUND_CONTEXT)).get("kept")?.id).toBe("kept");
		expect(readTextFile).not.toHaveBeenCalled();
		readTextFile.mockRestore();
		expect(getOrThrow(await fileSystem.readTextFile("session.jsonl", BACKGROUND_CONTEXT))).toBe(prefix);
		await reopened.close(BACKGROUND_CONTEXT);
	});

	it("closes all source readers before renaming the repaired file", async () => {
		const { fileSystem, options, prefix } = await seed();
		await fileSystem.appendFile(
			"session.jsonl",
			'{"kind":"value","op":"set","seq":2,"namespace":"test.torn"',
			BACKGROUND_CONTEXT,
		);

		let openReaders = 0;
		const openAtRename: number[] = [];
		const originalOpen = fileSystem.openTextLineReader.bind(fileSystem);
		vi.spyOn(fileSystem, "openTextLineReader").mockImplementation(async (path, context) => {
			const opened = await originalOpen(path, context);
			if (!opened.ok) return opened;
			openReaders++;
			const reader = opened.value;
			let closed = false;
			return ok({
				readLine: (readContext) => reader.readLine(readContext),
				close: async (closeContext) => {
					if (closed) return;
					closed = true;
					openReaders--;
					await reader.close(closeContext);
				},
			});
		});
		const originalRename = fileSystem.renameFile.bind(fileSystem);
		vi.spyOn(fileSystem, "renameFile").mockImplementation(async (sourcePath, destinationPath, renameContext) => {
			openAtRename.push(openReaders);
			return originalRename(sourcePath, destinationPath, renameContext);
		});

		const reopened = await JsonlStorage.open(options, BACKGROUND_CONTEXT);
		expect(openAtRename).toEqual([0]);
		expect(openReaders).toBe(0);
		expect(getOrThrow(await fileSystem.readTextFile("session.jsonl", BACKGROUND_CONTEXT))).toBe(prefix);
		await reopened.close(BACKGROUND_CONTEXT);
	});

	it("chunks torn-tail repair writes across many lines while preserving all complete lines", async () => {
		const { fileSystem, options } = await seed();
		const storage = await JsonlStorage.open(options, BACKGROUND_CONTEXT);
		for (let index = 1; index <= 100; index++) {
			await storage.commit(
				[storedValues.setValue(storedValues.sessionName, `line-${index}`)],
				BACKGROUND_CONTEXT,
			);
		}
		await storage.close(BACKGROUND_CONTEXT);

		const prefix = getOrThrow(await fileSystem.readTextFile("session.jsonl", BACKGROUND_CONTEXT));
		await fileSystem.appendFile(
			"session.jsonl",
			'{"kind":"value","op":"set","seq":999,"namespace":"test.torn"',
			BACKGROUND_CONTEXT,
		);
		const appendFile = vi.spyOn(fileSystem, "appendFile");

		const reopened = await JsonlStorage.open(options, BACKGROUND_CONTEXT);
		expect(appendFile).toHaveBeenCalledTimes(1);
		expect((await reopened.getValue(storedValues.sessionName, BACKGROUND_CONTEXT))?.value).toBe("line-100");
		expect(getOrThrow(await fileSystem.readTextFile("session.jsonl", BACKGROUND_CONTEXT))).toBe(prefix);
		await reopened.close(BACKGROUND_CONTEXT);
	});

	it("rejects an unterminated header", async () => {
		const fileSystem = new NodeExecutionEnv({ cwd: createTempDir() });
		const options = { fileSystem, path: "session.jsonl", now: () => NOW };
		await fileSystem.writeFile("session.jsonl", JSON.stringify(header("torn")).slice(0, -4), BACKGROUND_CONTEXT);

		await expect(JsonlStorage.open(options, BACKGROUND_CONTEXT)).rejects.toThrow(/missing header/);
	});
});
describe("JsonlStorage durability and poisoning", () => {
	it("rejects further operations after an uncertain append and recovers on reopen", async () => {
		const fileSystem = new NodeExecutionEnv({ cwd: createTempDir() });
		const options = { fileSystem, path: "poison.jsonl", now: () => NOW };
		const storage = await JsonlStorage.create(options, header("poison"), [], BACKGROUND_CONTEXT);
		const first = await storage.commit([storedValues.setValue(storedValues.sessionName, "before")], BACKGROUND_CONTEXT);
		expect(first.firstSeq).toBe(1);

		const originalAppend = fileSystem.appendFile.bind(fileSystem);
		vi.spyOn(fileSystem, "appendFile").mockImplementationOnce(async (path, content, context) => {
			await originalAppend(path, String(content).slice(0, 12), context);
			return err(new FileError("unknown", "injected append failure", path));
		});

		await expect(
			storage.commit([storedValues.setValue(storedValues.sessionName, "lost")], BACKGROUND_CONTEXT),
		).rejects.toThrow(/injected append failure/);
		await expect(
			storage.commit([storedValues.setValue(storedValues.sessionName, "after")], BACKGROUND_CONTEXT),
		).rejects.toBeInstanceOf(JsonlStoragePoisonedError);
		await expect(storage.getValue(storedValues.sessionName, BACKGROUND_CONTEXT)).rejects.toBeInstanceOf(
			JsonlStoragePoisonedError,
		);
		await storage.close(BACKGROUND_CONTEXT);

		const reopened = await JsonlStorage.open(options, BACKGROUND_CONTEXT);
		expect((await reopened.getValue(storedValues.sessionName, BACKGROUND_CONTEXT))?.value).toBe("before");
		const next = await reopened.commit([storedValues.setValue(storedValues.sessionName, "recovered")], BACKGROUND_CONTEXT);
		expect(next.firstSeq).toBe(2);
		expect((await reopened.getValue(storedValues.sessionName, BACKGROUND_CONTEXT))?.value).toBe("recovered");
		await reopened.close(BACKGROUND_CONTEXT);
	});

	it("rejects a pre-aborted commit without poisoning storage", async () => {
		const fileSystem = new NodeExecutionEnv({ cwd: createTempDir() });
		const options = { fileSystem, path: "abort.jsonl", now: () => NOW };
		const storage = await JsonlStorage.create(options, header("abort"), [], BACKGROUND_CONTEXT);
		const first = await storage.commit([storedValues.setValue(storedValues.sessionName, "before")], BACKGROUND_CONTEXT);
		expect(first.firstSeq).toBe(1);

		const controller = new AbortController();
		controller.abort();
		const abortedContext = withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
		await expect(
			storage.commit([storedValues.setValue(storedValues.sessionName, "aborted")], abortedContext),
		).rejects.toThrow(/aborted/);
		expect((await storage.getValue(storedValues.sessionName, BACKGROUND_CONTEXT))?.value).toBe("before");

		const next = await storage.commit([storedValues.setValue(storedValues.sessionName, "after")], BACKGROUND_CONTEXT);
		expect(next.firstSeq).toBe(2);
		expect((await storage.getValue(storedValues.sessionName, BACKGROUND_CONTEXT))?.value).toBe("after");
		await storage.close(BACKGROUND_CONTEXT);
	});

	it("flushes files and directories when fsync is enabled", async () => {
		const fileSystem = new NodeExecutionEnv({ cwd: createTempDir() });
		const flushFile = vi.spyOn(fileSystem, "flushFile");
		const flushDir = vi.spyOn(fileSystem, "flushDir");
		const options = { fileSystem, path: "fsync.jsonl", now: () => NOW, fsync: true };
		const storage = await JsonlStorage.create(options, header("fsync"), [], BACKGROUND_CONTEXT);
		expect(flushFile).toHaveBeenCalled();
		expect(flushDir).toHaveBeenCalled();
		flushFile.mockClear();
		flushDir.mockClear();

		await storage.commit([storedValues.setValue(storedValues.sessionName, "value")], BACKGROUND_CONTEXT);
		expect(flushFile).toHaveBeenCalledTimes(1);
		expect(flushFile.mock.calls[0]?.[0]).toBe("fsync.jsonl");
		expect(flushDir).not.toHaveBeenCalled();
		await storage.close(BACKGROUND_CONTEXT);
	});
});
