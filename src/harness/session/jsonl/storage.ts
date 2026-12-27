import { uuidv7 } from "@earendil-works/pi-ai/utils/uuid";
import type { Context } from "../../context.ts";
import type { FileSystem, TextLineReader } from "../../types.ts";
import { insertUsage } from "../commit.ts";
import { type CommittedWrite, InMemoryStorageState } from "../in-memory-storage-state.ts";
import type {
	CommitResult,
	Entry,
	EntryScan,
	EntryStructure,
	SessionStats,
	Storage,
	StorageBranchScan,
	UsageRow,
	UsageScan,
	Write,
} from "../types.ts";
import type { ListElement, ListReadOptions, StoredValue, Value, ValueList } from "../values.ts";
import {
	fileValue,
	flushFileIfSupported,
	jsonlPublishPhaseOf,
	parseJsonlTransaction,
	publishFileAtomically,
	publishJsonl,
	readJsonlHeader,
	serializeJsonlTransaction,
} from "./io.ts";
import { LegacyV3Source } from "./legacy-v3.ts";
import { JSONL_STORAGE_VERSION, type JsonlStorageHeader, type JsonlStorageOptions } from "./types.ts";

/** JSONL storage state became uncertain after an append or atomic publish failed; reopen the file to recover. */
export class JsonlStoragePoisonedError extends Error {
	constructor(cause?: unknown) {
		super(
			`JSONL storage is poisoned and must be reopened${cause instanceof Error ? `: ${cause.message}` : ""}`,
			cause instanceof Error ? { cause } : undefined,
		);
		this.name = "JsonlStoragePoisonedError";
	}
}

const TORN_TAIL_REPAIR_CHUNK_CHARS = 64 * 1024;

type JsonlBacking = { kind: "v4" } | { kind: "v3"; source: LegacyV3Source };

/** JSONL storage backed by an injected filesystem capability. */
export class JsonlStorage implements Storage {
	private readonly fileSystem: FileSystem;
	private readonly path: string;
	private readonly now: () => number;
	private readonly fsync: boolean;
	private readonly readOnly: boolean;
	readonly header: JsonlStorageHeader;
	private backing: JsonlBacking;
	private readonly storageState = new InMemoryStorageState();
	private commitQueue: Promise<void> = Promise.resolve();
	private state: "open" | "closing" | "closed" = "open";
	private closePromise: Promise<void> | undefined;
	private poisonError: JsonlStoragePoisonedError | undefined;

	private constructor(
		options: JsonlStorageOptions,
		header: JsonlStorageHeader,
		backing: JsonlBacking,
		readOnly = false,
	) {
		this.fileSystem = options.fileSystem;
		this.path = options.path;
		this.now = options.now ?? Date.now;
		this.fsync = options.fsync === true;
		this.readOnly = readOnly;
		this.header = header;
		this.backing = backing;
	}

	static async create(
		options: JsonlStorageOptions,
		header: JsonlStorageHeader,
		initialWrites: Write[],
		context: Context,
	): Promise<JsonlStorage> {
		const storage = new JsonlStorage(options, header, { kind: "v4" });
		const prepared = storage.storageState.prepareCommit(initialWrites, storage.now());
		await publishJsonl(
			options.fileSystem,
			options.path,
			header,
			context,
			async (append) => {
				if (prepared.writes.length !== 0) await append(prepared.writes);
			},
			{ fsync: storage.fsync },
		);
		storage.storageState.applyValidated(prepared.writes);
		return storage;
	}

	static async open(options: JsonlStorageOptions, context: Context): Promise<JsonlStorage> {
		return JsonlStorage.openInternal(options, context, false);
	}

	/** Open a JSONL session strictly read-only without repairing torn tails or upgrading legacy v3 files. */
	static async openReadOnly(options: JsonlStorageOptions, context: Context): Promise<JsonlStorage> {
		return JsonlStorage.openInternal(options, context, true);
	}

	private static async openInternal(
		options: JsonlStorageOptions,
		context: Context,
		readOnly: boolean,
	): Promise<JsonlStorage> {
		const reader = fileValue(
			await options.fileSystem.openTextLineReader(options.path, context),
			`Failed to read JSONL storage ${options.path}`,
		);
		let readerClosed = false;
		const closeReader = async (): Promise<void> => {
			if (readerClosed) return;
			readerClosed = true;
			await reader.close(context);
		};
		try {
			const parsed = await readJsonlHeader(reader, options.path, context);
			if (parsed.format === "v3-legacy") {
				await closeReader();
				return await JsonlStorage.openLegacyV3(options, context, readOnly);
			}
			return await JsonlStorage.openV4(options, parsed.header, reader, closeReader, context, readOnly);
		} finally {
			await closeReader();
		}
	}

