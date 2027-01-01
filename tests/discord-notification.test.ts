import { afterEach, describe, expect, it, vi } from "vitest";
import {
  discordNotificationExtension,
  NotificationDeliveryError,
} from "../extensions/notify-discord.js";
import { app } from "../src/index.js";
import { hashPassword } from "../src/auth/password.js";
import { createDb } from "../src/db/client.js";
import type { NotificationPayload } from "../src/extensions/types.js";
import { encryptField, importAesGcmKey } from "../src/gatekeeper/crypto.js";
import { scanTextForPii } from "../src/gatekeeper/dlp.js";
import { dispatchNotification } from "../src/notifications/dispatcher.js";
import type { AppEnv } from "../src/types/env.js";
import { createTestEnv, getMockDoController } from "./helpers/mock-cf.js";

const BASE_URL = "https://bukatsu.example.test";
const VALID_WEBHOOK_URL =
  "https://discord.com/api/webhooks/123456789012345678/superSecretWebhookToken_ABC123";
const WEBHOOK_SECRET_TOKEN = "superSecretWebhookToken_ABC123";

function makeCleanPayload(
  overrides: Partial<NotificationPayload> = {},
): NotificationPayload {
  return {
    event: "club.announcement",
    title: "文化祭準備のお知らせ",
    body: "今週末の部会でデモ展示の最終リハーサルを行います。",
    url: "https://bukatsu.example.test/workspaces/1",
    metadata: {
      workspace: "文化祭ゲーム開発",
      phase: "rehearsal",
    },
    ...overrides,
  };
}

