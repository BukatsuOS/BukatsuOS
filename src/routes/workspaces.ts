import { Hono } from "hono";
import { and, asc, desc, eq, gt } from "drizzle-orm";
import { z } from "zod";
import bukatsuConfig from "../../bukatsu.config.js";
import {
  gatekeeperApprovals,
  userAiKeys,
  users,
  workspaceMembers,
  workspaceMessages,
  workspaces,
} from "../db/schema.js";
import { writeAuditLog } from "../db/client.js";
import { consumeAiQuota, getAiQuotaStatus } from "../ai/quota.js";
import {
  extractGatekeeperProposals,
  runAiWithPolicyAndFallback,
  type LlmChatMessage,
} from "../ai/providers.js";
import { buildByokAad } from "./ai.js";
import { formatApprovalItem, isApprovalExpired } from "./gatekeeper.js";
import { searchKnowledgeWithFts } from "../knowledge/search.js";
import { decryptField, importAesGcmKey } from "../gatekeeper/crypto.js";
import {
  DlpKeyUnavailableError,
  runFailClosedDlpCheck,
} from "../gatekeeper/dlp-service.js";
import {
  assertByokOwnership,
  evaluateProviderDataPolicy,
} from "../gatekeeper/policy.js";
import { requireAuth, type AppContextEnv } from "../middleware/auth.js";
import { scheduleBackground } from "../lib/background.js";
import { dispatchNotification } from "../notifications/dispatcher.js";
import type {
  WorkspaceMemberItem,
  WorkspaceMemberRole,
  WorkspaceMessageItem,
  WorkspaceSummary,
} from "../types/api.js";

const workspaceRoutes = new Hono<AppContextEnv>();

workspaceRoutes.use("*", requireAuth);

const createWorkspaceSchema = z.object({
  title: z.string().trim().min(1).max(120),
  scope: z.enum(["personal", "shared"]).default("personal"),
  contextSensitivity: z
    .enum(["public", "internal_club"])
    .default("internal_club"),
  memberUserIds: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
});

const updateWorkspaceSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  contextSensitivity: z.enum(["public", "internal_club"]).optional(),
});

const addMemberSchema = z.object({
  userId: z.string().trim().min(1).max(64),
  memberRole: z.enum(["editor", "viewer"]).default("editor"),
});

const sendMessageSchema = z.object({
  content: z.string().trim().min(1).max(8000),
  mode: z.enum(["chat", "no_agent"]).default("chat"),
  providerId: z.string().trim().min(1).max(64).optional(),
  useByok: z.boolean().default(false),
  useKnowledgeSearch: z.boolean().default(false),
  proposeTool: z
    .enum(["propose_output", "propose_knowledge_draft"])
    .nullable()
    .optional(),
});

async function resolveWorkspaceMembership(
  db: AppContextEnv["Variables"]["db"],
  workspaceId: string,
  userId: string,
): Promise<{
  workspace: typeof workspaces.$inferSelect;
  memberRole: WorkspaceMemberRole;
} | null> {
  const [ws] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  if (!ws || ws.archivedAt) return null;

  if (ws.ownerId === userId) {
    return { workspace: ws, memberRole: "owner" };
  }
  if (ws.scope === "personal") {
    return null;
  }

  const [mem] = await db
    .select()
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, userId),
      ),
    )
    .limit(1);

  if (!mem) return null;
  return { workspace: ws, memberRole: mem.memberRole };
}

workspaceRoutes.get("/", async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");
  const scopeFilter = (c.req.query("scope") ?? "").trim();

  const [allWs, allMembers, allUsers, allPending] = await Promise.all([
    db.select().from(workspaces).orderBy(desc(workspaces.updatedAt)),
    db.select().from(workspaceMembers),
    db.select({ id: users.id, handle: users.handle }).from(users),
    db
      .select({
        workspaceId: gatekeeperApprovals.workspaceId,
        createdAt: gatekeeperApprovals.createdAt,
      })
      .from(gatekeeperApprovals)
      .where(eq(gatekeeperApprovals.status, "pending")),
  ]);

  const handleMap = new Map(allUsers.map((u) => [u.id, u.handle] as const));
  const membersByWs = new Map<string, typeof allMembers>();
  for (const m of allMembers) {
    const arr = membersByWs.get(m.workspaceId) ?? [];
    arr.push(m);
    membersByWs.set(m.workspaceId, arr);
  }
  const pendingCountByWs = new Map<string, number>();
  for (const p of allPending) {
    if (isApprovalExpired(p.createdAt)) continue;
    pendingCountByWs.set(
      p.workspaceId,
      (pendingCountByWs.get(p.workspaceId) ?? 0) + 1,
    );
  }

  const list: WorkspaceSummary[] = [];
  for (const ws of allWs) {
    if (ws.archivedAt) continue;
    if (
      (scopeFilter === "personal" || scopeFilter === "shared") &&
      ws.scope !== scopeFilter
    ) {
      continue;
    }

    const wsMembers = membersByWs.get(ws.id) ?? [];
    let myRole: WorkspaceMemberRole | null = null;
    if (ws.ownerId === authUser.id) {
      myRole = "owner";
    } else if (ws.scope === "shared") {
      const mem = wsMembers.find((m) => m.userId === authUser.id);
      if (mem) myRole = mem.memberRole;
    }
    if (!myRole) continue;

    list.push({
      id: ws.id,
      title: ws.title,
      scope: ws.scope,
      contextSensitivity: ws.contextSensitivity,
      ownerId: ws.ownerId,
      ownerHandle: handleMap.get(ws.ownerId) ?? null,
      memberCount: Math.max(1, wsMembers.length),
      pendingApprovalCount: pendingCountByWs.get(ws.id) ?? 0,
      myRole,
      createdAt: ws.createdAt,
      updatedAt: ws.updatedAt,
    });
  }

  return c.json({ workspaces: list }, 200);
});

