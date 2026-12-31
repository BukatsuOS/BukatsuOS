import { Hono } from "hono";
import { and, asc, desc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  memberPiiFields,
  piiCategories,
  piiCategoryGrants,
  users,
} from "../db/schema.js";
import { writeAuditLog } from "../db/client.js";
import {
  isGrantActive,
  parseAllowedRoles,
  resolveCategoryAccess,
} from "../auth/rbac.js";
import {
  decryptField,
  encryptField,
  importAesGcmKey,
} from "../gatekeeper/crypto.js";
import {
  requireAuth,
  requireRoles,
  type AppContextEnv,
} from "../middleware/auth.js";
import type {
  CategoryGrantView,
  DirectoryCategoryView,
  MemberCategoryData,
  MemberPiiFieldItem,
  PublicMemberProfile,
} from "../types/api.js";

const directoryRoutes = new Hono<AppContextEnv>();

directoryRoutes.use("*", requireAuth);

const upsertPiiSchema = z.object({
  fields: z
    .array(
      z.object({
        fieldKey: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .regex(
            /^[a-zA-Z0-9_.-]+$/,
            "fieldKey は英数字と _ . - のみ使用できます。",
          ),
        fieldLabel: z.string().trim().min(1).max(80),
        value: z.string().max(2000),
      }),
    )
    .min(1)
    .max(30),
  reason: z.string().trim().max(200).optional(),
});

const createGrantSchema = z.object({
  userId: z.string().trim().min(1).max(64),
  categoryId: z.string().trim().min(1).max(64),
  canRead: z.boolean().default(true),
  canWrite: z.boolean().default(false),
  expiresAt: z
    .string()
    .datetime({ offset: true })
    .nullable()
    .optional(),
  reason: z.string().trim().max(200).optional(),
});

function buildPiiAad(
  userId: string,
  categoryId: string,
  fieldKey: string,
): string {
  return `${userId}:${categoryId}:${fieldKey}`;
}

directoryRoutes.get("/categories", async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");

  const [catRows, grantRows] = await Promise.all([
    db.select().from(piiCategories).orderBy(asc(piiCategories.id)),
    db
      .select()
      .from(piiCategoryGrants)
      .where(eq(piiCategoryGrants.userId, authUser.id)),
  ]);

  const activeGrantsByCategory = new Map(
    grantRows
      .filter((g) => isGrantActive(g))
      .map((g) => [g.categoryId, g] as const),
  );

  const categories: DirectoryCategoryView[] = catRows.map((cat) => {
    const allowedRoles = parseAllowedRoles(cat.allowedRoles);
    const activeGrant = activeGrantsByCategory.get(cat.id) ?? null;
    const accessOthers = resolveCategoryAccess({
      actorId: authUser.id,
      actorRole: authUser.role,
      targetUserId: "__other__",
      sensitivity: cat.sensitivity,
      allowedRoles,
      activeGrant,
    });

    return {
      id: cat.id,
      label: cat.label,
      description: cat.description,
      sensitivity: cat.sensitivity,
      encryptAtRest: cat.encryptAtRest,
      allowedRoles,
      includeInDlpNameGuard: cat.includeInDlpNameGuard,
      canReadOthers: accessOthers.canRead,
      canWriteOthers: accessOthers.canWrite,
      canEditSelf: true,
    };
  });

  return c.json({ categories }, 200);
});

