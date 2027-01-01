import { Hono } from "hono";
import { z } from "zod";
import { writeAuditLog } from "../db/client.js";
import { extensionSettings } from "../db/schema.js";
import {
  buildDefaultExtensionRegistry,
  getResolvedExtensionState,
  resolveExtensionStates,
} from "../extensions/runtime.js";
import {
  DlpKeyUnavailableError,
  runFailClosedDlpCheck,
} from "../gatekeeper/dlp-service.js";
import {
  requireAuth,
  requireRoles,
  type AppContextEnv,
} from "../middleware/auth.js";
import {
  collectNotificationPayloadTexts,
  DEFAULT_NOTIFICATION_ADAPTER_ID,
  dispatchNotification,
} from "../notifications/dispatcher.js";

const extensionRoutes = new Hono<AppContextEnv>();

extensionRoutes.use("*", requireAuth);

const toggleExtensionSchema = z.object({
  enabled: z.boolean(),
});

const testNotificationSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  body: z.string().trim().min(1).max(2000).optional(),
  adapterId: z.string().trim().min(1).max(64).optional(),
});

extensionRoutes.get("/", async (c) => {
  const db = c.get("db");
  const registry = buildDefaultExtensionRegistry();
  const extensions = await resolveExtensionStates(db, c.env, registry);

  let failedDeliveryCount = 0;
  if (c.env?.NOTIFICATION_QUEUE_DO) {
    try {
      const stub = c.env.NOTIFICATION_QUEUE_DO.getByName("default");
      const failed = await stub.listDeliveries({
        status: "failed",
        limit: 200,
      });
      failedDeliveryCount = failed.length;
    } catch {
      failedDeliveryCount = 0;
    }
  }

  return c.json({ extensions, failedDeliveryCount }, 200);
});

extensionRoutes.get(
  "/notifications/deliveries",
  requireRoles("advisor", "officer"),
  async (c) => {
    if (!c.env?.NOTIFICATION_QUEUE_DO) {
      return c.json(
        {
          error: "通知キュー (NOTIFICATION_QUEUE_DO) が構成されていません。",
          code: "BINDINGS_UNAVAILABLE",
        },
        503,
      );
    }

    const rawStatus = (c.req.query("status") ?? "").trim();
    const rawLimit = Number(c.req.query("limit") ?? "50");
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(200, Math.floor(rawLimit)))
      : 50;

    const status =
      rawStatus === "pending" ||
      rawStatus === "retrying" ||
      rawStatus === "delivered" ||
      rawStatus === "failed"
        ? rawStatus
        : undefined;

    const stub = c.env.NOTIFICATION_QUEUE_DO.getByName("default");
    const deliveries = await stub.listDeliveries({ status, limit });

    return c.json({ deliveries }, 200);
  },
);

extensionRoutes.post(
  "/notifications/deliveries/:id/retry",
  requireRoles("advisor"),
  async (c) => {
    if (!c.env?.NOTIFICATION_QUEUE_DO) {
      return c.json(
        {
          error: "通知キュー (NOTIFICATION_QUEUE_DO) が構成されていません。",
          code: "BINDINGS_UNAVAILABLE",
        },
        503,
      );
    }

    const db = c.get("db");
    const authUser = c.get("authUser");
    const ipHash = c.get("ipHash");
    const deliveryId = c.req.param("id");
    const stub = c.env.NOTIFICATION_QUEUE_DO.getByName("default");

    const existing = await stub.getDelivery(deliveryId);
    if (!existing) {
      return c.json(
        { error: "通知配信履歴が見つかりません。", code: "NOT_FOUND" },
        404,
      );
    }

    if (existing.status !== "failed") {
      return c.json(
        {
          error: `失敗状態 (failed) の配信のみ手動再送できます (現在: ${existing.status})。`,
          code: "INVALID_DELIVERY_STATE",
        },
        409,
      );
    }

    const extState = await getResolvedExtensionState(
      db,
      c.env,
      existing.adapterId,
    );
    if (!extState || !extState.enabled) {
      return c.json(
        {
          error: `拡張機能 "${existing.adapterId}" が無効化されているため再送できません。`,
          code: "EXTENSION_DISABLED",
        },
        409,
      );
    }

    try {
      const dlp = await runFailClosedDlpCheck(
        db,
        c.env,
        collectNotificationPayloadTexts(existing.payload),
      );
      if (dlp.raw.blocked) {
        await writeAuditLog(db, {
          actorId: authUser.id,
          action: "ai.dlp_blocked",
          targetType: "notification_delivery",
          targetId: deliveryId,
          metadata: {
            adapterId: existing.adapterId,
            detectionKinds: dlp.detectionKinds,
            stage: "manual_retry",
          },
          ipHash,
        });
        return c.json(
          {
            error:
              dlp.clientSafe.userMessage ??
              "個人情報保護チェック (DLP) により再送をブロックしました。",
            code: "DLP_BLOCKED",
            dlp: dlp.clientSafe,
          },
          422,
        );
      }
    } catch (err) {
      if (err instanceof DlpKeyUnavailableError) {
        return c.json(
          {
            error:
              "暗号化マスター鍵 (PII_MASTER_KEY) が未設定のため、安全のため再送前チェックを停止しています。",
            code: "DLP_UNAVAILABLE",
          },
          503,
        );
      }
      throw err;
    }

    const retryResult = await stub.retryDelivery(deliveryId);
    if (!retryResult.ok) {
      if (retryResult.code === "NOT_FOUND") {
        return c.json(
          { error: "通知配信履歴が見つかりません。", code: "NOT_FOUND" },
          404,
        );
      }
      return c.json(
        {
          error: `配信状態が変更されたため再送できません (現在: ${retryResult.currentStatus ?? "unknown"})。`,
          code: "INVALID_DELIVERY_STATE",
        },
        409,
      );
    }

    await writeAuditLog(db, {
      actorId: authUser.id,
      action: "extension.notification_retried",
      targetType: "notification_delivery",
      targetId: deliveryId,
      metadata: {
        adapterId: existing.adapterId,
        status: retryResult.delivery.status,
      },
      ipHash,
    });

    return c.json({ delivery: retryResult.delivery }, 200);
  },
);

