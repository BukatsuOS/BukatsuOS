import { Hono } from "hono";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import bukatsuConfig from "../../bukatsu.config.js";
import { userAiKeys } from "../db/schema.js";
import { writeAuditLog } from "../db/client.js";
import { getAiQuotaStatus } from "../ai/quota.js";
import {
  decryptField,
  encryptField,
  importAesGcmKey,
} from "../gatekeeper/crypto.js";
import { requireAuth, type AppContextEnv } from "../middleware/auth.js";
import type { UserByokKeySummary } from "../types/api.js";

const aiRoutes = new Hono<AppContextEnv>();

const upsertByokSchema = z.object({
  apiKey: z.string().trim().min(8, "APIキーは8文字以上で入力してください。").max(512),
  label: z.string().trim().max(60).nullable().optional(),
});

export function buildByokAad(userId: string, providerId: string): string {
  return `byok:${userId}:${providerId}`;
}

function maskLast4(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed.length < 8) return "****";
  return trimmed.slice(-4);
}

/**
 * Returns non-sensitive AI provider metadata (never exposes API keys or secrets).
 */
aiRoutes.get("/providers", (c) => {
  const providers = bukatsuConfig.ai.providers.map((p) => ({
    id: p.id,
    label: p.label,
    kind: p.kind,
    model: p.model,
    dataPolicy: p.dataPolicy,
    enabled: p.enabled,
  }));
  return c.json({
    defaultProviderId: bukatsuConfig.ai.defaultProviderId,
    allowPersonalByok: bukatsuConfig.ai.allowPersonalByok,
    providers,
  });
});

aiRoutes.get("/quota", requireAuth, async (c) => {
  if (!c.env?.CLUB_STATE_DO) {
    return c.json(
      { error: "サーバー設定が未完了です。", code: "BINDINGS_UNAVAILABLE" },
      503,
    );
  }
  const authUser = c.get("authUser");
  const quota = await getAiQuotaStatus(c.env.CLUB_STATE_DO, authUser.id);
  return c.json(quota, 200);
});

aiRoutes.get("/keys", requireAuth, async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");

  const rows = await db
    .select()
    .from(userAiKeys)
    .where(eq(userAiKeys.userId, authUser.id))
    .orderBy(desc(userAiKeys.updatedAt));

  let aesKey: CryptoKey | null = null;
  if (rows.length > 0 && c.env?.PII_MASTER_KEY) {
    try {
      aesKey = await importAesGcmKey(c.env.PII_MASTER_KEY);
    } catch {
      aesKey = null;
    }
  }

  const keys: UserByokKeySummary[] = [];
  for (const row of rows) {
    let last4 = "****";
    if (aesKey) {
      try {
        const plain = await decryptField(
          row.encryptedApiKey,
          aesKey,
          buildByokAad(authUser.id, row.providerId),
        );
        last4 = maskLast4(plain);
      } catch {
        last4 = "****";
      }
    }
    keys.push({
      id: row.id,
      providerId: row.providerId,
      label: row.label,
      last4,
      updatedAt: row.updatedAt,
    });
  }

  return c.json({ keys }, 200);
});

aiRoutes.put("/keys/:providerId", requireAuth, async (c) => {
  if (!bukatsuConfig.ai.allowPersonalByok) {
    return c.json(
      {
        error: "現在、個人 BYOK キーの登録は部活設定で無効化されています。",
        code: "BYOK_DISABLED",
      },
      403,
    );
  }

  const authUser = c.get("authUser");
  const db = c.get("db");
  const ipHash = c.get("ipHash");
  const providerId = c.req.param("providerId");

  const provider = bukatsuConfig.ai.providers.find((p) => p.id === providerId);
  if (!provider || provider.kind === "workers-ai") {
    return c.json(
      {
        error: `プロバイダー "${providerId}" は個人 BYOK 登録の対象外です。`,
        code: "INVALID_BYOK_PROVIDER",
      },
      400,
    );
  }

  const body = await c.req.json().catch(() => null);
  const parsed = upsertByokSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: "入力内容を確認してください。",
        code: "VALIDATION_ERROR",
        issues: parsed.error.issues.map((i) => i.message),
      },
      400,
    );
  }

  const masterKey = c.env?.PII_MASTER_KEY;
  if (!masterKey) {
    return c.json(
      {
        error: "暗号化マスター鍵 (PII_MASTER_KEY) が設定されていません。",
        code: "ENCRYPTION_KEY_MISSING",
      },
      500,
    );
  }

  const aesKey = await importAesGcmKey(masterKey);
  const encryptedApiKey = await encryptField(
    parsed.data.apiKey,
    aesKey,
    buildByokAad(authUser.id, providerId),
  );
  const nowIso = new Date().toISOString();
  const label = parsed.data.label ?? null;

  const [existing] = await db
    .select({ id: userAiKeys.id })
    .from(userAiKeys)
    .where(
      and(
        eq(userAiKeys.userId, authUser.id),
        eq(userAiKeys.providerId, providerId),
      ),
    )
    .limit(1);

  const keyId = existing?.id ?? crypto.randomUUID();

  if (existing) {
    await db
      .update(userAiKeys)
      .set({
        encryptedApiKey,
        keyVersion: 1,
        label,
        updatedAt: nowIso,
      })
      .where(eq(userAiKeys.id, existing.id));
  } else {
    await db.insert(userAiKeys).values({
      id: keyId,
      userId: authUser.id,
      providerId,
      encryptedApiKey,
      keyVersion: 1,
      label,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  }

  await writeAuditLog(db, {
    actorId: authUser.id,
    action: "ai.byok_updated",
    targetType: "user_ai_key",
    targetId: keyId,
    metadata: { providerId },
    ipHash,
  });

  const summary: UserByokKeySummary = {
    id: keyId,
    providerId,
    label,
    last4: maskLast4(parsed.data.apiKey),
    updatedAt: nowIso,
  };

  return c.json({ key: summary }, 200);
});

aiRoutes.delete("/keys/:providerId", requireAuth, async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");
  const ipHash = c.get("ipHash");
  const providerId = c.req.param("providerId");

  const [existing] = await db
    .select({ id: userAiKeys.id })
    .from(userAiKeys)
    .where(
      and(
        eq(userAiKeys.userId, authUser.id),
        eq(userAiKeys.providerId, providerId),
      ),
    )
    .limit(1);

  if (!existing) {
    return c.json(
      { error: "登録済みの BYOK キーが見つかりません。", code: "NOT_FOUND" },
      404,
    );
  }

  await db.delete(userAiKeys).where(eq(userAiKeys.id, existing.id));

  await writeAuditLog(db, {
    actorId: authUser.id,
    action: "ai.byok_deleted",
    targetType: "user_ai_key",
    targetId: existing.id,
    metadata: { providerId },
    ipHash,
  });

  return c.json({ ok: true, providerId }, 200);
});

export { aiRoutes };
