import {
  OrchestrationV2ProjectedTurnItemJson,
  OrchestrationV2ThreadProjectionJson,
  OrchestrationV2TurnItemJson,
} from "@t3tools/contracts";
import {
  omitLocalVisibleTurnItems,
  restoreLocalVisibleTurnItems,
} from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { yieldToHostTimer } from "./hostYield.ts";
import {
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  StoredOrchestrationThreadSnapshot,
} from "./orchestrationCache.ts";

// Older readers discard compact records. Version 8 distinguishes deferred-turn folds
// from the work-only folds in version 6.
export const COMPACT_THREAD_CACHE_SCHEMA_VERSION = 8 as const;

/**
 * A thread followed live keeps every item it streams, so its projection can grow
 * to hundreds of MB. Larger ones are not cached; reopening loads the bounded window.
 */
const THREAD_CACHE_MAX_JSON_LENGTH = 4 * 1024 * 1024;

const ROWS_PER_CHUNK = 32;
const WORK_SLICE_MS = 2;
const DECODE_SLICE_NS = 10_000_000n;

const StoredCompactThreadSnapshot = StoredOrchestrationThreadSnapshot.mapFields((fields) => ({
  ...fields,
  // 6 predates deferred-turn folds, so it still reads.
  schemaVersion: Schema.Literals([6, COMPACT_THREAD_CACHE_SCHEMA_VERSION]),
  snapshot: fields.snapshot.mapFields((snapshotFields) => ({
    ...snapshotFields,
    // Required metadata prevents partial compact records from masquerading as full ones.
    turnItemsOmitLocalVisible: Schema.Boolean,
    turnItemCount: Schema.Int,
    visibleTurnItemCount: Schema.Int,
  })),
}));

class InvalidThreadCache extends Schema.TaggedError<InvalidThreadCache>()(
  "InvalidThreadCache",
  {},
) {}

const EncodedRows = Schema.Array(Schema.Unknown);
const ProjectionWithEncodedRows = OrchestrationV2ThreadProjectionJson.mapFields((fields) => ({
  ...fields,
  messages: EncodedRows,
  runs: EncodedRows,
  turnItems: EncodedRows,
  visibleTurnItems: EncodedRows,
}));
const FullEnvelope = StoredOrchestrationThreadSnapshot.mapFields((fields) => ({
  ...fields,
  snapshot: fields.snapshot.mapFields((snapshotFields) => ({
    ...snapshotFields,
    projection: ProjectionWithEncodedRows,
  })),
}));
const CompactEnvelope = StoredCompactThreadSnapshot.mapFields((fields) => ({
  ...fields,
  snapshot: fields.snapshot.mapFields((snapshotFields) => ({
    ...snapshotFields,
    projection: ProjectionWithEncodedRows,
  })),
}));
const encodeFullEnvelope = Schema.encodeEffect(Schema.fromJsonString(FullEnvelope));
const encodeCompactEnvelope = Schema.encodeEffect(Schema.fromJsonString(CompactEnvelope));
const rowFields = OrchestrationV2ThreadProjectionJson.fields;
const decodeMessages = Schema.decodeUnknownEffect(rowFields.messages);
const decodeRuns = Schema.decodeUnknownEffect(rowFields.runs);
const decodeItems = Schema.decodeUnknownEffect(rowFields.turnItems);
const decodeVisible = Schema.decodeUnknownEffect(rowFields.visibleTurnItems);
const decodeEnvelope = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Union([CompactEnvelope, FullEnvelope])),
);
const decodeRows = Effect.fn("ThreadCache.decodeRows")(function* <A, E>(
  rows: readonly unknown[],
  decode: (chunk: unknown) => Effect.Effect<readonly A[], E>,
  checkBudget: Effect.Effect<void>,
) {
  if (rows.length <= ROWS_PER_CHUNK) return yield* decode(rows);
  const result: A[] = [];
  for (let offset = 0; offset < rows.length; offset += ROWS_PER_CHUNK) {
    if (offset > 0) yield* checkBudget;
    result.push(...(yield* decode(rows.slice(offset, offset + ROWS_PER_CHUNK))));
  }
  return result;
});
const encodeMessageChunk = Schema.encodeEffect(OrchestrationV2ThreadProjectionJson.fields.messages);
const encodeRunChunk = Schema.encodeEffect(OrchestrationV2ThreadProjectionJson.fields.runs);
// Projection array codecs also filter unknown union members on decode; encode known rows directly.
const encodeTurnItemChunk = Schema.encodeEffect(Schema.Array(OrchestrationV2TurnItemJson));
const encodeVisibleRowHeaders = Schema.encodeEffect(
  Schema.Array(
    OrchestrationV2ProjectedTurnItemJson.mapFields((fields) => ({
      ...fields,
      item: Schema.Unknown,
    })),
  ),
);
const encodeVisibleRowChunk = Schema.encodeEffect(
  Schema.Array(OrchestrationV2ProjectedTurnItemJson),
);