workspaceRoutes.post("/", async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");
  const ipHash = c.get("ipHash");

  const body = await c.req.json().catch(() => null);
  const parsed = createWorkspaceSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: "ワークスペース設定が不正です。",
        code: "VALIDATION_ERROR",
        issues: parsed.error.issues.map((i) => i.message),
      },
      400,
    );
  }

  const contextSensitivity =
    authUser.role === "alumni" ? "public" : parsed.data.contextSensitivity;

  // Validate initial shared members BEFORE creating the workspace so alumni
  // cannot be added to an `internal_club` workspace on creation.
  const validInitialMemberIds: string[] = [];
  if (parsed.data.scope === "shared" && parsed.data.memberUserIds?.length) {
    const uniqueIds = Array.from(
      new Set(parsed.data.memberUserIds.filter((id) => id !== authUser.id)),
    );
    for (const uid of uniqueIds) {
      const [targetUser] = await db
        .select({ id: users.id, role: users.role })
        .from(users)
        .where(eq(users.id, uid))
        .limit(1);
      if (!targetUser) continue;
      if (
        targetUser.role === "alumni" &&
        contextSensitivity === "internal_club"
      ) {
        return c.json(
          {
            error:
              "部内限定 (internal_club) ワークスペースには OB/OG を追加できません。",
            code: "FORBIDDEN_ALUMNI_INTERNAL",
          },
          403,
        );
      }
      validInitialMemberIds.push(targetUser.id);
    }
  }

  const wsId = crypto.randomUUID();
  const nowIso = new Date().toISOString();

  await db.insert(workspaces).values({
    id: wsId,
    title: parsed.data.title,
    scope: parsed.data.scope,
    contextSensitivity,
    ownerId: authUser.id,
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  await db.insert(workspaceMembers).values({
    workspaceId: wsId,
    userId: authUser.id,
    memberRole: "owner",
    joinedAt: nowIso,
  });

  let memberCount = 1;
  for (const uid of validInitialMemberIds) {
    await db
      .insert(workspaceMembers)
      .values({
        workspaceId: wsId,
        userId: uid,
        memberRole: "editor",
        joinedAt: nowIso,
      })
      .onConflictDoNothing();
    memberCount++;
  }

  await writeAuditLog(db, {
    actorId: authUser.id,
    action: "workspace.created",
    targetType: "workspace",
    targetId: wsId,
    metadata: { scope: parsed.data.scope, contextSensitivity },
    ipHash,
  });

  const summary: WorkspaceSummary = {
    id: wsId,
    title: parsed.data.title,
    scope: parsed.data.scope,
    contextSensitivity,
    ownerId: authUser.id,
    ownerHandle: authUser.handle,
    memberCount,
    pendingApprovalCount: 0,
    myRole: "owner",
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  return c.json({ workspace: summary }, 201);
});

workspaceRoutes.get("/:id/ws", async (c) => {
  const origin = c.req.header("Origin");
  const requestOrigin = new URL(c.req.url).origin;
  if (!origin || origin !== requestOrigin) {
    return c.json(
      {
        error: "不正なオリジンからの WebSocket 接続です。",
        code: "CSRF_ORIGIN_MISMATCH",
      },
      403,
    );
  }

  const upgradeHeader = c.req.header("Upgrade");
  if (upgradeHeader?.toLowerCase() !== "websocket") {
    return c.json(
      {
        error: "WebSocket アップグレードが必要です。",
        code: "UPGRADE_REQUIRED",
      },
      426,
    );
  }

  const authUser = c.get("authUser");
  const db = c.get("db");
  const wsId = c.req.param("id");

  const access = await resolveWorkspaceMembership(db, wsId, authUser.id);
  if (!access) {
    return c.json(
      {
        error: "ワークスペースが見つからないか権限がありません。",
        code: "NOT_FOUND",
      },
      404,
    );
  }

  if (access.workspace.scope !== "shared") {
    return c.json(
      {
        error: "個人ワークスペースは WebSocket 同期の対象外です。",
        code: "WORKSPACE_NOT_SHARED",
      },
      400,
    );
  }

  if (!c.env?.WORKSPACE_ROOM_DO) {
    return c.json(
      { error: "サーバー設定が未完了です。", code: "BINDINGS_UNAVAILABLE" },
      503,
    );
  }

  const cleanHeaders = new Headers();
  for (const [key, value] of Object.entries(c.req.header())) {
    const lower = key.toLowerCase();
    if (
      value !== undefined &&
      (lower === "upgrade" ||
        lower === "connection" ||
        lower.startsWith("sec-websocket-"))
    ) {
      cleanHeaders.set(key, value);
    }
  }
  cleanHeaders.set("X-Bukatsu-User-Id", authUser.id);
  cleanHeaders.set("X-Bukatsu-User-Handle", encodeURIComponent(authUser.handle));

  const cleanReq = new Request(c.req.url, {
    method: "GET",
    headers: cleanHeaders,
  });

  const stub = c.env.WORKSPACE_ROOM_DO.getByName(wsId);
  return stub.fetch(cleanReq);
});

workspaceRoutes.get("/:id", async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");
  const wsId = c.req.param("id");
  const since = (c.req.query("since") ?? "").trim();

  const access = await resolveWorkspaceMembership(db, wsId, authUser.id);
  if (!access) {
    return c.json(
      { error: "ワークスペースが見つからないか権限がありません。", code: "NOT_FOUND" },
      404,
    );
  }

  const [memberRows, msgRows, approvalRows, allUsers] = await Promise.all([
    db
      .select({
        userId: workspaceMembers.userId,
        memberRole: workspaceMembers.memberRole,
        joinedAt: workspaceMembers.joinedAt,
        handle: users.handle,
        role: users.role,
      })
      .from(workspaceMembers)
      .innerJoin(users, eq(workspaceMembers.userId, users.id))
      .where(eq(workspaceMembers.workspaceId, wsId))
      .orderBy(asc(workspaceMembers.joinedAt)),
    db
      .select()
      .from(workspaceMessages)
      .where(
        since
          ? and(
              eq(workspaceMessages.workspaceId, wsId),
              gt(workspaceMessages.createdAt, since),
            )
          : eq(workspaceMessages.workspaceId, wsId),
      )
      .orderBy(asc(workspaceMessages.createdAt)),
    db
      .select()
      .from(gatekeeperApprovals)
      .where(eq(gatekeeperApprovals.workspaceId, wsId))
      .orderBy(desc(gatekeeperApprovals.createdAt)),
    db.select({ id: users.id, handle: users.handle }).from(users),
  ]);

  const handleMap = new Map(allUsers.map((u) => [u.id, u.handle] as const));
  const members: WorkspaceMemberItem[] = memberRows.map((m) => ({
    userId: m.userId,
    handle: m.handle,
    role: m.role,
    memberRole: m.memberRole,
    joinedAt: m.joinedAt,
  }));

  const messages: WorkspaceMessageItem[] = msgRows.map((m) => ({
    id: m.id,
    workspaceId: m.workspaceId,
    senderId: m.senderId,
    senderHandle: m.senderId ? (handleMap.get(m.senderId) ?? null) : null,
    role: m.role,
    content: m.content,
    providerId: m.providerId,
    modelId: m.modelId,
    usedByok: m.usedByok,
    tokensUsed: m.tokensUsed,
    createdAt: m.createdAt,
  }));

  const formattedApprovals = approvalRows.map((a) =>
    formatApprovalItem(a, authUser, handleMap),
  );
  const pendingApprovals = formattedApprovals.filter(
    (a) => a.status === "pending",
  );

  const summary: WorkspaceSummary = {
    id: access.workspace.id,
    title: access.workspace.title,
    scope: access.workspace.scope,
    contextSensitivity: access.workspace.contextSensitivity,
    ownerId: access.workspace.ownerId,
    ownerHandle: handleMap.get(access.workspace.ownerId) ?? null,
    memberCount: Math.max(1, members.length),
    pendingApprovalCount: pendingApprovals.length,
    myRole: access.memberRole,
    createdAt: access.workspace.createdAt,
    updatedAt: access.workspace.updatedAt,
  };

  return c.json(
    {
      workspace: summary,
      members,
      messages,
      pendingApprovals,
      polledAt: new Date().toISOString(),
    },
    200,
  );
});

