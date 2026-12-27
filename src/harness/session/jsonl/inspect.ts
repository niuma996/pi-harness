import type { AgentMessage } from "../../../types.ts";
import type { Context } from "../../context.ts";
import type { FileSystem } from "../../types.ts";
import type {
	ScannedSessionMessage,
	SessionInspectOptions,
	SessionInspectResult,
	SessionMessageScanOptions,
} from "../types.ts";
import { sessionName, type Value } from "../values.ts";
import { parseJsonlSessionHeader } from "./codec.ts";
import { fileValue } from "./io.ts";
import type { JsonlSessionMetadata } from "./types.ts";

function valueKey(namespace: string, key: string): string {
	return `${namespace}\u0000${key}`;
}

function parseMessageTimestamp(raw: unknown): number | undefined {
	if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return raw;
	if (typeof raw === "string") {
		const parsed = Date.parse(raw);
		if (Number.isFinite(parsed) && parsed >= 0) return parsed;
	}
	return undefined;
}

function matchesAnyNeedle(line: string, needles: readonly string[]): boolean {
	for (let i = 0; i < needles.length; i++) {
		if (line.includes(needles[i]!)) return true;
	}
	return false;
}

/**
 * Stream a JSONL session file (v4 or legacy v3) without materializing its full
 * storage index, without acquiring an open-session slot, and without mutating
 * or upgrading the file on disk. Always closes its line reader before returning.
 */
export async function inspectJsonlSessionFile(
	fileSystem: FileSystem,
	path: string,
	metadata: JsonlSessionMetadata,
	options: SessionInspectOptions | undefined,
	context: Context,
): Promise<SessionInspectResult<JsonlSessionMetadata>> {
	const includeMessageStats = options?.includeMessageStats === true;
	const checkIntegrity = options?.checkIntegrity === true;
	const requestedKeys = new Set<string>();
	const requestedNamespaces = new Set<string>([sessionName.namespace]);
	for (const address of options?.values ?? []) {
		requestedKeys.add(valueKey(address.namespace, address.key));
		requestedNamespaces.add(address.namespace);
	}
	const valueNeedles = [...requestedNamespaces].map((ns) => JSON.stringify(ns));
	const needles = includeMessageStats ? [...valueNeedles, '"type":"message"'] : valueNeedles;

	const reader = fileValue(
		await fileSystem.openTextLineReader(path, context),
		`Failed to inspect session ${path}`,
	);
	let name: string | undefined;
	let activityAt: number | undefined;
	let messageCount = 0;
	let truncatedTail = false;
	let malformedLineCount = 0;
	const values = new Map<string, unknown>();
	const nameKey = valueKey(sessionName.namespace, sessionName.key);

	try {
		const firstLine = fileValue(await reader.readLine(context), `Failed to inspect session ${path}`);
		if (firstLine === undefined || firstLine.text === "") {
			throw new Error(`Invalid JSONL storage ${path}: missing header`);
		}
		const parsedHeader = parseJsonlSessionHeader(firstLine.text);
		if (!parsedHeader.ok) {
			throw new Error(`Invalid JSONL storage ${path}: invalid header`, { cause: parsedHeader.error });
		}
		const format = parsedHeader.value.format;

		while (true) {
			const line = fileValue(await reader.readLine(context), `Failed to inspect session ${path}`);
			if (line === undefined) break;
			if (!line.terminated) {
				truncatedTail = true;
				break;
			}
			const text = line.text;
			if (!text) continue;

			if (format === "v4") {
				if (!checkIntegrity && !matchesAnyNeedle(text, needles)) continue;
				let parsed: unknown;
				try {
					parsed = JSON.parse(text);
				} catch {
					if (checkIntegrity) malformedLineCount++;
					continue;
				}
				if (parsed === null || typeof parsed !== "object") {
					if (checkIntegrity) malformedLineCount++;
					continue;
				}
				const records = Array.isArray(parsed) ? parsed : [parsed];
				let lineHasMalformedElement = false;
				for (const raw of records) {
					if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
						lineHasMalformedElement = true;
						continue;
					}
					const rec = raw as Record<string, unknown>;
					if (rec.kind === "value" && typeof rec.namespace === "string") {
						const key = typeof rec.key === "string" ? rec.key : "";
						const addrKey = valueKey(rec.namespace, key);
						const cleared = rec.op === "delete";
						if (addrKey === nameKey) {
							name = cleared || typeof rec.value !== "string" ? undefined : rec.value;
						}
						if (requestedKeys.has(addrKey)) {
							if (cleared) values.delete(addrKey);
							else values.set(addrKey, rec.value);
						}
					} else if (includeMessageStats && rec.type === "message") {
						messageCount++;
						const ts = parseMessageTimestamp(rec.timestamp);
						if (ts !== undefined) {
							activityAt = activityAt === undefined ? ts : Math.max(activityAt, ts);
						}
					}
				}
				if (checkIntegrity && lineHasMalformedElement) malformedLineCount++;
			} else {
				const maybeInfo = text.includes('"type":"session_info"');
				const maybeMessage =
					includeMessageStats &&
					(text.includes('"type":"message"') || text.includes('"type":"custom_message"'));
				if (!checkIntegrity && !maybeInfo && !maybeMessage) continue;
				let parsed: unknown;
				try {
					parsed = JSON.parse(text);
				} catch {
					if (checkIntegrity) malformedLineCount++;
					continue;
				}
				if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
					if (checkIntegrity) malformedLineCount++;
					continue;
				}
				const rec = parsed as Record<string, unknown>;
				if (rec.type === "session_info") {
					name = typeof rec.name === "string" && rec.name.length > 0 ? rec.name : undefined;
					if (requestedKeys.has(nameKey)) {
						if (name === undefined) values.delete(nameKey);
						else values.set(nameKey, name);
					}
				} else if (includeMessageStats && (rec.type === "message" || rec.type === "custom_message")) {
					messageCount++;
					const ts = parseMessageTimestamp(rec.timestamp);
					if (ts !== undefined) {
						activityAt = activityAt === undefined ? ts : Math.max(activityAt, ts);
					}
				}
			}
		}

		return {
			metadata,
			format,
			name,
			truncatedTail,
			...(checkIntegrity ? { malformedLineCount } : {}),
			...(includeMessageStats ? { activityAt, messageCount } : {}),
			getValue<T>(address: Value<T>): T | undefined {
				return values.get(valueKey(address.namespace, address.key)) as T | undefined;
			},
		};
	} finally {
		await reader.close(context);
	}
}

