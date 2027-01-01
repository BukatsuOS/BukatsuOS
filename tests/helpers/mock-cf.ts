import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { vi } from "vitest";
import bukatsuConfig from "../../bukatsu.config.js";
import { ClubStateDO } from "../../src/do/club-state.js";
import { NotificationQueueDO } from "../../src/do/notification-queue.js";
import { WorkspaceRoomDO } from "../../src/do/workspace-room.js";
import { generateMasterKeyBase64 } from "../../src/gatekeeper/crypto.js";
import type { AppEnv } from "../../src/types/env.js";

/**
 * Minimal bidirectional WebSocket + WebSocketPair test shim for Node Vitest.
 * Allows `WorkspaceRoomDO` to execute unmodified Workers WebSocket Hibernation
 * APIs (`new WebSocketPair()`, `new Response(null, { status: 101, webSocket })`)
 * inside Vitest's `node` environment.
 */
class MockHibernatableWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readyState = 1;
  url = "";
  protocol = "";
  extensions = "";
  bufferedAmount = 0;
  binaryType: BinaryType = "blob";

  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: Event & { code: number; reason: string; wasClean: boolean }) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onopen: ((ev: Event) => void) | null = null;

  peer: MockHibernatableWebSocket | null = null;
  onPeerMessage: ((data: string | ArrayBuffer) => void) | null = null;
  onPeerClose: ((code: number, reason: string, wasClean: boolean) => void) | null = null;
  onSelfClose: (() => void) | null = null;

  private attachment: unknown = null;

  accept(): void {
    // No-op; DO uses ctx.acceptWebSocket(server, tags)
  }

  serializeAttachment(value: unknown): void {
    this.attachment = structuredClone(value);
  }

  deserializeAttachment(): unknown {
    return this.attachment === null ? null : structuredClone(this.attachment);
  }

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    if (this.readyState !== 1) {
      throw new Error("Cannot send on a closed WebSocket");
    }
    const normalized: string | ArrayBuffer =
      typeof data === "string"
        ? data
        : data instanceof ArrayBuffer
          ? data
          : ArrayBuffer.isView(data)
            ? (() => {
                const copy = new Uint8Array(data.byteLength);
                copy.set(
                  new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
                );
                return copy.buffer;
              })()
            : String(data);

    if (this.onPeerMessage) {
      this.onPeerMessage(normalized);
      return;
    }

    const peer = this.peer;
    if (!peer || peer.readyState !== 1) return;
    const msgEvent = new MessageEvent("message", { data: normalized });
    peer.dispatchEvent(msgEvent);
    peer.onmessage?.(msgEvent);
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 2 || this.readyState === 3) return;
    this.readyState = 3;
    this.onSelfClose?.();

    const peer = this.peer;
    if (peer && peer.readyState !== 3) {
      peer.readyState = 3;
      peer.onSelfClose?.();
      if (peer.onPeerClose) {
        peer.onPeerClose(code, reason, true);
      }
      const closeEv =
        typeof CloseEvent !== "undefined"
          ? new CloseEvent("close", { code, reason, wasClean: true })
          : Object.assign(new Event("close"), {
              code,
              reason,
              wasClean: true,
            });
      peer.dispatchEvent(closeEv);
      peer.onclose?.(
        closeEv as Event & { code: number; reason: string; wasClean: boolean },
      );
    }
  }
}

let wsGlobalsInstalled = false;

function ensureWebSocketTestGlobals(): void {
  if (wsGlobalsInstalled) return;
  wsGlobalsInstalled = true;

  if (typeof (globalThis as Record<string, unknown>).WebSocketPair === "undefined") {
    (globalThis as Record<string, unknown>).WebSocketPair = class {
      0: WebSocket;
      1: WebSocket;
      constructor() {
        const client = new MockHibernatableWebSocket();
        const server = new MockHibernatableWebSocket();
        client.peer = server;
        server.peer = client;
        this[0] = client as unknown as WebSocket;
        this[1] = server as unknown as WebSocket;
      }
    };
  }

  const NativeResponse = globalThis.Response;
  let supports101 = false;
  try {
    new NativeResponse(null, { status: 101 });
    supports101 = true;
  } catch {
    supports101 = false;
  }

  if (!supports101) {
    class WebSocketTestResponse extends NativeResponse {
      constructor(
        body?: BodyInit | null,
        init?: ResponseInit & { webSocket?: WebSocket },
      ) {
        if (init?.status === 101) {
          super(body, { ...init, status: 200 });
          Object.defineProperty(this, "status", {
            value: 101,
            configurable: true,
          });
          Object.defineProperty(this, "ok", {
            value: false,
            configurable: true,
          });
          if (init.webSocket) {
            Object.defineProperty(this, "webSocket", {
              value: init.webSocket,
              configurable: true,
            });
          }
          return;
        }
        super(body, init);
      }
    }
    globalThis.Response = WebSocketTestResponse as typeof Response;
  }
}