workspaceRoutes.patch("/:id", async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");
  const wsId = c.req.param("id");

  const access = await resolveWorkspaceMembership(db, wsId, authUser.id);
  if (!access) {
    return c.json(
      { error: "ワークスペースが見つかりません。", code: "NOT_FOUND" },
      404,
    );
  }
  if (access.memberRole !== "owner" && authUser.role !== "advisor") {
    return c.json(
      { error: "ワークスペース設定を変更する権限がありません。", code: "FORBIDDEN" },
      403,
    );
  }

  const body = await c.req.json().catch(() => null);
  const parsed = updateWorkspaceSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: "入力内容が不正です。", code: "VALIDATION_ERROR" },
      400,
    );
  }

  const nextTitle = parsed.data.title ?? access.workspace.title;
  const nextSensitivity =
    authUser.role === "alumni"
      ? "public"
      : (parsed.data.contextSensitivity ?? access.workspace.contextSensitivity);

  // Prevent upgrading a shared workspace to `internal_club` while an alumni is a member
  if (
    nextSensitivity === "internal_club" &&
    access.workspace.contextSensitivity !== "internal_club"
  ) {
    const wsMemberRoles = await db
      .select({ role: users.role })
      .from(workspaceMembers)
      .innerJoin(users, eq(workspaceMembers.userId, users.id))
      .where(eq(workspaceMembers.workspaceId, wsId));
    if (wsMemberRoles.some((m) => m.role === "alumni")) {
      return c.json(
        {
          error:
            "OB/OG が参加しているワークスペースは部内限定 (internal_club) に変更できません。先にメンバーから除外してください。",
          code: "FORBIDDEN_ALUMNI_INTERNAL",
        },
        403,
      );
    }
  }

  const nowIso = new Date().toISOString();

  await db
    .update(workspaces)
    .set({
      title: nextTitle,
      contextSensitivity: nextSensitivity,
      updatedAt: nowIso,
    })
    .where(eq(workspaces.id, wsId));

  const members = await db
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(eq(workspaceMembers.workspaceId, wsId));

  return c.json(
    {
      workspace: {
        id: wsId,
        title: nextTitle,
        scope: access.workspace.scope,
        contextSensitivity: nextSensitivity,
        ownerId: access.workspace.ownerId,
        ownerHandle: authUser.id === access.workspace.ownerId ? authUser.handle : null,
        memberCount: Math.max(1, members.length),
        pendingApprovalCount: 0,
        myRole: access.memberRole,
        createdAt: access.workspace.createdAt,
        updatedAt: nowIso,
      },
    },
    200,
  );
});

