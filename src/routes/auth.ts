import { Hono } from "hono";
import { and, desc, eq, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import bukatsuConfig from "../../bukatsu.config.js";
import { inviteLinks, users } from "../db/schema.js";
import { writeAuditLog } from "../db/client.js";
import { hashPassword, verifyPassword } from "../auth/password.js";
import {
  buildClearSessionCookie,
  buildSessionCookie,
  checkRateLimit,
  createSession,
  deleteSession,
  generateOpaqueToken,
} from "../auth/session.js";
import { canInviteRole, getUserPermissions } from "../auth/rbac.js";
import { sha256Hex } from "../gatekeeper/crypto.js";
import {
  requireAuth,
  requireRoles,
  type AppContextEnv,
} from "../middleware/auth.js";
import type { AuthUser, InviteSummary } from "../types/api.js";

const authRoutes = new Hono<AppContextEnv>();

const loginSchema = z.object({
  loginId: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(128),
});

const createInviteSchema = z.object({
  role: z.enum(["advisor", "officer", "member", "alumni"]).default("member"),
  maxUses: z.number().int().min(1).max(100).default(1),
  expiresInHours: z.number().int().min(1).max(720).default(72),
});

const registerSchema = z.object({
  inviteToken: z.string().trim().min(16).max(256),
  loginId: z
    .string()
    .trim()
    .min(3)
    .max(40)
    .regex(
      /^[a-zA-Z0-9._-]+$/,
      "ログインIDは英数字と . _ - のみ使用できます。",
    ),
  password: z
    .string()
    .min(10, "パスワードは10文字以上で設定してください。")
    .max(128),
  handle: z.string().trim().min(1).max(40),
  grade: z.number().int().min(1).max(6).nullable().optional(),
  team: z.string().trim().max(40).nullable().optional(),
  githubUsername: z
    .string()
    .trim()
    .max(39)
    .regex(/^[a-zA-Z0-9-]*$/, "GitHubユーザー名の形式が不正です。")
    .nullable()
    .optional(),
});

// Precomputed dummy PBKDF2 hash used to equalize timing when a loginId does not exist
const DUMMY_PASSWORD_HASH =
  "pbkdf2_sha256$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

function toAuthUser(row: {
  id: string;
  loginId: string;
  handle: string;
  role: "advisor" | "officer" | "member" | "alumni";
  grade: number | null;
  graduationYear: number | null;
  team: string | null;
  githubUsername: string | null;
  avatarUrl: string | null;
  status: "active" | "alumni" | "suspended";
}): AuthUser {
  return {
    id: row.id,
    loginId: row.loginId,
    handle: row.handle,
    role: row.role,
    grade: row.grade,
    graduationYear: row.graduationYear,
    team: row.team,
    githubUsername: row.githubUsername,
    avatarUrl: row.avatarUrl,
    status: row.status,
  };
}

function isInviteActive(inv: {
  revokedAt: string | null;
  expiresAt: string;
  usedCount: number;
  maxUses: number;
}): boolean {
  return (
    !inv.revokedAt &&
    Date.parse(inv.expiresAt) > Date.now() &&
    inv.usedCount < inv.maxUses
  );
}

authRoutes.post("/login", async (c) => {
  if (!c.env?.KV || !c.env?.DB || !c.env?.CLUB_STATE_DO) {
    return c.json(
      { error: "サーバー設定が未完了です。", code: "BINDINGS_UNAVAILABLE" },
      503,
    );
  }

  const ipHash = c.get("ipHash");
  const rate = await checkRateLimit(
    c.env.CLUB_STATE_DO,
    "auth_login",
    ipHash,
    15,
    300,
  );
  if (!rate.allowed) {
    c.header("Retry-After", String(rate.retryAfterSeconds));
    return c.json(
      {
        error: "ログイン試行回数が上限に達しました。しばらく待ってから再試行してください。",
        code: "RATE_LIMITED",
      },
      429,
    );
  }

  const body = await c.req.json().catch(() => null);
  const parsed = loginSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: "入力形式が不正です。",
        code: "VALIDATION_ERROR",
        issues: parsed.error.issues.map((i) => i.message),
      },
      400,
    );
  }

  const db = c.get("db");
  const [userRow] = await db
    .select()
    .from(users)
    .where(eq(users.loginId, parsed.data.loginId))
    .limit(1);

  const hashToVerify = userRow?.passwordHash ?? DUMMY_PASSWORD_HASH;
  const passwordOk = await verifyPassword(parsed.data.password, hashToVerify);

  if (!userRow || !userRow.passwordHash || !passwordOk) {
    await writeAuditLog(db, {
      actorId: userRow?.id ?? null,
      action: "auth.login_failed",
      targetType: "user",
      targetId: userRow?.id ?? null,
      metadata: { reason: "invalid_credentials" },
      ipHash,
    });
    return c.json(
      {
        error: "ログインIDまたはパスワードが正しくありません。",
        code: "INVALID_CREDENTIALS",
      },
      401,
    );
  }

  if (userRow.status !== "active") {
    await writeAuditLog(db, {
      actorId: userRow.id,
      action: "auth.login_failed",
      targetType: "user",
      targetId: userRow.id,
      metadata: { reason: "account_inactive", status: userRow.status },
      ipHash,
    });
    return c.json(
      {
        error: "このアカウントは現在無効化されています。顧問にお問い合わせください。",
        code: "ACCOUNT_INACTIVE",
      },
      403,
    );
  }

  const ttl = bukatsuConfig.auth.sessionTtlSeconds;
  const session = await createSession(
    c.env.KV,
    { id: userRow.id, role: userRow.role },
    ttl,
  );

  c.header("Set-Cookie", buildSessionCookie(session.rawToken, c.req.url, ttl));

  await writeAuditLog(db, {
    actorId: userRow.id,
    action: "auth.login",
    targetType: "user",
    targetId: userRow.id,
    metadata: { role: userRow.role },
    ipHash,
  });

  return c.json({ user: toAuthUser(userRow) }, 200);
});

