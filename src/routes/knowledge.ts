import { Hono } from "hono";
import { and, desc, eq, ne } from "drizzle-orm";
import { z } from "zod";
import { knowledgeDocs, users } from "../db/schema.js";
import { writeAuditLog } from "../db/client.js";
import {
  DlpKeyUnavailableError,
  runFailClosedDlpCheck,
} from "../gatekeeper/dlp-service.js";
import { searchKnowledgeWithFts } from "../knowledge/search.js";
import {
  requireAuth,
  requireRoles,
  type AppContextEnv,
} from "../middleware/auth.js";
import type { ContextSensitivity } from "../config/types.js";
import type {
  KnowledgeDocDetail,
  KnowledgeDocSummary,
  KnowledgeStatus,
} from "../types/api.js";

const knowledgeRoutes = new Hono<AppContextEnv>();

knowledgeRoutes.use("*", requireAuth);

const createKnowledgeSchema = z.object({
  slug: z
    .string()
    .trim()
    .min(2)
    .max(80)
    .regex(/^[a-z0-9-]+$/, "slug は小文字英数字とハイフンのみ使用できます。")
    .optional(),
  title: z.string().trim().min(1).max(160),
  bodyMd: z.string().trim().min(1).max(50_000),
  tags: z.array(z.string().trim().min(1).max(32)).max(10).default([]),
  sensitivity: z.enum(["public", "internal_club"]).default("internal_club"),
  status: z.enum(["draft", "published", "archived"]).default("published"),
});

const updateKnowledgeSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  bodyMd: z.string().trim().min(1).max(50_000).optional(),
  tags: z.array(z.string().trim().min(1).max(32)).max(10).optional(),
  sensitivity: z.enum(["public", "internal_club"]).optional(),
  status: z.enum(["draft", "published", "archived"]).optional(),
});

function parseTags(rawJson: string): string[] {
  try {
    const parsed = JSON.parse(rawJson);
    return Array.isArray(parsed)
      ? parsed.filter((t): t is string => typeof t === "string")
      : [];
  } catch {
    return [];
  }
}

