import { Hono } from "hono";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  gatekeeperApprovals,
  knowledgeDocs,
  outputs,
  users,
  workspaceMembers,
  workspaces,
} from "../db/schema.js";
import { writeAuditLog } from "../db/client.js";
import { validateToolCall } from "../gatekeeper/tools.js";
import {
  DlpKeyUnavailableError,
  runFailClosedDlpCheck,
} from "../gatekeeper/dlp-service.js";
import { requireAuth, type AppContextEnv } from "../middleware/auth.js";
import { scheduleBackground } from "../lib/background.js";
import type {
  GatekeeperApprovalItem,
  GatekeeperApprovalStatus,
  ProposeKnowledgeDraftPayload,
  ProposeOutputPayload,
} from "../types/api.js";
import type { ClubRole } from "../config/types.js";

export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

const gatekeeperRoutes = new Hono<AppContextEnv>();

gatekeeperRoutes.use("*", requireAuth);

const reviewNoteSchema = z.object({
  reviewNote: z.string().trim().max(300).optional(),
});

export function computeApprovalExpiry(createdAtIso: string): string {
  const baseMs = Date.parse(createdAtIso);
  const expiresMs = (Number.isNaN(baseMs) ? Date.now() : baseMs) + APPROVAL_TTL_MS;
  return new Date(expiresMs).toISOString();
}

export function isApprovalExpired(createdAtIso: string): boolean {
  return Date.parse(computeApprovalExpiry(createdAtIso)) <= Date.now();
}

export function canReviewApproval(
  actor: { id: string; role: ClubRole },
  requestedBy: string,
): boolean {
  return actor.id === requestedBy || actor.role === "advisor";
}

export function formatApprovalItem(
  row: {
    id: string;
    workspaceId: string;
    messageId: string | null;
    requestedBy: string;
    toolName: "propose_output" | "propose_knowledge_draft";
    payloadJson: string;
    status: GatekeeperApprovalStatus;
    reviewedBy: string | null;
    reviewNote: string | null;
    resultEntityId: string | null;
    createdAt: string;
    reviewedAt: string | null;
  },
  actor: { id: string; role: ClubRole },
  userHandleMap: ReadonlyMap<string, string>,
): GatekeeperApprovalItem {
  const expiresAt = computeApprovalExpiry(row.createdAt);
  const expired = row.status === "pending" && Date.parse(expiresAt) <= Date.now();
  const effectiveStatus: GatekeeperApprovalStatus = expired
    ? "expired"
    : row.status;

  let payload: ProposeOutputPayload | ProposeKnowledgeDraftPayload;
  try {
    payload = JSON.parse(row.payloadJson) as
      | ProposeOutputPayload
      | ProposeKnowledgeDraftPayload;
  } catch {
    payload = {
      title: "(Invalid payload)",
      contentMd: "",
      outputType: "document",
      visibility: "workspace",
    };
  }

  return {
    id: row.id,
    workspaceId: row.workspaceId,
    messageId: row.messageId,
    requestedBy: row.requestedBy,
    requestedByHandle: userHandleMap.get(row.requestedBy) ?? null,
    toolName: row.toolName,
    payload,
    status: effectiveStatus,
    reviewedBy: row.reviewedBy,
    reviewedByHandle: row.reviewedBy
      ? (userHandleMap.get(row.reviewedBy) ?? null)
      : null,
    reviewNote: row.reviewNote,
    resultEntityId: row.resultEntityId,
    createdAt: row.createdAt,
    expiresAt,
    reviewedAt: row.reviewedAt,
    canReview:
      effectiveStatus === "pending" && canReviewApproval(actor, row.requestedBy),
  };
}