/**
 * Minimal in-memory Cloudflare D1-compatible wrapper backed by Node's built-in
 * `node:sqlite` (`DatabaseSync`), executing the real `drizzle/0000_init.sql`
 * schema with `PRAGMA foreign_keys = ON`.
 */
export function createMockD1(): { d1: D1Database; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(":memory:");
  const initSql = fs.readFileSync(
    path.resolve(process.cwd(), "drizzle", "0000_init.sql"),
    "utf8",
  );
  sqlite.exec(initSql);

  // Seed default PII categories from bukatsu.config.ts
  const insertCat = sqlite.prepare(
    `INSERT INTO pii_categories (id, label, description, sensitivity, encrypt_at_rest, allowed_roles, include_in_dlp_name_guard)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const cat of bukatsuConfig.piiCategories) {
    insertCat.run(
      cat.id,
      cat.label,
      cat.description,
      cat.sensitivity,
      cat.encryptAtRest ? 1 : 0,
      JSON.stringify(cat.allowedRoles),
      cat.includeInDlpNameGuard ? 1 : 0,
    );
  }

  function makePreparedStatement(sqlText: string, boundArgs: unknown[] = []) {
    const normalizeParams = (params: unknown[]): SQLInputValue[] =>
      params.map((p) => {
        if (p === undefined) return null;
        if (typeof p === "boolean") return p ? 1 : 0;
        return p as SQLInputValue;
      });

    const stmtObj = {
      bind(...values: unknown[]) {
        return makePreparedStatement(sqlText, values);
      },
      async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
        const stmt = sqlite.prepare(sqlText);
        const row = stmt.get(...normalizeParams(boundArgs)) as
          | Record<string, unknown>
          | undefined;
        if (!row) return null;
        if (colName) return (row[colName] as T) ?? null;
        return row as T;
      },
      async all<T = Record<string, unknown>>() {
        const stmt = sqlite.prepare(sqlText);
        const rows = stmt.all(...normalizeParams(boundArgs)) as T[];
        return {
          success: true as const,
          results: rows,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: rows.length,
            rows_written: 0,
            last_row_id: 0,
            changed_db: false,
            changes: 0,
          },
        };
      },
      async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]> {
        const stmt = sqlite.prepare(sqlText);
        const rows = stmt.all(...normalizeParams(boundArgs)) as Record<
          string,
          unknown
        >[];
        if (rows.length === 0) return [];
        const keys = Object.keys(rows[0]!);
        const values = rows.map((r) => keys.map((k) => r[k])) as unknown as T[];
        if (options?.columnNames) {
          return [keys as unknown as T, ...values];
        }
        return values;
      },
      async run() {
        const stmt = sqlite.prepare(sqlText);
        const res = stmt.run(...normalizeParams(boundArgs));
        return {
          success: true as const,
          results: [],
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: 0,
            rows_written: Number(res.changes ?? 0),
            last_row_id: Number(res.lastInsertRowid ?? 0),
            changed_db: Number(res.changes ?? 0) > 0,
            changes: Number(res.changes ?? 0),
          },
        };
      },
    };
    return stmtObj;
  }

  const d1 = {
    prepare(sqlText: string) {
      return makePreparedStatement(sqlText);
    },
    async batch(statements: Array<{ all: () => Promise<unknown> }>) {
      const results = [];
      for (const s of statements) {
        results.push(await s.all());
      }
      return results;
    },
    async exec(sqlText: string) {
      sqlite.exec(sqlText);
      return { count: 1, duration: 0 };
    },
  } as unknown as D1Database;

  return { d1, sqlite };
}

/**
 * In-memory Cloudflare KVNamespace mock with TTL expiration support.
 */
export function createMockKv(): {
  kv: KVNamespace;
  store: Map<string, { value: string; expiresAt: number | null }>;
} {
  const store = new Map<string, { value: string; expiresAt: number | null }>();

  const kv = {
    async get(key: string) {
      const entry = store.get(key);
      if (!entry) return null;
      if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
        store.delete(key);
        return null;
      }
      return entry.value;
    },
    async put(
      key: string,
      value: string,
      options?: { expirationTtl?: number },
    ) {
      const expiresAt = options?.expirationTtl
        ? Date.now() + options.expirationTtl * 1000
        : null;
      store.set(key, { value, expiresAt });
    },
    async delete(key: string) {
      store.delete(key);
    },
  } as unknown as KVNamespace;

  return { kv, store };
}

type DoInstanceLike = {
  alarm?: (alarmInfo?: AlarmInvocationInfo) => void | Promise<void>;
  fetch?: (request: Request) => Response | Promise<Response>;
  webSocketMessage?: (
    ws: WebSocket,
    message: string | ArrayBuffer,
  ) => void | Promise<void>;
  webSocketClose?: (
    ws: WebSocket,
    code: number,
    reason: string,
    wasClean: boolean,
  ) => void | Promise<void>;
  webSocketError?: (ws: WebSocket, error: unknown) => void | Promise<void>;
};

export interface MockDurableObjectController {
  getAlarm(name?: string): number | null;
  runNextAlarm(name?: string): Promise<boolean>;
  advanceTimeAndRunAlarms(ms: number, name?: string): Promise<number>;
  listInstanceKeys(): string[];
  getAcceptedWebSockets(name: string, tag?: string): WebSocket[];
}

const DO_CONTROLLER_SYMBOL = Symbol("MockDurableObjectController");

export function getMockDoController<T extends Rpc.DurableObjectBranded | undefined>(
  ns: DurableObjectNamespace<T>,
): MockDurableObjectController {
  const controller = (ns as unknown as Record<symbol, MockDurableObjectController>)[
    DO_CONTROLLER_SYMBOL
  ];
  if (!controller) {
    throw new Error("Provided DurableObjectNamespace is not a mock namespace");
  }
  return controller;
}

function createSqlCursor<T extends Record<string, SqlStorageValue>>(
  rows: T[],
  columnNames: string[],
  rowsRead: number,
  rowsWritten: number,
): SqlStorageCursor<T> {
  let index = 0;
  let closed = false;

  const cursor = {
    columnNames,
    get rowsRead() {
      return rowsRead;
    },
    get rowsWritten() {
      return rowsWritten;
    },
    next(): IteratorResult<T, undefined> {
      if (closed || index >= rows.length) {
        return { done: true, value: undefined };
      }
      const value = rows[index++]!;
      return { done: false, value };
    },
    toArray(): T[] {
      if (closed) return [];
      const rest = rows.slice(index);
      index = rows.length;
      return rest;
    },
    one(): T {
      if (rows.length !== 1) {
        throw new Error(
          `Expected exactly 1 row from sql.exec().one(), got ${rows.length}`,
        );
      }
      index = rows.length;
      return rows[0]!;
    },
    close(): void {
      closed = true;
    },
    *raw<U extends SqlStorageValue[]>(): IterableIterator<U> {
      while (!closed && index < rows.length) {
        const row = rows[index++]!;
        yield columnNames.map((col) => row[col] ?? null) as U;
      }
    },
    [Symbol.iterator](): IterableIterator<T> {
      return cursor;
    },
  };

  return cursor as unknown as SqlStorageCursor<T>;
}

/**
 * `node:sqlite`-backed mock DurableObjectNamespace supporting SQLite storage,
 * synchronous transactions, `blockConcurrencyWhile`, alarms, RPC methods,
 * `fetch`, and WebSocket hibernation attachment APIs.
 */
export function createMockDurableObjectNamespace<
  T extends DoInstanceLike & Rpc.DurableObjectBranded,
>(
  DoClass: new (ctx: DurableObjectState, env: AppEnv) => T,
  env: AppEnv,
): DurableObjectNamespace<T> {
  ensureWebSocketTestGlobals();
  interface InstanceEntry {
    key: string;
    id: DurableObjectId;
    instance: T;
    sqlite: DatabaseSync;
    kvMap: Map<string, unknown>;
    alarmTime: number | null;
    concurrencyChain: Promise<unknown>;
    wsMap: Map<WebSocket, { tags: string[]; attachment: unknown }>;
  }

  const instances = new Map<string, InstanceEntry>();

  function normalizeSqlParams(params: unknown[]): SQLInputValue[] {
    return params.map((p) => {
      if (p === undefined) return null;
      if (typeof p === "boolean") return p ? 1 : 0;
      if (p instanceof ArrayBuffer) return new Uint8Array(p);
      if (ArrayBuffer.isView(p)) {
        return new Uint8Array(p.buffer, p.byteOffset, p.byteLength);
      }
      return p as SQLInputValue;
    });
  }

  function makeId(key: string, name?: string): DurableObjectId {
    return {
      toString: () => key,
      name,
      equals: (other: DurableObjectId) => other.toString() === key,
    } as DurableObjectId;
  }

  function getOrCreateEntry(id: DurableObjectId): InstanceEntry {
    const key = id.toString();
    const existing = instances.get(key);
    if (existing) return existing;

    const sqlite = new DatabaseSync(":memory:");
    const kvMap = new Map<string, unknown>();
    const wsMap = new Map<WebSocket, { tags: string[]; attachment: unknown }>();
    let txDepth = 0;

    const entry: InstanceEntry = {
      key,
      id,
      instance: undefined as unknown as T,
      sqlite,
      kvMap,
      alarmTime: null,
      concurrencyChain: Promise.resolve(),
      wsMap,
    };

    const sqlStorage: SqlStorage = {
      get databaseSize() {
        return 0;
      },
      exec<Row extends Record<string, SqlStorageValue>>(
        query: string,
        ...bindings: unknown[]
      ): SqlStorageCursor<Row> {
        const trimmed = query.trim();
        // Handle multi-statement parameterless DDL blocks
        if (
          bindings.length === 0 &&
          trimmed.replace(/;+$/, "").includes(";")
        ) {
          sqlite.exec(query);
          return createSqlCursor<Row>([], [], 0, 0);
        }

        const stmt = sqlite.prepare(query);
        const columns = stmt.columns();
        const params = normalizeSqlParams(bindings);

        if (columns.length > 0) {
          const rawRows = stmt.all(...params) as Record<string, unknown>[];
          const rows = rawRows.map((r) => ({ ...r })) as Row[];
          const colNames = columns.map((c) => c.name);
          const isWriteReturning = /^\s*(INSERT|UPDATE|DELETE)\b/i.test(trimmed);
          return createSqlCursor<Row>(
            rows,
            colNames,
            rows.length,
            isWriteReturning ? rows.length : 0,
          );
        }

        const res = stmt.run(...params);
        return createSqlCursor<Row>(
          [],
          [],
          0,
          Number(res.changes ?? 0),
        );
      },
      Cursor: Object as unknown as SqlStorage["Cursor"],
      Statement: Object as unknown as SqlStorage["Statement"],
    } as unknown as SqlStorage;

    const storage = {
      sql: sqlStorage,
      async get<V = unknown>(kOrKeys: string | string[]) {
        if (Array.isArray(kOrKeys)) {
          const out = new Map<string, V>();
          for (const k of kOrKeys) {
            if (kvMap.has(k)) out.set(k, kvMap.get(k) as V);
          }
          return out;
        }
        return kvMap.get(kOrKeys) as V | undefined;
      },
      async put<V = unknown>(kOrEntries: string | Record<string, V>, val?: V) {
        if (typeof kOrEntries === "string") {
          kvMap.set(kOrEntries, val);
        } else {
          for (const [k, v] of Object.entries(kOrEntries)) {
            kvMap.set(k, v);
          }
        }
      },
      async delete(kOrKeys: string | string[]) {
        if (Array.isArray(kOrKeys)) {
          let count = 0;
          for (const k of kOrKeys) {
            if (kvMap.delete(k)) count++;
          }
          return count;
        }
        return kvMap.delete(kOrKeys);
      },
      async deleteAll() {
        kvMap.clear();
      },
      async list<V = unknown>() {
        return new Map(kvMap) as Map<string, V>;
      },
      async getAlarm() {
        return entry.alarmTime;
      },
      async setAlarm(scheduledTime: number | Date) {
        entry.alarmTime =
          scheduledTime instanceof Date
            ? scheduledTime.getTime()
            : scheduledTime;
      },
      async deleteAlarm() {
        entry.alarmTime = null;
      },
      transactionSync<R>(closure: () => R): R {
        const depth = txDepth++;
        const savepoint = `sp_${depth}`;
        sqlite.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${savepoint}`);
        try {
          const result = closure();
          sqlite.exec(depth === 0 ? "COMMIT" : `RELEASE SAVEPOINT ${savepoint}`);
          return result;
        } catch (err) {
          sqlite.exec(
            depth === 0
              ? "ROLLBACK"
              : `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`,
          );
          throw err;
        } finally {
          txDepth--;
        }
      },
      async transaction<R>(closure: (txn: unknown) => Promise<R>): Promise<R> {
        return closure(storage);
      },
      async sync() {},
    } as unknown as DurableObjectStorage;

    const ctx = {
      id,
      storage,
      props: {},
      waitUntil(_p: Promise<unknown>) {},
      blockConcurrencyWhile<R>(callback: () => Promise<R>): Promise<R> {
        const next = entry.concurrencyChain.then(() => callback());
        entry.concurrencyChain = next.catch(() => undefined);
        return next;
      },
      acceptWebSocket(ws: WebSocket, tags: string[] = []) {
        const record = { tags: [...tags], attachment: null as unknown };
        wsMap.set(ws, record);
        const wsAny = ws as unknown as {
          serializeAttachment?: (v: unknown) => void;
          deserializeAttachment?: () => unknown;
          peer?: MockHibernatableWebSocket | null;
        };
        if (!(ws instanceof MockHibernatableWebSocket)) {
          wsAny.serializeAttachment = (v: unknown) => {
            record.attachment = structuredClone(v);
          };
          wsAny.deserializeAttachment = () => {
            return record.attachment === null
              ? null
              : structuredClone(record.attachment);
          };
        }
        if (ws instanceof MockHibernatableWebSocket && ws.peer) {
          ws.peer.onPeerMessage = (data) => {
            if (typeof entry.instance.webSocketMessage === "function") {
              void entry.instance.webSocketMessage(ws, data);
            }
          };
          ws.peer.onPeerClose = (code, reason, wasClean) => {
            if (typeof entry.instance.webSocketClose === "function") {
              void entry.instance.webSocketClose(ws, code, reason, wasClean);
            }
          };
        }
      },
      getWebSockets(tag?: string): WebSocket[] {
        const out: WebSocket[] = [];
        for (const [ws, meta] of wsMap.entries()) {
          if (ws.readyState === 2 || ws.readyState === 3) continue;
          if (!tag || meta.tags.includes(tag)) {
            out.push(ws);
          }
        }
        return out;
      },
      getTags(ws: WebSocket): string[] {
        return [...(wsMap.get(ws)?.tags ?? [])];
      },
      abort(_reason?: string) {},
    } as unknown as DurableObjectState;

    instances.set(key, entry);
    entry.instance = new DoClass(ctx, env);
    return entry;
  }

  async function invokeAlarmOnEntry(entry: InstanceEntry): Promise<boolean> {
    await entry.concurrencyChain;
    if (entry.alarmTime === null) return false;
    const scheduledTime = entry.alarmTime;
    entry.alarmTime = null;
    if (typeof entry.instance.alarm === "function") {
      await entry.instance.alarm({
        retryCount: 0,
        isRetry: false,
        scheduledTime,
      });
    }
    return true;
  }

  const controller: MockDurableObjectController = {
    getAlarm(name?: string): number | null {
      if (name !== undefined) {
        return instances.get(`name:${name}`)?.alarmTime ?? null;
      }
      let earliest: number | null = null;
      for (const entry of instances.values()) {
        if (
          entry.alarmTime !== null &&
          (earliest === null || entry.alarmTime < earliest)
        ) {
          earliest = entry.alarmTime;
        }
      }
      return earliest;
    },
    async runNextAlarm(name?: string): Promise<boolean> {
      if (name !== undefined) {
        const entry = instances.get(`name:${name}`);
        if (!entry) return false;
        return invokeAlarmOnEntry(entry);
      }
      let target: InstanceEntry | null = null;
      for (const entry of instances.values()) {
        if (
          entry.alarmTime !== null &&
          (!target || entry.alarmTime < target.alarmTime!)
        ) {
          target = entry;
        }
      }
      if (!target) return false;
      return invokeAlarmOnEntry(target);
    },
    async advanceTimeAndRunAlarms(ms: number, name?: string): Promise<number> {
      const startNow = Date.now();
      const endNow = startNow + Math.max(0, ms);
      const useFake = vi.isFakeTimers();
      let executed = 0;

      for (let guard = 0; guard < 100; guard++) {
        let candidate: InstanceEntry | null = null;
        if (name !== undefined) {
          const e = instances.get(`name:${name}`);
          if (e && e.alarmTime !== null && e.alarmTime <= endNow) {
            candidate = e;
          }
        } else {
          for (const e of instances.values()) {
            if (
              e.alarmTime !== null &&
              e.alarmTime <= endNow &&
              (!candidate || e.alarmTime < candidate.alarmTime!)
            ) {
              candidate = e;
            }
          }
        }
        if (!candidate) break;

        if (useFake && candidate.alarmTime! > Date.now()) {
          vi.setSystemTime(candidate.alarmTime!);
        }
        const ran = await invokeAlarmOnEntry(candidate);
        if (ran) executed++;
      }

      if (useFake && Date.now() < endNow) {
        vi.setSystemTime(endNow);
      }
      return executed;
    },
    listInstanceKeys(): string[] {
      return Array.from(instances.keys());
    },
    getAcceptedWebSockets(name: string, tag?: string): WebSocket[] {
      const entry = instances.get(`name:${name}`);
      if (!entry) return [];
      const out: WebSocket[] = [];
      for (const [ws, meta] of entry.wsMap.entries()) {
        if (!tag || meta.tags.includes(tag)) out.push(ws);
      }
      return out;
    },
  };

  function createStub(id: DurableObjectId): DurableObjectStub<T> {
    const base = {
      id,
      name: id.name,
      async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
        const entry = getOrCreateEntry(id);
        await entry.concurrencyChain;
        if (typeof entry.instance.fetch !== "function") {
          return new Response("Durable Object has no fetch handler", {
            status: 404,
          });
        }
        const req = input instanceof Request ? input : new Request(input, init);
        return entry.instance.fetch(req);
      },
    };

    return new Proxy(base, {
      get(target, prop, receiver) {
        if (prop in target) {
          return Reflect.get(target, prop, receiver);
        }
        if (prop === "then") return undefined;
        return async (...args: unknown[]) => {
          const entry = getOrCreateEntry(id);
          await entry.concurrencyChain;
          const method = (entry.instance as unknown as Record<string | symbol, unknown>)[
            prop
          ];
          if (typeof method !== "function") {
            throw new Error(
              `DurableObject ${DoClass.name} has no method "${String(prop)}"`,
            );
          }
          return (method as (...a: unknown[]) => unknown).apply(
            entry.instance,
            args,
          );
        };
      },
    }) as unknown as DurableObjectStub<T>;
  }

  const namespace = {
    newUniqueId() {
      return makeId(`unique:${crypto.randomUUID()}`);
    },
    idFromName(name: string) {
      return makeId(`name:${name}`, name);
    },
    idFromString(id: string) {
      return makeId(id);
    },
    get(id: DurableObjectId) {
      return createStub(id);
    },
    getByName(name: string) {
      return createStub(makeId(`name:${name}`, name));
    },
    jurisdiction() {
      return namespace;
    },
    [DO_CONTROLLER_SYMBOL]: controller,
  } as unknown as DurableObjectNamespace<T>;

  return namespace;
}

