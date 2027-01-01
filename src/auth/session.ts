import { kvKeys, type SessionRecord } from "../db/kv.js";
import { sha256Hex } from "../gatekeeper/crypto.js";
import type { ClubRole } from "../config/types.js";
import type {
  ClubStateDO,
  EphemeralTokenKind,
  RateLimitResult,
} from "../do/club-state.js";

export type { EphemeralTokenKind, RateLimitResult };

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

const EPHEMERAL_TOKENS_DO_NAME = "ephemeral-tokens";

/**
 * Fixed-window SQLite Durable Object rate limiter (0 KV writes).
 */
export async function checkRateLimit(
  clubStateDo: DurableObjectNamespace<ClubStateDO>,
  scope: string,
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<RateLimitResult> {
  const stub = clubStateDo.getByName(`ratelimit:${scope}:${key}`);
  return stub.checkRateLimit({
    scope,
    key,
    limit,
    windowSeconds,
  });
}

/**
 * Issues a short-lived, single-use ephemeral token (WebAuthn challenge or OAuth state)
 * stored in SQLite Durable Object storage (0 KV writes).
 */
export async function issueEphemeralToken(
  clubStateDo: DurableObjectNamespace<ClubStateDO>,
  kind: EphemeralTokenKind,
  payload: Record<string, unknown>,
  ttlSeconds = 300,
  tokenId: string = generateOpaqueToken(32),
): Promise<{ tokenId: string; expiresAt: string }> {
  const stub = clubStateDo.getByName(EPHEMERAL_TOKENS_DO_NAME);
  return stub.issueEphemeralToken({
    kind,
    tokenId,
    payload,
    ttlSeconds,
  });
}

/**
 * Atomically consumes a one-time ephemeral token; returns null if missing, expired, or already used.
 */
export async function consumeEphemeralToken<T = Record<string, unknown>>(
  clubStateDo: DurableObjectNamespace<ClubStateDO>,
  kind: EphemeralTokenKind,
  tokenId: string,
): Promise<T | null> {
  if (!tokenId || tokenId.length < 8) return null;
  const stub = clubStateDo.getByName(EPHEMERAL_TOKENS_DO_NAME);
  return stub.consumeEphemeralToken({
    kind,
    tokenId,
  }) as Promise<T | null>;
}