authRoutes.post("/logout", requireAuth, async (c) => {
  const authUser = c.get("authUser");
  const sessionToken = c.get("sessionToken");
  const db = c.get("db");
  const ipHash = c.get("ipHash");

  await deleteSession(c.env.KV, sessionToken);
  c.header("Set-Cookie", buildClearSessionCookie(c.req.url));

  await writeAuditLog(db, {
    actorId: authUser.id,
    action: "auth.logout",
    targetType: "user",
    targetId: authUser.id,
    ipHash,
  });

  return c.json({ ok: true }, 200);
});

authRoutes.get("/me", requireAuth, (c) => {
  const authUser = c.get("authUser");
  return c.json(
    {
      user: authUser,
      permissions: getUserPermissions(authUser.role),
    },
    200,
  );
});

authRoutes.post(
  "/invites",
  requireAuth,
  requireRoles("advisor", "officer"),
  async (c) => {
    const authUser = c.get("authUser");
    const db = c.get("db");
    const ipHash = c.get("ipHash");

    const body = await c.req.json().catch(() => null);
    const parsed = createInviteSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return c.json(
        {
          error: "招待設定が不正です。",
          code: "VALIDATION_ERROR",
          issues: parsed.error.issues.map((i) => i.message),
        },
        400,
      );
    }

    if (!canInviteRole(authUser.role, parsed.data.role)) {
      return c.json(
        {
          error: `現在のロール (${authUser.role}) では ${parsed.data.role} ロールの招待リンクを発行できません。`,
          code: "FORBIDDEN_ROLE_ESCALATION",
        },
        403,
      );
    }

    const inviteId = crypto.randomUUID();
    const rawToken = generateOpaqueToken(32);
    const tokenHash = await sha256Hex(rawToken);
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(
      Date.now() + parsed.data.expiresInHours * 3600 * 1000,
    ).toISOString();

    await db.insert(inviteLinks).values({
      id: inviteId,
      tokenHash,
      role: parsed.data.role,
      maxUses: parsed.data.maxUses,
      usedCount: 0,
      expiresAt,
      createdBy: authUser.id,
      createdAt: nowIso,
    });

    await writeAuditLog(db, {
      actorId: authUser.id,
      action: "auth.invite_created",
      targetType: "invite_link",
      targetId: inviteId,
      metadata: {
        role: parsed.data.role,
        maxUses: parsed.data.maxUses,
        expiresAt,
      },
      ipHash,
    });

    const invite: InviteSummary = {
      id: inviteId,
      role: parsed.data.role,
      maxUses: parsed.data.maxUses,
      usedCount: 0,
      expiresAt,
      createdBy: authUser.id,
      createdByHandle: authUser.handle,
      revokedAt: null,
      createdAt: nowIso,
      active: true,
    };

    return c.json(
      {
        invite,
        rawToken,
        invitePath: `/?invite=${encodeURIComponent(rawToken)}`,
      },
      201,
    );
  },
);