type StoredThread = Pick<
  typeof StoredOrchestrationThreadSnapshot.Type,
  "environmentId" | "threadId" | "snapshot"
>;
type Projection = StoredThread["snapshot"]["projection"];

interface EncodedRow {
  readonly encoded: unknown;
  readonly length: number;
}

/**
 * Thread saves yield while encoding, so they can finish after a later save, a
 * removal, or an environment clear. Each takes a ticket when it starts; a save
 * writes only while no newer ticket exists for its thread or environment.
 */
export function makeThreadCacheWriteOrder() {
  let latest = 0;
  const tickets = new Map<string, number>();
  const threadKey = (environmentId: string, threadId: string) =>
    `${environmentId}\u0000${threadId}`;
  return {
    beginRead: (environmentId: string, threadId: string) => {
      const key = threadKey(environmentId, threadId);
      const ticket = tickets.get(key);
      const clear = tickets.get(environmentId);
      return () => tickets.get(key) === ticket && tickets.get(environmentId) === clear;
    },
    beginSave: (environmentId: string, threadId: string) => {
      const ticket = ++latest;
      const key = threadKey(environmentId, threadId);
      tickets.set(key, ticket);
      return () => tickets.get(key) === ticket && (tickets.get(environmentId) ?? 0) < ticket;
    },
    removeThread: (environmentId: string, threadId: string) => {
      tickets.set(threadKey(environmentId, threadId), ++latest);
    },
    clearEnvironment: (environmentId: string) => {
      tickets.set(environmentId, ++latest);
    },
  };
}

/**
 * Turn items, messages, and runs are immutable and the projection reducer keeps
 * unchanged ones by reference, so each encoder caches encoded rows and checks
 * the time slice budget before yielding to the host between chunks.
 * Encodes to none once the rows exceed `maxJsonLength`, before the envelope.
 */