function makeSnippet(bodyMd: string): string {
  const plain = bodyMd.replace(/[#*_`>[\]]/g, " ").replace(/\s+/g, " ").trim();
  return plain.length > 180 ? `${plain.slice(0, 180)}…` : plain;
}

function makeAutoSlug(title: string): string {
  const base = title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const suffix = crypto.randomUUID().slice(0, 8);
  return base.length >= 2 ? `${base}-${suffix}` : `doc-${suffix}`;
}

function canEditKnowledge(
  user: { id: string; role: string },
  authorId: string,
): boolean {
  return (
    user.role === "advisor" ||
    user.role === "officer" ||
    user.id === authorId
  );
}

knowledgeRoutes.get("/", async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");

  const q = (c.req.query("q") ?? "").trim();
  const tagFilter = (
    c.req.query("tag") ??
    c.req.query("category") ??
    ""
  )
    .trim()
    .toLowerCase();
  const rawSensitivity = (
    c.req.query("sensitivity") ??
    c.req.query("visibility") ??
    ""
  ).trim();
  const sensitivityFilter: ContextSensitivity | null =
    rawSensitivity === "public" || rawSensitivity === "internal_club"
      ? rawSensitivity
      : null;
  const rawStatus = (c.req.query("status") ?? "").trim();
  const statusFilter: KnowledgeStatus | null =
    rawStatus === "draft" ||
    rawStatus === "published" ||
    rawStatus === "archived"
      ? rawStatus
      : null;

  const rawLimit = Number.parseInt(c.req.query("limit") ?? "30", 10);
  const rawOffset = Number.parseInt(c.req.query("offset") ?? "0", 10);
  const limit = Number.isInteger(rawLimit)
    ? Math.min(100, Math.max(1, rawLimit))
    : 30;
  const offset = Number.isInteger(rawOffset) ? Math.max(0, rawOffset) : 0;

  // Alumni are strictly restricted to public published knowledge
  const allowInternalClub = authUser.role !== "alumni";
  const effectiveStatus: KnowledgeStatus | null =
    authUser.role === "alumni" ? "published" : statusFilter;

  if (q.length > 0) {
    const fts = await searchKnowledgeWithFts(c.env.DB, {
      rawQuery: q,
      allowInternalClub,
      sensitivityFilter,
      statusFilter: effectiveStatus,
      limit: tagFilter ? 100 : limit,
      offset: tagFilter ? 0 : offset,
    });

    let docs: KnowledgeDocSummary[] = fts.rows.map((row) => ({
      id: row.id,
      slug: row.slug,
      title: row.title,
      snippet: makeSnippet(row.body_md),
      tags: parseTags(row.tags_json),
      sensitivity: row.sensitivity,
      status: row.status,
      authorId: row.author_id,
      authorHandle: row.author_handle,
      updatedBy: row.updated_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));

    if (tagFilter) {
      docs = docs.filter((d) =>
        d.tags.some((t) => t.toLowerCase() === tagFilter),
      );
      const total = docs.length;
      return c.json(
        {
          docs: docs.slice(offset, offset + limit),
          total,
          limit,
          offset,
          usedFts: fts.usedFts,
        },
        200,
      );
    }

    return c.json(
      {
        docs,
        total: docs.length,
        limit,
        offset,
        usedFts: fts.usedFts,
      },
      200,
    );
  }

  const conditions = [];
  if (!allowInternalClub) {
    conditions.push(eq(knowledgeDocs.sensitivity, "public"));
  } else if (sensitivityFilter) {
    conditions.push(eq(knowledgeDocs.sensitivity, sensitivityFilter));
  }

  if (effectiveStatus) {
    conditions.push(eq(knowledgeDocs.status, effectiveStatus));
  } else {
    conditions.push(ne(knowledgeDocs.status, "archived"));
  }

  const rows = await db
    .select({
      id: knowledgeDocs.id,
      slug: knowledgeDocs.slug,
      title: knowledgeDocs.title,
      bodyMd: knowledgeDocs.bodyMd,
      tagsJson: knowledgeDocs.tagsJson,
      sensitivity: knowledgeDocs.sensitivity,
      status: knowledgeDocs.status,
      authorId: knowledgeDocs.authorId,
      authorHandle: users.handle,
      updatedBy: knowledgeDocs.updatedBy,
      createdAt: knowledgeDocs.createdAt,
      updatedAt: knowledgeDocs.updatedAt,
    })
    .from(knowledgeDocs)
    .leftJoin(users, eq(knowledgeDocs.authorId, users.id))
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(knowledgeDocs.updatedAt));

  let docs: KnowledgeDocSummary[] = rows.map((row) => ({
    id: row.id,
    slug: row.slug,
    title: row.title,
    snippet: makeSnippet(row.bodyMd),
    tags: parseTags(row.tagsJson),
    sensitivity: row.sensitivity,
    status: row.status,
    authorId: row.authorId,
    authorHandle: row.authorHandle,
    updatedBy: row.updatedBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }));

  if (tagFilter) {
    docs = docs.filter((d) =>
      d.tags.some((t) => t.toLowerCase() === tagFilter),
    );
  }

  const total = docs.length;
  return c.json(
    {
      docs: docs.slice(offset, offset + limit),
      total,
      limit,
      offset,
      usedFts: false,
    },
    200,
  );
});

knowledgeRoutes.get("/:id", async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");
  const id = c.req.param("id");

  const [row] = await db
    .select({
      id: knowledgeDocs.id,
      slug: knowledgeDocs.slug,
      title: knowledgeDocs.title,
      bodyMd: knowledgeDocs.bodyMd,
      tagsJson: knowledgeDocs.tagsJson,
      sensitivity: knowledgeDocs.sensitivity,
      status: knowledgeDocs.status,
      authorId: knowledgeDocs.authorId,
      authorHandle: users.handle,
      updatedBy: knowledgeDocs.updatedBy,
      createdAt: knowledgeDocs.createdAt,
      updatedAt: knowledgeDocs.updatedAt,
    })
    .from(knowledgeDocs)
    .leftJoin(users, eq(knowledgeDocs.authorId, users.id))
    .where(eq(knowledgeDocs.id, id))
    .limit(1);

  if (!row) {
    return c.json({ error: "ナレッジ記事が見つかりません。", code: "NOT_FOUND" }, 404);
  }

  if (
    authUser.role === "alumni" &&
    (row.sensitivity !== "public" || row.status !== "published")
  ) {
    return c.json(
      { error: "この記事を閲覧する権限がありません。", code: "FORBIDDEN" },
      403,
    );
  }

  const doc: KnowledgeDocDetail = {
    id: row.id,
    slug: row.slug,
    title: row.title,
    snippet: makeSnippet(row.bodyMd),
    bodyMd: row.bodyMd,
    tags: parseTags(row.tagsJson),
    sensitivity: row.sensitivity,
    status: row.status,
    authorId: row.authorId,
    authorHandle: row.authorHandle,
    updatedBy: row.updatedBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    canEdit: canEditKnowledge(authUser, row.authorId),
  };

  return c.json({ doc }, 200);
});

