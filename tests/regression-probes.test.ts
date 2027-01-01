import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildDiscordWebhookPayload,
  discordNotificationExtension,
  NotificationDeliveryError,
  validateDiscordWebhookUrl,
} from "../extensions/notify-discord.js";
import bukatsuConfig from "../bukatsu.config.js";
import {
  consumeAiQuota,
  getAiQuotaStatus,
  getUtcDateString,
} from "../src/ai/quota.js";
import { hashPassword } from "../src/auth/password.js";
import {
  checkRateLimit,
  consumeEphemeralToken,
  issueEphemeralToken,
} from "../src/auth/session.js";
import { createDb } from "../src/db/client.js";
import { NotificationQueueDO } from "../src/do/notification-queue.js";
import type { NotificationPayload } from "../src/extensions/types.js";
import { encryptField, importAesGcmKey } from "../src/gatekeeper/crypto.js";
import { scanTextForPii } from "../src/gatekeeper/dlp.js";
import { app } from "../src/index.js";
import { dispatchNotification } from "../src/notifications/dispatcher.js";
import type { AppEnv } from "../src/types/env.js";
import {
  createMockDurableObjectNamespace,
  createTestEnv,
  getMockDoController,
} from "./helpers/mock-cf.js";

const BASE_URL = "https://bukatsu.example.test";
const VALID_WEBHOOK =
  "https://discord.com/api/webhooks/123456789012345678/validToken_123";

function isWellFormedUtf16(value: string): boolean {
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]/.test(
    value,
  );
}

