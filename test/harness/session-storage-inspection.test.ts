import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	BACKGROUND_CONTEXT,
	type FileSystem,
	inspectJsonlSessionFile,
	JsonlSessionRepo,
	MemorySessionRepo,
	type ReadOnlySession,
	type SessionInspectOptions,
	type SessionInspectResult,
	type SessionListOptions,
	type SessionMessageScanOptions,
	type ScannedSessionMessage,
	scanJsonlSessionMessages,
	sessionName,
	setValue,
	value,
} from "../../src/index.ts";
import { NodeExecutionEnv } from "../../src/harness/env/nodejs.ts";
import { createTempDir } from "./session-test-utils.ts";

const FACTS = value<{ kind?: string; depth?: number }>("app.session.facts");
const META_KEYED = value<string>("app.session.meta", "slot-1");

function createCountingFileSystem(base: FileSystem): {
	fs: FileSystem;
	getOpenReaders: () => number;
	getOpenedCount: () => number;
} {
	let openReaders = 0;
	let openedCount = 0;
	const fs: FileSystem = {
		cwd: base.cwd,
		absolutePath: (p, ctx) => base.absolutePath(p, ctx),
		joinPath: (parts, ctx) => base.joinPath(parts, ctx),
		readTextFile: (p, ctx) => base.readTextFile(p, ctx),
		readTextLines: (p, opts, ctx) => base.readTextLines(p, opts, ctx),
		readBinaryFile: (p, ctx) => base.readBinaryFile(p, ctx),
		writeFile: (p, content, ctx) => base.writeFile(p, content, ctx),
		appendFile: (p, content, ctx) => base.appendFile(p, content, ctx),
		renameFile: (src, dst, ctx) => base.renameFile(src, dst, ctx),
		fileInfo: (p, ctx) => base.fileInfo(p, ctx),
		listDir: (p, ctx) => base.listDir(p, ctx),
		canonicalPath: (p, ctx) => base.canonicalPath(p, ctx),
		exists: (p, ctx) => base.exists(p, ctx),
		createDir: (p, opts, ctx) => base.createDir(p, opts, ctx),
		remove: (p, opts, ctx) => base.remove(p, opts, ctx),
		createTempDir: (prefix, ctx) => base.createTempDir(prefix, ctx),
		createTempFile: (opts, ctx) => base.createTempFile(opts, ctx),
		cleanup: (ctx) => base.cleanup(ctx),
		...(base.flushFile ? { flushFile: (p, ctx) => base.flushFile!(p, ctx) } : {}),
		...(base.flushDir ? { flushDir: (p, ctx) => base.flushDir!(p, ctx) } : {}),
		async openTextLineReader(path, ctx) {
			const result = await base.openTextLineReader(path, ctx);
			if (!result.ok) return result;
			openReaders++;
			openedCount++;
			let closed = false;
			return {
				ok: true,
				value: {
					readLine: (readCtx) => result.value.readLine(readCtx),
					async close(closeCtx) {
						if (!closed) {
							closed = true;
							openReaders--;
						}
						await result.value.close(closeCtx);
					},
				},
			};
		},
	};
	return {
		fs,
		getOpenReaders: () => openReaders,
		getOpenedCount: () => openedCount,
	};
}

