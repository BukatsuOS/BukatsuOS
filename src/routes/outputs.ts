import { Hono } from "hono";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { outputs, users, workspaceMembers, workspaces } from "../db/schema.js";
import { writeAuditLog } from "../db/client.js";
import {
  DlpKeyUnavailableError,
  runFailClosedDlpCheck,
} from "../gatekeeper/dlp-service.js";
import { requireAuth, type AppContextEnv } from "../middleware/auth.js";
import type { OutputItem, OutputVisibility } from "../types/api.js";
import type { ClubRole } from "../config/types.js";

const outputsRoutes = new Hono<AppContextEnv>();

outputsRoutes.use("*", requireAuth);

const createOutputSchema = z.object({
  workspaceId: z.string().trim().min(1).max(64).nullable().optional(),
  title: z.string().trim().min(1).max(160),
  contentMd: z.string().trim().min(1).max(50_000),
  outputType: z
    .enum(["document", "summary", "report", "checklist"])
    .default("document"),
  visibility: z
    .enum(["private", "workspace", "club", "public_link"])
    .default("club"),
});

const updateOutputSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  contentMd: z.string().trim().min(1).max(50_000).optional(),
  outputType: z
    .enum(["document", "summary", "report", "checklist"])
    .optional(),
  visibility: z
    .enum(["private", "workspace", "club", "public_link"])
    .optional(),
});

async function getUserWorkspaceIds(
  db: ReturnType<AppContextEnv["Variables"]["db"]["select"]> extends never
    ? never
    : AppContextEnv["Variables"]["db"],
  userId: string,
): Promise<Set<string>> {
  const [owned, memberOf] = await Promise.all([
    db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.ownerId, userId)),
    db
      .select({ id: workspaceMembers.workspaceId })
      .from(workspaceMembers)
      .where(eq(workspaceMembers.userId, userId)),
  ]);
  const ids = new Set<string>();
  for (const r of owned) ids.add(r.id);
  for (const r of memberOf) ids.add(r.id);
  return ids;
}

function canViewOutput(
  user: { id: string; role: ClubRole },
  output: {
    visibility: OutputVisibility;
    workspaceId: string | null;
    createdBy: string;
  },
  userWorkspaceIds: ReadonlySet<string>,
): boolean {
  if (output.createdBy === user.id) return true;
  if (output.visibility === "private") return false;
  if (output.visibility === "public_link") return true;
  if (output.visibility === "club") {
    return user.role !== "alumni";
  }
  if (output.visibility === "workspace") {
    return Boolean(output.workspaceId && userWorkspaceIds.has(output.workspaceId));
  }
  return false;
}

function canEditOutput(
  user: { id: string; role: ClubRole },
  output: { visibility: OutputVisibility; createdBy: string },
): boolean {
  if (output.createdBy === user.id) return true;
  if (output.visibility === "private") return false;
  return user.role === "advisor" || user.role === "officer";
}

