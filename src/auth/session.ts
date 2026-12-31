import { kvKeys, type SessionRecord } from "../db/kv.js";
import { sha256Hex } from "../gatekeeper/crypto.js";
import type { ClubRole } from "../config/types.js";

export const SESSION_COOKIE_NAME = "bukatsu_session";

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

/**
 * Generates a cryptographically secure 256-bit Base64URL opaque token.
 */
export function generateOpaqueToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export async function createSession(
  kv: KVNamespace,
  user: { id: string; role: ClubRole },
  ttlSeconds: number,
): Promise<{ rawToken: string; tokenHash: string; expiresAt: string }> {
  const rawToken = generateOpaqueToken(32);
  const tokenHash = await sha256Hex(rawToken);
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

  const record: SessionRecord = {
    userId: user.id,
    role: user.role,
    expiresAt,
  };

  await kv.put(kvKeys.session(tokenHash), JSON.stringify(record), {
    expirationTtl: ttlSeconds,
  });

  return { rawToken, tokenHash, expiresAt };
}

export async function getSession(
  kv: KVNamespace,
  rawToken: string,
): Promise<SessionRecord | null> {
  if (!rawToken || rawToken.length < 16) return null;
  const tokenHash = await sha256Hex(rawToken);
  const raw = await kv.get(kvKeys.session(tokenHash));
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as SessionRecord;
    if (!parsed.userId || !parsed.role || !parsed.expiresAt) {
      return null;
    }
    if (Date.parse(parsed.expiresAt) <= Date.now()) {
      await kv.delete(kvKeys.session(tokenHash));
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function deleteSession(
  kv: KVNamespace,
  rawToken: string,
): Promise<void> {
  if (!rawToken) return;
  const tokenHash = await sha256Hex(rawToken);
  await kv.delete(kvKeys.session(tokenHash));
}

export function parseCookie(
  cookieHeader: string | undefined | null,
  name: string,
): string | null {
  if (!cookieHeader) return null;
  const pairs = cookieHeader.split(";");
  for (const pair of pairs) {
    const eqIdx = pair.indexOf("=");
    if (eqIdx === -1) continue;
    const key = pair.slice(0, eqIdx).trim();
    if (key === name) {
      return pair.slice(eqIdx + 1).trim();
    }
  }
  return null;
}

export function buildSessionCookie(
  rawToken: string,
  requestUrl: string,
  ttlSeconds: number,
): string {
  const isHttps = new URL(requestUrl).protocol === "https:";
  const parts = [
    `${SESSION_COOKIE_NAME}=${rawToken}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${Math.floor(ttlSeconds)}`,
  ];
  if (isHttps) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function buildClearSessionCookie(requestUrl: string): string {
  const isHttps = new URL(requestUrl).protocol === "https:";
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    "Max-Age=0",
  ];
  if (isHttps) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

/**
 * Fixed-window KV rate limiter using `kvKeys.rateLimit(scope, key, windowId)`.
 */
export async function checkRateLimit(
  kv: KVNamespace,
  scope: string,
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<RateLimitResult> {
  const nowSec = Math.floor(Date.now() / 1000);
  const windowId = String(Math.floor(nowSec / windowSeconds));
  const kvKey = kvKeys.rateLimit(scope, key, windowId);

  const currentRaw = await kv.get(kvKey);
  const current = currentRaw ? Number.parseInt(currentRaw, 10) || 0 : 0;
  const retryAfterSeconds = Math.max(
    1,
    (Math.floor(nowSec / windowSeconds) + 1) * windowSeconds - nowSec,
  );

  if (current >= limit) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds,
    };
  }

  const next = current + 1;
  await kv.put(kvKey, String(next), {
    expirationTtl: Math.max(60, windowSeconds + 10),
  });

  return {
    allowed: true,
    remaining: Math.max(0, limit - next),
    retryAfterSeconds,
  };
}