authRoutes.get(
  "/invites",
  requireAuth,
  requireRoles("advisor", "officer"),
  async (c) => {
    const db = c.get("db");
    const rows = await db
      .select({
        id: inviteLinks.id,
        role: inviteLinks.role,
        maxUses: inviteLinks.maxUses,
        usedCount: inviteLinks.usedCount,
        expiresAt: inviteLinks.expiresAt,
        createdBy: inviteLinks.createdBy,
        createdByHandle: users.handle,
        revokedAt: inviteLinks.revokedAt,
        createdAt: inviteLinks.createdAt,
      })
      .from(inviteLinks)
      .leftJoin(users, eq(inviteLinks.createdBy, users.id))
      .orderBy(desc(inviteLinks.createdAt));

    const invites: InviteSummary[] = rows.map((row) => ({
      ...row,
      active: isInviteActive(row),
    }));

    return c.json({ invites }, 200);
  },
);

authRoutes.delete(
  "/invites/:id",
  requireAuth,
  requireRoles("advisor", "officer"),
  async (c) => {
    const authUser = c.get("authUser");
    const db = c.get("db");
    const ipHash = c.get("ipHash");
    const inviteId = c.req.param("id");

    const [existing] = await db
      .select({
        id: inviteLinks.id,
        role: inviteLinks.role,
        revokedAt: inviteLinks.revokedAt,
      })
      .from(inviteLinks)
      .where(eq(inviteLinks.id, inviteId))
      .limit(1);

    if (!existing) {
      return c.json(
        { error: "招待リンクが見つかりません。", code: "NOT_FOUND" },
        404,
      );
    }

    if (!canInviteRole(authUser.role, existing.role)) {
      return c.json(
        {
          error: "この招待リンクを取り消す権限がありません。",
          code: "FORBIDDEN",
        },
        403,
      );
    }

    const revokedAt = existing.revokedAt ?? new Date().toISOString();
    if (!existing.revokedAt) {
      await db
        .update(inviteLinks)
        .set({ revokedAt })
        .where(eq(inviteLinks.id, inviteId));

      await writeAuditLog(db, {
        actorId: authUser.id,
        action: "auth.invite_revoked",
        targetType: "invite_link",
        targetId: inviteId,
        metadata: { role: existing.role },
        ipHash,
      });
    }

    return c.json({ ok: true, id: inviteId, revokedAt }, 200);
  },
);

authRoutes.get("/invites/:token/preview", async (c) => {
  if (!c.env?.KV || !c.env?.DB || !c.env?.CLUB_STATE_DO) {
    return c.json(
      { error: "サーバー設定が未完了です。", code: "BINDINGS_UNAVAILABLE" },
      503,
    );
  }

  const ipHash = c.get("ipHash");
  const rate = await checkRateLimit(
    c.env.CLUB_STATE_DO,
    "invite_preview",
    ipHash,
    30,
    300,
  );
  if (!rate.allowed) {
    c.header("Retry-After", String(rate.retryAfterSeconds));
    return c.json(
      {
        error: "リクエスト回数が上限に達しました。しばらく待ってから再試行してください。",
        code: "RATE_LIMITED",
      },
      429,
    );
  }

  const rawToken = c.req.param("token");
  const basePayload = {
    clubName: bukatsuConfig.club.name,
    clubShortName: bukatsuConfig.club.shortName,
  };

  if (!rawToken || rawToken.length < 16) {
    return c.json({ valid: false, reason: "not_found", ...basePayload }, 200);
  }

  const db = c.get("db");
  const tokenHash = await sha256Hex(rawToken);
  const [invite] = await db
    .select({
      role: inviteLinks.role,
      maxUses: inviteLinks.maxUses,
      usedCount: inviteLinks.usedCount,
      expiresAt: inviteLinks.expiresAt,
      revokedAt: inviteLinks.revokedAt,
    })
    .from(inviteLinks)
    .where(eq(inviteLinks.tokenHash, tokenHash))
    .limit(1);

  if (!invite) {
    return c.json({ valid: false, reason: "not_found", ...basePayload }, 200);
  }
  if (invite.revokedAt) {
    return c.json({ valid: false, reason: "revoked", ...basePayload }, 200);
  }
  if (Date.parse(invite.expiresAt) <= Date.now()) {
    return c.json({ valid: false, reason: "expired", ...basePayload }, 200);
  }
  if (invite.usedCount >= invite.maxUses) {
    return c.json({ valid: false, reason: "exhausted", ...basePayload }, 200);
  }

  return c.json(
    {
      valid: true,
      role: invite.role,
      expiresAt: invite.expiresAt,
      ...basePayload,
    },
    200,
  );
});