knowledgeRoutes.post(
  "/",
  requireRoles("advisor", "officer", "member"),
  async (c) => {
    const authUser = c.get("authUser");
    const db = c.get("db");
    const ipHash = c.get("ipHash");

    const body = await c.req.json().catch(() => null);
    const parsed = createKnowledgeSchema.safeParse(body);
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

    // Fail-closed Layer 2 DLP before persisting knowledge
    try {
      const dlp = await runFailClosedDlpCheck(db, c.env, [
        parsed.data.title,
        parsed.data.bodyMd,
        ...parsed.data.tags,
      ]);
      if (dlp.raw.blocked) {
        await writeAuditLog(db, {
          actorId: authUser.id,
          action: "ai.dlp_blocked",
          targetType: "knowledge_doc",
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
    const slug = parsed.data.slug ?? makeAutoSlug(parsed.data.title);
    const nowIso = new Date().toISOString();

    const [dup] = await db
      .select({ id: knowledgeDocs.id })
      .from(knowledgeDocs)
      .where(eq(knowledgeDocs.slug, slug))
      .limit(1);
    if (dup) {
      return c.json(
        { error: "同じスラッグの記事が既に存在します。", code: "SLUG_CONFLICT" },
        409,
      );
    }

    await db.insert(knowledgeDocs).values({
      id,
      slug,
      title: parsed.data.title,
      bodyMd: parsed.data.bodyMd,
      tagsJson: JSON.stringify(parsed.data.tags),
      sensitivity: parsed.data.sensitivity,
      status: parsed.data.status,
      authorId: authUser.id,
      updatedBy: authUser.id,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await writeAuditLog(db, {
      actorId: authUser.id,
      action: "knowledge.created",
      targetType: "knowledge_doc",
      targetId: id,
      metadata: {
        slug,
        sensitivity: parsed.data.sensitivity,
        status: parsed.data.status,
      },
      ipHash,
    });

    const doc: KnowledgeDocDetail = {
      id,
      slug,
      title: parsed.data.title,
      snippet: makeSnippet(parsed.data.bodyMd),
      bodyMd: parsed.data.bodyMd,
      tags: parsed.data.tags,
      sensitivity: parsed.data.sensitivity,
      status: parsed.data.status,
      authorId: authUser.id,
      authorHandle: authUser.handle,
      updatedBy: authUser.id,
      createdAt: nowIso,
      updatedAt: nowIso,
      canEdit: true,
    };

    return c.json({ doc }, 201);
  },
);

knowledgeRoutes.patch("/:id", async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");
  const ipHash = c.get("ipHash");
  const id = c.req.param("id");

  const [existing] = await db
    .select()
    .from(knowledgeDocs)
    .where(eq(knowledgeDocs.id, id))
    .limit(1);

  if (!existing) {
    return c.json({ error: "ナレッジ記事が見つかりません。", code: "NOT_FOUND" }, 404);
  }

  if (!canEditKnowledge(authUser, existing.authorId)) {
    return c.json(
      { error: "この記事を編集する権限がありません。", code: "FORBIDDEN" },
      403,
    );
  }

  const body = await c.req.json().catch(() => null);
  const parsed = updateKnowledgeSchema.safeParse(body);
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
  const nextBodyMd = parsed.data.bodyMd ?? existing.bodyMd;
  const nextTags = parsed.data.tags ?? parseTags(existing.tagsJson);
  const nextSensitivity = parsed.data.sensitivity ?? existing.sensitivity;
  const nextStatus = parsed.data.status ?? existing.status;

  try {
    const dlp = await runFailClosedDlpCheck(db, c.env, [
      nextTitle,
      nextBodyMd,
      ...nextTags,
    ]);
    if (dlp.raw.blocked) {
      await writeAuditLog(db, {
        actorId: authUser.id,
        action: "ai.dlp_blocked",
        targetType: "knowledge_doc",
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

  const nowIso = new Date().toISOString();
  await db
    .update(knowledgeDocs)
    .set({
      title: nextTitle,
      bodyMd: nextBodyMd,
      tagsJson: JSON.stringify(nextTags),
      sensitivity: nextSensitivity,
      status: nextStatus,
      updatedBy: authUser.id,
      updatedAt: nowIso,
    })
    .where(eq(knowledgeDocs.id, id));

  await writeAuditLog(db, {
    actorId: authUser.id,
    action: "knowledge.updated",
    targetType: "knowledge_doc",
    targetId: id,
    metadata: { sensitivity: nextSensitivity, status: nextStatus },
    ipHash,
  });

  const [authorRow] = await db
    .select({ handle: users.handle })
    .from(users)
    .where(eq(users.id, existing.authorId))
    .limit(1);

  const doc: KnowledgeDocDetail = {
    id: existing.id,
    slug: existing.slug,
    title: nextTitle,
    snippet: makeSnippet(nextBodyMd),
    bodyMd: nextBodyMd,
    tags: nextTags,
    sensitivity: nextSensitivity,
    status: nextStatus,
    authorId: existing.authorId,
    authorHandle: authorRow?.handle ?? null,
    updatedBy: authUser.id,
    createdAt: existing.createdAt,
    updatedAt: nowIso,
    canEdit: true,
  };

  return c.json({ doc }, 200);
});

knowledgeRoutes.delete("/:id", async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");
  const ipHash = c.get("ipHash");
  const id = c.req.param("id");

  const [existing] = await db
    .select({ id: knowledgeDocs.id, authorId: knowledgeDocs.authorId })
    .from(knowledgeDocs)
    .where(eq(knowledgeDocs.id, id))
    .limit(1);

  if (!existing) {
    return c.json({ error: "ナレッジ記事が見つかりません。", code: "NOT_FOUND" }, 404);
  }

  if (!canEditKnowledge(authUser, existing.authorId)) {
    return c.json(
      { error: "この記事を削除する権限がありません。", code: "FORBIDDEN" },
      403,
    );
  }

  await db.delete(knowledgeDocs).where(eq(knowledgeDocs.id, id));

  await writeAuditLog(db, {
    actorId: authUser.id,
    action: "knowledge.deleted",
    targetType: "knowledge_doc",
    targetId: id,
    ipHash,
  });

  return c.json({ ok: true, id }, 200);
});

export { knowledgeRoutes };
