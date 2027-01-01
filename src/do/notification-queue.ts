import { DurableObject } from "cloudflare:workers";
import {
  NotificationDeliveryError,
  redactDiscordWebhookUrl,
} from "../../extensions/notify-discord.js";
import { buildDefaultExtensionRegistry } from "../extensions/runtime.js";
import type { NotificationPayload } from "../extensions/types.js";
import { redactSensitiveText } from "../lib/background.js";
import type {
  NotificationDeliveryRecord,
  NotificationDeliveryStatus,
} from "../types/api.js";
import type { AppEnv } from "../types/env.js";

const DEFAULT_MAX_ATTEMPTS = 5;
const INITIAL_RECOVERY_LEASE_MS = 60_000;
const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 1_800_000;
const MIN_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 3_600_000;
const ALARM_BATCH_LIMIT = 10;
const RETENTION_MAX_ROWS = 200;
const RETENTION_MAX_AGE_MS = 30 * 86_400_000;

interface NotificationDeliveryRow {
  [key: string]: SqlStorageValue;
  id: string;
  idempotency_key: string;
  adapter_id: string;
  event: string;
  payload_json: string;
  status: string;
  attempt_count: number;
  max_attempts: number;
  next_attempt_at_ms: number | null;
  last_http_status: number | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface EnqueueNotificationInput {
  idempotencyKey: string;
  adapterId: string;
  payload: NotificationPayload;
  maxAttempts?: number;
}

export interface EnqueueNotificationResult {
  delivery: NotificationDeliveryRecord;
  deduplicated: boolean;
}

export type RetryDeliveryResult =
  | { ok: true; delivery: NotificationDeliveryRecord }
  | {
      ok: false;
      code: "NOT_FOUND" | "INVALID_STATE";
      currentStatus?: NotificationDeliveryStatus;
    };

function parseStoredPayload(
  rawJson: string,
  fallbackEvent: string,
): NotificationPayload {
  try {
    const parsed = JSON.parse(rawJson) as Partial<NotificationPayload>;
    const event =
      parsed.event === "gatekeeper.approval_requested" ||
      parsed.event === "github.milestone_update" ||
      parsed.event === "club.announcement"
        ? parsed.event
        : fallbackEvent === "gatekeeper.approval_requested" ||
            fallbackEvent === "github.milestone_update"
          ? fallbackEvent
          : "club.announcement";
    return {
      event,
      title: typeof parsed.title === "string" ? parsed.title : "",
      body: typeof parsed.body === "string" ? parsed.body : "",
      ...(typeof parsed.url === "string" ? { url: parsed.url } : {}),
      ...(parsed.metadata && typeof parsed.metadata === "object"
        ? {
            metadata: parsed.metadata as Record<
              string,
              string | number | boolean
            >,
          }
        : {}),
    };
  } catch {
    return {
      event: "club.announcement",
      title: "(Invalid payload)",
      body: "",
    };
  }
}

function rowToRecord(row: NotificationDeliveryRow): NotificationDeliveryRecord {
  const payload = parseStoredPayload(row.payload_json, row.event);
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    adapterId: row.adapter_id,
    event: payload.event,
    payload,
    status: row.status as NotificationDeliveryStatus,
    attemptCount: Number(row.attempt_count) || 0,
    maxAttempts: Number(row.max_attempts) || DEFAULT_MAX_ATTEMPTS,
    nextAttemptAt:
      row.next_attempt_at_ms !== null && row.next_attempt_at_ms !== undefined
        ? new Date(Number(row.next_attempt_at_ms)).toISOString()
        : null,
    lastHttpStatus:
      row.last_http_status !== null && row.last_http_status !== undefined
        ? Number(row.last_http_status)
        : null,
    lastError: row.last_error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function sanitizeErrorForStorage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactSensitiveText(redactDiscordWebhookUrl(raw)).slice(0, 500);
}

function computeRetryDelayMs(
  attemptCount: number,
  retryAfterMs?: number,
): number {
  if (
    retryAfterMs !== undefined &&
    Number.isFinite(retryAfterMs) &&
    retryAfterMs >= 0
  ) {
    return Math.min(
      Math.max(Math.ceil(retryAfterMs), MIN_RETRY_AFTER_MS),
      MAX_RETRY_AFTER_MS,
    );
  }
  const exp = BASE_BACKOFF_MS * 2 ** Math.max(0, attemptCount - 1);
  return Math.min(exp, MAX_BACKOFF_MS);
}

/**
 * Durable Object managing crash-safe notification delivery, exponential backoff,
 * `Retry-After` compliance, idempotency deduplication, and bounded `alarm()` batching.
 */
export class NotificationQueueDO extends DurableObject<AppEnv> {
  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS notification_deliveries (
          id TEXT PRIMARY KEY,
          idempotency_key TEXT NOT NULL UNIQUE,
          adapter_id TEXT NOT NULL,
          event TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'retrying', 'delivered', 'failed')),
          attempt_count INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 5,
          next_attempt_at_ms INTEGER,
          last_http_status INTEGER,
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )
      `);
      this.ctx.storage.sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_notification_deliveries_status_next
          ON notification_deliveries (status, next_attempt_at_ms)
      `);
      this.ctx.storage.sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_notification_deliveries_created
          ON notification_deliveries (created_at)
      `);
    });
  }

  private getRowById(id: string): NotificationDeliveryRow | null {
    const rows = this.ctx.storage.sql
      .exec<NotificationDeliveryRow>(
        `SELECT * FROM notification_deliveries WHERE id = ? LIMIT 1`,
        id,
      )
      .toArray();
    return rows[0] ?? null;
  }

  private async scheduleEarliestAlarm(targetMs: number): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null || targetMs < existing) {
      await this.ctx.storage.setAlarm(targetMs);
    }
  }

  private async syncAlarm(): Promise<void> {
    const minRow = this.ctx.storage.sql
      .exec<{ min_next: number | null }>(
        `SELECT MIN(next_attempt_at_ms) AS min_next
         FROM notification_deliveries
         WHERE status = 'retrying' AND next_attempt_at_ms IS NOT NULL`,
      )
      .one();

    if (minRow.min_next !== null && minRow.min_next !== undefined) {
      await this.ctx.storage.setAlarm(Number(minRow.min_next));
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }

  private async attemptDelivery(
    id: string,
    options: { syncAlarm?: boolean } = {},
  ): Promise<NotificationDeliveryRecord> {
    const row = this.getRowById(id);
    if (!row) {
      throw new Error(`Notification delivery not found: ${id}`);
    }
    if (row.status === "delivered" || row.status === "failed") {
      return rowToRecord(row);
    }

    const registry = buildDefaultExtensionRegistry();
    const adapter = registry.getNotification(row.adapter_id);

    if (!adapter) {
      const nowIso = new Date().toISOString();
      const updated =
        this.ctx.storage.transactionSync<NotificationDeliveryRecord>(() => {
          this.ctx.storage.sql.exec(
            `UPDATE notification_deliveries
             SET status = 'failed',
                 attempt_count = attempt_count + 1,
                 next_attempt_at_ms = NULL,
                 last_http_status = NULL,
                 last_error = ?,
                 updated_at = ?
             WHERE id = ?`,
            `Notification adapter "${row.adapter_id}" is not registered.`,
            nowIso,
            id,
          );
          return rowToRecord(this.getRowById(id)!);
        });
      if (options.syncAlarm !== false) {
        await this.syncAlarm();
      }
      return updated;
    }

    const payload = parseStoredPayload(row.payload_json, row.event);

    try {
      await adapter.send(
        payload,
        this.env as unknown as Record<string, unknown>,
      );

      const nowIso = new Date().toISOString();
      const delivered =
        this.ctx.storage.transactionSync<NotificationDeliveryRecord>(() => {
          this.ctx.storage.sql.exec(
            `UPDATE notification_deliveries
             SET status = 'delivered',
                 attempt_count = attempt_count + 1,
                 next_attempt_at_ms = NULL,
                 last_http_status = NULL,
                 last_error = NULL,
                 updated_at = ?
             WHERE id = ?`,
            nowIso,
            id,
          );
          return rowToRecord(this.getRowById(id)!);
        });

      if (options.syncAlarm !== false) {
        await this.syncAlarm();
      }
      return delivered;
    } catch (err) {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const isDeliveryErr = err instanceof NotificationDeliveryError;
      const retryable = isDeliveryErr ? err.retryable : true;
      const httpStatus = isDeliveryErr ? (err.httpStatus ?? null) : null;
      const retryAfterMs = isDeliveryErr ? err.retryAfterMs : undefined;
      const safeError = sanitizeErrorForStorage(err);

      const updated =
        this.ctx.storage.transactionSync<NotificationDeliveryRecord>(() => {
          const current = this.getRowById(id);
          if (!current) {
            throw new Error(`Notification delivery vanished: ${id}`);
          }
          const nextAttemptCount = (Number(current.attempt_count) || 0) + 1;
          const maxAttempts =
            Number(current.max_attempts) || DEFAULT_MAX_ATTEMPTS;
          const isPermanentFailure =
            !retryable || nextAttemptCount >= maxAttempts;

          const nextStatus: NotificationDeliveryStatus = isPermanentFailure
            ? "failed"
            : "retrying";
          const nextAttemptAtMs = isPermanentFailure
            ? null
            : nowMs + computeRetryDelayMs(nextAttemptCount, retryAfterMs);

          this.ctx.storage.sql.exec(
            `UPDATE notification_deliveries
             SET status = ?,
                 attempt_count = ?,
                 next_attempt_at_ms = ?,
                 last_http_status = ?,
                 last_error = ?,
                 updated_at = ?
             WHERE id = ?`,
            nextStatus,
            nextAttemptCount,
            nextAttemptAtMs,
            httpStatus,
            safeError,
            nowIso,
            id,
          );
          return rowToRecord(this.getRowById(id)!);
        });

      if (options.syncAlarm !== false) {
        await this.syncAlarm();
      }
      return updated;
    }
  }

  async enqueue(
    input: EnqueueNotificationInput,
  ): Promise<EnqueueNotificationResult> {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const maxAttempts = Math.max(
      1,
      Math.min(20, Math.floor(input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)),
    );
    const leaseMs = nowMs + INITIAL_RECOVERY_LEASE_MS;
    const id = crypto.randomUUID();
    const payloadJson = JSON.stringify(input.payload);

    const tx = this.ctx.storage.transactionSync<
      | { deduplicated: true; delivery: NotificationDeliveryRecord }
      | { deduplicated: false; id: string }
    >(() => {
      const existing = this.ctx.storage.sql
        .exec<NotificationDeliveryRow>(
          `SELECT * FROM notification_deliveries WHERE idempotency_key = ? LIMIT 1`,
          input.idempotencyKey,
        )
        .toArray();

      if (existing[0]) {
        return {
          deduplicated: true,
          delivery: rowToRecord(existing[0]),
        };
      }

      // Insert crash-safe initial recovery lease BEFORE executing external fetch
      this.ctx.storage.sql.exec(
        `INSERT INTO notification_deliveries (
          id, idempotency_key, adapter_id, event, payload_json,
          status, attempt_count, max_attempts, next_attempt_at_ms,
          last_http_status, last_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'retrying', 0, ?, ?, NULL, NULL, ?, ?)`,
        id,
        input.idempotencyKey,
        input.adapterId,
        input.payload.event,
        payloadJson,
        maxAttempts,
        leaseMs,
        nowIso,
        nowIso,
      );

      return { deduplicated: false, id };
    });

    if (tx.deduplicated) {
      return tx;
    }

    await this.scheduleEarliestAlarm(leaseMs);
    const delivery = await this.attemptDelivery(tx.id);
    return {
      deduplicated: false,
      delivery,
    };
  }

  async getDelivery(id: string): Promise<NotificationDeliveryRecord | null> {
    const row = this.getRowById(id);
    return row ? rowToRecord(row) : null;
  }

  async listDeliveries(params?: {
    status?: string;
    limit?: number;
  }): Promise<NotificationDeliveryRecord[]> {
    const limit = Math.max(1, Math.min(200, Math.floor(params?.limit ?? 50)));
    const status = params?.status?.trim();
    const validStatus =
      status === "pending" ||
      status === "retrying" ||
      status === "delivered" ||
      status === "failed"
        ? status
        : null;

    const rows = validStatus
      ? this.ctx.storage.sql
          .exec<NotificationDeliveryRow>(
            `SELECT * FROM notification_deliveries
             WHERE status = ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?`,
            validStatus,
            limit,
          )
          .toArray()
      : this.ctx.storage.sql
          .exec<NotificationDeliveryRow>(
            `SELECT * FROM notification_deliveries
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?`,
            limit,
          )
          .toArray();

    return rows.map(rowToRecord);
  }

  async retryDelivery(id: string): Promise<RetryDeliveryResult> {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const leaseMs = nowMs + INITIAL_RECOVERY_LEASE_MS;

    const preCheck = this.ctx.storage.transactionSync<
      | { ok: true }
      | {
          ok: false;
          code: "NOT_FOUND" | "INVALID_STATE";
          currentStatus?: NotificationDeliveryStatus;
        }
    >(() => {
      const row = this.getRowById(id);
      if (!row) {
        return { ok: false, code: "NOT_FOUND" };
      }
      if (row.status !== "failed") {
        return {
          ok: false,
          code: "INVALID_STATE",
          currentStatus: row.status as NotificationDeliveryStatus,
        };
      }

      this.ctx.storage.sql.exec(
        `UPDATE notification_deliveries
         SET status = 'retrying',
             attempt_count = 0,
             next_attempt_at_ms = ?,
             last_http_status = NULL,
             last_error = NULL,
             updated_at = ?
         WHERE id = ?`,
        leaseMs,
        nowIso,
        id,
      );

      return { ok: true };
    });

    if (!preCheck.ok) {
      return preCheck;
    }

    await this.scheduleEarliestAlarm(leaseMs);
    const delivery = await this.attemptDelivery(id);
    return { ok: true, delivery };
  }

  override async alarm(): Promise<void> {
    const nowMs = Date.now();
    const dueRows = this.ctx.storage.sql
      .exec<{ id: string }>(
        `SELECT id FROM notification_deliveries
         WHERE status = 'retrying'
           AND next_attempt_at_ms IS NOT NULL
           AND next_attempt_at_ms <= ?
         ORDER BY next_attempt_at_ms ASC
         LIMIT ?`,
        nowMs,
        ALARM_BATCH_LIMIT,
      )
      .toArray();

    for (const due of dueRows) {
      await this.attemptDelivery(due.id, { syncAlarm: false });
    }

    // Prune completed/failed history beyond retention limits
    const cutoffIso = new Date(Date.now() - RETENTION_MAX_AGE_MS).toISOString();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `DELETE FROM notification_deliveries
         WHERE status IN ('delivered', 'failed') AND created_at < ?`,
        cutoffIso,
      );
      this.ctx.storage.sql.exec(
        `DELETE FROM notification_deliveries
         WHERE status IN ('delivered', 'failed')
           AND id NOT IN (
             SELECT id FROM notification_deliveries
             WHERE status IN ('delivered', 'failed')
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?
           )`,
        RETENTION_MAX_ROWS,
      );
    });

    const checkNow = Date.now();
    const hasMoreDue =
      this.ctx.storage.sql
        .exec<{ found: number }>(
          `SELECT 1 AS found
           FROM notification_deliveries
           WHERE status = 'retrying'
             AND next_attempt_at_ms IS NOT NULL
             AND next_attempt_at_ms <= ?
           LIMIT 1`,
          checkNow,
        )
        .toArray().length > 0;

    if (hasMoreDue) {
      await this.ctx.storage.setAlarm(checkNow + 1000);
    } else {
      await this.syncAlarm();
    }
  }
}
