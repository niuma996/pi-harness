import * as fs from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "../../src/harness/context.ts";
import { NodeExecutionEnv } from "../../src/harness/env/nodejs.ts";
import { createTempDir } from "./session-test-utils.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return { ...actual, open: vi.fn(actual.open) };
});

afterEach(() => vi.restoreAllMocks());

async function mockNextOpenSyncError(code: string): Promise<{ closed: () => boolean }> {
	const actual = await vi.importActual<typeof fs>("node:fs/promises");
	let closed = false;
	vi.mocked(fs.open).mockImplementationOnce(async (...args) => {
		const handle = await actual.open(...args);
		const wrapped = {
			...handle,
			sync: async () => {
				throw Object.assign(new Error(`sync failed: ${code}`), { code });
			},
			close: async () => {
				closed = true;
				await handle.close();
			},
		};
		return wrapped as unknown as fs.FileHandle;
	});
	return { closed: () => closed };
}

describe("NodeExecutionEnv flushDir and flushFile", () => {
	it.skipIf(process.platform === "win32").each([
		"EINVAL",
		"EBADF",
		"ENOTSUP",
		"EOPNOTSUPP",
		"EROFS",
		"EPERM",
	] as const)("treats flushDir sync %s as unsupported no-op and closes handle", async (code) => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		const state = await mockNextOpenSyncError(code);

		const result = await env.flushDir(".", BACKGROUND_CONTEXT);
		expect(result).toEqual({ ok: true, value: undefined });
		expect(state.closed()).toBe(true);
	});

	it.skipIf(process.platform === "win32")("propagates flushDir sync EIO error", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		const state = await mockNextOpenSyncError("EIO");

		const result = await env.flushDir(".", BACKGROUND_CONTEXT);
		expect(result.ok).toBe(false);
		expect(state.closed()).toBe(true);
	});

	it.skipIf(process.platform === "win32")("propagates flushDir ENOENT when directory does not exist", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });

		const result = await env.flushDir("missing", BACKGROUND_CONTEXT);
		expect(result).toMatchObject({
			ok: false,
			error: { code: "not_found", path: join(root, "missing") },
		});
	});

	it.each(["EINVAL", "EPERM", "EIO"] as const)("does not ignore flushFile sync %s error", async (code) => {
		const root = createTempDir();
		const filePath = join(root, "session.jsonl");
		await fs.writeFile(filePath, "data\n");
		const env = new NodeExecutionEnv({ cwd: root });
		const state = await mockNextOpenSyncError(code);

		const result = await env.flushFile("session.jsonl", BACKGROUND_CONTEXT);
		expect(result.ok).toBe(false);
		expect(state.closed()).toBe(true);
	});
});
