import bukatsuConfig from "../../bukatsu.config.js";
import type { ClubStateDO } from "../do/club-state.js";
import type { AiQuotaResponse } from "../types/api.js";

const AI_QUOTA_DO_NAME = "ai-quota";

export function getUtcDateString(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export async function getAiQuotaStatus(
  clubStateDo: DurableObjectNamespace<ClubStateDO>,
  userId: string,
  now: Date = new Date(),
): Promise<AiQuotaResponse> {
  const stub = clubStateDo.getByName(AI_QUOTA_DO_NAME);
  return stub.getAiQuotaStatus({
    userId,
    utcDate: getUtcDateString(now),
    userLimit: bukatsuConfig.ai.quotas.dailyRequestsPerUser,
    clubLimit: bukatsuConfig.ai.quotas.dailyRequestsClubTotal,
    allowPersonalByok: bukatsuConfig.ai.allowPersonalByok,
  });
}

export type ConsumeQuotaResult =
  | { allowed: true; quota: AiQuotaResponse }
  | { allowed: false; scope: "user" | "club"; quota: AiQuotaResponse };

export async function consumeAiQuota(
  clubStateDo: DurableObjectNamespace<ClubStateDO>,
  userId: string,
  now: Date = new Date(),
): Promise<ConsumeQuotaResult> {
  const stub = clubStateDo.getByName(AI_QUOTA_DO_NAME);
  return stub.consumeAiQuota({
    userId,
    utcDate: getUtcDateString(now),
    userLimit: bukatsuConfig.ai.quotas.dailyRequestsPerUser,
    clubLimit: bukatsuConfig.ai.quotas.dailyRequestsClubTotal,
    allowPersonalByok: bukatsuConfig.ai.allowPersonalByok,
  });
}
