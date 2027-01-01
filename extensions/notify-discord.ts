import type {
  NotificationAdapter,
  NotificationPayload,
  ScopedExtensionEnv,
} from "../src/extensions/types.js";
import { scanTextForPii } from "../src/gatekeeper/dlp.js";

const ALLOWED_DISCORD_HOSTS = new Set([
  "discord.com",
  "discordapp.com",
  "ptb.discord.com",
  "canary.discord.com",
]);

const DISCORD_WEBHOOK_PATH_RE = /^\/api\/webhooks\/\d+\/[A-Za-z0-9._-]+$/;
const DISCORD_WEBHOOK_URL_REDACT_RE =
  /https?:\/\/(?:[A-Za-z0-9-]+\.)?(?:discord\.com|discordapp\.com)\/api\/webhooks\/[^\s"'`<>]+/gi;

const EVENT_COLORS: Record<NotificationPayload["event"], number> = {
  "gatekeeper.approval_requested": 0xf48120,
  "github.milestone_update": 0x38bdf8,
  "club.announcement": 0x22c55e,
};

export interface NotificationDeliveryErrorOptions {
  retryable: boolean;
  httpStatus?: number;
  retryAfterMs?: number;
  cause?: unknown;
}

export class NotificationDeliveryError extends Error {
  readonly retryable: boolean;
  readonly httpStatus?: number;
  readonly retryAfterMs?: number;

  constructor(message: string, options: NotificationDeliveryErrorOptions) {
    super(redactDiscordWebhookUrl(message), { cause: options.cause });
    this.name = "NotificationDeliveryError";
    this.retryable = options.retryable;
    this.httpStatus = options.httpStatus;
    this.retryAfterMs = options.retryAfterMs;
  }
}

/**
 * Redacts Discord webhook URLs and embedded webhook tokens from error messages and logs.
 */
export function redactDiscordWebhookUrl(input: string): string {
  return input
    .replace(DISCORD_WEBHOOK_URL_REDACT_RE, "[REDACTED_DISCORD_WEBHOOK]")
    .replace(
      /(\/api\/webhooks\/\d+\/)[A-Za-z0-9._-]+/gi,
      "$1[REDACTED]",
    );
}

/**
 * Validates that a Discord Incoming Webhook URL strictly matches official HTTPS Discord endpoints
 * with numeric webhook ID + token path and no credentials, custom port, query string, or fragment.
 */
export function validateDiscordWebhookUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new NotificationDeliveryError(
      "DISCORD_WEBHOOK_URL が設定されていません。",
      { retryable: false },
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new NotificationDeliveryError(
      "DISCORD_WEBHOOK_URL の URL 形式が不正です。",
      { retryable: false },
    );
  }

  if (parsed.protocol !== "https:") {
    throw new NotificationDeliveryError(
      "DISCORD_WEBHOOK_URL は https:// のみ許可されています。",
      { retryable: false },
    );
  }

  if (!ALLOWED_DISCORD_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new NotificationDeliveryError(
      "DISCORD_WEBHOOK_URL のホスト名が許可リスト (discord.com 系) に一致しません。",
      { retryable: false },
    );
  }

  if (
    parsed.username ||
    parsed.password ||
    parsed.port ||
    parsed.search ||
    parsed.hash
  ) {
    throw new NotificationDeliveryError(
      "DISCORD_WEBHOOK_URL に認証情報・ポート・クエリ・フラグメントは指定できません。",
      { retryable: false },
    );
  }

  if (!DISCORD_WEBHOOK_PATH_RE.test(parsed.pathname)) {
    throw new NotificationDeliveryError(
      "DISCORD_WEBHOOK_URL のパスは /api/webhooks/<id>/<token> 形式である必要があります。",
      { retryable: false },
    );
  }

  return parsed;
}

function validateOptionalPayloadUrl(rawUrl: string | undefined): string | undefined {
  if (rawUrl === undefined) return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new NotificationDeliveryError(
      "通知ペイロードのリンク URL が不正です。",
      { retryable: false },
    );
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new NotificationDeliveryError(
      "通知ペイロードのリンク URL は http:// または https:// のみ許可されています。",
      { retryable: false },
    );
  }

  return parsed.toString();
}

function truncateText(value: string, maxLength: number): string {
  if (maxLength <= 0) return "";
  if (value.length <= maxLength) return value;
  if (maxLength === 1) return "…";

  let cut = maxLength - 1;
  if (cut > 0) {
    const lastCode = value.charCodeAt(cut - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      cut -= 1;
    }
  }
  return `${value.slice(0, cut)}…`;
}

function parseRetryAfterHeader(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric) || numeric < 0) {
      return undefined;
    }
    return Math.ceil(numeric * 1000);
  }

  const targetDateMs = Date.parse(trimmed);
  if (!Number.isNaN(targetDateMs)) {
    return Math.max(0, targetDateMs - Date.now());
  }

  return undefined;
}