extensionRoutes.post(
  "/notifications/test",
  requireRoles("advisor"),
  async (c) => {
    const db = c.get("db");
    const authUser = c.get("authUser");
    const ipHash = c.get("ipHash");

    const body = await c.req.json().catch(() => ({}));
    const parsed = testNotificationSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return c.json(
        {
          error: "テスト通知の入力内容が不正です。",
          code: "VALIDATION_ERROR",
          issues: parsed.error.issues.map((i) => i.message),
        },
        400,
      );
    }

    const adapterId =
      parsed.data.adapterId ?? DEFAULT_NOTIFICATION_ADAPTER_ID;
    const title = parsed.data.title ?? "BukatsuOS テスト通知";
    const messageBody =
      parsed.data.body ??
      "Discord Webhook 通知拡張機能の疎通確認テストです（個人情報を含みません）。";

    const result = await dispatchNotification({
      db,
      env: c.env,
      adapterId,
      idempotencyKey: `test:${crypto.randomUUID()}`,
      actorId: authUser.id,
      ipHash,
      payload: {
        event: "club.announcement",
        title,
        body: messageBody,
        metadata: {
          triggeredBy: authUser.handle,
          kind: "test",
        },
      },
    });

    if (!result.dispatched) {
      if (result.reason === "disabled") {
        return c.json(
          {
            error: "対象の通知拡張機能が無効化されています。先に有効化してください。",
            code: "EXTENSION_DISABLED",
          },
          409,
        );
      }
      if (result.reason === "dlp_blocked") {
        return c.json(
          {
            error:
              result.dlp.userMessage ??
              "個人情報保護チェック (DLP) により送信をブロックしました。",
            code: "DLP_BLOCKED",
            dlp: result.dlp,
          },
          422,
        );
      }
      if (result.reason === "dlp_unavailable") {
        return c.json(
          {
            error:
              "暗号化マスター鍵 (PII_MASTER_KEY) が未設定のため送信前チェックを停止しています。",
            code: "DLP_UNAVAILABLE",
          },
          503,
        );
      }
      return c.json(
        {
          error: "通知キュー (NOTIFICATION_QUEUE_DO) が構成されていません。",
          code: "BINDINGS_UNAVAILABLE",
        },
        503,
      );
    }

    await writeAuditLog(db, {
      actorId: authUser.id,
      action: "extension.notification_test",
      targetType: "extension",
      targetId: adapterId,
      metadata: {
        deliveryId: result.delivery.id,
        status: result.delivery.status,
      },
      ipHash,
    });

    return c.json(
      {
        dispatched: true,
        deduplicated: result.deduplicated,
        delivery: result.delivery,
      },
      200,
    );
  },
);

extensionRoutes.patch("/:id", requireRoles("advisor"), async (c) => {
  const db = c.get("db");
  const authUser = c.get("authUser");
  const ipHash = c.get("ipHash");
  const extensionId = c.req.param("id");

  const registry = buildDefaultExtensionRegistry();
  const ext = registry.get(extensionId);
  if (!ext) {
    return c.json(
      { error: "指定された拡張機能が見つかりません。", code: "NOT_FOUND" },
      404,
    );
  }

  const body = await c.req.json().catch(() => null);
  const parsed = toggleExtensionSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: "enabled (boolean) を指定してください。", code: "VALIDATION_ERROR" },
      400,
    );
  }

  const nowIso = new Date().toISOString();
  await db
    .insert(extensionSettings)
    .values({
      extensionId,
      kind: ext.kind,
      enabled: parsed.data.enabled,
      configJson: "{}",
      updatedBy: authUser.id,
      updatedAt: nowIso,
    })
    .onConflictDoUpdate({
      target: extensionSettings.extensionId,
      set: {
        enabled: parsed.data.enabled,
        updatedBy: authUser.id,
        updatedAt: nowIso,
      },
    });

  await writeAuditLog(db, {
    actorId: authUser.id,
    action: "extension.toggled",
    targetType: "extension",
    targetId: extensionId,
    metadata: {
      kind: ext.kind,
      enabled: parsed.data.enabled,
    },
    ipHash,
  });

  const updated = await getResolvedExtensionState(
    db,
    c.env,
    extensionId,
    registry,
  );
  return c.json({ extension: updated }, 200);
});

export { extensionRoutes };
