import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import bukatsuConfig from "../../bukatsu.config.js";
import { generateMasterKeyBase64 } from "../../src/gatekeeper/crypto.js";
import type { AppEnv } from "../../src/types/env.js";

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
  return { env, sqlite, kvStore: store };
}