export function createTestEnv(options?: {
  aiRun?: (
    model: string,
    input: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
}): {
  env: AppEnv;
  sqlite: DatabaseSync;
  kvStore: Map<string, { value: string; expiresAt: number | null }>;
} {
  const { d1, sqlite } = createMockD1();
  const { kv, store } = createMockKv();
  const ai = options?.aiRun
    ? { run: options.aiRun }
    : {
        async run(_model: string, input: Record<string, unknown>) {
          const msgs = (input.messages as Array<{ content: string }>) ?? [];
          const last = msgs[msgs.length - 1]?.content ?? "";
          return {
            response: `AI応答: ${last.slice(0, 80)}`,
            usage: { total_tokens: 42 },
          };
        },
      };
  const env = {
    DB: d1,
    KV: kv,
    AI: ai,
    APP_ENV: "development",
    PII_MASTER_KEY: generateMasterKeyBase64(),
    SESSION_SECRET: generateMasterKeyBase64(),
  } as unknown as AppEnv;

  env.CLUB_STATE_DO = createMockDurableObjectNamespace(ClubStateDO, env);
  env.WORKSPACE_ROOM_DO = createMockDurableObjectNamespace(
    WorkspaceRoomDO,
    env,
  );
  env.NOTIFICATION_QUEUE_DO = createMockDurableObjectNamespace(
    NotificationQueueDO,
    env,
  );

  return { env, sqlite, kvStore: store };
}