describe("Session storage: initialValues and parentSessionId filtering", () => {
	it("persists initialValues atomically on JsonlSessionRepo.create and preserves them across reopen", async () => {
		const root = createTempDir();
		const cwd = join(root, "ws");
		const env = new NodeExecutionEnv({ cwd });
		const repo = new JsonlSessionRepo({ fileSystem: env, sessionsRoot: join(root, "sessions") });

		const session = await repo.create(
			{
				id: "s-atomic",
				cwd,
				initialValues: [setValue(FACTS, { kind: "child", depth: 2 }), setValue(META_KEYED, "alpha")],
			},
			BACKGROUND_CONTEXT,
		);

		expect((await session.getValue(FACTS, BACKGROUND_CONTEXT))?.value).toEqual({ kind: "child", depth: 2 });
		expect((await session.getValue(META_KEYED, BACKGROUND_CONTEXT))?.value).toBe("alpha");
		const meta = session.metadata;
		await session.close(BACKGROUND_CONTEXT);

		// Verify header + initial value records live in the created JSONL file.
		const raw = await readFile(meta.path, "utf8");
		expect(raw).toContain("app.session.facts");
		expect(raw).toContain("alpha");

		const reopened = await repo.open(meta, BACKGROUND_CONTEXT);
		expect((await reopened.getValue(FACTS, BACKGROUND_CONTEXT))?.value).toEqual({ kind: "child", depth: 2 });
		expect((await reopened.getValue(META_KEYED, BACKGROUND_CONTEXT))?.value).toBe("alpha");
		await reopened.close(BACKGROUND_CONTEXT);
	});

	it("rejects non-set initialValues and cleans up without reserving the session id", async () => {
		const root = createTempDir();
		const cwd = join(root, "ws");
		const env = new NodeExecutionEnv({ cwd });
		const repo = new JsonlSessionRepo({ fileSystem: env, sessionsRoot: join(root, "sessions") });

		await expect(
			repo.create(
				{
					id: "s-bad",
					cwd,
					initialValues: [{ kind: "value", op: "delete", namespace: "x", key: "" } as never],
				},
				BACKGROUND_CONTEXT,
			),
		).rejects.toThrow(TypeError);

		expect(await repo.list({ cwd }, BACKGROUND_CONTEXT)).toEqual([]);

		// Same id must remain usable after rejected create.
		const retry = await repo.create({ id: "s-bad", cwd }, BACKGROUND_CONTEXT);
		await retry.close(BACKGROUND_CONTEXT);
	});

	it("supports initialValues and parentSessionId filtering on MemorySessionRepo", async () => {
		const repo = new MemorySessionRepo();
		const root = await repo.create(
			{
				id: "root-1",
				initialValues: [setValue(FACTS, { kind: "main", depth: 0 })],
			},
			BACKGROUND_CONTEXT,
		);
		const child = await repo.create(
			{
				id: "child-1",
				parentSessionId: "root-1",
				initialValues: [setValue(FACTS, { kind: "subagent", depth: 1 })],
			},
			BACKGROUND_CONTEXT,
		);
		expect((await root.getValue(FACTS, BACKGROUND_CONTEXT))?.value).toEqual({ kind: "main", depth: 0 });
		expect((await child.getValue(FACTS, BACKGROUND_CONTEXT))?.value).toEqual({ kind: "subagent", depth: 1 });

		const topOnly: SessionListOptions = { parentSessionId: null };
		expect((await repo.list(topOnly, BACKGROUND_CONTEXT)).map((m) => m.id)).toEqual(["root-1"]);
		expect((await repo.list({ parentSessionId: "root-1" }, BACKGROUND_CONTEXT)).map((m) => m.id)).toEqual([
			"child-1",
		]);
		expect((await repo.list(undefined, BACKGROUND_CONTEXT)).map((m) => m.id).sort()).toEqual(["child-1", "root-1"]);

		await root.close(BACKGROUND_CONTEXT);
		await child.close(BACKGROUND_CONTEXT);
	});

	it("filters JsonlSessionRepo.list by parentSessionId", async () => {
		const root = createTempDir();
		const cwd = join(root, "ws");
		const env = new NodeExecutionEnv({ cwd });
		const repo = new JsonlSessionRepo({ fileSystem: env, sessionsRoot: join(root, "sessions") });

		const s1 = await repo.create({ id: "top-a", cwd }, BACKGROUND_CONTEXT);
		const s2 = await repo.create({ id: "child-a", cwd, parentSessionId: "top-a" }, BACKGROUND_CONTEXT);
		const s3 = await repo.create({ id: "child-b", cwd, parentSessionId: "other" }, BACKGROUND_CONTEXT);
		await Promise.all([
			s1.close(BACKGROUND_CONTEXT),
			s2.close(BACKGROUND_CONTEXT),
			s3.close(BACKGROUND_CONTEXT),
		]);

		expect((await repo.list({ cwd }, BACKGROUND_CONTEXT)).map((m) => m.id).sort()).toEqual([
			"child-a",
			"child-b",
			"top-a",
		]);
		expect((await repo.list({ cwd, parentSessionId: null }, BACKGROUND_CONTEXT)).map((m) => m.id)).toEqual([
			"top-a",
		]);
		expect((await repo.list({ cwd, parentSessionId: "top-a" }, BACKGROUND_CONTEXT)).map((m) => m.id)).toEqual([
			"child-a",
		]);
	});
});