async function apiFetch(
  env: AppEnv,
  path: string,
  options: {
    method?: string;
    cookie?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
) {
  const method = options.method ?? "GET";
  const headers = new Headers(options.headers);
  if (options.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  if (options.cookie) {
    headers.set("Cookie", options.cookie);
  }
  if (
    method !== "GET" &&
    method !== "HEAD" &&
    !headers.has("X-Requested-With")
  ) {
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
    role?: "advisor" | "officer" | "member" | "alumni";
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
    .run(id, user.loginId, passwordHash, user.handle, user.role ?? "member");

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

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Empirical Challenger Regression Probes", () => {
  describe("1. ClubStateDO Concurrency & Boundary Probes (#18, #20)", () => {
    it("enforces user and club AI quota limits under >50 simultaneous requests", async () => {
      const { env } = createTestEnv();
      const userLimit = bukatsuConfig.ai.quotas.dailyRequestsPerUser;
      const clubLimit = bukatsuConfig.ai.quotas.dailyRequestsClubTotal;
      const now = new Date("2027-01-01T10:00:00Z");

      const userBurst = await Promise.all(
        Array.from({ length: 60 }, () =>
          consumeAiQuota(env.CLUB_STATE_DO, "burst-user", now),
        ),
      );
      expect(userBurst.filter((r) => r.allowed)).toHaveLength(userLimit);
      expect(userBurst.filter((r) => !r.allowed)).toHaveLength(60 - userLimit);

      const clubBurst = await Promise.all(
        Array.from({ length: 420 }, (_, idx) =>
          consumeAiQuota(env.CLUB_STATE_DO, `multi-u-${idx % 15}`, now),
        ),
      );
      const totalAllowedClub =
        userLimit + clubBurst.filter((r) => r.allowed).length;
      expect(totalAllowedClub).toBe(clubLimit);
    });

    it("enforces rate limit under >50 simultaneous requests", async () => {
      const { env } = createTestEnv();
      const results = await Promise.all(
        Array.from({ length: 60 }, () =>
          checkRateLimit(env.CLUB_STATE_DO, "probe_rl", "ip-burst", 15, 300),
        ),
      );
      expect(results.filter((r) => r.allowed)).toHaveLength(15);
      expect(results.filter((r) => !r.allowed)).toHaveLength(45);
    });

    it("enforces strictly 1 winner out of 20 concurrent consumeEphemeralToken attempts", async () => {
      const { env } = createTestEnv();
      const issued = await issueEphemeralToken(
        env.CLUB_STATE_DO,
        "webauthn_challenge",
        { nonce: "abc" },
        120,
      );

      const results = await Promise.all(
        Array.from({ length: 20 }, () =>
          consumeEphemeralToken(
            env.CLUB_STATE_DO,
            "webauthn_challenge",
            issued.tokenId,
          ),
        ),
      );
      const successes = results.filter((r) => r !== null);
      const nulls = results.filter((r) => r === null);
      expect(successes).toHaveLength(1);
      expect(successes[0]).toEqual({ nonce: "abc" });
      expect(nulls).toHaveLength(19);
    });

    it("rolls over AI quota cleanly across UTC midnight (23:59:59Z -> 00:00:01Z)", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2027-01-01T23:59:59Z"));

      const { env } = createTestEnv();
      const userLimit = bukatsuConfig.ai.quotas.dailyRequestsPerUser;

      for (let i = 0; i < userLimit; i++) {
        const res = await consumeAiQuota(env.CLUB_STATE_DO, "midnight-u");
        expect(res.allowed).toBe(true);
      }
      expect((await consumeAiQuota(env.CLUB_STATE_DO, "midnight-u")).allowed).toBe(
        false,
      );
      expect(getUtcDateString()).toBe("2027-01-01");

      vi.advanceTimersByTime(2000);
      expect(getUtcDateString()).toBe("2027-01-02");

      const statusNextDay = await getAiQuotaStatus(
        env.CLUB_STATE_DO,
        "midnight-u",
      );
      expect(statusNextDay.utcDate).toBe("2027-01-02");
      expect(statusNextDay.userUsed).toBe(0);
      expect(statusNextDay.clubUsed).toBe(0);

      const nextDayConsume = await consumeAiQuota(
        env.CLUB_STATE_DO,
        "midnight-u",
      );
      expect(nextDayConsume.allowed).toBe(true);
      expect(nextDayConsume.quota.userUsed).toBe(1);
    });

    it("rejects zero/negative limits without incrementing", async () => {
      const { env } = createTestEnv();
      const stub = env.CLUB_STATE_DO.getByName("edge-probe");

      expect(
        (
          await stub.checkRateLimit({
            scope: "edge",
            key: "k0",
            limit: 0,
            windowSeconds: 60,
          })
        ).allowed,
      ).toBe(false);

      expect(
        (
          await stub.checkRateLimit({
            scope: "edge",
            key: "kneg",
            limit: -5,
            windowSeconds: -10,
          })
        ).allowed,
      ).toBe(false);

      expect(
        (
          await stub.consumeAiQuota({
            userId: "u0",
            utcDate: "2027-01-01",
            userLimit: 0,
            clubLimit: 100,
            allowPersonalByok: true,
          })
        ).allowed,
      ).toBe(false);

      expect(
        (
          await stub.consumeAiQuota({
            userId: "uneg",
            utcDate: "2027-01-01",
            userLimit: 10,
            clubLimit: -1,
            allowPersonalByok: true,
          })
        ).allowed,
      ).toBe(false);
    });
  });

  describe("2. WorkspaceRoomDO Edge Cases (#19)", () => {
    it("continues broadcast to healthy sockets when one socket throws mid-broadcast", async () => {
      const { env, sqlite } = createTestEnv();
      const owner = await seedAndLogin(env, sqlite, {
        loginId: "wr-owner",
        handle: "部長",
      });
      const member = await seedAndLogin(env, sqlite, {
        loginId: "wr-member",
        handle: "部員",
      });

      const createRes = await apiFetch(env, "/api/workspaces", {
        method: "POST",
        cookie: owner.cookie,
        body: {
          title: "障害耐性テスト",
          scope: "shared",
          memberUserIds: [member.id],
        },
      });
      const wsId = ((await createRes.json()) as { workspace: { id: string } })
        .workspace.id;

      const connect = async (cookie: string) => {
        const res = await apiFetch(env, `/api/workspaces/${wsId}/ws`, {
          cookie,
          headers: { Origin: BASE_URL, Upgrade: "websocket" },
        });
        const ws = (res as unknown as { webSocket: WebSocket }).webSocket;
        const received: unknown[] = [];
        ws.addEventListener("message", (ev) =>
          received.push(JSON.parse(String((ev as MessageEvent).data))),
        );
        return { ws, received };
      };

      const c1 = await connect(owner.cookie);
      const c2 = await connect(owner.cookie);
      const c3 = await connect(member.cookie);

      const controller = getMockDoController(env.WORKSPACE_ROOM_DO);
      const serverSockets = controller.getAcceptedWebSockets(wsId, owner.id);
      expect(serverSockets).toHaveLength(2);
      vi.spyOn(serverSockets[1]!, "send").mockImplementation(() => {
        throw new Error("ECONNRESET broken pipe");
      });

      const stub = env.WORKSPACE_ROOM_DO.getByName(wsId);
      const bcRes = await stub.broadcastEvent({
        type: "members.updated",
        workspaceId: wsId,
      });

      expect(bcRes.delivered).toBe(2);
      expect(c1.received).toHaveLength(1);
      expect(c2.received).toHaveLength(0);
      expect(c3.received).toHaveLength(1);
    });

    it("preserves non-ASCII handles and closes all tabs of a removed user while keeping others open", async () => {
      const { env, sqlite } = createTestEnv();
      const nonAsciiHandle = "部員🚀🎉(100%)";
      const userA = await seedAndLogin(env, sqlite, {
        loginId: "multi-a",
        handle: nonAsciiHandle,
      });
      const userB = await seedAndLogin(env, sqlite, {
        loginId: "multi-b",
        handle: "別の部員✨",
      });

      const createRes = await apiFetch(env, "/api/workspaces", {
        method: "POST",
        cookie: userB.cookie,
        body: {
          title: "マルチタブ部屋",
          scope: "shared",
          memberUserIds: [userA.id],
        },
      });
      const wsId = ((await createRes.json()) as { workspace: { id: string } })
        .workspace.id;

      const connect = async (cookie: string) => {
        const res = await apiFetch(env, `/api/workspaces/${wsId}/ws`, {
          cookie,
          headers: { Origin: BASE_URL, Upgrade: "websocket" },
        });
        expect(res.status).toBe(101);
        const ws = (res as unknown as { webSocket: WebSocket }).webSocket;
        const closed: number[] = [];
        ws.addEventListener("close", (ev) =>
          closed.push((ev as unknown as { code: number }).code),
        );
        return { ws, closed };
      };

      const aTab1 = await connect(userA.cookie);
      const aTab2 = await connect(userA.cookie);
      const aTab3 = await connect(userA.cookie);
      const bTab1 = await connect(userB.cookie);

      const controller = getMockDoController(env.WORKSPACE_ROOM_DO);
      const aServerSockets = controller.getAcceptedWebSockets(wsId, userA.id);
      expect(aServerSockets).toHaveLength(3);
      for (const s of aServerSockets) {
        const att = (
          s as unknown as {
            deserializeAttachment: () => { userId: string; handle: string };
          }
        ).deserializeAttachment();
        expect(att.handle).toBe(nonAsciiHandle);
      }

      const delRes = await apiFetch(
        env,
        `/api/workspaces/${wsId}/members/${userA.id}`,
        { method: "DELETE", cookie: userB.cookie },
      );
      expect(delRes.status).toBe(200);

      expect(aTab1.closed).toEqual([4003]);
      expect(aTab2.closed).toEqual([4003]);
      expect(aTab3.closed).toEqual([4003]);
      expect(bTab1.ws.readyState).toBe(1);
      expect(bTab1.closed).toEqual([]);
    });

    it.each([
      { label: "null origin", origin: "null" },
      { label: "subdomain spoofing", origin: "https://sub.bukatsu.example.test" },
      {
        label: "prefix domain spoofing",
        origin: "https://bukatsu.example.test.evil.com",
      },
      { label: "evil domain", origin: "https://evil.example.com" },
      { label: "HTTP vs HTTPS mismatch", origin: "http://bukatsu.example.test" },
      { label: "port mismatch", origin: "https://bukatsu.example.test:8443" },
    ])("rejects CSWSH Origin edge case: $label", async ({ origin }) => {
      const { env, sqlite } = createTestEnv();
      const owner = await seedAndLogin(env, sqlite, {
        loginId: `cswsh-${origin.replace(/[^a-z0-9]/gi, "")}`,
        handle: "部長",
      });
      const createRes = await apiFetch(env, "/api/workspaces", {
        method: "POST",
        cookie: owner.cookie,
        body: { title: "CSWSHテスト", scope: "shared" },
      });
      const wsId = ((await createRes.json()) as { workspace: { id: string } })
        .workspace.id;

      const res = await apiFetch(env, `/api/workspaces/${wsId}/ws`, {
        cookie: owner.cookie,
        headers: {
          Origin: origin,
          Upgrade: "websocket",
        },
      });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { code: string }).code).toBe(
        "CSRF_ORIGIN_MISMATCH",
      );
    });
  });

  describe("3. Discord Extension, DLP & NotificationQueueDO Probes (#12, #21)", () => {
    it("validates adversarial Discord webhook URLs, redirects, and adversarial payload.url values", async () => {
      const invalidUrls = [
        "https://discord.com%40evil.com/api/webhooks/123456/token",
        "https://user%40@discord.com/api/webhooks/123456/token",
        "https://discord.com/api/webhooks/123456/tok%40en",
        "https://discord.com/api/webhooks/123456/token/",
        "https://127.0.0.1/api/webhooks/123456/token",
        "https://[::1]/api/webhooks/123456/token",
        "https://localhost/api/webhooks/123456/token",
        "https://discord.com/api/webhooks/not-numeric/token",
        "https://discord.com/api/webhooks/123456/abc/../../other",
      ];
      for (const bad of invalidUrls) {
        expect(() => validateDiscordWebhookUrl(bad)).toThrow(
          NotificationDeliveryError,
        );
      }

      const upper = validateDiscordWebhookUrl(
        "https://DISCORD.COM/api/webhooks/123456/valid_Token",
      );
      expect(upper.hostname).toBe("discord.com");

      for (const status of [301, 307]) {
        vi.stubGlobal(
          "fetch",
          vi.fn(async () => new Response("", { status })),
        );
        await expect(
          discordNotificationExtension.send(
            { event: "club.announcement", title: "T", body: "B" },
            { DISCORD_WEBHOOK_URL: VALID_WEBHOOK },
          ),
        ).rejects.toMatchObject({ retryable: false, httpStatus: status });
      }

      for (const badUrl of [
        "javascript:alert(1)",
        "vbscript:msgbox(1)",
        "data:text/html,<script>alert(1)</script>",
        " javascript:alert(1)",
        "java\tscript:alert(1)",
        "//evil.com/phish",
      ]) {
        await expect(
          discordNotificationExtension.send(
            { event: "club.announcement", title: "T", body: "B", url: badUrl },
            { DISCORD_WEBHOOK_URL: VALID_WEBHOOK },
          ),
        ).rejects.toMatchObject({ retryable: false });
      }
    });

    it("handles HTTP-date Retry-After, invalid Retry-After fallback to JSON retry_after, and AbortError", async () => {
      vi.useFakeTimers();
      const now = new Date("2027-01-01T00:00:00Z");
      vi.setSystemTime(now);

      const httpDate = new Date(now.getTime() + 15_000).toUTCString();
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response("rate limit", {
              status: 429,
              headers: { "Retry-After": httpDate },
            }),
        ),
      );
      await expect(
        discordNotificationExtension.send(
          { event: "club.announcement", title: "T", body: "B" },
          { DISCORD_WEBHOOK_URL: VALID_WEBHOOK },
        ),
      ).rejects.toMatchObject({
        retryable: true,
        httpStatus: 429,
        retryAfterMs: 15_000,
      });

      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(JSON.stringify({ retry_after: 4.25 }), {
              status: 429,
              headers: { "Retry-After": "bogus-header" },
            }),
        ),
      );
      await expect(
        discordNotificationExtension.send(
          { event: "club.announcement", title: "T", body: "B" },
          { DISCORD_WEBHOOK_URL: VALID_WEBHOOK },
        ),
      ).rejects.toMatchObject({
        retryable: true,
        httpStatus: 429,
        retryAfterMs: 4250,
      });

      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          throw new DOMException("The operation was aborted", "AbortError");
        }),
      );
      await expect(
        discordNotificationExtension.send(
          { event: "club.announcement", title: "T", body: "B" },
          { DISCORD_WEBHOOK_URL: VALID_WEBHOOK },
        ),
      ).rejects.toMatchObject({ retryable: true });
    });

    it("[BUG REPRO #1] truncateText must NOT split UTF-16 surrogate pairs in Embed title/description/fields", () => {
      const built = buildDiscordWebhookPayload({
        event: "club.announcement",
        title: `${"a".repeat(254)}🚀b`,
        body: `${"あ".repeat(4094)}🚀x`,
        metadata: {
          [`k_${"あ".repeat(252)}🚀z`]: `${"b".repeat(1022)}🚀z`,
        },
      });

      const embed = built.embeds[0]!;
      expect(embed.title.length).toBeLessThanOrEqual(256);
      expect(isWellFormedUtf16(embed.title)).toBe(true);
      expect(embed.description.length).toBeLessThanOrEqual(4096);
      expect(isWellFormedUtf16(embed.description)).toBe(true);
      for (const field of embed.fields ?? []) {
        expect(field.name.length).toBeLessThanOrEqual(256);
        expect(isWellFormedUtf16(field.name)).toBe(true);
        expect(field.value.length).toBeLessThanOrEqual(1024);
        expect(isWellFormedUtf16(field.value)).toBe(true);
      }
    });

    it("[BUG REPRO #2] DLP blocks full-width, spaced, metadata-hidden, AND zero-width-character obfuscated PII", async () => {
      // Zero-width space obfuscation on phone & registered real name
      expect(
        scanTextForPii("090\u200B-1234-5678").blocked,
      ).toBe(true);
      expect(
        scanTextForPii("山\u200B田\u200C太\u200D郎", {
          registeredRealNames: ["山田 太郎"],
        }).blocked,
      ).toBe(true);

      const { env, sqlite } = createTestEnv();
      const db = createDb(env.DB);
      (env as unknown as Record<string, unknown>).DISCORD_WEBHOOK_URL =
        VALID_WEBHOOK;
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(null, { status: 204 })),
      );

      const advisorId = crypto.randomUUID();
      const memberId = crypto.randomUUID();
      sqlite
        .prepare(
          `INSERT INTO users (id, login_id, password_hash, handle, role, status)
           VALUES (?, ?, 'h', '顧問', 'advisor', 'active'), (?, ?, 'h', '部員', 'member', 'active')`,
        )
        .run(advisorId, "adv-dlp", memberId, "mem-dlp");

      sqlite
        .prepare(
          `INSERT INTO extension_settings (extension_id, kind, enabled, config_json, updated_by, updated_at)
           VALUES ('notify-discord-webhook', 'notification', 1, '{}', ?, ?)`,
        )
        .run(advisorId, new Date().toISOString());

      const aesKey = await importAesGcmKey(env.PII_MASTER_KEY!);
      const encJp = await encryptField(
        "山田 太郎",
        aesKey,
        `${memberId}:identity:real_name`,
      );
      const encEn = await encryptField(
        "Taro Yamada",
        aesKey,
        `${memberId}:identity:kana_name`,
      );
      sqlite
        .prepare(
          `INSERT INTO member_pii_fields (id, user_id, category_id, field_key, field_label, ciphertext, updated_by, updated_at)
           VALUES (?, ?, 'identity', 'real_name', '氏名', ?, ?, ?), (?, ?, 'identity', 'kana_name', '英字', ?, ?, ?)`,
        )
        .run(
          crypto.randomUUID(),
          memberId,
          encJp,
          advisorId,
          new Date().toISOString(),
          crypto.randomUUID(),
          memberId,
          encEn,
          advisorId,
          new Date().toISOString(),
        );

      const bypassAttempts: Array<Omit<NotificationPayload, "event">> = [
        { title: "連絡", body: "Ｔａｒｏ　Ｙａｍａｄａ さん担当" },
        { title: "連絡", body: "山　田 ・ 太　郎 について" },
        { title: "連絡", body: "通常メッセージ", metadata: { owner: "山田太郎" } },
        {
          title: "連絡",
          body: "通常メッセージ",
          metadata: { fullwidthPhone: "０９０－１２３４－５６７８" },
        },
        { title: "連絡", body: "山\u200B田\u200B太\u200B郎 担当" },
      ];

      for (let i = 0; i < bypassAttempts.length; i++) {
        const res = await dispatchNotification({
          db,
          env,
          idempotencyKey: `dlp-bypass-${i}`,
          payload: {
            event: "club.announcement",
            ...bypassAttempts[i]!,
          },
        });
        expect(res.dispatched).toBe(false);
        if (!res.dispatched) {
          expect(res.reason).toBe("dlp_blocked");
        }
      }
    });

    it("[BUG REPRO #3] negative Retry-After header ('-5') must not be parsed as 2001 date and shadow JSON retry_after", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(JSON.stringify({ retry_after: 3 }), {
              status: 429,
              headers: { "Retry-After": "-5" },
            }),
        ),
      );

      await expect(
        discordNotificationExtension.send(
          { event: "club.announcement", title: "T", body: "B" },
          { DISCORD_WEBHOOK_URL: VALID_WEBHOOK },
        ),
      ).rejects.toMatchObject({
        retryable: true,
        httpStatus: 429,
        retryAfterMs: 3000,
      });
    });

    it("recovers a row stuck at attempt_count=0, status='retrying' (interrupted initial enqueue) via alarm()", async () => {
      vi.useFakeTimers();
      const t0 = new Date("2027-01-01T00:00:00Z");
      vi.setSystemTime(t0);

      const { env } = createTestEnv();
      (env as unknown as Record<string, unknown>).DISCORD_WEBHOOK_URL =
        VALID_WEBHOOK;

      const attemptSpy = vi
        .spyOn(
          NotificationQueueDO.prototype as unknown as {
            attemptDelivery: (id: string) => Promise<unknown>;
          },
          "attemptDelivery",
        )
        .mockRejectedValueOnce(new Error("Simulated isolate crash mid-enqueue"));

      const ns = createMockDurableObjectNamespace(NotificationQueueDO, env);
      const stub = ns.getByName("default");
      const controller = getMockDoController(ns);

      await expect(
        stub.enqueue({
          idempotencyKey: "k-true-crash-0",
          adapterId: "notify-discord-webhook",
          payload: {
            event: "club.announcement",
            title: "TrueCrash",
            body: "Lease",
          },
        }),
      ).rejects.toThrow("Simulated isolate crash mid-enqueue");

      attemptSpy.mockRestore();

      const rows = await stub.listDeliveries({ status: "retrying" });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.attemptCount).toBe(0);
      expect(controller.getAlarm("default")).toBe(t0.getTime() + 60_000);

      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      await controller.advanceTimeAndRunAlarms(60_000, "default");
      const recovered = await stub.getDelivery(rows[0]!.id);
      expect(recovered?.status).toBe("delivered");
      expect(recovered?.attemptCount).toBe(1);
      expect(controller.getAlarm("default")).toBeNull();
    });
  });
});