export function makeStoredThreadSnapshotEncoder(options: {
  readonly format: "full" | "compact";
  readonly yieldToHost?: Effect.Effect<void>;
  readonly maxJsonLength?: number;
}) {
  const yieldToHost = options.yieldToHost ?? yieldToHostTimer;
  const maxJsonLength = options.maxJsonLength ?? THREAD_CACHE_MAX_JSON_LENGTH;
  const encodedMessages = new WeakMap<object, EncodedRow>();
  const encodedRuns = new WeakMap<object, EncodedRow>();
  const encodedTurnItems = new WeakMap<object, EncodedRow>();
  const encodedVisibleRows = new WeakMap<object, EncodedRow>();

  return Effect.fnUntraced(function* (stored: StoredThread) {
    let hasWorked = false;
    let sliceStartedMs = yield* Clock.currentTimeMillis;
    let length = 0;
    const encodeRows =
      /* Runs once per thread save inside the traced store call; avoid a span per row list. */
      Effect.fnUntraced(function* <Row extends object>(
        rows: ReadonlyArray<Row>,
        cache: WeakMap<object, EncodedRow>,
        encodeChunk: (
          chunk: ReadonlyArray<Row>,
        ) => Effect.Effect<ReadonlyArray<unknown>, Schema.SchemaError>,
      ) {
        let misses: Array<Row> = [];
        const encodeMisses = Effect.gen(function* () {
          // A host timer per 32 cheap rows can cost more than encoding them; batch within a 2 ms slice.
          if (hasWorked && (yield* Clock.currentTimeMillis) - sliceStartedMs >= WORK_SLICE_MS) {
            yield* yieldToHost;
            sliceStartedMs = yield* Clock.currentTimeMillis;
          }
          hasWorked = true;
          const chunk = yield* encodeChunk(misses);
          chunk.forEach((encoded, index) => {
            const row = { encoded, length: JSON.stringify(encoded).length };
            cache.set(misses[index]!, row);
            length += row.length;
          });
          misses = [];
        });
        for (const row of rows) {
          const cached = cache.get(row);
          if (cached === undefined) misses.push(row);
          else length += cached.length;
          if (misses.length === ROWS_PER_CHUNK) yield* encodeMisses;
          if (length > maxJsonLength) return undefined;
        }
        if (misses.length > 0) yield* encodeMisses;
        if (length > maxJsonLength) return undefined;
        return rows.map((row) => cache.get(row)!.encoded);
      });
    const encodeVisibleRowsChunk = Effect.fnUntraced(function* (
      rows: ReadonlyArray<Projection["visibleTurnItems"][number]>,
    ) {
      // Reuse encoded turnItems only by exact object identity; inherited rows can share IDs.
      const reusedIndices: Array<number> = [];
      const reusedHeaders: Array<
        Omit<Projection["visibleTurnItems"][number], "item"> & { readonly item: unknown }
      > = [];
      const freshIndices: Array<number> = [];
      const freshRows: Array<Projection["visibleTurnItems"][number]> = [];
      for (let index = 0; index < rows.length; index++) {
        const row = rows[index]!;
        const cachedItem = encodedTurnItems.get(row.item);
        if (cachedItem !== undefined) {
          reusedIndices.push(index);
          reusedHeaders.push({ ...row, item: cachedItem.encoded });
        } else {
          freshIndices.push(index);
          freshRows.push(row);
        }
      }
      if (freshRows.length === 0) return yield* encodeVisibleRowHeaders(reusedHeaders);
      if (reusedHeaders.length === 0) return yield* encodeVisibleRowChunk(freshRows);
      const [encodedReused, encodedFresh] = yield* Effect.all([
        encodeVisibleRowHeaders(reusedHeaders),
        encodeVisibleRowChunk(freshRows),
      ]);
      const combined = new Array<unknown>(rows.length);
      reusedIndices.forEach((targetIndex, i) => {
        combined[targetIndex] = encodedReused[i];
      });
      freshIndices.forEach((targetIndex, i) => {
        combined[targetIndex] = encodedFresh[i];
      });
      return combined;
    });
    const encodeProjectionRows =
      /* Runs once per thread save inside the traced store call. */
      Effect.fnUntraced(function* (projection: Projection) {
        const turnItems = yield* encodeRows(
          projection.turnItems,
          encodedTurnItems,
          encodeTurnItemChunk,
        );
        if (turnItems === undefined) return undefined;
        const visibleTurnItems = yield* encodeRows(
          projection.visibleTurnItems,
          encodedVisibleRows,
          encodeVisibleRowsChunk,
        );
        if (visibleTurnItems === undefined) return undefined;
        const messages = yield* encodeRows(
          projection.messages,
          encodedMessages,
          encodeMessageChunk,
        );
        if (messages === undefined) return undefined;
        const runs = yield* encodeRows(projection.runs, encodedRuns, encodeRunChunk);
        if (runs === undefined) return undefined;
        if (hasWorked) yield* yieldToHost;
        return { ...projection, turnItems, visibleTurnItems, messages, runs };
      });

    const { snapshot } = stored;
    let payload: string;
    if (options.format === "full") {
      const projection = yield* encodeProjectionRows(snapshot.projection);
      if (projection === undefined) return Option.none<string>();
      payload = yield* encodeFullEnvelope({
        ...stored,
        schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
        snapshot: { ...snapshot, projection },
      });
    } else {
      const compact = omitLocalVisibleTurnItems(snapshot.projection);
      const projection = yield* encodeProjectionRows(compact ?? snapshot.projection);
      if (projection === undefined) return Option.none<string>();
      payload = yield* encodeCompactEnvelope({
        ...stored,
        schemaVersion: COMPACT_THREAD_CACHE_SCHEMA_VERSION,
        snapshot: {
          ...snapshot,
          projection,
          turnItemsOmitLocalVisible: compact !== null,
          turnItemCount: snapshot.projection.turnItems.length,
          visibleTurnItemCount: snapshot.projection.visibleTurnItems.length,
        },
      });
    }
    // The rest of the projection is not budgeted row by row; a huge one still stays out.
    return payload.length > maxJsonLength ? Option.none<string>() : Option.some(payload);
  });
}