directoryRoutes.get("/members", async (c) => {
  const db = c.get("db");
  const q = (c.req.query("q") ?? "").trim().toLowerCase();
  const roleFilter = (c.req.query("role") ?? "").trim();
  const statusFilter = (c.req.query("status") ?? "").trim();

  // Strictly select public profile columns only — ZERO sensitive PII here.
  const rows = await db
    .select({
      id: users.id,
      handle: users.handle,
      role: users.role,
      grade: users.grade,
      graduationYear: users.graduationYear,
      team: users.team,
      githubUsername: users.githubUsername,
      avatarUrl: users.avatarUrl,
      status: users.status,
      createdAt: users.createdAt,
    })
    .from(users)
    .orderBy(asc(users.role), asc(users.handle));

  const members: PublicMemberProfile[] = rows.filter((m) => {
    if (roleFilter && m.role !== roleFilter) return false;
    if (statusFilter && m.status !== statusFilter) return false;
    if (q) {
      const hay = [m.handle, m.team ?? "", m.githubUsername ?? ""]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  return c.json({ members }, 200);
});

directoryRoutes.get("/members/:id", async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");
  const ipHash = c.get("ipHash");
  const targetUserId = c.req.param("id");

  const [memberRow] = await db
    .select({
      id: users.id,
      handle: users.handle,
      role: users.role,
      grade: users.grade,
      graduationYear: users.graduationYear,
      team: users.team,
      githubUsername: users.githubUsername,
      avatarUrl: users.avatarUrl,
      status: users.status,
      createdAt: users.createdAt,
    })
    .from(users)
    .where(eq(users.id, targetUserId))
    .limit(1);

  if (!memberRow) {
    return c.json({ error: "部員が見つかりません。", code: "NOT_FOUND" }, 404);
  }

  const isSelf = authUser.id === targetUserId;

  const [catRows, actorGrants, piiRows] = await Promise.all([
    db.select().from(piiCategories).orderBy(asc(piiCategories.id)),
    isSelf
      ? Promise.resolve([])
      : db
          .select()
          .from(piiCategoryGrants)
          .where(eq(piiCategoryGrants.userId, authUser.id)),
    db
      .select()
      .from(memberPiiFields)
      .where(eq(memberPiiFields.userId, targetUserId))
      .orderBy(asc(memberPiiFields.fieldKey)),
  ]);

  const activeGrantsByCategory = new Map(
    actorGrants
      .filter((g) => isGrantActive(g))
      .map((g) => [g.categoryId, g] as const),
  );

  const fieldsByCategory = new Map<string, typeof piiRows>();
  for (const row of piiRows) {
    const list = fieldsByCategory.get(row.categoryId) ?? [];
    list.push(row);
    fieldsByCategory.set(row.categoryId, list);
  }

  let aesKey: CryptoKey | null = null;
  const ensureAesKey = async (): Promise<CryptoKey> => {
    if (aesKey) return aesKey;
    const masterKey = c.env?.PII_MASTER_KEY;
    if (!masterKey) {
      throw new Error("PII_MASTER_KEY secret is not configured.");
    }
    aesKey = await importAesGcmKey(masterKey);
    return aesKey;
  };

  const categories: MemberCategoryData[] = [];

  for (const cat of catRows) {
    const allowedRoles = parseAllowedRoles(cat.allowedRoles);
    const activeGrant = activeGrantsByCategory.get(cat.id) ?? null;

    const access = resolveCategoryAccess({
      actorId: authUser.id,
      actorRole: authUser.role,
      targetUserId,
      sensitivity: cat.sensitivity,
      allowedRoles,
      activeGrant,
    });

    const accessOthers = resolveCategoryAccess({
      actorId: authUser.id,
      actorRole: authUser.role,
      targetUserId: "__other__",
      sensitivity: cat.sensitivity,
      allowedRoles,
      activeGrant,
    });

    const categoryView: DirectoryCategoryView = {
      id: cat.id,
      label: cat.label,
      description: cat.description,
      sensitivity: cat.sensitivity,
      encryptAtRest: cat.encryptAtRest,
      allowedRoles,
      includeInDlpNameGuard: cat.includeInDlpNameGuard,
      canReadOthers: accessOthers.canRead,
      canWriteOthers: accessOthers.canWrite,
      canEditSelf: true,
    };

    if (!access.canRead) {
      categories.push({
        category: categoryView,
        accessible: false,
        canWrite: false,
        fields: [],
      });
      continue;
    }

    const rawFields = fieldsByCategory.get(cat.id) ?? [];
    const decryptedFields: MemberPiiFieldItem[] = [];

    for (const field of rawFields) {
      let value: string;
      if (cat.encryptAtRest) {
        const key = await ensureAesKey();
        value = await decryptField(
          field.ciphertext,
          key,
          buildPiiAad(targetUserId, cat.id, field.fieldKey),
        );
      } else {
        value = field.ciphertext;
      }

      decryptedFields.push({
        fieldKey: field.fieldKey,
        fieldLabel: field.fieldLabel,
        value,
        updatedAt: field.updatedAt,
      });
    }

    // Mandatory audit log whenever reading another member's non-public category
    if (!isSelf && cat.sensitivity !== "public") {
      await writeAuditLog(db, {
        actorId: authUser.id,
        action: "pii.read",
        targetType: "member_pii_field",
        targetId: targetUserId,
        categoryId: cat.id,
        metadata: {
          fieldCount: decryptedFields.length,
          viaGrant: Boolean(activeGrant),
        },
        ipHash,
      });
    }

    categories.push({
      category: categoryView,
      accessible: true,
      canWrite: access.canWrite,
      fields: decryptedFields,
    });
  }

  return c.json(
    {
      member: memberRow,
      isSelf,
      categories,
    },
    200,
  );
});

directoryRoutes.put("/members/:id/pii/:categoryId", async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");
  const ipHash = c.get("ipHash");
  const targetUserId = c.req.param("id");
  const categoryId = c.req.param("categoryId");

  const body = await c.req.json().catch(() => null);
  const parsed = upsertPiiSchema.safeParse(body);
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

  const [[targetUser], [category]] = await Promise.all([
    db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, targetUserId))
      .limit(1),
    db
      .select()
      .from(piiCategories)
      .where(eq(piiCategories.id, categoryId))
      .limit(1),
  ]);

  if (!targetUser) {
    return c.json({ error: "部員が見つかりません。", code: "NOT_FOUND" }, 404);
  }
  if (!category) {
    return c.json(
      { error: "指定された個人情報カテゴリが見つかりません。", code: "CATEGORY_NOT_FOUND" },
      404,
    );
  }

  const isSelf = authUser.id === targetUserId;
  let activeGrant: { canRead: boolean; canWrite: boolean } | null = null;
  if (!isSelf && authUser.role === "officer") {
    const [grantRow] = await db
      .select()
      .from(piiCategoryGrants)
      .where(
        and(
          eq(piiCategoryGrants.userId, authUser.id),
          eq(piiCategoryGrants.categoryId, categoryId),
        ),
      )
      .limit(1);
    if (grantRow && isGrantActive(grantRow)) {
      activeGrant = {
        canRead: grantRow.canRead,
        canWrite: grantRow.canWrite,
      };
    }
  }

  const access = resolveCategoryAccess({
    actorId: authUser.id,
    actorRole: authUser.role,
    targetUserId,
    sensitivity: category.sensitivity,
    allowedRoles: parseAllowedRoles(category.allowedRoles),
    activeGrant,
  });

  if (!access.canWrite) {
    return c.json(
      {
        error: "このカテゴリの個人情報を編集する権限がありません。",
        code: "FORBIDDEN",
      },
      403,
    );
  }

  let aesKey: CryptoKey | null = null;
  if (category.encryptAtRest) {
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
    aesKey = await importAesGcmKey(masterKey);
  }

  const nowIso = new Date().toISOString();
  const publicUpdates: {
    handle?: string;
    team?: string | null;
    githubUsername?: string | null;
    grade?: number | null;
    updatedAt?: string;
  } = {};

  for (const item of parsed.data.fields) {
    const trimmedValue = item.value.trim();
    const storedValue =
      category.encryptAtRest && aesKey
        ? await encryptField(
            trimmedValue,
            aesKey,
            buildPiiAad(targetUserId, categoryId, item.fieldKey),
          )
        : trimmedValue;

    await db
      .insert(memberPiiFields)
      .values({
        id: crypto.randomUUID(),
        userId: targetUserId,
        categoryId,
        fieldKey: item.fieldKey,
        fieldLabel: item.fieldLabel,
        ciphertext: storedValue,
        keyVersion: 1,
        updatedBy: authUser.id,
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      .onConflictDoUpdate({
        target: [
          memberPiiFields.userId,
          memberPiiFields.categoryId,
          memberPiiFields.fieldKey,
        ],
        set: {
          fieldLabel: item.fieldLabel,
          ciphertext: storedValue,
          keyVersion: 1,
          updatedBy: authUser.id,
          updatedAt: nowIso,
        },
      });

    if (categoryId === "public_profile") {
      if (item.fieldKey === "handle" && trimmedValue) {
        publicUpdates.handle = trimmedValue;
      } else if (item.fieldKey === "team") {
        publicUpdates.team = trimmedValue || null;
      } else if (item.fieldKey === "github_username") {
        publicUpdates.githubUsername = trimmedValue || null;
      } else if (item.fieldKey === "grade") {
        const parsedGrade = Number.parseInt(trimmedValue, 10);
        publicUpdates.grade =
          Number.isInteger(parsedGrade) && parsedGrade >= 1 && parsedGrade <= 6
            ? parsedGrade
            : null;
      }
    }
  }

  if (categoryId === "public_profile" && Object.keys(publicUpdates).length > 0) {
    publicUpdates.updatedAt = nowIso;
    await db
      .update(users)
      .set(publicUpdates)
      .where(eq(users.id, targetUserId));
  }

  // Record audit log with metadata ONLY — NEVER store plaintext PII values!
  await writeAuditLog(db, {
    actorId: authUser.id,
    action: "pii.write",
    targetType: "member_pii_field",
    targetId: targetUserId,
    categoryId,
    metadata: {
      isSelf,
      fieldKeys: parsed.data.fields.map((f) => f.fieldKey),
      fieldCount: parsed.data.fields.length,
      encrypted: category.encryptAtRest,
      reason: parsed.data.reason ?? null,
    },
    ipHash,
  });

  return c.json(
    {
      ok: true as const,
      categoryId,
      updatedCount: parsed.data.fields.length,
      encrypted: category.encryptAtRest,
    },
    200,
  );
});

directoryRoutes.get("/grants", requireRoles("advisor"), async (c) => {
  const db = c.get("db");

  const [grantRows, userRows, catRows] = await Promise.all([
    db
      .select()
      .from(piiCategoryGrants)
      .orderBy(desc(piiCategoryGrants.createdAt)),
    db
      .select({ id: users.id, handle: users.handle, role: users.role })
      .from(users),
    db
      .select({ id: piiCategories.id, label: piiCategories.label })
      .from(piiCategories),
  ]);

  const userMap = new Map(userRows.map((u) => [u.id, u] as const));
  const catMap = new Map(catRows.map((cat) => [cat.id, cat.label] as const));

  const grants: CategoryGrantView[] = grantRows.map((g) => {
    const grantee = userMap.get(g.userId);
    const grantor = userMap.get(g.grantedBy);
    return {
      id: g.id,
      userId: g.userId,
      userHandle: grantee?.handle ?? null,
      userRole: grantee?.role ?? null,
      categoryId: g.categoryId,
      categoryLabel: catMap.get(g.categoryId) ?? null,
      canRead: g.canRead,
      canWrite: g.canWrite,
      grantedBy: g.grantedBy,
      grantedByHandle: grantor?.handle ?? null,
      expiresAt: g.expiresAt,
      createdAt: g.createdAt,
      active: isGrantActive(g),
    };
  });

  return c.json({ grants }, 200);
});

directoryRoutes.post("/grants", requireRoles("advisor"), async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");
  const ipHash = c.get("ipHash");

  const body = await c.req.json().catch(() => null);
  const parsed = createGrantSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: "権限付与の入力内容が不正です。",
        code: "VALIDATION_ERROR",
        issues: parsed.error.issues.map((i) => i.message),
      },
      400,
    );
  }

  const [[targetUser], [category]] = await Promise.all([
    db
      .select({ id: users.id, handle: users.handle, role: users.role })
      .from(users)
      .where(eq(users.id, parsed.data.userId))
      .limit(1),
    db
      .select({ id: piiCategories.id, label: piiCategories.label })
      .from(piiCategories)
      .where(eq(piiCategories.id, parsed.data.categoryId))
      .limit(1),
  ]);

  if (!targetUser) {
    return c.json(
      { error: "対象ユーザーが見つかりません。", code: "USER_NOT_FOUND" },
      404,
    );
  }
  if (targetUser.role !== "officer") {
    return c.json(
      {
        error:
          "個人情報カテゴリの一時権限委譲は幹部 (officer) ロールのユーザーのみ対象にできます。",
        code: "INVALID_GRANTEE_ROLE",
      },
      400,
    );
  }
  if (!category) {
    return c.json(
      { error: "指定されたカテゴリが見つかりません。", code: "CATEGORY_NOT_FOUND" },
      404,
    );
  }

  const nowIso = new Date().toISOString();
  const expiresAt = parsed.data.expiresAt ?? null;
  const canRead = parsed.data.canRead || parsed.data.canWrite;
  const canWrite = parsed.data.canWrite;

  const [existing] = await db
    .select({ id: piiCategoryGrants.id })
    .from(piiCategoryGrants)
    .where(
      and(
        eq(piiCategoryGrants.userId, targetUser.id),
        eq(piiCategoryGrants.categoryId, category.id),
      ),
    )
    .limit(1);

  const grantId = existing?.id ?? crypto.randomUUID();

  if (existing) {
    await db
      .update(piiCategoryGrants)
      .set({
        canRead,
        canWrite,
        grantedBy: authUser.id,
        expiresAt,
      })
      .where(eq(piiCategoryGrants.id, existing.id));
  } else {
    await db.insert(piiCategoryGrants).values({
      id: grantId,
      userId: targetUser.id,
      categoryId: category.id,
      canRead,
      canWrite,
      grantedBy: authUser.id,
      expiresAt,
      createdAt: nowIso,
    });
  }

  await writeAuditLog(db, {
    actorId: authUser.id,
    action: "pii.grant_created",
    targetType: "pii_category_grant",
    targetId: grantId,
    categoryId: category.id,
    metadata: {
      granteeUserId: targetUser.id,
      canRead,
      canWrite,
      expiresAt,
      reason: parsed.data.reason ?? null,
    },
    ipHash,
  });

  const grant: CategoryGrantView = {
    id: grantId,
    userId: targetUser.id,
    userHandle: targetUser.handle,
    userRole: targetUser.role,
    categoryId: category.id,
    categoryLabel: category.label,
    canRead,
    canWrite,
    grantedBy: authUser.id,
    grantedByHandle: authUser.handle,
    expiresAt,
    createdAt: nowIso,
    active: isGrantActive({ expiresAt }),
  };

  return c.json({ grant }, 201);
});

directoryRoutes.delete("/grants/:id", requireRoles("advisor"), async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");
  const ipHash = c.get("ipHash");
  const grantId = c.req.param("id");

  const [existing] = await db
    .select()
    .from(piiCategoryGrants)
    .where(eq(piiCategoryGrants.id, grantId))
    .limit(1);

  if (!existing) {
    return c.json(
      { error: "権限付与レコードが見つかりません。", code: "NOT_FOUND" },
      404,
    );
  }

  await db
    .delete(piiCategoryGrants)
    .where(eq(piiCategoryGrants.id, grantId));

  await writeAuditLog(db, {
    actorId: authUser.id,
    action: "pii.grant_revoked",
    targetType: "pii_category_grant",
    targetId: grantId,
    categoryId: existing.categoryId,
    metadata: { granteeUserId: existing.userId },
    ipHash,
  });

  return c.json({ ok: true, id: grantId }, 200);
});

export { directoryRoutes };
