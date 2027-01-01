import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/index.js";
import { hashPassword } from "../src/auth/password.js";
import {
  checkRateLimit,
  consumeEphemeralToken,
  issueEphemeralToken,
} from "../src/auth/session.js";
import {
  consumeAiQuota,
  getAiQuotaStatus,
  getUtcDateString,
} from "../src/ai/quota.js";
import bukatsuConfig from "../bukatsu.config.js";
import type { AppEnv } from "../src/types/env.js";
import { createTestEnv, getMockDoController } from "./helpers/mock-cf.js";

const BASE_URL = "https://bukatsu.example.test";

async function apiFetch(
  env: AppEnv,
  path: string,
  options: {
    method?: string;
    cookie?: string;
    body?: unknown;
    ip?: string;
  } = {},
) {
  const method = options.method ?? "GET";
  const headers = new Headers();
  if (options.body !== undefined) {
    headers.set("Content-Type", "application/json");
  }
  if (options.cookie) {
    headers.set("Cookie", options.cookie);
  }
  if (method !== "GET" && method !== "HEAD") {
    headers.set("X-Requested-With", "BukatsuOS");
  }
  if (options.ip) {
    headers.set("CF-Connecting-IP", options.ip);
  }
  return app.fetch(
    new Request(`${BASE_URL}${path}`, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    }),
    env,
  );
}

async function seedAndLogin(
  env: AppEnv,
  sqlite: ReturnType<typeof createTestEnv>["sqlite"],
  loginId = "do-member-1",
) {
  const id = crypto.randomUUID();
  const password = `${loginId}-StrongPass2026!`;
  const passwordHash = await hashPassword(password);
  sqlite
    .prepare(
      `INSERT INTO users (id, login_id, password_hash, handle, role, status)
       VALUES (?, ?, ?, ?, 'member', 'active')`,
    )
    .run(id, loginId, passwordHash, "テスト部員");

  const loginRes = await apiFetch(env, "/api/auth/login", {
    method: "POST",
    body: { loginId, password },
    ip: "198.51.100.10",
  });
  expect(loginRes.status).toBe(200);
  const setCookie = loginRes.headers.get("Set-Cookie") ?? "";
  const match = setCookie.match(/bukatsu_session=([^;]+)/);
  if (!match?.[1]) throw new Error("Missing session cookie");
  return { id, password, cookie: `bukatsu_session=${match[1]}` };
}

