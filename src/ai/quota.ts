import bukatsuConfig from "../../bukatsu.config.js";
import { kvKeys } from "../db/kv.js";
import type { AiQuotaResponse } from "../types/api.js";

const QUOTA_TTL_SECONDS = 60 * 60 * 48; // 48 hours

export function getUtcDateString(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export async function getAiQuotaStatus(
  kv: KVNamespace,
  userId: string,
  now: Date = new Date(),
): Promise<AiQuotaResponse> {
  const utcDate = getUtcDateString(now);
  const [userRaw, clubRaw] = await Promise.all([
    kv.get(kvKeys.aiUserQuota(userId, utcDate)),
    kv.get(kvKeys.aiClubQuota(utcDate)),
  ]);

  const userUsed = userRaw ? Number.parseInt(userRaw, 10) || 0 : 0;
  const clubUsed = clubRaw ? Number.parseInt(clubRaw, 10) || 0 : 0;
  const userLimit = bukatsuConfig.ai.quotas.dailyRequestsPerUser;
  const clubLimit = bukatsuConfig.ai.quotas.dailyRequestsClubTotal;

  return {
    utcDate,
    userUsed,
    userLimit,
    userRemaining: Math.max(0, userLimit - userUsed),
    clubUsed,
    clubLimit,
    clubRemaining: Math.max(0, clubLimit - clubUsed),
    allowPersonalByok: bukatsuConfig.ai.allowPersonalByok,
  };
}

export type ConsumeQuotaResult =
  | { allowed: true; quota: AiQuotaResponse }
  | { allowed: false; scope: "user" | "club"; quota: AiQuotaResponse };

export async function consumeAiQuota(
  kv: KVNamespace,
  userId: string,
  now: Date = new Date(),
): Promise<ConsumeQuotaResult> {
  const current = await getAiQuotaStatus(kv, userId, now);
  if (current.userUsed >= current.userLimit) {
    return { allowed: false, scope: "user", quota: current };
  }
  if (current.clubUsed >= current.clubLimit) {
    return { allowed: false, scope: "club", quota: current };
  }

  const nextUser = current.userUsed + 1;
  const nextClub = current.clubUsed + 1;

  await Promise.all([
    kv.put(kvKeys.aiUserQuota(userId, current.utcDate), String(nextUser), {
      expirationTtl: QUOTA_TTL_SECONDS,
    }),
    kv.put(kvKeys.aiClubQuota(current.utcDate), String(nextClub), {
      expirationTtl: QUOTA_TTL_SECONDS,
    }),
  ]);

  return {
    allowed: true,
    quota: {
      ...current,
      userUsed: nextUser,
      userRemaining: Math.max(0, current.userLimit - nextUser),
      clubUsed: nextClub,
      clubRemaining: Math.max(0, current.clubLimit - nextClub),
    },
  };
}