workspaceRoutes.delete("/:id", async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");
  const ipHash = c.get("ipHash");
  const wsId = c.req.param("id");

  const access = await resolveWorkspaceMembership(db, wsId, authUser.id);
  if (!access) {
    return c.json(
      { error: "ワークスペースが見つかりません。", code: "NOT_FOUND" },
      404,
    );
  }
  if (access.memberRole !== "owner" && authUser.role !== "advisor") {
    return c.json(
      { error: "ワークスペースを削除する権限がありません。", code: "FORBIDDEN" },
      403,
    );
  }

  await db.delete(workspaces).where(eq(workspaces.id, wsId));

  await writeAuditLog(db, {
    actorId: authUser.id,
    action: "workspace.deleted",
    targetType: "workspace",
    targetId: wsId,
    ipHash,
  });

  if (access.workspace.scope === "shared" && c.env?.WORKSPACE_ROOM_DO) {
    const stub = c.env.WORKSPACE_ROOM_DO.getByName(wsId);
    await scheduleBackground(c, "ws.close_all", stub.closeAll());
  }

  return c.json({ ok: true, id: wsId }, 200);
});

workspaceRoutes.post("/:id/members", async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");
  const wsId = c.req.param("id");

  const access = await resolveWorkspaceMembership(db, wsId, authUser.id);
  if (!access) {
    return c.json(
      { error: "ワークスペースが見つかりません。", code: "NOT_FOUND" },
      404,
    );
  }
  if (access.workspace.scope !== "shared") {
    return c.json(
      {
        error: "個人ワークスペースには他メンバーを追加できません。",
        code: "WORKSPACE_NOT_SHARED",
      },
      400,
    );
  }
  if (access.memberRole !== "owner" && authUser.role !== "advisor") {
    return c.json(
      { error: "メンバー追加はオーナーまたは顧問のみ可能です。", code: "FORBIDDEN" },
      403,
    );
  }

  const body = await c.req.json().catch(() => null);
  const parsed = addMemberSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: "メンバー指定が不正です。", code: "VALIDATION_ERROR" },
      400,
    );
  }

  const [targetUser] = await db
    .select({ id: users.id, role: users.role })
    .from(users)
    .where(eq(users.id, parsed.data.userId))
    .limit(1);
  if (!targetUser) {
    return c.json(
      { error: "対象ユーザーが見つかりません。", code: "USER_NOT_FOUND" },
      404,
    );
  }
  if (
    targetUser.role === "alumni" &&
    access.workspace.contextSensitivity === "internal_club"
  ) {
    return c.json(
      {
        error: "部内限定 (internal_club) ワークスペースには OB/OG を追加できません。",
        code: "FORBIDDEN_ALUMNI_INTERNAL",
      },
      403,
    );
  }

  const nowIso = new Date().toISOString();
  await db
    .insert(workspaceMembers)
    .values({
      workspaceId: wsId,
      userId: parsed.data.userId,
      memberRole: parsed.data.memberRole,
      joinedAt: nowIso,
    })
    .onConflictDoUpdate({
      target: [workspaceMembers.workspaceId, workspaceMembers.userId],
      set: { memberRole: parsed.data.memberRole },
    });

  const memberRows = await db
    .select({
      userId: workspaceMembers.userId,
      memberRole: workspaceMembers.memberRole,
      joinedAt: workspaceMembers.joinedAt,
      handle: users.handle,
      role: users.role,
    })
    .from(workspaceMembers)
    .innerJoin(users, eq(workspaceMembers.userId, users.id))
    .where(eq(workspaceMembers.workspaceId, wsId))
    .orderBy(asc(workspaceMembers.joinedAt));

  if (access.workspace.scope === "shared" && c.env?.WORKSPACE_ROOM_DO) {
    const stub = c.env.WORKSPACE_ROOM_DO.getByName(wsId);
    await scheduleBackground(
      c,
      "ws.broadcast.members_added",
      stub.broadcastEvent({
        type: "members.updated",
        workspaceId: wsId,
      }),
    );
  }

  return c.json({ members: memberRows }, 201);
});