/**
 * Stream message records from a JSONL session file (v4 or legacy v3) without
 * materializing its full storage index or modifying the file on disk.
 */
export async function scanJsonlSessionMessages(
	fileSystem: FileSystem,
	path: string,
	options: SessionMessageScanOptions | undefined,
	context: Context,
): Promise<ScannedSessionMessage[]> {
	const roleFilter = options?.role;
	const roleNeedle = roleFilter === undefined ? undefined : `"role":${JSON.stringify(roleFilter)}`;

	const reader = fileValue(
		await fileSystem.openTextLineReader(path, context),
		`Failed to scan session messages ${path}`,
	);
	const messages: ScannedSessionMessage[] = [];
	try {
		const firstLine = fileValue(await reader.readLine(context), `Failed to scan session messages ${path}`);
		if (firstLine === undefined || firstLine.text === "") {
			throw new Error(`Invalid JSONL storage ${path}: missing header`);
		}
		const parsedHeader = parseJsonlSessionHeader(firstLine.text);
		if (!parsedHeader.ok) {
			throw new Error(`Invalid JSONL storage ${path}: invalid header`, { cause: parsedHeader.error });
		}
		const format = parsedHeader.value.format;
		const includeV3CustomMessage =
			format === "v3-legacy" && (roleFilter === undefined || roleFilter === "custom");

		while (true) {
			const line = fileValue(await reader.readLine(context), `Failed to scan session messages ${path}`);
			if (line === undefined) break;
			if (!line.terminated) break;
			const text = line.text;
			if (!text) continue;
			const maybeMessage = text.includes('"type":"message"');
			const maybeV3Custom = includeV3CustomMessage && text.includes('"type":"custom_message"');
			if (!maybeMessage && !maybeV3Custom) continue;
			if (maybeMessage && !maybeV3Custom && roleNeedle !== undefined && !text.includes(roleNeedle)) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(text);
			} catch {
				continue;
			}
			const records = Array.isArray(parsed) ? parsed : [parsed];
			for (const raw of records) {
				if (raw === null || typeof raw !== "object") continue;
				const rec = raw as {
					type?: unknown;
					timestamp?: unknown;
					message?: unknown;
					customType?: unknown;
					content?: unknown;
					details?: unknown;
					display?: unknown;
				};
				if (rec.type === "message") {
					const message = rec.message as AgentMessage | undefined;
					if (message === null || typeof message !== "object") continue;
					if (roleFilter !== undefined && message.role !== roleFilter) continue;
					const timestamp = parseMessageTimestamp(rec.timestamp);
					if (timestamp === undefined) continue;
					messages.push({ timestamp, message });
				} else if (includeV3CustomMessage && rec.type === "custom_message") {
					if (typeof rec.customType !== "string" || typeof rec.display !== "boolean" || rec.content === undefined) {
						continue;
					}
					const timestamp = parseMessageTimestamp(rec.timestamp);
					if (timestamp === undefined) continue;
					const message = {
						role: "custom",
						customType: rec.customType,
						content: rec.content,
						...(rec.details === undefined ? {} : { details: rec.details }),
						display: rec.display,
						timestamp,
					} as unknown as AgentMessage;
					messages.push({ timestamp, message });
				}
			}
		}

		return messages.sort((left, right) => left.timestamp - right.timestamp);
	} finally {
		await reader.close(context);
	}
}