async function apiFetch(
  env: AppEnv,
  path: string,
  options: {
    method?: string;
    cookie?: string;
    body?: unknown;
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
  user: {
    loginId: string;
    handle: string;
    role: "advisor" | "officer" | "member" | "alumni";
  },
) {
  const id = crypto.randomUUID();
  const password = `${user.loginId}-StrongPass2026!`;
  const passwordHash = await hashPassword(password);
  sqlite
    .prepare(
      `INSERT INTO users (id, login_id, password_hash, handle, role, status)
       VALUES (?, ?, ?, ?, ?, 'active')`,
    )
    .run(id, user.loginId, passwordHash, user.handle, user.role);

  const loginRes = await apiFetch(env, "/api/auth/login", {
    method: "POST",
    body: { loginId: user.loginId, password },
  });
  expect(loginRes.status).toBe(200);
  const setCookie = loginRes.headers.get("Set-Cookie") ?? "";
  const match = setCookie.match(/bukatsu_session=([^;]+)/);
  if (!match?.[1]) throw new Error("Missing session cookie");
  return { id, handle: user.handle, cookie: `bukatsu_session=${match[1]}` };
}

async function enableDiscordExtension(
  env: AppEnv,
  advisorCookie: string,
  webhookUrl = VALID_WEBHOOK_URL,
) {
  (env as unknown as Record<string, unknown>).DISCORD_WEBHOOK_URL = webhookUrl;
  const res = await apiFetch(
    env,
    "/api/extensions/notify-discord-webhook",
    {
      method: "PATCH",
      cookie: advisorCookie,
      body: { enabled: true },
    },
  );
  expect(res.status).toBe(200);
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Discord Extension & NotificationQueueDO (Issues #12 & #21)", () => {
  describe("1. Discord Webhook Adapter (extensions/notify-discord.ts, Issue #12)", () => {
    it.each([
      "https://discord.com/api/webhooks/111111111111111111/tok-A1_b2",
      "https://discordapp.com/api/webhooks/222222222222222222/tok-C3_d4",
      "https://ptb.discord.com/api/webhooks/333333333333333333/tok-E5_f6",
      "https://canary.discord.com/api/webhooks/444444444444444444/tok-G7_h8",
    ])(
      "delivers bounded non-mentioning Embed via POST with redirect:manual to %s",
      async (webhookUrl) => {
        const fetchMock = vi.fn(
          async () => new Response(null, { status: 204 }),
        );
        vi.stubGlobal("fetch", fetchMock);

        const oversizedMeta: Record<string, string> = {};
        for (let i = 0; i < 15; i++) {
          oversizedMeta[`field_${i}_${"k".repeat(270)}`] = "v".repeat(1100);
        }

        await discordNotificationExtension.send(
          makeCleanPayload({
            title: "T".repeat(300),
            body: "B".repeat(4200),
            metadata: oversizedMeta,
          }),
          { DISCORD_WEBHOOK_URL: webhookUrl },
        );

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [calledUrl, init] = fetchMock.mock.calls[0] as unknown as [
          string,
          RequestInit,
        ];
        expect(calledUrl).toBe(webhookUrl);
        expect(init.method).toBe("POST");
        expect(init.redirect).toBe("manual");
        expect(
          (init.headers as Record<string, string>)["Content-Type"],
        ).toBe("application/json");
        expect(init.signal).toBeDefined();

        const sentBody = JSON.parse(String(init.body)) as {
          allowed_mentions: { parse: string[] };
          embeds: Array<{
            title: string;
            description: string;
            fields: Array<{ name: string; value: string }>;
          }>;
        };
        expect(sentBody.allowed_mentions).toEqual({ parse: [] });
        expect(sentBody.embeds).toHaveLength(1);
        expect(sentBody.embeds[0]!.title.length).toBeLessThanOrEqual(256);
        expect(sentBody.embeds[0]!.description.length).toBeLessThanOrEqual(4096);
        expect(sentBody.embeds[0]!.fields.length).toBeLessThanOrEqual(10);
        for (const f of sentBody.embeds[0]!.fields) {
          expect(f.name.length).toBeLessThanOrEqual(256);
          expect(f.value.length).toBeLessThanOrEqual(1024);
        }
      },
    );

    it.each([
      {
        label: "missing secret",
        env: {},
        payload: makeCleanPayload(),
      },
      {
        label: "http:// non-HTTPS",
        env: {
          DISCORD_WEBHOOK_URL:
            "http://discord.com/api/webhooks/123456/secretToken",
        },
        payload: makeCleanPayload(),
      },
      {
        label: "arbitrary host",
        env: {
          DISCORD_WEBHOOK_URL:
            "https://evil.example.com/api/webhooks/123456/secretToken",
        },
        payload: makeCleanPayload(),
      },
      {
        label: "userinfo in URL",
        env: {
          DISCORD_WEBHOOK_URL:
            "https://user:pass@discord.com/api/webhooks/123456/secretToken",
        },
        payload: makeCleanPayload(),
      },
      {
        label: "custom port",
        env: {
          DISCORD_WEBHOOK_URL:
            "https://discord.com:8443/api/webhooks/123456/secretToken",
        },
        payload: makeCleanPayload(),
      },
      {
        label: "query string",
        env: {
          DISCORD_WEBHOOK_URL:
            "https://discord.com/api/webhooks/123456/secretToken?wait=true",
        },
        payload: makeCleanPayload(),
      },
      {
        label: "fragment hash",
        env: {
          DISCORD_WEBHOOK_URL:
            "https://discord.com/api/webhooks/123456/secretToken#frag",
        },
        payload: makeCleanPayload(),
      },
      {
        label: "invalid webhook path",
        env: {
          DISCORD_WEBHOOK_URL: "https://discord.com/api/v10/webhooks/123456",
        },
        payload: makeCleanPayload(),
      },
      {
        label: "javascript: payload.url",
        env: { DISCORD_WEBHOOK_URL: VALID_WEBHOOK_URL },
        payload: makeCleanPayload({ url: "javascript:alert(1)" }),
      },
    ])(
      "rejects $label with non-retryable NotificationDeliveryError without calling fetch",
      async ({ env, payload }) => {
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);

        let caught: unknown;
        try {
          await discordNotificationExtension.send(payload, env);
        } catch (err) {
          caught = err;
        }

        expect(caught).toBeInstanceOf(NotificationDeliveryError);
        expect((caught as NotificationDeliveryError).retryable).toBe(false);
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it("classifies 429 Retry-After header/JSON, 5xx, network errors vs non-retryable 4xx and 3xx redirects", async () => {
      // 429 with Retry-After header
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response("rate limited", {
              status: 429,
              headers: { "Retry-After": "7.5" },
            }),
        ),
      );
      await expect(
        discordNotificationExtension.send(makeCleanPayload(), {
          DISCORD_WEBHOOK_URL: VALID_WEBHOOK_URL,
        }),
      ).rejects.toMatchObject({
        retryable: true,
        httpStatus: 429,
        retryAfterMs: 7500,
      });

      // 429 with JSON retry_after when header absent
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(JSON.stringify({ retry_after: 2.2 }), {
              status: 429,
              headers: { "Content-Type": "application/json" },
            }),
        ),
      );
      await expect(
        discordNotificationExtension.send(makeCleanPayload(), {
          DISCORD_WEBHOOK_URL: VALID_WEBHOOK_URL,
        }),
      ).rejects.toMatchObject({
        retryable: true,
        httpStatus: 429,
        retryAfterMs: 2200,
      });

      // 502 / 503 -> retryable: true
      for (const status of [502, 503]) {
        vi.stubGlobal(
          "fetch",
          vi.fn(async () => new Response("upstream error", { status })),
        );
        await expect(
          discordNotificationExtension.send(makeCleanPayload(), {
            DISCORD_WEBHOOK_URL: VALID_WEBHOOK_URL,
          }),
        ).rejects.toMatchObject({ retryable: true, httpStatus: status });
      }

      // Network failure containing webhook URL -> retryable: true and webhook URL redacted
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          throw new Error(`connect failed for ${VALID_WEBHOOK_URL}`);
        }),
      );
      let netErr: unknown;
      try {
        await discordNotificationExtension.send(makeCleanPayload(), {
          DISCORD_WEBHOOK_URL: VALID_WEBHOOK_URL,
        });
      } catch (err) {
        netErr = err;
      }
      expect(netErr).toBeInstanceOf(NotificationDeliveryError);
      expect((netErr as NotificationDeliveryError).retryable).toBe(true);
      expect((netErr as Error).message).not.toContain(WEBHOOK_SECRET_TOKEN);

      // 400 / 404 / 302 -> retryable: false
      for (const status of [400, 404, 302]) {
        vi.stubGlobal(
          "fetch",
          vi.fn(async () => new Response("rejected", { status })),
        );
        await expect(
          discordNotificationExtension.send(makeCleanPayload(), {
            DISCORD_WEBHOOK_URL: VALID_WEBHOOK_URL,
          }),
        ).rejects.toMatchObject({ retryable: false, httpStatus: status });
      }
    });

    it.each([
      {
        field: "title",
        payload: makeCleanPayload({ title: "連絡先 090-1234-5678 通知" }),
        leakText: "090-1234-5678",
      },
      {
        field: "body",
        payload: makeCleanPayload({ body: "連絡先 taro@example.ed.jp 宛" }),
        leakText: "taro@example.ed.jp",
      },
      {
        field: "url",
        payload: makeCleanPayload({
          url: "https://bukatsu.example.test/?q=090-9876-5432",
        }),
        leakText: "090-9876-5432",
      },
      {
        field: "metadata",
        payload: makeCleanPayload({
          metadata: { zip: "123-4567" },
        }),
        leakText: "123-4567",
      },
    ])(
      "blocks PII in $field via pre-send scanTextForPii without calling fetch or leaking matched text/webhook secret",
      async ({ payload, leakText }) => {
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);

        let caught: unknown;
        try {
          await discordNotificationExtension.send(payload, {
            DISCORD_WEBHOOK_URL: VALID_WEBHOOK_URL,
          });
        } catch (err) {
          caught = err;
        }

        expect(caught).toBeInstanceOf(NotificationDeliveryError);
        expect((caught as NotificationDeliveryError).retryable).toBe(false);
        expect((caught as Error).message).not.toContain(leakText);
        expect((caught as Error).message).not.toContain(WEBHOOK_SECRET_TOKEN);
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );
  });

  describe("2. NotificationQueueDO Retry Engine & alarm() (Issue #21)", () => {
    it("delivers immediately on success with status='delivered' and attemptCount=1", async () => {
      const { env } = createTestEnv();
      (env as unknown as Record<string, unknown>).DISCORD_WEBHOOK_URL =
        VALID_WEBHOOK_URL;
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(null, { status: 204 })),
      );

      const stub = env.NOTIFICATION_QUEUE_DO.getByName("default");
      const controller = getMockDoController(env.NOTIFICATION_QUEUE_DO);

      const res = await stub.enqueue({
        idempotencyKey: "k-success-1",
        adapterId: "notify-discord-webhook",
        payload: makeCleanPayload(),
      });

      expect(res.deduplicated).toBe(false);
      expect(res.delivery.status).toBe("delivered");
      expect(res.delivery.attemptCount).toBe(1);
      expect(res.delivery.nextAttemptAt).toBeNull();
      expect(controller.getAlarm("default")).toBeNull();
    });

    it("retries 429 (Retry-After) and 5xx (exponential backoff) via alarm() until delivered", async () => {
      vi.useFakeTimers();
      const start = new Date("2027-01-01T00:00:00Z");
      vi.setSystemTime(start);

      const { env } = createTestEnv();
      (env as unknown as Record<string, unknown>).DISCORD_WEBHOOK_URL =
        VALID_WEBHOOK_URL;
      const controller = getMockDoController(env.NOTIFICATION_QUEUE_DO);

      let attempt = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          attempt++;
          if (attempt === 1) {
            return new Response("slow down", {
              status: 429,
              headers: { "Retry-After": "5" },
            });
          }
          if (attempt === 2) {
            return new Response("server error", { status: 503 });
          }
          return new Response(null, { status: 204 });
        }),
      );

      const stub = env.NOTIFICATION_QUEUE_DO.getByName("default");
      const enqueued = await stub.enqueue({
        idempotencyKey: "k-retry-ok",
        adapterId: "notify-discord-webhook",
        payload: makeCleanPayload(),
        maxAttempts: 5,
      });

      expect(enqueued.delivery.status).toBe("retrying");
      expect(enqueued.delivery.attemptCount).toBe(1);
      expect(enqueued.delivery.lastHttpStatus).toBe(429);
      // Respects Retry-After: 5s -> +5000ms
      expect(controller.getAlarm("default")).toBe(start.getTime() + 5_000);

      // Advance 5s -> attempt 2 hits 503 -> exponential backoff for attemptCount=2 is 30s * 2^(2-1) = 60s
      await controller.advanceTimeAndRunAlarms(5_000, "default");
      const afterSecond = await stub.getDelivery(enqueued.delivery.id);
      expect(afterSecond?.status).toBe("retrying");
      expect(afterSecond?.attemptCount).toBe(2);
      expect(afterSecond?.lastHttpStatus).toBe(503);
      expect(controller.getAlarm("default")).toBe(
        start.getTime() + 5_000 + 60_000,
      );

      // Advance 60s -> attempt 3 succeeds -> delivered, alarm cleared
      await controller.advanceTimeAndRunAlarms(60_000, "default");
      const afterThird = await stub.getDelivery(enqueued.delivery.id);
      expect(afterThird?.status).toBe("delivered");
      expect(afterThird?.attemptCount).toBe(3);
      expect(afterThird?.lastError).toBeNull();
      expect(controller.getAlarm("default")).toBeNull();
    });

    it("marks status='failed' after exceeding maxAttempts with redacted lastError and handles non-retryable 4xx immediately", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2027-01-01T01:00:00Z"));

      const { env } = createTestEnv();
      (env as unknown as Record<string, unknown>).DISCORD_WEBHOOK_URL =
        VALID_WEBHOOK_URL;
      const controller = getMockDoController(env.NOTIFICATION_QUEUE_DO);
      const stub = env.NOTIFICATION_QUEUE_DO.getByName("default");

      // Transient network errors leaking webhook URL up to maxAttempts=3
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          throw new Error(`network down at ${VALID_WEBHOOK_URL}`);
        }),
      );

      const enqueued = await stub.enqueue({
        idempotencyKey: "k-max-fail",
        adapterId: "notify-discord-webhook",
        payload: makeCleanPayload(),
        maxAttempts: 3,
      });
      expect(enqueued.delivery.status).toBe("retrying");
      expect(enqueued.delivery.attemptCount).toBe(1);

      // Run alarm for attempt 2 (+30s) and attempt 3 (+60s)
      await controller.advanceTimeAndRunAlarms(30_000, "default");
      await controller.advanceTimeAndRunAlarms(60_000, "default");

      const failed = await stub.getDelivery(enqueued.delivery.id);
      expect(failed?.status).toBe("failed");
      expect(failed?.attemptCount).toBe(3);
      expect(failed?.nextAttemptAt).toBeNull();
      expect(failed?.lastError).toContain("[REDACTED_DISCORD_WEBHOOK]");
      expect(failed?.lastError).not.toContain(WEBHOOK_SECRET_TOKEN);
      expect(controller.getAlarm("default")).toBeNull();

      // Non-retryable 404 immediately fails without scheduling alarm
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("Not Found", { status: 404 })),
      );
      const immediateFail = await stub.enqueue({
        idempotencyKey: "k-404-fail",
        adapterId: "notify-discord-webhook",
        payload: makeCleanPayload(),
        maxAttempts: 5,
      });
      expect(immediateFail.delivery.status).toBe("failed");
      expect(immediateFail.delivery.attemptCount).toBe(1);
      expect(immediateFail.delivery.lastHttpStatus).toBe(404);
      expect(controller.getAlarm("default")).toBeNull();
    });

    it("enforces idempotency_key deduplication across delivered and failed statuses", async () => {
      const { env } = createTestEnv();
      (env as unknown as Record<string, unknown>).DISCORD_WEBHOOK_URL =
        VALID_WEBHOOK_URL;
      const stub = env.NOTIFICATION_QUEUE_DO.getByName("default");

      const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
      vi.stubGlobal("fetch", fetchMock);

      const first = await stub.enqueue({
        idempotencyKey: "k-dedup-delivered",
        adapterId: "notify-discord-webhook",
        payload: makeCleanPayload(),
      });
      const dupDelivered = await stub.enqueue({
        idempotencyKey: "k-dedup-delivered",
        adapterId: "notify-discord-webhook",
        payload: makeCleanPayload(),
      });
      expect(first.deduplicated).toBe(false);
      expect(dupDelivered.deduplicated).toBe(true);
      expect(dupDelivered.delivery.id).toBe(first.delivery.id);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Deduplicates even when prior delivery permanently failed
      const failFetch = vi.fn(
        async () => new Response("Bad Request", { status: 400 }),
      );
      vi.stubGlobal("fetch", failFetch);
      const failedFirst = await stub.enqueue({
        idempotencyKey: "k-dedup-failed",
        adapterId: "notify-discord-webhook",
        payload: makeCleanPayload(),
      });
      const dupFailed = await stub.enqueue({
        idempotencyKey: "k-dedup-failed",
        adapterId: "notify-discord-webhook",
        payload: makeCleanPayload(),
      });
      expect(failedFirst.delivery.status).toBe("failed");
      expect(dupFailed.deduplicated).toBe(true);
      expect(dupFailed.delivery.id).toBe(failedFirst.delivery.id);
      expect(failFetch).toHaveBeenCalledTimes(1);
    });

    it("processes at most 10 due rows per alarm() and schedules follow-up alarm for remainder", async () => {
      vi.useFakeTimers();
      const t0 = new Date("2027-01-01T02:00:00Z");
      vi.setSystemTime(t0);

      const { env } = createTestEnv();
      (env as unknown as Record<string, unknown>).DISCORD_WEBHOOK_URL =
        VALID_WEBHOOK_URL;
      const controller = getMockDoController(env.NOTIFICATION_QUEUE_DO);
      const stub = env.NOTIFICATION_QUEUE_DO.getByName("default");

      // Enqueue 12 notifications that initially fail with 503
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("unavailable", { status: 503 })),
      );
      for (let i = 0; i < 12; i++) {
        const res = await stub.enqueue({
          idempotencyKey: `k-batch-${i}`,
          adapterId: "notify-discord-webhook",
          payload: makeCleanPayload({ title: `Batch #${i}` }),
        });
        expect(res.delivery.status).toBe("retrying");
      }

      // Now recover fetch and advance to +30s (all 12 rows are due)
      const recoverFetch = vi.fn(
        async () => new Response(null, { status: 204 }),
      );
      vi.stubGlobal("fetch", recoverFetch);
      vi.setSystemTime(t0.getTime() + 30_000);

      // Single alarm invocation must process at most 10 rows and schedule +1s follow-up
      const ran1 = await controller.runNextAlarm("default");
      expect(ran1).toBe(true);
      expect(recoverFetch).toHaveBeenCalledTimes(10);
      expect(controller.getAlarm("default")).toBe(t0.getTime() + 31_000);

      // Follow-up alarm processes remaining 2 rows and clears alarm
      vi.setSystemTime(t0.getTime() + 31_000);
      const ran2 = await controller.runNextAlarm("default");
      expect(ran2).toBe(true);
      expect(recoverFetch).toHaveBeenCalledTimes(12);
      expect(controller.getAlarm("default")).toBeNull();

      const delivered = await stub.listDeliveries({ status: "delivered" });
      expect(delivered).toHaveLength(12);
    });
  });

  describe("3. Core Dispatcher, Fail-Closed DLP, /api/extensions & Gatekeeper Hook (#12, #21)", () => {
    it("returns disabled when extension is off and blocks encrypted PII / missing PII_MASTER_KEY fail-closed before queuing", async () => {
      const { env, sqlite } = createTestEnv();
      const db = createDb(env.DB);
      const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
      vi.stubGlobal("fetch", fetchMock);

      // Disabled by default in bukatsu.config.ts
      const disabledRes = await dispatchNotification({
        db,
        env,
        idempotencyKey: "k-disabled",
        payload: makeCleanPayload(),
      });
      expect(disabledRes).toEqual({ dispatched: false, reason: "disabled" });
      expect(fetchMock).not.toHaveBeenCalled();

      // Enable extension in D1 and seed encrypted member real name
      const advisor = await seedAndLogin(env, sqlite, {
        loginId: "disp-advisor",
        handle: "顧問先生",
        role: "advisor",
      });
      await enableDiscordExtension(env, advisor.cookie);

      const memberId = crypto.randomUUID();
      sqlite
        .prepare(
          `INSERT INTO users (id, login_id, password_hash, handle, role, status)
           VALUES (?, ?, ?, ?, 'member', 'active')`,
        )
        .run(memberId, "disp-mem", "hash", "ハンドルX");

      const aesKey = await importAesGcmKey(env.PII_MASTER_KEY!);
      const ciphertext = await encryptField(
        "佐藤 健太",
        aesKey,
        `${memberId}:identity:real_name`,
      );
      sqlite
        .prepare(
          `INSERT INTO member_pii_fields (id, user_id, category_id, field_key, field_label, ciphertext, updated_by, updated_at)
           VALUES (?, ?, 'identity', 'real_name', '氏名', ?, ?, ?)`,
        )
        .run(
          crypto.randomUUID(),
          memberId,
          ciphertext,
          advisor.id,
          new Date().toISOString(),
        );

      // Dispatch containing registered real name -> blocked before queuing & logs ai.dlp_blocked
      const blocked = await dispatchNotification({
        db,
        env,
        idempotencyKey: "k-dlp-name",
        actorId: advisor.id,
        payload: makeCleanPayload({ body: "担当は 佐藤 健太 です" }),
      });
      expect(blocked.dispatched).toBe(false);
      if (!blocked.dispatched && blocked.reason === "dlp_blocked") {
        expect(blocked.dlp.blocked).toBe(true);
      } else {
        throw new Error("Expected dlp_blocked");
      }
      expect(fetchMock).not.toHaveBeenCalled();

      const auditRows = sqlite
        .prepare(
          `SELECT action, metadata_json FROM audit_logs WHERE action = 'ai.dlp_blocked'`,
        )
        .all() as Array<{ action: string; metadata_json: string }>;
      expect(auditRows).toHaveLength(1);
      expect(auditRows[0]!.metadata_json).not.toContain("佐藤 健太");

      // Missing PII_MASTER_KEY with encrypted names in D1 -> dlp_unavailable (fail-closed)
      const envNoKey = { ...env, PII_MASTER_KEY: undefined } as unknown as AppEnv;
      const unavailable = await dispatchNotification({
        db,
        env: envNoKey,
        idempotencyKey: "k-dlp-nokey",
        payload: makeCleanPayload(),
      });
      expect(unavailable).toEqual({
        dispatched: false,
        reason: "dlp_unavailable",
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("enforces RBAC on /api/extensions routes, hides secret values, handles retry 404/409/200, and fires Gatekeeper proposal hook", async () => {
      const { env, sqlite } = createTestEnv();
      const advisor = await seedAndLogin(env, sqlite, {
        loginId: "ext-advisor",
        handle: "顧問",
        role: "advisor",
      });
      const officer = await seedAndLogin(env, sqlite, {
        loginId: "ext-officer",
        handle: "部長",
        role: "officer",
      });
      const member = await seedAndLogin(env, sqlite, {
        loginId: "ext-member",
        handle: "部員",
        role: "member",
      });

      // GET /api/extensions reports missing secret names only (never values)
      const initialList = await apiFetch(env, "/api/extensions", {
        cookie: member.cookie,
      });
      expect(initialList.status).toBe(200);
      const listJson = (await initialList.json()) as {
        extensions: Array<{
          id: string;
          enabled: boolean;
          missingSecrets: string[];
        }>;
      };
      const discordExt = listJson.extensions.find(
        (e) => e.id === "notify-discord-webhook",
      );
      expect(discordExt?.enabled).toBe(false);
      expect(discordExt?.missingSecrets).toEqual(["DISCORD_WEBHOOK_URL"]);

      // PATCH /api/extensions/:id restricted to advisor (403 for member/officer)
      for (const nonAdvisorCookie of [member.cookie, officer.cookie]) {
        const denied = await apiFetch(
          env,
          "/api/extensions/notify-discord-webhook",
          {
            method: "PATCH",
            cookie: nonAdvisorCookie,
            body: { enabled: true },
          },
        );
        expect(denied.status).toBe(403);
      }

      // Advisor enables extension and sets secret
      await enableDiscordExtension(env, advisor.cookie, VALID_WEBHOOK_URL);

      const afterSetList = await apiFetch(env, "/api/extensions", {
        cookie: advisor.cookie,
      });
      const afterSetText = await afterSetList.text();
      expect(afterSetText).not.toContain(WEBHOOK_SECRET_TOKEN);
      const afterSetJson = JSON.parse(afterSetText) as {
        extensions: Array<{ id: string; enabled: boolean; missingSecrets: string[] }>;
      };
      expect(
        afterSetJson.extensions.find((e) => e.id === "notify-discord-webhook"),
      ).toMatchObject({ enabled: true, missingSecrets: [] });

      // Audit log recorded for extension.toggled
      const toggleAudit = sqlite
        .prepare(
          `SELECT action, target_id FROM audit_logs WHERE action = 'extension.toggled'`,
        )
        .all() as Array<{ action: string; target_id: string }>;
      expect(toggleAudit).toHaveLength(1);
      expect(toggleAudit[0]?.target_id).toBe("notify-discord-webhook");

      // Test notification fails initially (503 -> retrying), second test fails immediately (400 -> failed)
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("server down", { status: 503 })),
      );
      const testRetryingRes = await apiFetch(
        env,
        "/api/extensions/notifications/test",
        {
          method: "POST",
          cookie: advisor.cookie,
          body: { title: "疎通テスト1", body: "一時失敗テスト" },
        },
      );
      expect(testRetryingRes.status).toBe(200);
      const retryingId = (
        (await testRetryingRes.json()) as { delivery: { id: string; status: string } }
      ).delivery.id;

      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("bad payload", { status: 400 })),
      );
      const testFailedRes = await apiFetch(
        env,
        "/api/extensions/notifications/test",
        {
          method: "POST",
          cookie: advisor.cookie,
          body: { title: "疎通テスト2", body: "永続失敗テスト" },
        },
      );
      expect(testFailedRes.status).toBe(200);
      const failedJson = (await testFailedRes.json()) as {
        delivery: { id: string; status: string };
      };
      expect(failedJson.delivery.status).toBe("failed");

      // GET /api/extensions/notifications/deliveries: member -> 403, officer & advisor -> 200 (no secret leak)
      expect(
        (
          await apiFetch(env, "/api/extensions/notifications/deliveries", {
            cookie: member.cookie,
          })
        ).status,
      ).toBe(403);

      const officerDeliveriesRes = await apiFetch(
        env,
        "/api/extensions/notifications/deliveries",
        { cookie: officer.cookie },
      );
      expect(officerDeliveriesRes.status).toBe(200);
      const officerDeliveriesText = await officerDeliveriesRes.text();
      expect(officerDeliveriesText).not.toContain(WEBHOOK_SECRET_TOKEN);

      // Retry RBAC & state guards: officer -> 403, unknown -> 404, retrying -> 409
      expect(
        (
          await apiFetch(
            env,
            `/api/extensions/notifications/deliveries/${failedJson.delivery.id}/retry`,
            { method: "POST", cookie: officer.cookie },
          )
        ).status,
      ).toBe(403);

      expect(
        (
          await apiFetch(
            env,
            "/api/extensions/notifications/deliveries/non-existent-id/retry",
            { method: "POST", cookie: advisor.cookie },
          )
        ).status,
      ).toBe(404);

      expect(
        (
          await apiFetch(
            env,
            `/api/extensions/notifications/deliveries/${retryingId}/retry`,
            { method: "POST", cookie: advisor.cookie },
          )
        ).status,
      ).toBe(409);

      // Recover fetch -> retry failed delivery -> 200 delivered -> re-retrying delivered -> 409
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      const retryOk = await apiFetch(
        env,
        `/api/extensions/notifications/deliveries/${failedJson.delivery.id}/retry`,
        { method: "POST", cookie: advisor.cookie },
      );
      expect(retryOk.status).toBe(200);
      expect(
        ((await retryOk.json()) as { delivery: { status: string } }).delivery
          .status,
      ).toBe("delivered");

      expect(
        (
          await apiFetch(
            env,
            `/api/extensions/notifications/deliveries/${failedJson.delivery.id}/retry`,
            { method: "POST", cookie: advisor.cookie },
          )
        ).status,
      ).toBe(409);

      // Gatekeeper proposal hook in shared workspace enqueues gatekeeper.approval_requested
      const wsCreate = await apiFetch(env, "/api/workspaces", {
        method: "POST",
        cookie: officer.cookie,
        body: {
          title: "Discord通知テスト部室",
          scope: "shared",
          contextSensitivity: "internal_club",
        },
      });
      expect(wsCreate.status).toBe(201);
      const wsId = ((await wsCreate.json()) as { workspace: { id: string } })
        .workspace.id;

      const hookFetch = vi.fn(async () => new Response(null, { status: 204 }));
      vi.stubGlobal("fetch", hookFetch);

      const proposeRes = await apiFetch(
        env,
        `/api/workspaces/${wsId}/messages`,
        {
          method: "POST",
          cookie: officer.cookie,
          body: {
            content: "文化祭の成果物サマリーを下書きして",
            mode: "chat",
            proposeTool: "propose_output",
          },
        },
      );
      expect(proposeRes.status).toBe(200);
      expect(hookFetch).toHaveBeenCalledTimes(1);

      const deliveriesAfterHook = await env.NOTIFICATION_QUEUE_DO.getByName(
        "default",
      ).listDeliveries({ status: "delivered" });
      expect(
        deliveriesAfterHook.some(
          (d) =>
            d.event === "gatekeeper.approval_requested" &&
            d.payload.metadata?.workspaceTitle === "Discord通知テスト部室",
        ),
      ).toBe(true);
    });

    it("does not falsely flag UUIDs matching postal/phone patterns across hyphen boundaries while still blocking real postal codes and phones", async () => {
      const benignUuids = [
        "a1b2c123-4567-4890-89ab-cdef01234567",
        "11111111-2222-f090-1234-5678abcd1234",
      ];
      for (const uuid of benignUuids) {
        expect(scanTextForPii(uuid).blocked).toBe(false);
      }

      expect(scanTextForPii("〒150-0001").blocked).toBe(true);
      expect(scanTextForPii("150-0001").blocked).toBe(true);
      expect(scanTextForPii("090-1234-5678").blocked).toBe(true);

      const { env, sqlite } = createTestEnv();
      const db = createDb(env.DB);
      const advisor = await seedAndLogin(env, sqlite, {
        loginId: "uuid-reg-advisor",
        handle: "顧問U",
        role: "advisor",
      });
      await enableDiscordExtension(env, advisor.cookie);

      const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
      vi.stubGlobal("fetch", fetchMock);

      for (const [idx, approvalId] of benignUuids.entries()) {
        const res = await dispatchNotification({
          db,
          env,
          idempotencyKey: `uuid-reg-${idx}`,
          payload: makeCleanPayload({
            event: "gatekeeper.approval_requested",
            metadata: { approvalId, workspaceTitle: "部活共有室" },
          }),
        });
        expect(res.dispatched).toBe(true);
        if (res.dispatched) {
          expect(res.delivery.status).toBe("delivered");
        }
      }
      expect(fetchMock).toHaveBeenCalledTimes(benignUuids.length);
    });
  });
});