workspaceRoutes.delete("/:id/members/:userId", async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");
  const wsId = c.req.param("id");
  const targetUserId = c.req.param("userId");

  const access = await resolveWorkspaceMembership(db, wsId, authUser.id);
  if (!access) {
    return c.json(
      { error: "ワークスペースが見つかりません。", code: "NOT_FOUND" },
      404,
    );
  }
  if (targetUserId === access.workspace.ownerId) {
    return c.json(
      { error: "オーナー自身は削除できません。", code: "CANNOT_REMOVE_OWNER" },
      400,
    );
  }
  if (
    access.memberRole !== "owner" &&
    authUser.role !== "advisor" &&
    authUser.id !== targetUserId
  ) {
    return c.json(
      { error: "メンバーを削除する権限がありません。", code: "FORBIDDEN" },
      403,
    );
  }

  await db
    .delete(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, wsId),
        eq(workspaceMembers.userId, targetUserId),
      ),
    );

  if (access.workspace.scope === "shared" && c.env?.WORKSPACE_ROOM_DO) {
    const stub = c.env.WORKSPACE_ROOM_DO.getByName(wsId);
    await scheduleBackground(
      c,
      "ws.disconnect_and_broadcast.member_removed",
      (async () => {
        await stub.disconnectUser(targetUserId);
        await stub.broadcastEvent({
          type: "members.updated",
          workspaceId: wsId,
        });
      })(),
    );
  }

  return c.json({ ok: true, userId: targetUserId }, 200);
});