gatekeeperRoutes.get("/approvals", async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");

  const workspaceId = (c.req.query("workspaceId") ?? "").trim();
  const rawStatus = (c.req.query("status") ?? "").trim();
  const statusFilter: GatekeeperApprovalStatus | null =
    rawStatus === "pending" ||
    rawStatus === "approved" ||
    rawStatus === "rejected" ||
    rawStatus === "expired"
      ? rawStatus
      : null;

  const [ownedWs, memberWs, allUsers, rows] = await Promise.all([
    db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.ownerId, authUser.id)),
    db
      .select({ id: workspaceMembers.workspaceId })
      .from(workspaceMembers)
      .where(eq(workspaceMembers.userId, authUser.id)),
    db.select({ id: users.id, handle: users.handle }).from(users),
    db
      .select()
      .from(gatekeeperApprovals)
      .where(
        workspaceId
          ? eq(gatekeeperApprovals.workspaceId, workspaceId)
          : undefined,
      )
      .orderBy(desc(gatekeeperApprovals.createdAt)),
  ]);

  const accessibleWs = new Set<string>([
    ...ownedWs.map((w) => w.id),
    ...memberWs.map((w) => w.id),
  ]);
  const handleMap = new Map(allUsers.map((u) => [u.id, u.handle] as const));

  const approvals = rows
    .filter(
      (row) =>
        authUser.role === "advisor" || accessibleWs.has(row.workspaceId),
    )
    .map((row) => formatApprovalItem(row, authUser, handleMap))
    .filter((item) => (!statusFilter ? true : item.status === statusFilter));

  return c.json({ approvals }, 200);
});