outputsRoutes.get("/", async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");

  const workspaceId = (c.req.query("workspaceId") ?? "").trim();
  const rawVis = (c.req.query("visibility") ?? "").trim();
  const visFilter: OutputVisibility | null =
    rawVis === "public"
      ? "public_link"
      : rawVis === "private" ||
          rawVis === "workspace" ||
          rawVis === "club" ||
          rawVis === "public_link"
        ? rawVis
        : null;
  const q = (c.req.query("q") ?? "").trim().toLowerCase();

  const [userWorkspaceIds, rows] = await Promise.all([
    getUserWorkspaceIds(db, authUser.id),
    db
      .select({
        id: outputs.id,
        workspaceId: outputs.workspaceId,
        title: outputs.title,
        contentMd: outputs.contentMd,
        outputType: outputs.outputType,
        visibility: outputs.visibility,
        shareSlug: outputs.shareSlug,
        createdBy: outputs.createdBy,
        createdByHandle: users.handle,
        createdAt: outputs.createdAt,
        updatedAt: outputs.updatedAt,
      })
      .from(outputs)
      .leftJoin(users, eq(outputs.createdBy, users.id))
      .orderBy(desc(outputs.updatedAt)),
  ]);

  const items: OutputItem[] = rows
    .filter((row) => {
      if (!canViewOutput(authUser, row, userWorkspaceIds)) return false;
      if (workspaceId && row.workspaceId !== workspaceId) return false;
      if (visFilter && row.visibility !== visFilter) return false;
      if (q) {
        const hay = `${row.title}\n${row.contentMd}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .map((row) => ({
      ...row,
      canEdit: canEditOutput(authUser, row),
    }));

  return c.json({ outputs: items }, 200);
});

outputsRoutes.get("/:id", async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");
  const id = c.req.param("id");

  const [userWorkspaceIds, rows] = await Promise.all([
    getUserWorkspaceIds(db, authUser.id),
    db
      .select({
        id: outputs.id,
        workspaceId: outputs.workspaceId,
        title: outputs.title,
        contentMd: outputs.contentMd,
        outputType: outputs.outputType,
        visibility: outputs.visibility,
        shareSlug: outputs.shareSlug,
        createdBy: outputs.createdBy,
        createdByHandle: users.handle,
        createdAt: outputs.createdAt,
        updatedAt: outputs.updatedAt,
      })
      .from(outputs)
      .leftJoin(users, eq(outputs.createdBy, users.id))
      .where(eq(outputs.id, id))
      .limit(1),
  ]);

  const row = rows[0];
  if (!row) {
    return c.json({ error: "Output が見つかりません。", code: "NOT_FOUND" }, 404);
  }

  if (!canViewOutput(authUser, row, userWorkspaceIds)) {
    return c.json(
      { error: "この Output を閲覧する権限がありません。", code: "FORBIDDEN" },
      403,
    );
  }

  return c.json(
    {
      output: {
        ...row,
        canEdit: canEditOutput(authUser, row),
      },
    },
    200,
  );
});

outputsRoutes.post("/", async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");
  const ipHash = c.get("ipHash");

  const body = await c.req.json().catch(() => null);
  const parsed = createOutputSchema.safeParse(body);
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

  if (authUser.role === "alumni" && parsed.data.visibility === "club") {
    return c.json(
      {
        error: "OB/OG ロールでは部内限定 (club) の Output を作成できません。",
        code: "FORBIDDEN",
      },
      403,
    );
  }

  if (parsed.data.workspaceId) {
    const userWorkspaceIds = await getUserWorkspaceIds(db, authUser.id);
    if (!userWorkspaceIds.has(parsed.data.workspaceId)) {
      return c.json(
        {
          error: "指定されたワークスペースにアクセス権がありません。",
          code: "FORBIDDEN",
        },
        403,
      );
    }
  } else if (parsed.data.visibility === "workspace") {
    return c.json(
      {
        error: "visibility='workspace' には workspaceId の指定が必要です。",
        code: "VALIDATION_ERROR",
      },
      400,
    );
  }

  try {
    const dlp = await runFailClosedDlpCheck(db, c.env, [
      parsed.data.title,
      parsed.data.contentMd,
    ]);
    if (dlp.raw.blocked) {
      await writeAuditLog(db, {
        actorId: authUser.id,
        action: "ai.dlp_blocked",
        targetType: "output",
        metadata: { detectionKinds: dlp.detectionKinds, operation: "create" },
        ipHash,
      });
      return c.json(
        {
          error:
            dlp.clientSafe.userMessage ??
            "個人情報が含まれている可能性があるため保存をブロックしました。",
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
            "暗号化マスター鍵 (PII_MASTER_KEY) が未設定のため、安全のため保存前 DLP チェックを停止しています。",
          code: "DLP_UNAVAILABLE",
        },
        503,
      );
    }
    throw err;
  }

  const id = crypto.randomUUID();
  const shareSlug =
    parsed.data.visibility === "public_link"
      ? crypto.randomUUID().slice(0, 12)
      : null;
  const nowIso = new Date().toISOString();

  await db.insert(outputs).values({
    id,
    workspaceId: parsed.data.workspaceId ?? null,
    title: parsed.data.title,
    contentMd: parsed.data.contentMd,
    outputType: parsed.data.outputType,
    visibility: parsed.data.visibility,
    shareSlug,
    createdBy: authUser.id,
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  await writeAuditLog(db, {
    actorId: authUser.id,
    action: "output.created",
    targetType: "output",
    targetId: id,
    metadata: {
      visibility: parsed.data.visibility,
      outputType: parsed.data.outputType,
    },
    ipHash,
  });

  const output: OutputItem = {
    id,
    workspaceId: parsed.data.workspaceId ?? null,
    title: parsed.data.title,
    contentMd: parsed.data.contentMd,
    outputType: parsed.data.outputType,
    visibility: parsed.data.visibility,
    shareSlug,
    createdBy: authUser.id,
    createdByHandle: authUser.handle,
    canEdit: true,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  return c.json({ output }, 201);
});

outputsRoutes.patch("/:id", async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");
  const ipHash = c.get("ipHash");
  const id = c.req.param("id");

  const [existing] = await db
    .select()
    .from(outputs)
    .where(eq(outputs.id, id))
    .limit(1);

  if (!existing) {
    return c.json({ error: "Output が見つかりません。", code: "NOT_FOUND" }, 404);
  }

  if (!canEditOutput(authUser, existing)) {
    return c.json(
      { error: "この Output を編集する権限がありません。", code: "FORBIDDEN" },
      403,
    );
  }

  const body = await c.req.json().catch(() => null);
  const parsed = updateOutputSchema.safeParse(body);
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

  const nextTitle = parsed.data.title ?? existing.title;
  const nextContentMd = parsed.data.contentMd ?? existing.contentMd;
  const nextType = parsed.data.outputType ?? existing.outputType;
  const nextVisibility = parsed.data.visibility ?? existing.visibility;

  if (authUser.role === "alumni" && nextVisibility === "club") {
    return c.json(
      {
        error: "OB/OG ロールでは部内限定 (club) の Output に変更できません。",
        code: "FORBIDDEN",
      },
      403,
    );
  }

  if (nextVisibility === "workspace" && !existing.workspaceId) {
    return c.json(
      {
        error: "ワークスペースに紐づかない Output は workspace 可視性に変更できません。",
        code: "VALIDATION_ERROR",
      },
      400,
    );
  }

  try {
    const dlp = await runFailClosedDlpCheck(db, c.env, [
      nextTitle,
      nextContentMd,
    ]);
    if (dlp.raw.blocked) {
      await writeAuditLog(db, {
        actorId: authUser.id,
        action: "ai.dlp_blocked",
        targetType: "output",
        targetId: id,
        metadata: { detectionKinds: dlp.detectionKinds, operation: "update" },
        ipHash,
      });
      return c.json(
        {
          error:
            dlp.clientSafe.userMessage ??
            "個人情報が含まれている可能性があるため更新をブロックしました。",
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
            "暗号化マスター鍵 (PII_MASTER_KEY) が未設定のため、安全のため保存前 DLP チェックを停止しています。",
          code: "DLP_UNAVAILABLE",
        },
        503,
      );
    }
    throw err;
  }

  const shareSlug =
    nextVisibility === "public_link"
      ? (existing.shareSlug ?? crypto.randomUUID().slice(0, 12))
      : existing.shareSlug;
  const nowIso = new Date().toISOString();

  await db
    .update(outputs)
    .set({
      title: nextTitle,
      contentMd: nextContentMd,
      outputType: nextType,
      visibility: nextVisibility,
      shareSlug,
      updatedAt: nowIso,
    })
    .where(eq(outputs.id, id));

  await writeAuditLog(db, {
    actorId: authUser.id,
    action: "output.updated",
    targetType: "output",
    targetId: id,
    metadata: { visibility: nextVisibility, outputType: nextType },
    ipHash,
  });

  const [creatorRow] = await db
    .select({ handle: users.handle })
    .from(users)
    .where(eq(users.id, existing.createdBy))
    .limit(1);

  return c.json(
    {
      output: {
        id: existing.id,
        workspaceId: existing.workspaceId,
        title: nextTitle,
        contentMd: nextContentMd,
        outputType: nextType,
        visibility: nextVisibility,
        shareSlug,
        createdBy: existing.createdBy,
        createdByHandle: creatorRow?.handle ?? null,
        canEdit: true,
        createdAt: existing.createdAt,
        updatedAt: nowIso,
      },
    },
    200,
  );
});

outputsRoutes.delete("/:id", async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");
  const ipHash = c.get("ipHash");
  const id = c.req.param("id");

  const [existing] = await db
    .select({
      id: outputs.id,
      visibility: outputs.visibility,
      createdBy: outputs.createdBy,
    })
    .from(outputs)
    .where(eq(outputs.id, id))
    .limit(1);

  if (!existing) {
    return c.json({ error: "Output が見つかりません。", code: "NOT_FOUND" }, 404);
  }

  if (!canEditOutput(authUser, existing)) {
    return c.json(
      { error: "この Output を削除する権限がありません。", code: "FORBIDDEN" },
      403,
    );
  }

  await db.delete(outputs).where(eq(outputs.id, id));

  await writeAuditLog(db, {
    actorId: authUser.id,
    action: "output.deleted",
    targetType: "output",
    targetId: id,
    ipHash,
  });

  return c.json({ ok: true, id }, 200);
});

export { outputsRoutes };
