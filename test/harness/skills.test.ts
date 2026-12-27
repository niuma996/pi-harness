import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "../../src/harness/context.ts";
import { NodeExecutionEnv } from "../../src/harness/env/nodejs.ts";
import { loadSkills, loadSourcedSkills } from "../../src/harness/skills.ts";
import { type ExecutionEnv, FileError, ok } from "../../src/harness/types.ts";
import { createTempDir } from "./session-test-utils.ts";

describe("loadSkills", () => {
	it("loads SKILL.md files through the execution environment", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		await env.createDir(".agents/skills/example", { recursive: true }, BACKGROUND_CONTEXT);
		await env.writeFile(
			".agents/skills/example/SKILL.md",
			`---
name: example
description: Example skill
disable-model-invocation: true
---
Use this skill.
`,
			BACKGROUND_CONTEXT,
		);

		const { skills, diagnostics } = await loadSkills(env, ".agents/skills", BACKGROUND_CONTEXT);

		expect(diagnostics).toEqual([]);
		expect(skills).toEqual([
			{
				name: "example",
				description: "Example skill",
				content: "Use this skill.",
				filePath: join(root, ".agents/skills/example/SKILL.md"),
				disableModelInvocation: true,
			},
		]);
	});

	it("loads skills through symlinked directories", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		await env.createDir("actual/example", { recursive: true }, BACKGROUND_CONTEXT);
		await env.writeFile(
			"actual/example/SKILL.md",
			"---\nname: example\ndescription: Example skill\n---\nUse this skill.",
			BACKGROUND_CONTEXT,
		);
		await symlink(join(root, "actual"), join(root, "skills-link"));

		const { skills } = await loadSkills(env, "skills-link", BACKGROUND_CONTEXT);

		expect(skills.map((skill) => skill.name)).toEqual(["example"]);
		expect(skills[0]?.filePath).toBe(join(root, "skills-link/example/SKILL.md"));
	});

	it("preserves source info for sourced skills", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		await env.createDir("user/example", { recursive: true }, BACKGROUND_CONTEXT);
		await env.writeFile(
			"user/example/SKILL.md",
			"---\nname: example\ndescription: Example skill\n---\nUse this skill.",
			BACKGROUND_CONTEXT,
		);

		const { skills, diagnostics } = await loadSourcedSkills(
			env,
			[{ path: "user", source: { type: "user" as const } }],
			undefined,
			BACKGROUND_CONTEXT,
		);

		expect(diagnostics).toEqual([]);
		expect(skills).toEqual([
			{
				skill: {
					name: "example",
					description: "Example skill",
					content: "Use this skill.",
					filePath: join(root, "user/example/SKILL.md"),
					disableModelInvocation: false,
				},
				source: { type: "user" },
			},
		]);
	});

	it("attaches source info to diagnostics", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		await env.createDir("user/broken", { recursive: true }, BACKGROUND_CONTEXT);
		await env.writeFile("user/broken/SKILL.md", "---\nname: broken\n---\nMissing description.", BACKGROUND_CONTEXT);

		const { skills, diagnostics } = await loadSourcedSkills(
			env,
			[{ path: "user", source: { type: "user" as const } }],
			undefined,
			BACKGROUND_CONTEXT,
		);

		expect(skills).toEqual([]);
		expect(diagnostics).toEqual([
			{
				type: "warning",
				code: "invalid_metadata",
				message: "description is required",
				path: join(root, "user/broken/SKILL.md"),
				source: { type: "user" },
			},
		]);
	});

	it("loads direct markdown children only from the root directory", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		await env.createDir("skills/nested", { recursive: true }, BACKGROUND_CONTEXT);
		await env.writeFile("skills/root.md", "---\ndescription: Root skill\n---\nRoot content", BACKGROUND_CONTEXT);
		await env.writeFile(
			"skills/nested/ignored.md",
			"---\ndescription: Ignored\n---\nIgnored content",
			BACKGROUND_CONTEXT,
		);

		const { skills } = await loadSkills(env, "skills", BACKGROUND_CONTEXT);

		expect(skills.map((skill) => skill.name)).toEqual(["skills"]);
		expect(skills[0]?.content).toBe("Root content");
	});

	it("ignores root markdown docs that do not declare skills", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		await env.createDir("skills/nested-skill", { recursive: true }, BACKGROUND_CONTEXT);
		await env.writeFile("skills/README.md", "# Shared skills\n\nDocumentation.", BACKGROUND_CONTEXT);
		await env.writeFile("skills/AGENTS.md", "# Agent notes\n\nDocumentation.", BACKGROUND_CONTEXT);
		await env.writeFile("skills/CLAUDE.md", "---\ndescription: [invalid\n---\n\nDocumentation.", BACKGROUND_CONTEXT);
		await env.writeFile("skills/root.md", "---\ndescription: Root skill\n---\nRoot content", BACKGROUND_CONTEXT);
		await env.writeFile(
			"skills/nested-skill/SKILL.md",
			"---\nname: nested-skill\ndescription: Nested skill\n---\nNested content",
			BACKGROUND_CONTEXT,
		);

		const { skills, diagnostics } = await loadSkills(env, "skills", BACKGROUND_CONTEXT);

		expect(diagnostics).toEqual([]);
		expect(skills.map((skill) => skill.name).sort()).toEqual(["nested-skill", "skills"]);
	});

	it("handles Windows backslash paths, mixed drive-letter casing, and .gitignore without throwing", async () => {
		const rootInput = "c:\\workspace\\skills";
		const files = new Map<string, string>([
			["C:/workspace/skills/.gitignore", "ignored/\n"],
			[
				"C:/workspace/skills/example/SKILL.md",
				"---\nname: example\ndescription: Windows skill\n---\nUse on Windows.",
			],
			[
				"C:/workspace/skills/ignored/SKILL.md",
				"---\nname: ignored\ndescription: Should be ignored\n---\nIgnored.",
			],
		]);
		const toKey = (p: string): string => {
			const norm = p.replace(/\\/g, "/").replace(/\/+$/, "");
			return /^[A-Za-z]:/.test(norm) ? `${norm[0]!.toUpperCase()}${norm.slice(1)}` : norm;
		};
		const toWin = (p: string): string => p.replace(/\//g, "\\");
		const dirs = new Set(["C:/workspace/skills", "C:/workspace/skills/example", "C:/workspace/skills/ignored"]);
		const winEnv = {
			cwd: rootInput,
			async fileInfo(path: string) {
				const key = toKey(path);
				if (dirs.has(key)) {
					return ok({
						name: key.split("/").pop()!,
						path: toWin(key),
						kind: "directory" as const,
						size: 0,
						mtimeMs: 0,
					});
				}
				const content = files.get(key);
				if (content !== undefined) {
					return ok({
						name: key.split("/").pop()!,
						path: toWin(key),
						kind: "file" as const,
						size: content.length,
						mtimeMs: 0,
					});
				}
				return { ok: false as const, error: new FileError("not_found", "not found", path) };
			},
			async listDir(path: string) {
				const prefix = `${toKey(path)}/`;
				const children = new Map<string, "file" | "directory">();
				for (const d of dirs) {
					if (d.startsWith(prefix)) {
						const rest = d.slice(prefix.length);
						if (!rest.includes("/")) children.set(rest, "directory");
					}
				}
				for (const f of files.keys()) {
					if (f.startsWith(prefix)) {
						const rest = f.slice(prefix.length);
						if (!rest.includes("/")) children.set(rest, "file");
					}
				}
				return ok(
					[...children.entries()].map(([name, kind]) => ({
						name,
						path: toWin(`${prefix}${name}`),
						kind,
						size: 0,
						mtimeMs: 0,
					})),
				);
			},
			async joinPath(parts: string[]) {
				return ok(parts.map((p) => p.replace(/[\\/]+$/, "")).join("\\"));
			},
			async readTextFile(path: string) {
				const content = files.get(toKey(path));
				if (content === undefined) {
					return { ok: false as const, error: new FileError("not_found", "not found", path) };
				}
				return ok(content);
			},
		} as unknown as ExecutionEnv;

		const { skills, diagnostics } = await loadSkills(winEnv, rootInput, BACKGROUND_CONTEXT);

		expect(diagnostics).toEqual([]);
		expect(skills).toEqual([
			{
				name: "example",
				description: "Windows skill",
				content: "Use on Windows.",
				filePath: "C:\\workspace\\skills\\example\\SKILL.md",
				disableModelInvocation: false,
			},
		]);
	});
});