gatekeeperRoutes.post("/approvals/:id/approve", async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");
  const ipHash = c.get("ipHash");
  const id = c.req.param("id");

  const body = await c.req.json().catch(() => ({}));
  const parsedNote = reviewNoteSchema.safeParse(body ?? {});
  if (!parsedNote.success) {
    return c.json(
      { error: "レビューメモの形式が不正です。", code: "VALIDATION_ERROR" },
      400,
    );
  }

  const [approval] = await db
    .select()
    .from(gatekeeperApprovals)
    .where(eq(gatekeeperApprovals.id, id))
    .limit(1);

  if (!approval) {
    return c.json(
      { error: "承認リクエストが見つかりません。", code: "NOT_FOUND" },
      404,
    );
  }

  if (!canReviewApproval(authUser, approval.requestedBy)) {
    return c.json(
      {
        error: "承認リクエストは起票者本人または顧問のみ承認できます。",
        code: "FORBIDDEN",
      },
      403,
    );
  }

  if (approval.status !== "pending") {
    return c.json(
      {
        error: `この承認リクエストは既に処理済みです (status: ${approval.status})。`,
        code: "APPROVAL_ALREADY_RESOLVED",
      },
      409,
    );
  }

  if (isApprovalExpired(approval.createdAt)) {
    await db
      .update(gatekeeperApprovals)
      .set({ status: "expired" })
      .where(eq(gatekeeperApprovals.id, id));
    return c.json(
      {
        error: "この承認リクエストは有効期限（24時間）を超過しました。",
        code: "APPROVAL_EXPIRED",
      },
      410,
    );
  }

  let rawPayload: unknown;
  try {
    rawPayload = JSON.parse(approval.payloadJson);
  } catch {
    return c.json(
      { error: "承認ペイロードが破損しています。", code: "INVALID_PAYLOAD" },
      400,
    );
  }

  const validated = validateToolCall(approval.toolName, rawPayload);
  if (!validated.ok || !validated.requiresApproval) {
    return c.json(
      {
        error: validated.ok ? "不正なツール種別です。" : validated.error,
        code: "INVALID_TOOL_PAYLOAD",
      },
      400,
    );
  }

  // Enforce role-specific target write permissions before executing approval
  if (authUser.role === "alumni") {
    if (approval.toolName === "propose_knowledge_draft") {
      return c.json(
        {
          error: "OB/OG ロールではナレッジ記事の下書き承認・作成はできません。",
          code: "FORBIDDEN",
        },
        403,
      );
    }
    if (
      approval.toolName === "propose_output" &&
      (validated.args as ProposeOutputPayload).visibility === "club"
    ) {
      return c.json(
        {
          error: "OB/OG ロールでは部内限定 (club) の Output は作成できません。",
          code: "FORBIDDEN",
        },
        403,
      );
    }
  }

  // Mandatory fail-closed Layer 2 DLP re-check immediately before executing D1 write
  const textsToCheck =
    approval.toolName === "propose_output"
      ? [
          (validated.args as ProposeOutputPayload).title,
          (validated.args as ProposeOutputPayload).contentMd,
        ]
      : [
          (validated.args as ProposeKnowledgeDraftPayload).title,
          (validated.args as ProposeKnowledgeDraftPayload).bodyMd,
          ...(validated.args as ProposeKnowledgeDraftPayload).tags,
        ];

  try {
    const dlp = await runFailClosedDlpCheck(db, c.env, textsToCheck);
    if (dlp.raw.blocked) {
      await writeAuditLog(db, {
        actorId: authUser.id,
        action: "ai.dlp_blocked",
        targetType: "gatekeeper_approval",
        targetId: id,
        metadata: {
          toolName: approval.toolName,
          detectionKinds: dlp.detectionKinds,
          stage: "approve_execute",
        },
        ipHash,
      });
      return c.json(
        {
          error:
            dlp.clientSafe.userMessage ??
            "承認実行前の DLP 再検査で個人情報の可能性が検出されたため書き込みをブロックしました。",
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
            "暗号化マスター鍵 (PII_MASTER_KEY) が未設定のため、安全のため承認実行を停止しています。",
          code: "DLP_UNAVAILABLE",
        },
        503,
      );
    }
    throw err;
  }

  const nowIso = new Date().toISOString();
  const resultEntityId = crypto.randomUUID();
  const reviewNote = parsedNote.data.reviewNote ?? null;

  // Atomically claim the pending approval FIRST to prevent concurrent double-approve races
  const claimed = await db
    .update(gatekeeperApprovals)
    .set({
      status: "approved",
      reviewedBy: authUser.id,
      reviewNote,
      resultEntityId,
      reviewedAt: nowIso,
    })
    .where(
      and(
        eq(gatekeeperApprovals.id, id),
        eq(gatekeeperApprovals.status, "pending"),
      ),
    )
    .returning({ id: gatekeeperApprovals.id });

  if (claimed.length === 0) {
    return c.json(
      {
        error: "この承認リクエストは既に処理済みです。",
        code: "APPROVAL_ALREADY_RESOLVED",
      },
      409,
    );
  }

  let resultKind: "output" | "knowledge";

  try {
    if (approval.toolName === "propose_output") {
      const args = validated.args as ProposeOutputPayload;
      await db.insert(outputs).values({
        id: resultEntityId,
        workspaceId: approval.workspaceId,
        title: args.title,
        contentMd: args.contentMd,
        outputType: args.outputType,
        visibility: args.visibility,
        shareSlug: null,
        createdBy: approval.requestedBy,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      resultKind = "output";
    } else {
      const args = validated.args as ProposeKnowledgeDraftPayload;
      // Avoid slug collision if an article with the same slug already exists
      const [dup] = await db
        .select({ id: knowledgeDocs.id })
        .from(knowledgeDocs)
        .where(eq(knowledgeDocs.slug, args.slug))
        .limit(1);
      const finalSlug = dup
        ? `${args.slug.slice(0, 68)}-${crypto.randomUUID().slice(0, 8)}`
        : args.slug;
      const docStatus =
        authUser.role === "advisor" || authUser.role === "officer"
          ? "published"
          : "draft";

      await db.insert(knowledgeDocs).values({
        id: resultEntityId,
        slug: finalSlug,
        title: args.title,
        bodyMd: args.bodyMd,
        tagsJson: JSON.stringify(args.tags),
        sensitivity: args.sensitivity,
        status: docStatus,
        authorId: approval.requestedBy,
        updatedBy: authUser.id,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      resultKind = "knowledge";
    }
  } catch (err) {
    // Roll back approval claim if the subsequent D1 insert fails
    await db
      .update(gatekeeperApprovals)
      .set({
        status: "pending",
        reviewedBy: null,
        reviewNote: null,
        resultEntityId: null,
        reviewedAt: null,
      })
      .where(eq(gatekeeperApprovals.id, id));
    throw err;
  }

  await writeAuditLog(db, {
    actorId: authUser.id,
    action: "gatekeeper.approved",
    targetType: "gatekeeper_approval",
    targetId: id,
    metadata: {
      toolName: approval.toolName,
      resultKind,
      resultEntityId,
    },
    ipHash,
  });

  const allUsers = await db
    .select({ id: users.id, handle: users.handle })
    .from(users);
  const handleMap = new Map(allUsers.map((u) => [u.id, u.handle] as const));

  const updated = formatApprovalItem(
    {
      ...approval,
      status: "approved",
      reviewedBy: authUser.id,
      reviewNote,
      resultEntityId,
      reviewedAt: nowIso,
    },
    authUser,
    handleMap,
  );

  if (c.env?.WORKSPACE_ROOM_DO) {
    const [wsRow] = await db
      .select({ scope: workspaces.scope })
      .from(workspaces)
      .where(eq(workspaces.id, approval.workspaceId))
      .limit(1);
    if (wsRow?.scope === "shared") {
      const stub = c.env.WORKSPACE_ROOM_DO.getByName(approval.workspaceId);
      await scheduleBackground(
        c,
        "ws.broadcast.approval_approved",
        stub.broadcastEvent({
          type: "approval.updated",
          workspaceId: approval.workspaceId,
          approvalId: id,
          status: "approved",
          resultEntityId,
        }),
      );
    }
  }

  return c.json(
    {
      approval: updated,
      resultEntityId,
      resultKind,
    },
    200,
  );
});

gatekeeperRoutes.post("/approvals/:id/reject", async (c) => {
  const authUser = c.get("authUser");
  const db = c.get("db");
  const ipHash = c.get("ipHash");
  const id = c.req.param("id");

  const body = await c.req.json().catch(() => ({}));
  const parsedNote = reviewNoteSchema.safeParse(body ?? {});
  if (!parsedNote.success) {
    return c.json(
      { error: "レビューメモの形式が不正です。", code: "VALIDATION_ERROR" },
      400,
    );
  }

  const [approval] = await db
    .select()
    .from(gatekeeperApprovals)
    .where(eq(gatekeeperApprovals.id, id))
    .limit(1);

  if (!approval) {
    return c.json(
      { error: "承認リクエストが見つかりません。", code: "NOT_FOUND" },
      404,
    );
  }

  if (!canReviewApproval(authUser, approval.requestedBy)) {
    return c.json(
      {
        error: "承認リクエストは起票者本人または顧問のみ却下できます。",
        code: "FORBIDDEN",
      },
      403,
    );
  }

  if (approval.status !== "pending") {
    return c.json(
      {
        error: `この承認リクエストは既に処理済みです (status: ${approval.status})。`,
        code: "APPROVAL_ALREADY_RESOLVED",
      },
      409,
    );
  }

  const nowIso = new Date().toISOString();
  const reviewNote = parsedNote.data.reviewNote ?? null;

  await db
    .update(gatekeeperApprovals)
    .set({
      status: "rejected",
      reviewedBy: authUser.id,
      reviewNote,
      reviewedAt: nowIso,
    })
    .where(eq(gatekeeperApprovals.id, id));

  await writeAuditLog(db, {
    actorId: authUser.id,
    action: "gatekeeper.rejected",
    targetType: "gatekeeper_approval",
    targetId: id,
    metadata: { toolName: approval.toolName },
    ipHash,
  });

  const allUsers = await db
    .select({ id: users.id, handle: users.handle })
    .from(users);
  const handleMap = new Map(allUsers.map((u) => [u.id, u.handle] as const));

  const updated = formatApprovalItem(
    {
      ...approval,
      status: "rejected",
      reviewedBy: authUser.id,
      reviewNote,
      reviewedAt: nowIso,
    },
    authUser,
    handleMap,
  );

  if (c.env?.WORKSPACE_ROOM_DO) {
    const [wsRow] = await db
      .select({ scope: workspaces.scope })
      .from(workspaces)
      .where(eq(workspaces.id, approval.workspaceId))
      .limit(1);
    if (wsRow?.scope === "shared") {
      const stub = c.env.WORKSPACE_ROOM_DO.getByName(approval.workspaceId);
      await scheduleBackground(
        c,
        "ws.broadcast.approval_rejected",
        stub.broadcastEvent({
          type: "approval.updated",
          workspaceId: approval.workspaceId,
          approvalId: id,
          status: "rejected",
          resultEntityId: null,
        }),
      );
    }
  }

  return c.json({ approval: updated }, 200);
});

export { gatekeeperRoutes };