workspaceRoutes.post("/:id/messages", async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");
  const ipHash = c.get("ipHash");
  const wsId = c.req.param("id");

  const access = await resolveWorkspaceMembership(db, wsId, authUser.id);
  if (!access) {
    return c.json(
      { error: "ワークスペースが見つからないか権限がありません。", code: "NOT_FOUND" },
      404,
    );
  }
  if (access.memberRole === "viewer") {
    return c.json(
      { error: "閲覧専用メンバーはメッセージを送信できません。", code: "FORBIDDEN" },
      403,
    );
  }

  const body = await c.req.json().catch(() => null);
  const parsed = sendMessageSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: "メッセージ内容を確認してください。",
        code: "VALIDATION_ERROR",
        issues: parsed.error.issues.map((i) => i.message),
      },
      400,
    );
  }

  if (
    authUser.role === "alumni" &&
    parsed.data.proposeTool === "propose_knowledge_draft"
  ) {
    return c.json(
      {
        error: "OB/OG ロールではナレッジ記事の下書き提案は利用できません。",
        code: "FORBIDDEN",
      },
      403,
    );
  }

  // Layer 2: Mandatory fail-closed server-side DLP check on user input
  try {
    const dlp = await runFailClosedDlpCheck(db, c.env, [parsed.data.content]);
    if (dlp.raw.blocked) {
      await writeAuditLog(db, {
        actorId: authUser.id,
        action: "ai.dlp_blocked",
        targetType: "workspace",
        targetId: wsId,
        metadata: {
          detectionKinds: dlp.detectionKinds,
          mode: parsed.data.mode,
        },
        ipHash,
      });
      return c.json(
        {
          error:
            dlp.clientSafe.userMessage ??
            "個人情報が含まれている可能性があるため送信をブロックしました。",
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
            "暗号化マスター鍵 (PII_MASTER_KEY) が未設定のため、安全のため AI 送信前チェックを停止しています。",
          code: "DLP_UNAVAILABLE",
        },
        503,
      );
    }
    throw err;
  }

  const userMsgId = crypto.randomUUID();
  const userMsgCreatedAt = new Date().toISOString();

  // No-agent mode: persist memo without calling any AI provider or consuming quota
  if (parsed.data.mode === "no_agent") {
    await db.insert(workspaceMessages).values({
      id: userMsgId,
      workspaceId: wsId,
      senderId: authUser.id,
      role: "user",
      content: parsed.data.content,
      providerId: null,
      modelId: null,
      usedByok: false,
      tokensUsed: null,
      createdAt: userMsgCreatedAt,
    });
    await db
      .update(workspaces)
      .set({ updatedAt: userMsgCreatedAt })
      .where(eq(workspaces.id, wsId));

    const userMessage: WorkspaceMessageItem = {
      id: userMsgId,
      workspaceId: wsId,
      senderId: authUser.id,
      senderHandle: authUser.handle,
      role: "user",
      content: parsed.data.content,
      providerId: null,
      modelId: null,
      usedByok: false,
      tokensUsed: null,
      createdAt: userMsgCreatedAt,
    };

    if (access.workspace.scope === "shared" && c.env?.WORKSPACE_ROOM_DO) {
      const stub = c.env.WORKSPACE_ROOM_DO.getByName(wsId);
      await scheduleBackground(
        c,
        "ws.broadcast.message.no_agent",
        stub.broadcastEvent({
          type: "message.created",
          workspaceId: wsId,
          messages: [userMessage],
          proposedApprovals: [],
        }),
      );
    }

    return c.json(
      {
        userMessage,
        assistantMessage: null,
        knowledgeHits: [],
        proposedApprovals: [],
        providerUsed: null,
        quota: null,
      },
      200,
    );
  }

  // Layer 1: Optional D1 FTS5 Club Knowledge Search (ZERO PII table access)
  let knowledgeHits: Array<{
    id: string;
    slug: string;
    title: string;
    sensitivity: "public" | "internal_club";
    snippet: string;
  }> = [];

  if (parsed.data.useKnowledgeSearch) {
    const allowInternalClub =
      authUser.role !== "alumni" &&
      access.workspace.contextSensitivity === "internal_club";
    const fts = await searchKnowledgeWithFts(c.env.DB, {
      rawQuery: parsed.data.content,
      allowInternalClub,
      statusFilter: "published",
      limit: 3,
      offset: 0,
    });
    knowledgeHits = fts.rows.map((row) => ({
      id: row.id,
      slug: row.slug,
      title: row.title,
      sensitivity: row.sensitivity,
      snippet: row.body_md.slice(0, 600),
    }));
  }

  const includesInternalKnowledge = knowledgeHits.some(
    (h) => h.sensitivity === "internal_club",
  );

  // Layer 3: Strict sender-only BYOK lookup (NEVER reads other workspace members' keys)
  const requestedProviderId =
    parsed.data.providerId ?? bukatsuConfig.ai.defaultProviderId;
  let byokContext: { ownerUserId: string; apiKey: string } | null = null;

  if (parsed.data.useByok) {
    if (!bukatsuConfig.ai.allowPersonalByok) {
      return c.json(
        {
          error: "個人 BYOK 利用は現在無効化されています。",
          code: "BYOK_DISABLED",
        },
        403,
      );
    }

    const [keyRow] = await db
      .select()
      .from(userAiKeys)
      .where(
        and(
          eq(userAiKeys.userId, authUser.id),
          eq(userAiKeys.providerId, requestedProviderId),
        ),
      )
      .limit(1);

    if (!keyRow) {
      return c.json(
        {
          error: `あなた自身の "${requestedProviderId}" 用 BYOK キーが未登録です（共有ワークスペースでも他メンバーのキーは利用できません）。`,
          code: "BYOK_KEY_NOT_FOUND",
        },
        400,
      );
    }

    assertByokOwnership(authUser.id, keyRow.userId);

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
    const decryptedKey = await decryptField(
      keyRow.encryptedApiKey,
      aesKey,
      buildByokAad(authUser.id, requestedProviderId),
    );
    byokContext = {
      ownerUserId: keyRow.userId,
      apiKey: decryptedKey,
    };
  }

  // Layer 3 Pre-check: verify provider policy BEFORE consuming KV quota
  const targetProvider = bukatsuConfig.ai.providers.find(
    (p) => p.id === requestedProviderId,
  );
  if (!targetProvider) {
    return c.json(
      {
        error: `指定された AI プロバイダー "${requestedProviderId}" は存在しません。`,
        code: "PROVIDER_NOT_FOUND",
      },
      404,
    );
  }

  const prePolicy = evaluateProviderDataPolicy({
    provider: byokContext ? { ...targetProvider, enabled: true } : targetProvider,
    contextSensitivity: access.workspace.contextSensitivity,
    includesInternalKnowledge,
  });

  if (!prePolicy.allowed) {
    await writeAuditLog(db, {
      actorId: authUser.id,
      action: "ai.policy_blocked",
      targetType: "workspace",
      targetId: wsId,
      metadata: {
        providerId: targetProvider.id,
        reasonCode: prePolicy.reasonCode,
        contextSensitivity: access.workspace.contextSensitivity,
        includesInternalKnowledge,
      },
      ipHash,
    });
    return c.json(
      {
        error: prePolicy.message,
        code: prePolicy.reasonCode,
        policy: prePolicy,
      },
      422,
    );
  }

  // Shared quota check (bypassed when using personal BYOK)
  if (!c.env?.CLUB_STATE_DO) {
    return c.json(
      { error: "サーバー設定が未完了です。", code: "BINDINGS_UNAVAILABLE" },
      503,
    );
  }
  let quotaSnapshot = null;
  if (!byokContext) {
    const quotaResult = await consumeAiQuota(c.env.CLUB_STATE_DO, authUser.id);
    if (!quotaResult.allowed) {
      return c.json(
        {
          error:
            quotaResult.scope === "user"
              ? "本日の個人 AI 共有クォータ上限に達しました。個人 BYOK キーを登録するか、明日再試行してください。"
              : "本日の部活全体の AI 共有クォータ上限に達しました。個人 BYOK キーをご利用ください。",
          code: "AI_QUOTA_EXCEEDED",
          quota: quotaResult.quota,
        },
        429,
      );
    }
    quotaSnapshot = quotaResult.quota;
  } else {
    quotaSnapshot = await getAiQuotaStatus(c.env.CLUB_STATE_DO, authUser.id);
  }

  // Load last 10 workspace turns for context
  const recentRows = await db
    .select({
      role: workspaceMessages.role,
      content: workspaceMessages.content,
    })
    .from(workspaceMessages)
    .where(eq(workspaceMessages.workspaceId, wsId))
    .orderBy(desc(workspaceMessages.createdAt))
    .limit(10);

  const systemLines = [
    `あなたは学校コンピュータ部向けプラットフォーム BukatsuOS (${bukatsuConfig.club.name}) の AI アシスタントです。`,
    "個人情報（本名・電話番号・住所・学籍番号等）の推測や出力は絶対に行わないでください。",
    "成果物やナレッジ記事の作成を提案する場合は、直接保存せず Gatekeeper 承認用の ```bukatsu-tool JSON``` ブロック（tool: propose_output または propose_knowledge_draft）を提案できます。",
  ];

  if (knowledgeHits.length > 0) {
    systemLines.push(
      "\n--- 参照可能な部内ナレッジ ---",
      ...knowledgeHits.map(
        (h, i) => `[${i + 1}] ${h.title} (${h.slug}):\n${h.snippet}`,
      ),
    );
  }

  const llmMessages: LlmChatMessage[] = [
    { role: "system", content: systemLines.join("\n") },
    ...recentRows
      .reverse()
      .filter(
        (r): r is { role: "user" | "assistant"; content: string } =>
          r.role === "user" || r.role === "assistant",
      ),
    { role: "user", content: parsed.data.content },
  ];

  const aiResult = await runAiWithPolicyAndFallback({
    env: c.env,
    requesterUserId: authUser.id,
    requestedProviderId,
    messages: llmMessages,
    contextSensitivity: access.workspace.contextSensitivity,
    includesInternalKnowledge,
    byok: byokContext,
  });

  if (!aiResult.ok) {
    return c.json(
      {
        error: aiResult.error,
        code: aiResult.code,
        ...(aiResult.policy ? { policy: aiResult.policy } : {}),
      },
      aiResult.status,
    );
  }

  // Persist user & assistant messages
  const assistantMsgId = crypto.randomUUID();
  const assistantCreatedAt = new Date(Date.now() + 1).toISOString();

  await db.insert(workspaceMessages).values([
    {
      id: userMsgId,
      workspaceId: wsId,
      senderId: authUser.id,
      role: "user",
      content: parsed.data.content,
      providerId: aiResult.provider.id,
      modelId: aiResult.model,
      usedByok: aiResult.usedByok,
      tokensUsed: null,
      createdAt: userMsgCreatedAt,
    },
    {
      id: assistantMsgId,
      workspaceId: wsId,
      senderId: null,
      role: "assistant",
      content: aiResult.content,
      providerId: aiResult.provider.id,
      modelId: aiResult.model,
      usedByok: aiResult.usedByok,
      tokensUsed: aiResult.tokensUsed,
      createdAt: assistantCreatedAt,
    },
  ]);

  await db
    .update(workspaces)
    .set({ updatedAt: assistantCreatedAt })
    .where(eq(workspaces.id, wsId));

  // Layer 4: Enqueue validated write-tool proposals into `gatekeeper_approvals` (NEVER direct D1 write)
  const rawProposals = extractGatekeeperProposals({
    assistantContent: aiResult.content,
    userPrompt: parsed.data.content,
    workspaceTitle: access.workspace.title,
    contextSensitivity: access.workspace.contextSensitivity,
    explicitProposeTool: parsed.data.proposeTool ?? null,
  });

  // Never enqueue write proposals that the requesting role is forbidden from creating
  const proposals = rawProposals.filter((p) => {
    if (authUser.role !== "alumni") return true;
    if (p.toolName === "propose_knowledge_draft") return false;
    if (
      p.toolName === "propose_output" &&
      "visibility" in p.payload &&
      p.payload.visibility === "club"
    ) {
      return false;
    }
    return true;
  });

  const handleMap = new Map([[authUser.id, authUser.handle]]);
  const proposedApprovals = [];

  for (const proposal of proposals) {
    const approvalId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const payloadJson = JSON.stringify(proposal.payload);

    await db.insert(gatekeeperApprovals).values({
      id: approvalId,
      workspaceId: wsId,
      messageId: assistantMsgId,
      requestedBy: authUser.id,
      toolName: proposal.toolName,
      payloadJson,
      status: "pending",
      reviewedBy: null,
      reviewNote: null,
      resultEntityId: null,
      createdAt,
      reviewedAt: null,
    });

    await writeAuditLog(db, {
      actorId: authUser.id,
      action: "gatekeeper.proposed",
      targetType: "gatekeeper_approval",
      targetId: approvalId,
      metadata: {
        workspaceId: wsId,
        toolName: proposal.toolName,
      },
      ipHash,
    });

    proposedApprovals.push(
      formatApprovalItem(
        {
          id: approvalId,
          workspaceId: wsId,
          messageId: assistantMsgId,
          requestedBy: authUser.id,
          toolName: proposal.toolName,
          payloadJson,
          status: "pending",
          reviewedBy: null,
          reviewNote: null,
          resultEntityId: null,
          createdAt,
          reviewedAt: null,
        },
        authUser,
        handleMap,
      ),
    );
  }

  const userMessage: WorkspaceMessageItem = {
    id: userMsgId,
    workspaceId: wsId,
    senderId: authUser.id,
    senderHandle: authUser.handle,
    role: "user",
    content: parsed.data.content,
    providerId: aiResult.provider.id,
    modelId: aiResult.model,
    usedByok: aiResult.usedByok,
    tokensUsed: null,
    createdAt: userMsgCreatedAt,
  };

  const assistantMessage: WorkspaceMessageItem = {
    id: assistantMsgId,
    workspaceId: wsId,
    senderId: null,
    senderHandle: null,
    role: "assistant",
    content: aiResult.content,
    providerId: aiResult.provider.id,
    modelId: aiResult.model,
    usedByok: aiResult.usedByok,
    tokensUsed: aiResult.tokensUsed,
    createdAt: assistantCreatedAt,
  };

  if (proposedApprovals.length > 0 && c.env?.NOTIFICATION_QUEUE_DO) {
    await scheduleBackground(
      c,
      "notify.gatekeeper.approval_requested",
      Promise.all(
        proposedApprovals.map((app) =>
          dispatchNotification({
            db,
            env: c.env,
            idempotencyKey: `gatekeeper.approval_requested:${app.id}`,
            actorId: authUser.id,
            ipHash,
            payload: {
              event: "gatekeeper.approval_requested",
              title: `Gatekeeper 承認待ち: ${app.payload.title}`,
              body: `ワークスペース「${access.workspace.title}」で書き込み提案 (${app.toolName}) が承認待ちになりました。`,
              metadata: {
                approvalId: app.id,
                workspaceTitle: access.workspace.title,
                toolName: app.toolName,
              },
            },
          }),
        ),
      ),
    );
  }

  if (access.workspace.scope === "shared" && c.env?.WORKSPACE_ROOM_DO) {
    const stub = c.env.WORKSPACE_ROOM_DO.getByName(wsId);
    await scheduleBackground(
      c,
      "ws.broadcast.message.chat",
      stub.broadcastEvent({
        type: "message.created",
        workspaceId: wsId,
        messages: [userMessage, assistantMessage],
        proposedApprovals,
      }),
    );
  }

  return c.json(
    {
      userMessage,
      assistantMessage,
      knowledgeHits: knowledgeHits.map((h) => ({
        id: h.id,
        slug: h.slug,
        title: h.title,
        sensitivity: h.sensitivity,
      })),
      proposedApprovals,
      providerUsed: {
        id: aiResult.provider.id,
        label: aiResult.provider.label,
        model: aiResult.model,
        dataPolicy: aiResult.provider.dataPolicy,
        usedByok: aiResult.usedByok,
        fallbackFrom: aiResult.fallbackFrom,
      },
      quota: quotaSnapshot,
    },
    200,
  );
});

export { workspaceRoutes };
