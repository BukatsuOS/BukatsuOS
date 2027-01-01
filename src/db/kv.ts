/**
 * Typed Cloudflare KV key builders for BukatsuOS.
 * KV is reserved strictly for low-write session caching (`session:<tokenHash>`).
 * Quotas, rate-limit counters, and ephemeral tokens live in Durable Objects (`ClubStateDO`).
 */
export const kvKeys = {
  session: (tokenHash: string) => `session:${tokenHash}`,
} as const;

export interface SessionRecord {
  userId: string;
  role: "advisor" | "officer" | "member" | "alumni";
  expiresAt: string;
}