export const decodeStoredThreadSnapshot = Effect.fn("ThreadCache.decode")(function* (
  raw: string,
  yieldToHost: Effect.Effect<void> = yieldToHostTimer,
) {
  let sliceStart = yield* Clock.monotonicTimeNanos;
  const checkBudget = Effect.gen(function* () {
    if ((yield* Clock.monotonicTimeNanos) - sliceStart < DECODE_SLICE_NS) return;
    yield* yieldToHost;
    sliceStart = yield* Clock.monotonicTimeNanos;
  });
  const envelope = yield* decodeEnvelope(raw);
  const rows = envelope.snapshot.projection;
  const decoded = {
    ...rows,
    messages: yield* decodeRows(rows.messages, decodeMessages, checkBudget),
    runs: yield* decodeRows(rows.runs, decodeRuns, checkBudget),
    turnItems: yield* decodeRows(rows.turnItems, decodeItems, checkBudget),
    visibleTurnItems: yield* decodeRows(rows.visibleTurnItems, decodeVisible, checkBudget),
  };
  const stored = { ...envelope, snapshot: { ...envelope.snapshot, projection: decoded } };
  if (!("turnItemsOmitLocalVisible" in stored.snapshot)) return stored;
  const { turnItemsOmitLocalVisible, turnItemCount, visibleTurnItemCount, ...snapshot } =
    stored.snapshot;
  const { projection } = snapshot;
  const threadId = projection.thread.id;
  let previousPosition = -1;
  const visibleIds = new Set<string>();
  const validRows = projection.visibleTurnItems.every((row) => {
    const identity = `${row.sourceThreadId}\u0000${row.sourceItemId}`;
    const valid =
      row.sourceItemId === row.item.id &&
      (row.sourceThreadId === row.item.threadId ||
        (row.item.type === "fork" &&
          row.item.source.type === "run" &&
          row.sourceThreadId === row.item.source.threadId)) &&
      (row.visibility !== "local" || row.sourceThreadId === threadId) &&
      (row.visibility !== "inherited" || row.sourceThreadId !== threadId) &&
      row.position > previousPosition &&
      !visibleIds.has(identity);
    previousPosition = row.position;
    visibleIds.add(identity);
    return valid;
  });
  const restored = turnItemsOmitLocalVisible
    ? restoreLocalVisibleTurnItems(projection)
    : projection;
  const itemIds = new Set<string>();
  const validItems = restored.turnItems.every((item) => {
    const valid = item.threadId === threadId && !itemIds.has(item.id);
    itemIds.add(item.id);
    return valid;
  });
  if (
    stored.threadId !== threadId ||
    restored.turnItems.length !== turnItemCount ||
    projection.visibleTurnItems.length !== visibleTurnItemCount ||
    !validRows ||
    !validItems ||
    projection.visibleTurnItems.some(
      (row) => row.sourceThreadId === threadId && !itemIds.has(row.sourceItemId),
    )
  ) {
    return yield* new InvalidThreadCache();
  }
  return { ...stored, snapshot: { ...snapshot, projection: restored } };
});

export function makeDecodedThreadCache(yieldToHost: Effect.Effect<void> = yieldToHostTimer) {
  type Stored = Effect.Success<ReturnType<typeof decodeStoredThreadSnapshot>>;
  const entries = new Map<string, { readonly raw: string; readonly value: Stored }>();
  const remember = (key: string, raw: string, value: Stored) => {
    entries.delete(key);
    if (raw.length > 1024 * 1024) return;
    entries.set(key, { raw, value });
    if (entries.size > 16) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) entries.delete(oldest);
    }
  };
  const decodeThread = Effect.fn("ThreadCache.decodeOrReuse")(function* (raw: string, key: string) {
    const hit = entries.get(key);
    if (hit?.raw === raw) {
      remember(key, raw, hit.value);
      return hit.value;
    }
    entries.delete(key);
    const value = yield* decodeStoredThreadSnapshot(raw, yieldToHost);
    remember(key, raw, value);
    return value;
  });
  return { decodeThread, remember, entries };
}