function spyOnKv(kv: KVNamespace) {
  return {
    getSpy: vi.spyOn(kv, "get"),
    putSpy: vi.spyOn(kv, "put"),
    deleteSpy: vi.spyOn(kv, "delete"),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ClubStateDO (Issues #18 & #20)", () => {
  describe("1. AI Quota Concurrency, Atomicity & Zero KV Usage (#18)", () => {
    it("enforces dailyRequestsPerUser under concurrent Promise.all without over-incrementing or touching KV", async () => {
      const { env, kvStore } = createTestEnv();
      const { getSpy, putSpy, deleteSpy } = spyOnKv(env.KV);

      const userLimit = bukatsuConfig.ai.quotas.dailyRequestsPerUser;
      const attempts = userLimit + 10;
      const now = new Date("2027-01-01T06:00:00Z");

      const results = await Promise.all(
        Array.from({ length: attempts }, () =>
          consumeAiQuota(env.CLUB_STATE_DO, "user-concurrent-1", now),
        ),
      );

      const allowed = results.filter((r) => r.allowed);
      const rejected = results.filter((r) => !r.allowed);

      expect(allowed).toHaveLength(userLimit);
      expect(rejected).toHaveLength(10);
      for (const r of rejected) {
        expect(r.allowed).toBe(false);
        if (!r.allowed) {
          expect(r.scope).toBe("user");
          expect(r.quota.userUsed).toBe(userLimit);
          expect(r.quota.userRemaining).toBe(0);
        }
      }

      // Rejected calls must not increment user or club counters
      const status = await getAiQuotaStatus(
        env.CLUB_STATE_DO,
        "user-concurrent-1",
        now,
      );
      expect(status.utcDate).toBe("2027-01-01");
      expect(status.userUsed).toBe(userLimit);
      expect(status.userRemaining).toBe(0);
      expect(status.clubUsed).toBe(userLimit);

      expect(kvStore.size).toBe(0);
      expect(getSpy).not.toHaveBeenCalled();
      expect(putSpy).not.toHaveBeenCalled();
      expect(deleteSpy).not.toHaveBeenCalled();
    });

    it("enforces dailyRequestsClubTotal across concurrent users without exceeding club limit", async () => {
      const { env, kvStore } = createTestEnv();
      const { getSpy, putSpy, deleteSpy } = spyOnKv(env.KV);

      const userLimit = bukatsuConfig.ai.quotas.dailyRequestsPerUser;
      const clubLimit = bukatsuConfig.ai.quotas.dailyRequestsClubTotal;
      const userCount = Math.ceil(clubLimit / userLimit) + 1;
      const now = new Date("2027-01-01T08:00:00Z");

      const calls: Array<ReturnType<typeof consumeAiQuota>> = [];
      for (let u = 0; u < userCount; u++) {
        for (let i = 0; i < userLimit; i++) {
          calls.push(
            consumeAiQuota(env.CLUB_STATE_DO, `club-user-${u}`, now),
          );
        }
      }

      const results = await Promise.all(calls);
      const allowed = results.filter((r) => r.allowed);
      const rejected = results.filter((r) => !r.allowed);

      expect(allowed).toHaveLength(clubLimit);
      expect(rejected).toHaveLength(userCount * userLimit - clubLimit);
      for (const r of rejected) {
        if (!r.allowed) {
          expect(r.scope).toBe("club");
          expect(r.quota.clubUsed).toBe(clubLimit);
          expect(r.quota.clubRemaining).toBe(0);
        }
      }

      // Another fresh user must also be rejected without incrementing clubUsed
      const extraAttempt = await consumeAiQuota(
        env.CLUB_STATE_DO,
        "club-user-fresh",
        now,
      );
      expect(extraAttempt.allowed).toBe(false);
      if (!extraAttempt.allowed) {
        expect(extraAttempt.scope).toBe("club");
        expect(extraAttempt.quota.clubUsed).toBe(clubLimit);
      }

      const freshStatus = await getAiQuotaStatus(
        env.CLUB_STATE_DO,
        "club-user-fresh",
        now,
      );
      expect(freshStatus.clubUsed).toBe(clubLimit);
      expect(freshStatus.clubRemaining).toBe(0);
      expect(freshStatus.userUsed).toBe(0);

      expect(kvStore.size).toBe(0);
      expect(getSpy).not.toHaveBeenCalled();
      expect(putSpy).not.toHaveBeenCalled();
      expect(deleteSpy).not.toHaveBeenCalled();
    });

    it("reads GET /api/ai/quota without writing quota keys to KV and returns 503 BINDINGS_UNAVAILABLE when CLUB_STATE_DO is missing", async () => {
      const { env, sqlite, kvStore } = createTestEnv();
      const user = await seedAndLogin(env, sqlite, "quota-http-user");
      await consumeAiQuota(env.CLUB_STATE_DO, user.id);

      const { getSpy, putSpy, deleteSpy } = spyOnKv(env.KV);
      const res = await apiFetch(env, "/api/ai/quota", { cookie: user.cookie });
      expect(res.status).toBe(200);

      const body = (await res.json()) as {
        utcDate: string;
        userUsed: number;
        clubUsed: number;
      };
      expect(body.utcDate).toBe(getUtcDateString());
      expect(body.userUsed).toBe(1);
      expect(body.clubUsed).toBe(1);

      // Only the session lookup hits KV.get; zero KV writes/deletes and zero ai_quota keys
      expect(putSpy).not.toHaveBeenCalled();
      expect(deleteSpy).not.toHaveBeenCalled();
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(getSpy.mock.calls[0]?.[0]).toMatch(/^session:/);
      for (const key of kvStore.keys()) {
        expect(key).toMatch(/^session:/);
      }

      // Omitting CLUB_STATE_DO must return 503 BINDINGS_UNAVAILABLE
      const envWithoutDo = { ...env } as unknown as Record<string, unknown>;
      delete envWithoutDo.CLUB_STATE_DO;

      const missingQuotaDo = await apiFetch(
        envWithoutDo as unknown as AppEnv,
        "/api/ai/quota",
        { cookie: user.cookie },
      );
      expect(missingQuotaDo.status).toBe(503);
      expect(((await missingQuotaDo.json()) as { code: string }).code).toBe(
        "BINDINGS_UNAVAILABLE",
      );

      const missingLoginDo = await apiFetch(
        envWithoutDo as unknown as AppEnv,
        "/api/auth/login",
        {
          method: "POST",
          body: { loginId: "quota-http-user", password: user.password },
        },
      );
      expect(missingLoginDo.status).toBe(503);
      expect(((await missingLoginDo.json()) as { code: string }).code).toBe(
        "BINDINGS_UNAVAILABLE",
      );
    });
  });

  describe("2. Fixed-Window Rate Limiting (#20)", () => {
    it("enforces limit within window, returns retryAfterSeconds when exceeded, resets next window, and performs 0 KV ops", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2027-01-01T00:00:15Z"));

      const { env, kvStore } = createTestEnv();
      const { getSpy, putSpy, deleteSpy } = spyOnKv(env.KV);

      const r1 = await checkRateLimit(env.CLUB_STATE_DO, "test", "ip-1", 3, 60);
      const r2 = await checkRateLimit(env.CLUB_STATE_DO, "test", "ip-1", 3, 60);
      const r3 = await checkRateLimit(env.CLUB_STATE_DO, "test", "ip-1", 3, 60);

      expect(r1).toEqual({ allowed: true, remaining: 2, retryAfterSeconds: 45 });
      expect(r2).toEqual({ allowed: true, remaining: 1, retryAfterSeconds: 45 });
      expect(r3).toEqual({ allowed: true, remaining: 0, retryAfterSeconds: 45 });

      const blocked = await checkRateLimit(
        env.CLUB_STATE_DO,
        "test",
        "ip-1",
        3,
        60,
      );
      expect(blocked.allowed).toBe(false);
      expect(blocked.remaining).toBe(0);
      expect(blocked.retryAfterSeconds).toBe(45);

      // Advance into next 60s window
      vi.advanceTimersByTime(45_000);
      const nextWindow = await checkRateLimit(
        env.CLUB_STATE_DO,
        "test",
        "ip-1",
        3,
        60,
      );
      expect(nextWindow).toEqual({
        allowed: true,
        remaining: 2,
        retryAfterSeconds: 60,
      });

      expect(kvStore.size).toBe(0);
      expect(getSpy).not.toHaveBeenCalled();
      expect(putSpy).not.toHaveBeenCalled();
      expect(deleteSpy).not.toHaveBeenCalled();
    });

    it("rate-limits /api/auth/login via DO with 429 + Retry-After and 0 KV writes/reads on failed attempts", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2027-01-01T01:00:00Z"));

      const { env, kvStore } = createTestEnv();
      const { getSpy, putSpy, deleteSpy } = spyOnKv(env.KV);

      for (let i = 0; i < 15; i++) {
        const res = await apiFetch(env, "/api/auth/login", {
          method: "POST",
          ip: "203.0.113.77",
          body: { loginId: "nobody", password: "wrong-password" },
        });
        expect(res.status).toBe(401);
      }

      const limited = await apiFetch(env, "/api/auth/login", {
        method: "POST",
        ip: "203.0.113.77",
        body: { loginId: "nobody", password: "wrong-password" },
      });
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(((await limited.json()) as { code: string }).code).toBe(
        "RATE_LIMITED",
      );

      expect(kvStore.size).toBe(0);
      expect(getSpy).not.toHaveBeenCalled();
      expect(putSpy).not.toHaveBeenCalled();
      expect(deleteSpy).not.toHaveBeenCalled();
    });
  });

  describe("3. Ephemeral One-Time Tokens (webauthn_challenge & oauth_state) (#20)", () => {
    it.each(["webauthn_challenge", "oauth_state"] as const)(
      "issues and strictly single-use consumes %s without touching KV",
      async (kind) => {
        const { env, kvStore } = createTestEnv();
        const { getSpy, putSpy, deleteSpy } = spyOnKv(env.KV);

        const issued = await issueEphemeralToken(
          env.CLUB_STATE_DO,
          kind,
          { userId: "u-99", challenge: "nonce-xyz" },
          120,
        );
        expect(issued.tokenId.length).toBeGreaterThanOrEqual(16);

        // Wrong kind cannot consume another kind's token
        const wrongKind =
          kind === "webauthn_challenge" ? "oauth_state" : "webauthn_challenge";
        expect(
          await consumeEphemeralToken(env.CLUB_STATE_DO, wrongKind, issued.tokenId),
        ).toBeNull();

        // First consume succeeds with original payload
        const consumed = await consumeEphemeralToken<{
          userId: string;
          challenge: string;
        }>(env.CLUB_STATE_DO, kind, issued.tokenId);
        expect(consumed).toEqual({ userId: "u-99", challenge: "nonce-xyz" });

        // Re-consuming the same tokenId must return null (strict single-use)
        expect(
          await consumeEphemeralToken(env.CLUB_STATE_DO, kind, issued.tokenId),
        ).toBeNull();

        expect(kvStore.size).toBe(0);
        expect(getSpy).not.toHaveBeenCalled();
        expect(putSpy).not.toHaveBeenCalled();
        expect(deleteSpy).not.toHaveBeenCalled();
      },
    );

    it("rejects expired ephemeral tokens when time advances past TTL", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2027-01-01T02:00:00Z"));

      const { env, kvStore } = createTestEnv();
      const { getSpy, putSpy, deleteSpy } = spyOnKv(env.KV);

      const { tokenId } = await issueEphemeralToken(
        env.CLUB_STATE_DO,
        "oauth_state",
        { redirectTo: "/dashboard" },
        60,
      );

      vi.advanceTimersByTime(60_000);

      const consumed = await consumeEphemeralToken(
        env.CLUB_STATE_DO,
        "oauth_state",
        tokenId,
      );
      expect(consumed).toBeNull();

      expect(kvStore.size).toBe(0);
      expect(getSpy).not.toHaveBeenCalled();
      expect(putSpy).not.toHaveBeenCalled();
      expect(deleteSpy).not.toHaveBeenCalled();
    });
  });

  describe("4. DO alarm() Cleanup & Rescheduling (#18, #20)", () => {
    it("cleans up expired rate_limits and ephemeral_tokens via alarm() and clears alarm when empty", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2027-01-01T00:00:10Z"));

      const { env } = createTestEnv();
      const controller = getMockDoController(env.CLUB_STATE_DO);

      // Rate limit DO: 60s window expires at 00:01:00Z
      await checkRateLimit(env.CLUB_STATE_DO, "alarm_test", "k1", 2, 60);
      const rlName = "ratelimit:alarm_test:k1";
      expect(controller.getAlarm(rlName)).toBe(
        Date.parse("2027-01-01T00:01:00Z"),
      );

      // Ephemeral tokens DO: token A expires at +30s, token B at +120s
      const tokA = await issueEphemeralToken(
        env.CLUB_STATE_DO,
        "webauthn_challenge",
        { seq: "A" },
        30,
      );
      const tokB = await issueEphemeralToken(
        env.CLUB_STATE_DO,
        "oauth_state",
        { seq: "B" },
        120,
      );
      expect(controller.getAlarm("ephemeral-tokens")).toBe(
        Date.parse("2027-01-01T00:00:40Z"),
      );

      // Advance 35s: token A expires and alarm reschedules to token B's expiry (+120s from start)
      const ran1 = await controller.advanceTimeAndRunAlarms(
        35_000,
        "ephemeral-tokens",
      );
      expect(ran1).toBe(1);
      expect(
        await consumeEphemeralToken(
          env.CLUB_STATE_DO,
          "webauthn_challenge",
          tokA.tokenId,
        ),
      ).toBeNull();
      expect(controller.getAlarm("ephemeral-tokens")).toBe(
        Date.parse("2027-01-01T00:02:10Z"),
      );

      // Advance another 90s: token B expires, ephemeral-tokens table is empty -> alarm becomes null
      const ran2 = await controller.advanceTimeAndRunAlarms(
        90_000,
        "ephemeral-tokens",
      );
      expect(ran2).toBe(1);
      expect(
        await consumeEphemeralToken(env.CLUB_STATE_DO, "oauth_state", tokB.tokenId),
      ).toBeNull();
      expect(controller.getAlarm("ephemeral-tokens")).toBeNull();

      // Advance rate-limit DO alarms (already past 00:01:00Z) -> cleans up rate_limits & clears alarm
      const ranRl = await controller.advanceTimeAndRunAlarms(0, rlName);
      expect(ranRl).toBe(1);
      expect(controller.getAlarm(rlName)).toBeNull();

      // Rate limit counter is reset cleanly
      const freshRl = await checkRateLimit(
        env.CLUB_STATE_DO,
        "alarm_test",
        "k1",
        2,
        60,
      );
      expect(freshRl.remaining).toBe(1);
    });

    it("retains ai_daily_quotas for 2 UTC days with +24h alarm rescheduling, deletes older rows, and sets alarm to null when empty", async () => {
      vi.useFakeTimers();
      const day0 = new Date("2027-01-01T12:00:00Z");
      vi.setSystemTime(day0);

      const { env } = createTestEnv();
      const controller = getMockDoController(env.CLUB_STATE_DO);

      const consumed = await consumeAiQuota(env.CLUB_STATE_DO, "u-alarm", day0);
      expect(consumed.allowed).toBe(true);
      expect(controller.getAlarm("ai-quota")).toBe(
        day0.getTime() + 86_400_000,
      );

      // +24h (2027-01-02): cutoff is 2026-12-31 -> 2027-01-01 retained, reschedules +24h
      await controller.advanceTimeAndRunAlarms(86_400_000, "ai-quota");
      expect(
        (await getAiQuotaStatus(env.CLUB_STATE_DO, "u-alarm", day0)).userUsed,
      ).toBe(1);
      expect(controller.getAlarm("ai-quota")).toBe(
        day0.getTime() + 2 * 86_400_000,
      );

      // +48h (2027-01-03): cutoff is 2027-01-01 -> 2027-01-01 (< '2027-01-01' false) retained, reschedules +24h
      await controller.advanceTimeAndRunAlarms(86_400_000, "ai-quota");
      expect(
        (await getAiQuotaStatus(env.CLUB_STATE_DO, "u-alarm", day0)).userUsed,
      ).toBe(1);
      expect(controller.getAlarm("ai-quota")).toBe(
        day0.getTime() + 3 * 86_400_000,
      );

      // +72h (2027-01-04): cutoff is 2027-01-02 -> 2027-01-01 deleted, table empty -> alarm becomes null
      await controller.advanceTimeAndRunAlarms(86_400_000, "ai-quota");
      const afterCleanup = await getAiQuotaStatus(
        env.CLUB_STATE_DO,
        "u-alarm",
        day0,
      );
      expect(afterCleanup.userUsed).toBe(0);
      expect(afterCleanup.clubUsed).toBe(0);
      expect(controller.getAlarm("ai-quota")).toBeNull();
    });
  });
});