	private static async openV4(
		options: JsonlStorageOptions,
		header: JsonlStorageHeader,
		reader: TextLineReader,
		closeReader: () => Promise<void>,
		context: Context,
		readOnly: boolean,
	): Promise<JsonlStorage> {
		if (header.storageVersion !== JSONL_STORAGE_VERSION) {
			throw new Error(`Session ${header.id} uses unsupported storage version ${header.storageVersion}`);
		}
		const storage = new JsonlStorage(options, header, { kind: "v4" }, readOnly);
		let lineNumber = 1;
		let torn = false;
		while (true) {
			const line = fileValue(
				await reader.readLine(context),
				`Failed to read JSONL storage ${options.path}`,
			);
			if (line === undefined) break;
			lineNumber++;
			if (!line.terminated) {
				torn = true;
				break;
			}
			try {
				storage.replayCommitted(parseJsonlTransaction(line.text));
			} catch (error) {
				throw new Error(`Invalid JSONL storage ${options.path}: line ${lineNumber}`, { cause: error });
			}
		}
		if (header.nextSeq !== undefined) storage.storageState.advanceNextSeq(header.nextSeq);
		if (torn && !readOnly) {
			// Close the scanning reader before replacing the file: Windows refuses to rename
			// over an open path. open()'s finally block closes through the same idempotent helper.
			await closeReader();
			await JsonlStorage.repairTornTail(options, context);
		}
		return storage;
	}

	private static async repairTornTail(options: JsonlStorageOptions, context: Context): Promise<void> {
		const source = fileValue(
			await options.fileSystem.openTextLineReader(options.path, context),
			`Failed to read JSONL storage ${options.path}`,
		);
		let sourceClosed = false;
		const closeSource = async (): Promise<void> => {
			if (sourceClosed) return;
			sourceClosed = true;
			await source.close(context);
		};
		try {
			await publishFileAtomically(
				options.fileSystem,
				options.path,
				context,
				async (append) => {
					let buffered: string[] = [];
					let bufferedChars = 0;
					const flushChunk = async (): Promise<void> => {
						if (buffered.length === 0) return;
						const chunk = buffered.join("");
						buffered = [];
						bufferedChars = 0;
						await append(chunk);
					};
					while (true) {
						const line = fileValue(
							await source.readLine(context),
							`Failed to read JSONL storage ${options.path}`,
						);
						if (line === undefined || !line.terminated) break;
						const entry = `${line.text}\n`;
						buffered.push(entry);
						bufferedChars += entry.length;
						if (bufferedChars >= TORN_TAIL_REPAIR_CHUNK_CHARS) await flushChunk();
					}
					await flushChunk();
				},
				{ fsync: options.fsync === true },
				{ beforeRename: closeSource },
			);
		} finally {
			await closeSource();
		}
	}

	private static async openLegacyV3(
		options: JsonlStorageOptions,
		context: Context,
		readOnly = false,
	): Promise<JsonlStorage> {
		const source = await LegacyV3Source.read(options.fileSystem, options.path, context);
		const storage = new JsonlStorage(
			options,
			{ ...source.header, nextSeq: source.nextSeq },
			{ kind: "v3", source },
			readOnly,
		);
		for await (const write of source.writes(context)) storage.replayCommitted([write]);
		return storage;
	}

	private replayCommitted(writes: readonly CommittedWrite[]): void {
		this.storageState.validateCommitted(writes);
		this.storageState.applyValidated(writes);
	}

