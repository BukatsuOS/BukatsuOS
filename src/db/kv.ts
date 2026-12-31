/**
 * Typed Cloudflare KV key builders for BukatsuOS.
 * Keeps all KV prefixes consistent across auth, rate limiting, and AI quotas.
 */
export const kvKeys = {
  session: (tokenHash: string) => `session:${tokenHash}`,
  aiUserQuota: (userId: string, utcDate: string) =>
    `quota:ai:user:${userId}:${utcDate}`,
  aiClubQuota: (utcDate: string) => `quota:ai:club:${utcDate}`,
  rateLimit: (scope: string, key: string, windowId: string) =>
    `ratelimit:${scope}:${key}:${windowId}`,
  webauthnChallenge: (challengeId: string) =>
    `webauthn:challenge:${challengeId}`,
} as const;

export interface SessionRecord {
  userId: string;
  role: "advisor" | "officer" | "member" | "alumni";
  expiresAt: string;
}