describe("Session inspection: inspect, scanMessages, and openReadOnly", () => {
	it("inspects v4 sessions including batch arrays, deletes, torn tails, and releases readers while open", async () => {
		const root = createTempDir();
		const cwd = join(root, "ws");
		const baseEnv = new NodeExecutionEnv({ cwd });
		const counting = createCountingFileSystem(baseEnv);
		let tick = 1000;
		const repo = new JsonlSessionRepo({
			fileSystem: counting.fs,
			sessionsRoot: join(root, "sessions"),
			now: () => tick,
		});

		const session = await repo.create(
			{
				id: "s-inspect",
				cwd,
				initialValues: [setValue(FACTS, { kind: "subagent", depth: 1 }), setValue(META_KEYED, "first")],
			},
			BACKGROUND_CONTEXT,
		);
		const meta = session.metadata;
		await session.setName("Initial Title", BACKGROUND_CONTEXT);
		const branch = await session.createBranch("main", null, BACKGROUND_CONTEXT);
		tick = 1000;
		await branch.appendMessage({ role: "user", content: "first question", timestamp: 1000 }, BACKGROUND_CONTEXT);
		tick = 5000;
		await branch.appendMessage(
			{ role: "user", content: "second question", timestamp: 5000 },
			BACKGROUND_CONTEXT,
		);
		await session.setName("Renamed Title", BACKGROUND_CONTEXT);
		await session.deleteValue(META_KEYED, BACKGROUND_CONTEXT);

		// Append a batched line containing a value override, name clear, and message.
		const batched = [
			{
				kind: "value",
				op: "set",
				seq: 100,
				namespace: FACTS.namespace,
				key: "",
				value: { kind: "main", depth: 0 },
			},
			{
				kind: "entry",
				seq: 101,
				id: "batch-msg-1",
				parentId: null,
				timestamp: 9000,
				type: "message",
				message: { role: "user", content: "from batch", timestamp: 9000 },
			},
		];
		await appendFile(meta.path, `${JSON.stringify(batched)}\n{"torn":`);

		// Inspect works concurrently while `session` is still open.
		const inspectOptions: SessionInspectOptions = {
			values: [FACTS, META_KEYED],
			includeMessageStats: true,
		};
		const inspected: SessionInspectResult = await repo.inspect(meta, inspectOptions, BACKGROUND_CONTEXT);
		expect(inspected.format).toBe("v4");
		expect(inspected.name).toBe("Renamed Title");
		expect(inspected.truncatedTail).toBe(true);
		expect(inspected.malformedLineCount).toBeUndefined();
		expect(inspected.activityAt).toBe(9000);
		expect(inspected.messageCount).toBe(3);
		expect(inspected.getValue(FACTS)).toEqual({ kind: "main", depth: 0 });
		expect(inspected.getValue(META_KEYED)).toBeUndefined();
		expect(counting.getOpenReaders()).toBe(0);

		// Direct helper matches repo.inspect and also handles deleted session name.
		await session.setName(undefined, BACKGROUND_CONTEXT);
		// Append a clean newline after torn tail before checking setName delete? Note torn line ends prior inspection.
		// Write a fresh clean file to verify op:"delete" on pi.session.name.
		const cleanPath = join(root, "clean.jsonl");
		await writeFile(
			cleanPath,
			[
				JSON.stringify({ v: 4, kind: "header", id: "c1", storageVersion: 1, createdAt: 1, cwd }),
				JSON.stringify({ kind: "value", op: "set", seq: 1, namespace: "pi.session.name", key: "", value: "Temp" }),
				JSON.stringify({ kind: "value", op: "delete", seq: 2, namespace: "pi.session.name", key: "" }),
			].join("\n") + "\n",
		);
		const cleanInspected = await inspectJsonlSessionFile(
			counting.fs,
			cleanPath,
			{ ...meta, id: "c1", path: cleanPath },
			{ includeMessageStats: true },
			BACKGROUND_CONTEXT,
		);
		expect(cleanInspected.name).toBeUndefined();
		expect(cleanInspected.truncatedTail).toBe(false);
		expect(cleanInspected.malformedLineCount).toBeUndefined();
		expect(cleanInspected.messageCount).toBe(0);
		expect(cleanInspected.activityAt).toBeUndefined();

		const scanOpts: SessionMessageScanOptions = { role: "user" };
		const scanned: ScannedSessionMessage[] = await scanJsonlSessionMessages(
			counting.fs,
			meta.path,
			scanOpts,
			BACKGROUND_CONTEXT,
		);
		expect(scanned.map((m) => m.timestamp)).toEqual([1000, 5000, 9000]);
		expect(scanned.map((m) => m.message.role)).toEqual(["user", "user", "user"]);
		expect(counting.getOpenReaders()).toBe(0);
		expect(counting.getOpenedCount()).toBeGreaterThanOrEqual(3);

		await session.close(BACKGROUND_CONTEXT);
	});

	it("inspects and scans legacy v3 files without modifying a single byte", async () => {
		const root = createTempDir();
		const cwd = join(root, "ws");
		const env = new NodeExecutionEnv({ cwd });
		const sessionsRoot = join(root, "sessions");
		const repo = new JsonlSessionRepo({ fileSystem: env, sessionsRoot });
		const dir = join(sessionsRoot, `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
		await env.createDir(dir, { recursive: true }, BACKGROUND_CONTEXT);
		const filePath = join(dir, "2026-01-01T00-00-00-000Z_legacy-1.jsonl");
		const legacyContent =
			[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "legacy-1",
					timestamp: "2026-01-01T00:00:00.000Z",
					cwd,
				}),
				JSON.stringify({
					type: "session_info",
					id: "info-1",
					parentId: null,
					timestamp: "2026-01-01T00:00:01.000Z",
					name: "Legacy Chat",
				}),
				JSON.stringify({
					type: "message",
					id: "m1",
					parentId: "info-1",
					timestamp: "2026-01-01T00:01:00.000Z",
					message: { role: "user", content: "legacy prompt", timestamp: Date.parse("2026-01-01T00:01:00.000Z") },
				}),
				JSON.stringify({
					type: "message",
					id: "m2",
					parentId: "m1",
					timestamp: "2026-01-01T00:02:00.000Z",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "legacy reply" }],
						api: "faux",
						provider: "faux",
						model: "faux-1",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: Date.parse("2026-01-01T00:02:00.000Z"),
					},
				}),
				JSON.stringify({
					type: "custom_message",
					id: "cm1",
					parentId: "m2",
					timestamp: "2026-01-01T00:03:00.000Z",
					customType: "notice",
					content: "custom note",
					display: true,
				}),
			].join("\n") + "\n";
		await writeFile(filePath, legacyContent, "utf8");
		const beforeBytes = await readFile(filePath);

		const [meta] = await repo.list({ cwd }, BACKGROUND_CONTEXT);
		expect(meta?.id).toBe("legacy-1");

		const inspected = await repo.inspect(
			meta!,
			{ includeMessageStats: true, values: [sessionName] },
			BACKGROUND_CONTEXT,
		);
		expect(inspected.format).toBe("v3-legacy");
		expect(inspected.name).toBe("Legacy Chat");
		expect(inspected.getValue(sessionName)).toBe("Legacy Chat");
		expect(inspected.truncatedTail).toBe(false);
		expect(inspected.malformedLineCount).toBeUndefined();
		expect(inspected.messageCount).toBe(3);
		expect(inspected.activityAt).toBe(Date.parse("2026-01-01T00:03:00.000Z"));

		const userMessages = await repo.scanMessages(meta!, { role: "user" }, BACKGROUND_CONTEXT);
		expect(userMessages).toHaveLength(1);
		expect(userMessages[0]?.timestamp).toBe(Date.parse("2026-01-01T00:01:00.000Z"));

		const allMessages = await repo.scanMessages(meta!, undefined, BACKGROUND_CONTEXT);
		expect(allMessages).toHaveLength(3);
		const customMessages = await repo.scanMessages(meta!, { role: "custom" }, BACKGROUND_CONTEXT);
		expect(customMessages).toHaveLength(1);
		expect(customMessages[0]?.timestamp).toBe(Date.parse("2026-01-01T00:03:00.000Z"));

		const ro: ReadOnlySession = await repo.openReadOnly(meta!, BACKGROUND_CONTEXT);
		expect(await ro.getName(BACKGROUND_CONTEXT)).toBe("Legacy Chat");
		await ro.close(BACKGROUND_CONTEXT);

		const afterBytes = await readFile(filePath);
		expect(afterBytes.equals(beforeBytes)).toBe(true);
	});

	it("openReadOnly reads concurrently with open sessions and does not repair torn tails", async () => {
		const root = createTempDir();
		const cwd = join(root, "ws");
		const env = new NodeExecutionEnv({ cwd });
		const repo = new JsonlSessionRepo({ fileSystem: env, sessionsRoot: join(root, "sessions") });

		const session = await repo.create(
			{ id: "s-ro", cwd, initialValues: [setValue(FACTS, { kind: "main", depth: 0 })] },
			BACKGROUND_CONTEXT,
		);
		const meta = session.metadata;
		await session.setName("ReadOnly Name", BACKGROUND_CONTEXT);
		const branch = await session.createBranch("main", null, BACKGROUND_CONTEXT);
		await branch.appendMessage({ role: "user", content: "hello ro", timestamp: 42 }, BACKGROUND_CONTEXT);

		// Works concurrently while writer handle holds openSessions slot.
		const roWhileOpen = await repo.openReadOnly(meta, BACKGROUND_CONTEXT);
		expect(await roWhileOpen.getName(BACKGROUND_CONTEXT)).toBe("ReadOnly Name");
		expect((await roWhileOpen.getValue(FACTS, BACKGROUND_CONTEXT))?.value).toEqual({ kind: "main", depth: 0 });
		const roBranch = await roWhileOpen.branch("main", BACKGROUND_CONTEXT);
		expect((await roBranch?.findEntries(undefined, BACKGROUND_CONTEXT))?.length).toBe(1);
		await roWhileOpen.close(BACKGROUND_CONTEXT);

		await session.close(BACKGROUND_CONTEXT);

		// Append a torn tail and confirm openReadOnly does NOT repair or rewrite it.
		await appendFile(meta.path, '{"incomplete":true');
		const beforeBytes = await readFile(meta.path);

		const roAfterTorn = await repo.openReadOnly(meta, BACKGROUND_CONTEXT);
		expect(await roAfterTorn.getName(BACKGROUND_CONTEXT)).toBe("ReadOnly Name");
		await roAfterTorn.close(BACKGROUND_CONTEXT);

		const afterBytes = await readFile(meta.path);
		expect(afterBytes.equals(beforeBytes)).toBe(true);
	});

	it("supports openReadOnly, inspect, and scanMessages on MemorySessionRepo concurrently with open sessions", async () => {
		const repo = new MemorySessionRepo({ now: () => 123 });
		const session = await repo.create(
			{ id: "mem-1", initialValues: [setValue(FACTS, { kind: "main", depth: 0 })] },
			BACKGROUND_CONTEXT,
		);
		await session.setName("Mem Session", BACKGROUND_CONTEXT);
		const branch = await session.createBranch("main", null, BACKGROUND_CONTEXT);
		await branch.appendMessage({ role: "user", content: "mem q", timestamp: 123 }, BACKGROUND_CONTEXT);

		const inspected = await repo.inspect(
			session.metadata,
			{ values: [FACTS], includeMessageStats: true, checkIntegrity: true },
			BACKGROUND_CONTEXT,
		);
		expect(inspected.name).toBe("Mem Session");
		expect(inspected.truncatedTail).toBe(false);
		expect(inspected.malformedLineCount).toBe(0);
		expect(inspected.messageCount).toBe(1);
		expect(inspected.activityAt).toBe(123);
		expect(inspected.getValue(FACTS)).toEqual({ kind: "main", depth: 0 });

		const ro = await repo.openReadOnly(session.metadata, BACKGROUND_CONTEXT);
		expect(await ro.getName(BACKGROUND_CONTEXT)).toBe("Mem Session");

		// Subsequent writes must not leak into an already-opened read-only snapshot.
		await session.setName("Updated Name", BACKGROUND_CONTEXT);
		await session.setValue(FACTS, { kind: "updated", depth: 9 }, BACKGROUND_CONTEXT);
		await branch.appendMessage({ role: "user", content: "later message", timestamp: 456 }, BACKGROUND_CONTEXT);
		expect(await ro.getName(BACKGROUND_CONTEXT)).toBe("Mem Session");
		expect((await ro.getValue(FACTS, BACKGROUND_CONTEXT))?.value).toEqual({ kind: "main", depth: 0 });
		expect((await (await ro.branch("main", BACKGROUND_CONTEXT))?.findEntries(undefined, BACKGROUND_CONTEXT))?.length).toBe(1);
		await ro.close(BACKGROUND_CONTEXT);

		// Closing read-only view must not close the writable session.
		expect(await session.getName(BACKGROUND_CONTEXT)).toBe("Updated Name");
		await session.close(BACKGROUND_CONTEXT);
	});

	it("clears legacy v3 sessionName on empty or omitted name and counts malformed lines when checkIntegrity is enabled", async () => {
		const root = createTempDir();
		const cwd = join(root, "ws");
		const env = new NodeExecutionEnv({ cwd });
		const sessionsRoot = join(root, "sessions");
		const repo = new JsonlSessionRepo({ fileSystem: env, sessionsRoot });
		const dir = join(sessionsRoot, `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
		await env.createDir(dir, { recursive: true }, BACKGROUND_CONTEXT);

		// Legacy v3 with name set then cleared with "", plus a malformed line without matching needles.
		const v3Path = join(dir, "2026-01-02T00-00-00-000Z_legacy-clear.jsonl");
		await writeFile(
			v3Path,
			[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "legacy-clear",
					timestamp: "2026-01-02T00:00:00.000Z",
					cwd,
				}),
				JSON.stringify({
					type: "session_info",
					id: "i1",
					parentId: null,
					timestamp: "2026-01-02T00:00:01.000Z",
					name: "Before Clear",
				}),
				"not json at all",
				JSON.stringify({
					type: "session_info",
					id: "i2",
					parentId: "i1",
					timestamp: "2026-01-02T00:00:02.000Z",
					name: "",
				}),
				"42",
				JSON.stringify({
					type: "message",
					id: "m1",
					parentId: "i2",
					timestamp: "2026-01-02T00:00:03.000Z",
					message: { role: "user", content: "ok", timestamp: Date.parse("2026-01-02T00:00:03.000Z") },
				}),
			].join("\n") + "\n",
			"utf8",
		);

		// Legacy v3 with omitted name.
		const v3OmittedPath = join(dir, "2026-01-03T00-00-00-000Z_legacy-omitted.jsonl");
		await writeFile(
			v3OmittedPath,
			[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "legacy-omitted",
					timestamp: "2026-01-03T00:00:00.000Z",
					cwd,
				}),
				JSON.stringify({
					type: "session_info",
					id: "i1",
					parentId: null,
					timestamp: "2026-01-03T00:00:01.000Z",
					name: "Initial",
				}),
				JSON.stringify({
					type: "session_info",
					id: "i2",
					parentId: "i1",
					timestamp: "2026-01-03T00:00:02.000Z",
				}),
			].join("\n") + "\n",
			"utf8",
		);

		// v4 with malformed lines (unmatched needle, primitive JSON, bad array element) and a valid line.
		const v4Path = join(dir, "2026-01-04T00-00-00-000Z_v4-corrupt.jsonl");
		await writeFile(
			v4Path,
			[
				JSON.stringify({ v: 4, kind: "header", id: "v4-corrupt", storageVersion: 1, createdAt: 1, cwd }),
				"{broken without needle",
				"null",
				JSON.stringify([{ kind: "value", op: "set", seq: 1, namespace: "pi.session.name", key: "", value: "Good" }, "bad"]),
				JSON.stringify({ kind: "entry", seq: 2, id: "e1", parentId: null, timestamp: 100, type: "message", message: { role: "user", content: "hi", timestamp: 100 } }),
			].join("\n") + "\n",
			"utf8",
		);

		const list = await repo.list({ cwd }, BACKGROUND_CONTEXT);
		const v3ClearMeta = list.find((m) => m.id === "legacy-clear")!;
		const v3OmittedMeta = list.find((m) => m.id === "legacy-omitted")!;
		const v4Meta = list.find((m) => m.id === "v4-corrupt")!;

		const v3Fast = await repo.inspect(v3ClearMeta, { values: [sessionName], includeMessageStats: true }, BACKGROUND_CONTEXT);
		expect(v3Fast.name).toBeUndefined();
		expect(v3Fast.getValue(sessionName)).toBeUndefined();
		expect(v3Fast.malformedLineCount).toBeUndefined();
		expect(v3Fast.messageCount).toBe(1);

		const v3Checked = await repo.inspect(
			v3ClearMeta,
			{ values: [sessionName], includeMessageStats: true, checkIntegrity: true },
			BACKGROUND_CONTEXT,
		);
		expect(v3Checked.name).toBeUndefined();
		expect(v3Checked.getValue(sessionName)).toBeUndefined();
		expect(v3Checked.malformedLineCount).toBe(2);
		expect(v3Checked.truncatedTail).toBe(false);
		expect(v3Checked.messageCount).toBe(1);

		const v3Omitted = await repo.inspect(v3OmittedMeta, { values: [sessionName] }, BACKGROUND_CONTEXT);
		expect(v3Omitted.name).toBeUndefined();
		expect(v3Omitted.getValue(sessionName)).toBeUndefined();

		const v4Fast = await repo.inspect(v4Meta, { includeMessageStats: true }, BACKGROUND_CONTEXT);
		expect(v4Fast.malformedLineCount).toBeUndefined();
		expect(v4Fast.name).toBe("Good");
		expect(v4Fast.messageCount).toBe(1);

		const v4Checked = await repo.inspect(v4Meta, { includeMessageStats: true, checkIntegrity: true }, BACKGROUND_CONTEXT);
		expect(v4Checked.malformedLineCount).toBe(3);
		expect(v4Checked.truncatedTail).toBe(false);
		expect(v4Checked.name).toBe("Good");
		expect(v4Checked.messageCount).toBe(1);
	});
});
