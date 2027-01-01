import { DurableObject } from "cloudflare:workers";
import type { AppEnv } from "../types/env.js";
import type { AiQuotaResponse } from "../types/api.js";

const ONE_DAY_MS = 86_400_000;

export type EphemeralTokenKind = "webauthn_challenge" | "oauth_state";

export interface AiQuotaParams {
  userId: string;
  utcDate: string;
  userLimit: number;
  clubLimit: number;
  allowPersonalByok: boolean;
}

export type ConsumeAiQuotaResult =
  | { allowed: true; quota: AiQuotaResponse }
  | { allowed: false; scope: "user" | "club"; quota: AiQuotaResponse };

export interface CheckRateLimitParams {
  scope: string;
  key: string;
  limit: number;
  windowSeconds: number;
  nowMs?: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export interface IssueEphemeralTokenParams {
  kind: EphemeralTokenKind;
  tokenId: string;
  payload: Record<string, unknown>;
  ttlSeconds: number;
  nowMs?: number;
}

export interface ConsumeEphemeralTokenParams {
  kind: EphemeralTokenKind;
  tokenId: string;
  nowMs?: number;
}

function buildQuotaResponse(
  params: AiQuotaParams,
  userUsed: number,
  clubUsed: number,
): AiQuotaResponse {
  return {
    utcDate: params.utcDate,
    userUsed,
    userLimit: params.userLimit,
    userRemaining: Math.max(0, params.userLimit - userUsed),
    clubUsed,
    clubLimit: params.clubLimit,
    clubRemaining: Math.max(0, params.clubLimit - clubUsed),
    allowPersonalByok: params.allowPersonalByok,
  };
}

export class ClubStateDO extends DurableObject<AppEnv> {
  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS ai_daily_quotas (
          utc_date TEXT NOT NULL,
          scope_key TEXT NOT NULL,
          count INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (utc_date, scope_key)
        )
      `);
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS rate_limits (
          bucket_key TEXT PRIMARY KEY,
          count INTEGER NOT NULL,
          expires_at_ms INTEGER NOT NULL
        )
      `);
      this.ctx.storage.sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_rate_limits_expires
          ON rate_limits (expires_at_ms)
      `);
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS ephemeral_tokens (
          token_key TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          expires_at_ms INTEGER NOT NULL
        )
      `);
      this.ctx.storage.sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_ephemeral_tokens_expires
          ON ephemeral_tokens (expires_at_ms)
      `);
    });
  }

  private async scheduleEarliestAlarm(targetMs: number): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null || targetMs < existing) {
      await this.ctx.storage.setAlarm(targetMs);
    }
  }

  private readQuotaCounts(utcDate: string, userId: string): {
    userUsed: number;
    clubUsed: number;
  } {
    const userScopeKey = `user:${userId}`;
    const rows = this.ctx.storage.sql
      .exec<{ scope_key: string; count: number }>(
        `SELECT scope_key, count FROM ai_daily_quotas
         WHERE utc_date = ? AND scope_key IN (?, 'club')`,
        utcDate,
        userScopeKey,
      )
      .toArray();

    let userUsed = 0;
    let clubUsed = 0;
    for (const row of rows) {
      if (row.scope_key === userScopeKey) {
        userUsed = Number(row.count) || 0;
      } else if (row.scope_key === "club") {
        clubUsed = Number(row.count) || 0;
      }
    }
    return { userUsed, clubUsed };
  }

  async getAiQuotaStatus(params: AiQuotaParams): Promise<AiQuotaResponse> {
    const { userUsed, clubUsed } = this.readQuotaCounts(
      params.utcDate,
      params.userId,
    );
    return buildQuotaResponse(params, userUsed, clubUsed);
  }

  async consumeAiQuota(params: AiQuotaParams): Promise<ConsumeAiQuotaResult> {
    const result = this.ctx.storage.transactionSync<ConsumeAiQuotaResult>(() => {
      const { userUsed, clubUsed } = this.readQuotaCounts(
        params.utcDate,
        params.userId,
      );

      if (userUsed >= params.userLimit) {
        return {
          allowed: false,
          scope: "user",
          quota: buildQuotaResponse(params, userUsed, clubUsed),
        };
      }
      if (clubUsed >= params.clubLimit) {
        return {
          allowed: false,
          scope: "club",
          quota: buildQuotaResponse(params, userUsed, clubUsed),
        };
      }

      const userScopeKey = `user:${params.userId}`;
      this.ctx.storage.sql.exec(
        `INSERT INTO ai_daily_quotas (utc_date, scope_key, count)
         VALUES (?, ?, 1)
         ON CONFLICT (utc_date, scope_key) DO UPDATE SET count = count + 1`,
        params.utcDate,
        userScopeKey,
      );
      this.ctx.storage.sql.exec(
        `INSERT INTO ai_daily_quotas (utc_date, scope_key, count)
         VALUES (?, 'club', 1)
         ON CONFLICT (utc_date, scope_key) DO UPDATE SET count = count + 1`,
        params.utcDate,
      );

      return {
        allowed: true,
        quota: buildQuotaResponse(params, userUsed + 1, clubUsed + 1),
      };
    });

    if (result.allowed) {
      await this.scheduleEarliestAlarm(Date.now() + ONE_DAY_MS);
    }

    return result;
  }

  async checkRateLimit(params: CheckRateLimitParams): Promise<RateLimitResult> {
    const nowMs = params.nowMs ?? Date.now();
    const windowSeconds = Math.max(1, Math.floor(params.windowSeconds));
    const nowSec = Math.floor(nowMs / 1000);
    const windowId = Math.floor(nowSec / windowSeconds);
    const bucketKey = `${params.scope}:${params.key}:${windowId}`;
    const expiresAtMs = (windowId + 1) * windowSeconds * 1000;
    const retryAfterSeconds = Math.max(
      1,
      (windowId + 1) * windowSeconds - nowSec,
    );

    const result = this.ctx.storage.transactionSync<RateLimitResult>(() => {
      this.ctx.storage.sql.exec(
        `DELETE FROM rate_limits WHERE expires_at_ms <= ?`,
        nowMs,
      );

      const existing = this.ctx.storage.sql
        .exec<{ count: number }>(
          `SELECT count FROM rate_limits WHERE bucket_key = ?`,
          bucketKey,
        )
        .toArray();

      const current = existing[0] ? Number(existing[0].count) || 0 : 0;
      if (current >= params.limit) {
        return {
          allowed: false,
          remaining: 0,
          retryAfterSeconds,
        };
      }

      const next = current + 1;
      this.ctx.storage.sql.exec(
        `INSERT INTO rate_limits (bucket_key, count, expires_at_ms)
         VALUES (?, 1, ?)
         ON CONFLICT (bucket_key) DO UPDATE SET
           count = count + 1,
           expires_at_ms = excluded.expires_at_ms`,
        bucketKey,
        expiresAtMs,
      );

      return {
        allowed: true,
        remaining: Math.max(0, params.limit - next),
        retryAfterSeconds,
      };
    });

    if (result.allowed) {
      await this.scheduleEarliestAlarm(expiresAtMs);
    }

    return result;
  }

  async issueEphemeralToken(
    params: IssueEphemeralTokenParams,
  ): Promise<{ tokenId: string; expiresAt: string }> {
    const nowMs = params.nowMs ?? Date.now();
    const ttlSeconds = Math.max(1, Math.floor(params.ttlSeconds));
    const expiresAtMs = nowMs + ttlSeconds * 1000;
    const tokenKey = `${params.kind}:${params.tokenId}`;
    const payloadJson = JSON.stringify(params.payload);

    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT INTO ephemeral_tokens (token_key, kind, payload_json, expires_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (token_key) DO UPDATE SET
           kind = excluded.kind,
           payload_json = excluded.payload_json,
           expires_at_ms = excluded.expires_at_ms`,
        tokenKey,
        params.kind,
        payloadJson,
        expiresAtMs,
      );
    });

    await this.scheduleEarliestAlarm(expiresAtMs);

    return {
      tokenId: params.tokenId,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  async consumeEphemeralToken<T = Record<string, unknown>>(
    params: ConsumeEphemeralTokenParams,
  ): Promise<T | null> {
    const nowMs = params.nowMs ?? Date.now();
    const tokenKey = `${params.kind}:${params.tokenId}`;

    return this.ctx.storage.transactionSync<T | null>(() => {
      const deleted = this.ctx.storage.sql
        .exec<{ payload_json: string; expires_at_ms: number }>(
          `DELETE FROM ephemeral_tokens
           WHERE token_key = ?
           RETURNING payload_json, expires_at_ms`,
          tokenKey,
        )
        .toArray();

      const row = deleted[0];
      if (!row) return null;
      if (Number(row.expires_at_ms) <= nowMs) {
        return null;
      }

      try {
        return JSON.parse(row.payload_json) as T;
      } catch {
        return null;
      }
    });
  }

  override async alarm(): Promise<void> {
    const nowMs = Date.now();
    const cutoffDate = new Date(nowMs - 2 * ONE_DAY_MS)
      .toISOString()
      .slice(0, 10);

    const nextAlarmMs = this.ctx.storage.transactionSync<number | null>(() => {
      this.ctx.storage.sql.exec(
        `DELETE FROM rate_limits WHERE expires_at_ms <= ?`,
        nowMs,
      );
      this.ctx.storage.sql.exec(
        `DELETE FROM ephemeral_tokens WHERE expires_at_ms <= ?`,
        nowMs,
      );
      this.ctx.storage.sql.exec(
        `DELETE FROM ai_daily_quotas WHERE utc_date < ?`,
        cutoffDate,
      );

      const minRate = this.ctx.storage.sql
        .exec<{ min_exp: number | null }>(
          `SELECT MIN(expires_at_ms) AS min_exp FROM rate_limits`,
        )
        .one().min_exp;

      const minToken = this.ctx.storage.sql
        .exec<{ min_exp: number | null }>(
          `SELECT MIN(expires_at_ms) AS min_exp FROM ephemeral_tokens`,
        )
        .one().min_exp;

      const hasAiRows =
        this.ctx.storage.sql
          .exec<{ found: number }>(`SELECT 1 AS found FROM ai_daily_quotas LIMIT 1`)
          .toArray().length > 0;

      const candidates: number[] = [];
      if (minRate !== null && minRate !== undefined) {
        candidates.push(Number(minRate));
      }
      if (minToken !== null && minToken !== undefined) {
        candidates.push(Number(minToken));
      }

      if (hasAiRows) {
        candidates.push(nowMs + ONE_DAY_MS);
      }

      if (candidates.length > 0) {
        return Math.min(...candidates);
      }

      return null;
    });

    if (nextAlarmMs !== null) {
      await this.ctx.storage.setAlarm(nextAlarmMs);
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }
}
