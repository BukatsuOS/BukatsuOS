import { writeAuditLog, type BukatsuDb } from "../db/client.js";
import {
  buildDefaultExtensionRegistry,
  getResolvedExtensionState,
} from "../extensions/runtime.js";
import type { NotificationPayload } from "../extensions/types.js";
import type { ClientSafeDlpScanResult } from "../gatekeeper/dlp.js";
import {
  DlpKeyUnavailableError,
  runFailClosedDlpCheck,
} from "../gatekeeper/dlp-service.js";
import type { NotificationDeliveryRecord } from "../types/api.js";
import type { AppEnv } from "../types/env.js";

export const DEFAULT_NOTIFICATION_ADAPTER_ID = "notify-discord-webhook";

export function collectNotificationPayloadTexts(
  payload: NotificationPayload,
): string[] {
  const texts: string[] = [payload.title, payload.body, payload.url ?? ""];
  if (payload.metadata) {
    for (const [key, val] of Object.entries(payload.metadata)) {
      texts.push(key, String(val));
    }
  }
  return texts.filter(Boolean);
}

export type DispatchNotificationResult =
  | {
      dispatched: true;
      deduplicated: boolean;
      delivery: NotificationDeliveryRecord;
    }
  | {
      dispatched: false;
      reason: "disabled" | "bindings_unavailable" | "dlp_unavailable";
    }
  | {
      dispatched: false;
      reason: "dlp_blocked";
      dlp: ClientSafeDlpScanResult;
    };

export async function dispatchNotification(params: {
  db: BukatsuDb;
  env: AppEnv;
  idempotencyKey: string;
  payload: NotificationPayload;
  adapterId?: string;
  actorId?: string | null;
  ipHash?: string | null;
  maxAttempts?: number;
}): Promise<DispatchNotificationResult> {
  const adapterId = params.adapterId ?? DEFAULT_NOTIFICATION_ADAPTER_ID;
  const registry = buildDefaultExtensionRegistry();
  const adapter = registry.getNotification(adapterId);
  if (!adapter) {
    return { dispatched: false, reason: "disabled" };
  }

  const state = await getResolvedExtensionState(
    params.db,
    params.env,
    adapterId,
    registry,
  );
  if (!state || !state.enabled) {
    return { dispatched: false, reason: "disabled" };
  }

  try {
    const dlp = await runFailClosedDlpCheck(
      params.db,
      params.env,
      collectNotificationPayloadTexts(params.payload),
    );
    if (dlp.raw.blocked) {
      await writeAuditLog(params.db, {
        actorId: params.actorId ?? null,
        action: "ai.dlp_blocked",
        targetType: "notification",
        targetId: adapterId,
        metadata: {
          event: params.payload.event,
          detectionKinds: dlp.detectionKinds,
        },
        ipHash: params.ipHash ?? null,
      });
      return {
        dispatched: false,
        reason: "dlp_blocked",
        dlp: dlp.clientSafe,
      };
    }
  } catch (err) {
    if (err instanceof DlpKeyUnavailableError) {
      return { dispatched: false, reason: "dlp_unavailable" };
    }
    throw err;
  }

  if (!params.env?.NOTIFICATION_QUEUE_DO) {
    return { dispatched: false, reason: "bindings_unavailable" };
  }

  const stub = params.env.NOTIFICATION_QUEUE_DO.getByName("default");
  const result = await stub.enqueue({
    idempotencyKey: params.idempotencyKey,
    adapterId,
    payload: params.payload,
    maxAttempts: params.maxAttempts,
  });

  return {
    dispatched: true,
    deduplicated: result.deduplicated,
    delivery: result.delivery,
  };
}