async function readBoundedResponseText(
  response: Response,
  maxBytes = 8192,
): Promise<string> {
  const body = response.body;
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      const slice =
        value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (value.byteLength > remaining) break;
    }
  } catch {
    // Ignore stream read errors when extracting diagnostic detail
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel errors
    }
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function parseRetryAfterFromJson(rawBody: string): number | undefined {
  if (!rawBody.trim().startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(rawBody) as { retry_after?: unknown };
    if (
      typeof parsed.retry_after === "number" &&
      Number.isFinite(parsed.retry_after) &&
      parsed.retry_after >= 0
    ) {
      return Math.ceil(parsed.retry_after * 1000);
    }
  } catch {
    // Ignore invalid JSON body
  }
  return undefined;
}

/**
 * Builds a bounded, non-mentioning Discord Webhook Embed body.
 */
export function buildDiscordWebhookPayload(payload: NotificationPayload): {
  allowed_mentions: { parse: string[] };
  embeds: Array<{
    title: string;
    description: string;
    url?: string;
    color: number;
    fields?: Array<{ name: string; value: string; inline: boolean }>;
    footer: { text: string };
    timestamp: string;
  }>;
} {
  const safeUrl = validateOptionalPayloadUrl(payload.url);

  const fields = payload.metadata
    ? Object.entries(payload.metadata)
        .slice(0, 10)
        .map(([key, val]) => ({
          name: truncateText(key.trim() || "meta", 256),
          value: truncateText(String(val).trim() || "—", 1024),
          inline: true,
        }))
    : [];

  return {
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: truncateText(payload.title.trim() || "BukatsuOS 通知", 256),
        description: truncateText(payload.body.trim() || "—", 4096),
        ...(safeUrl ? { url: safeUrl } : {}),
        color: EVENT_COLORS[payload.event] ?? 0xf48120,
        ...(fields.length > 0 ? { fields } : {}),
        footer: {
          text: truncateText(`BukatsuOS • ${payload.event}`, 2048),
        },
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

/**
 * Official BukatsuOS Discord Incoming Webhook notification adapter.
 * Must NEVER receive or transmit personal info (PII).
 */
export const discordNotificationExtension: NotificationAdapter = {
  id: "notify-discord-webhook",
  name: "Discord Webhook Notifications",
  kind: "notification",
  version: "1.0.0",
  description:
    "Sends non-PII milestone progress and Gatekeeper approval notifications to a club Discord channel.",
  bundled: true,
  requiredSecrets: ["DISCORD_WEBHOOK_URL"],

  async send(payload: NotificationPayload, env: ScopedExtensionEnv) {
    const rawWebhookUrl = env.DISCORD_WEBHOOK_URL;
    if (typeof rawWebhookUrl !== "string") {
      throw new NotificationDeliveryError(
        "DISCORD_WEBHOOK_URL シークレットが設定されていません。",
        { retryable: false },
      );
    }

    const webhookUrl = validateDiscordWebhookUrl(rawWebhookUrl);
    const safeLinkUrl = validateOptionalPayloadUrl(payload.url);

    // Pre-send PII guard across all payload text fields and metadata keys/values
    const segments: string[] = [
      payload.title,
      payload.body,
      safeLinkUrl ?? "",
    ];
    if (payload.metadata) {
      for (const [k, v] of Object.entries(payload.metadata)) {
        segments.push(k, String(v));
      }
    }

    const dlp = scanTextForPii(segments.filter(Boolean).join("\n"));
    if (dlp.blocked) {
      const codes = dlp.findings.map((f) => f.code).join(", ");
      throw new NotificationDeliveryError(
        `個人情報保護チェック (DLP) により Discord への通知送信をブロックしました (${codes || "policy_violation"})。`,
        { retryable: false },
      );
    }

    const discordBody = buildDiscordWebhookPayload({
      ...payload,
      url: safeLinkUrl,
    });

    let response: Response;
    try {
      response = await fetch(webhookUrl.toString(), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(discordBody),
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new NotificationDeliveryError(
        `Discord Webhook への通信に失敗しました: ${redactDiscordWebhookUrl(detail)}`,
        { retryable: true, cause: err },
      );
    }

    if (response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore body cancel errors
      }
      return;
    }

    const bodySnippet = await readBoundedResponseText(response, 4096);

    if (response.status === 429) {
      const retryAfterMs =
        parseRetryAfterHeader(response.headers.get("Retry-After")) ??
        parseRetryAfterFromJson(bodySnippet);

      throw new NotificationDeliveryError(
        `Discord Webhook がレート制限 (HTTP 429) を返しました。`,
        {
          retryable: true,
          httpStatus: 429,
          retryAfterMs,
        },
      );
    }

    if (response.status >= 500) {
      throw new NotificationDeliveryError(
        `Discord Webhook が一時的なサーバーエラー (HTTP ${response.status}) を返しました。`,
        {
          retryable: true,
          httpStatus: response.status,
        },
      );
    }

    // 3xx redirects or non-retryable 4xx client errors
    throw new NotificationDeliveryError(
      `Discord Webhook が HTTP ${response.status} で拒否しました。設定およびペイロードを確認してください。`,
      {
        retryable: false,
        httpStatus: response.status,
      },
    );
  },
};