	async commit(writes: Write[], context: Context): Promise<CommitResult> {
		this.assertUsable();
		if (this.readOnly) throw new Error("JsonlStorage is read-only");
		const result = this.commitQueue.then(() => this.applyCommit(writes, context));
		this.commitQueue = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	private async applyCommit(writes: Write[], context: Context): Promise<CommitResult> {
		if (this.poisonError !== undefined) throw this.poisonError;
		if (this.backing.kind === "v3" && writes.length !== 0) {
			return this.upgradeLegacyV3ToV4(this.backing.source, writes, context);
		}
		const prepared = this.storageState.prepareCommit(writes, this.now());
		if (prepared.writes.length !== 0) {
			// An already-aborted context leaves the file untouched; refuse before attempting the
			// append so the storage is not poisoned for a write that never started. If abort fires
			// after this check while the append is in flight, storage is still conservatively poisoned.
			if (context.abortSignal?.aborted) {
				throw new Error(`Failed to append JSONL storage ${this.path}: aborted`);
			}
			try {
				fileValue(
					await this.fileSystem.appendFile(this.path, `${serializeJsonlTransaction(prepared.writes)}\n`, context),
					`Failed to append JSONL storage ${this.path}`,
				);
				if (this.fsync) await flushFileIfSupported(this.fileSystem, this.path, context);
			} catch (error) {
				this.poisonError = new JsonlStoragePoisonedError(error);
				throw error;
			}
		}
		const stats = this.storageState.applyValidated(prepared.writes);
		return { ...prepared.result, stats: this.withImportedUsage(stats) };
	}

	/** Atomically upgrade legacy v3 backing and preserve the first caller write as a v4 transaction. */
	private async upgradeLegacyV3ToV4(
		source: LegacyV3Source,
		callerWrites: Write[],
		context: Context,
	): Promise<CommitResult> {
		const timestamp = this.now();
		const prepared = this.storageState.prepareCommit(
			[
				insertUsage({
					id: uuidv7(timestamp),
					usage: source.importedUsage,
					adjustment: true,
					details: { source: "v3-import" },
				}),
				...callerWrites,
			],
			timestamp,
		);

		const nextSeq = prepared.result.firstSeq + prepared.writes.length;
		const upgradedHeader = { ...this.header, nextSeq };
		try {
			await publishJsonl(
				this.fileSystem,
				this.path,
				upgradedHeader,
				context,
				async (append) => {
					for await (const write of source.writes(context)) await append([write]);
					await append(prepared.writes);
				},
				{ fsync: this.fsync },
			);
		} catch (error) {
			// Once the rename is attempted, the v3 source on disk may already be replaced by
			// v4: poison the live storage so callers reopen instead of continuing against a
			// diverged backing file. Prepare-phase failures leave the v3 file untouched and
			// remain retryable without reopening.
			const phase = jsonlPublishPhaseOf(error);
			if (phase === "rename" || phase === "finalize") {
				this.poisonError = new JsonlStoragePoisonedError(error);
			}
			throw error;
		}

		const stats = this.storageState.applyValidated(prepared.writes);
		this.backing = { kind: "v4" };
		// The first sequence belongs to the internal usage adjustment; return only caller-write sequences.
		return {
			...prepared.result,
			firstSeq: prepared.result.firstSeq + 1,
			seqs: prepared.result.seqs.slice(1),
			stats,
		};
	}

	getEntries(ids: string[], _context: Context): Promise<Map<string, Entry>> {
		const error = this.unavailableError();
		if (error !== undefined) return Promise.reject(error);
		return Promise.resolve(this.storageState.getEntries(ids));
	}

	getValue<T>(address: Value<T>, _context: Context): Promise<StoredValue<T> | undefined> {
		const error = this.unavailableError();
		if (error !== undefined) return Promise.reject(error);
		return Promise.resolve(this.storageState.getValue(address));
	}

	scanValues<T>(prefix: Value<T>, _context: Context): Promise<StoredValue<T>[]> {
		const error = this.unavailableError();
		if (error !== undefined) return Promise.reject(error);
		return Promise.resolve(this.storageState.scanValues(prefix));
	}

	async readList<T>(
		address: ValueList<T>,
		options: ListReadOptions | undefined,
		_context: Context,
	): Promise<ListElement<T>[]> {
		this.assertUsable();
		return this.storageState.readList(address, options);
	}

	async scanBranch(query: StorageBranchScan, _context: Context): Promise<Entry[]> {
		this.assertUsable();
		return this.storageState.scanBranch(query);
	}

	async scanBranchStructure(query: StorageBranchScan, _context: Context): Promise<EntryStructure[]> {
		this.assertUsable();
		return this.storageState.scanBranchStructure(query);
	}

	scanEntries(query: EntryScan, _context: Context): Promise<Entry[]> {
		const error = this.unavailableError();
		if (error !== undefined) return Promise.reject(error);
		return Promise.resolve(this.storageState.scanEntries(query));
	}

	scanUsage(query: UsageScan, _context: Context): Promise<UsageRow[]> {
		const error = this.unavailableError();
		if (error !== undefined) return Promise.reject(error);
		return Promise.resolve(this.storageState.scanUsage(query));
	}

	getStats(_context: Context): Promise<SessionStats> {
		const error = this.unavailableError();
		if (error !== undefined) return Promise.reject(error);
		return Promise.resolve(this.withImportedUsage(this.storageState.getStats()));
	}

	private withImportedUsage(stats: SessionStats): SessionStats {
		return this.backing.kind === "v4" ? stats : { ...stats, usage: this.backing.source.importedUsage };
	}

	isLegacyV3(): boolean {
		return this.backing.kind === "v3";
	}

	/** Capture the first sequence a later source commit would use. */
	captureForkNextSeq(_context: Context): Promise<number> {
		const error = this.unavailableError();
		if (error !== undefined) return Promise.reject(error);
		const result = this.commitQueue.then(() => {
			const latestError = this.unavailableError();
			if (latestError !== undefined) throw latestError;
			return this.storageState.getNextSeq();
		});
		this.commitQueue = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	private unavailableError(): Error | undefined {
		if (this.poisonError !== undefined) return this.poisonError;
		return this.state === "open" ? undefined : new Error("JsonlStorage is closed");
	}

	private assertUsable(): void {
		const error = this.unavailableError();
		if (error !== undefined) throw error;
	}

	close(_context: Context): Promise<void> {
		if (this.closePromise !== undefined) return this.closePromise;
		this.state = "closing";
		this.closePromise = this.commitQueue.then(() => {
			this.state = "closed";
		});
		return this.closePromise;
	}
}