authRoutes.post("/register", async (c) => {
  if (!c.env?.KV || !c.env?.DB || !c.env?.CLUB_STATE_DO) {
    return c.json(
      { error: "サーバー設定が未完了です。", code: "BINDINGS_UNAVAILABLE" },
      503,
    );
  }

  const ipHash = c.get("ipHash");
  const rate = await checkRateLimit(
    c.env.CLUB_STATE_DO,
    "auth_register",
    ipHash,
    10,
    600,
  );
  if (!rate.allowed) {
    c.header("Retry-After", String(rate.retryAfterSeconds));
    return c.json(
      {
        error: "登録試行回数が上限に達しました。しばらく待ってから再試行してください。",
        code: "RATE_LIMITED",
      },
      429,
    );
  }

  const body = await c.req.json().catch(() => null);
  const parsed = registerSchema.safeParse(body);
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

  const db = c.get("db");
  const tokenHash = await sha256Hex(parsed.data.inviteToken);
  const [invite] = await db
    .select()
    .from(inviteLinks)
    .where(eq(inviteLinks.tokenHash, tokenHash))
    .limit(1);

  if (!invite) {
    return c.json(
      { error: "無効な招待リンクです。", code: "INVALID_INVITE" },
      400,
    );
  }
  if (invite.revokedAt) {
    return c.json(
      { error: "この招待リンクは取り消されています。", code: "INVITE_REVOKED" },
      400,
    );
  }
  if (Date.parse(invite.expiresAt) <= Date.now()) {
    return c.json(
      { error: "この招待リンクは有効期限切れです。", code: "INVITE_EXPIRED" },
      400,
    );
  }
  if (invite.usedCount >= invite.maxUses) {
    return c.json(
      {
        error: "この招待リンクは使用回数上限に達しています。",
        code: "INVITE_EXHAUSTED",
      },
      400,
    );
  }

  const [existingUser] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.loginId, parsed.data.loginId))
    .limit(1);

  if (existingUser) {
    return c.json(
      {
        error: "このログインIDはすでに使用されています。",
        code: "LOGIN_ID_TAKEN",
      },
      409,
    );
  }

  // Atomically consume one invite slot (also guarding against concurrent revoke)
  const consumed = await db
    .update(inviteLinks)
    .set({ usedCount: sql`${inviteLinks.usedCount} + 1` })
    .where(
      and(
        eq(inviteLinks.id, invite.id),
        isNull(inviteLinks.revokedAt),
        lt(inviteLinks.usedCount, inviteLinks.maxUses),
      ),
    )
    .returning({ id: inviteLinks.id });

  if (consumed.length === 0) {
    return c.json(
      {
        error: "この招待リンクは使用できないか、使用回数上限に達しています。",
        code: "INVITE_UNAVAILABLE",
      },
      400,
    );
  }

  const userId = crypto.randomUUID();
  const passwordHash = await hashPassword(parsed.data.password);
  const nowIso = new Date().toISOString();

  const newUserRow = {
    id: userId,
    loginId: parsed.data.loginId,
    passwordHash,
    handle: parsed.data.handle,
    role: invite.role,
    grade: parsed.data.grade ?? null,
    graduationYear: null,
    team: parsed.data.team || null,
    githubUsername: parsed.data.githubUsername || null,
    avatarUrl: null,
    status: "active" as const,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  try {
    await db.insert(users).values(newUserRow);
  } catch (err) {
    // Roll back consumed invite slot on insert failure (e.g. concurrent duplicate loginId)
    await db
      .update(inviteLinks)
      .set({
        usedCount: sql`CASE WHEN ${inviteLinks.usedCount} > 0 THEN ${inviteLinks.usedCount} - 1 ELSE 0 END`,
      })
      .where(eq(inviteLinks.id, invite.id));

    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("UNIQUE") || msg.includes("users_login_id_uidx")) {
      return c.json(
        {
          error: "このログインIDはすでに使用されています。",
          code: "LOGIN_ID_TAKEN",
        },
        409,
      );
    }
    throw err;
  }

  const ttl = bukatsuConfig.auth.sessionTtlSeconds;
  const session = await createSession(
    c.env.KV,
    { id: userId, role: invite.role },
    ttl,
  );
  c.header("Set-Cookie", buildSessionCookie(session.rawToken, c.req.url, ttl));

  await writeAuditLog(db, {
    actorId: userId,
    action: "auth.registered",
    targetType: "user",
    targetId: userId,
    metadata: { inviteId: invite.id, role: invite.role },
    ipHash,
  });

  return c.json({ user: toAuthUser(newUserRow) }, 201);
});

export { authRoutes };
