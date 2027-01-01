import { describe, expect, it } from "vitest";
import { app } from "../src/index.js";
import { hashPassword } from "../src/auth/password.js";
import type { AppEnv } from "../src/types/env.js";
import { createTestEnv, getMockDoController } from "./helpers/mock-cf.js";

const BASE_URL = "https://bukatsu.example.test";

async function apiFetch(
  env: AppEnv,
  path: string,
  options: {
    method?: string;
    cookie?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
) {
  const method = options.method ?? "GET";
  const headers = new Headers(options.headers);
  if (options.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  if (options.cookie) {
    headers.set("Cookie", options.cookie);
  }
  if (
    method !== "GET" &&
    method !== "HEAD" &&
    !headers.has("X-Requested-With")
  ) {
    headers.set("X-Requested-With", "BukatsuOS");
  }
  return app.fetch(
    new Request(`${BASE_URL}${path}`, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    }),
    env,
  );
}

async function seedAndLogin(
  env: AppEnv,
  sqlite: ReturnType<typeof createTestEnv>["sqlite"],
  user: {
    loginId: string;
    handle: string;
    role?: "advisor" | "officer" | "member" | "alumni";
  },
) {
  const id = crypto.randomUUID();
  const password = `${user.loginId}-StrongPass2026!`;
  const passwordHash = await hashPassword(password);
  sqlite
    .prepare(
      `INSERT INTO users (id, login_id, password_hash, handle, role, status)
       VALUES (?, ?, ?, ?, ?, 'active')`,
    )
    .run(id, user.loginId, passwordHash, user.handle, user.role ?? "member");

  const loginRes = await apiFetch(env, "/api/auth/login", {
    method: "POST",
    body: { loginId: user.loginId, password },
  });
  expect(loginRes.status).toBe(200);
  const setCookie = loginRes.headers.get("Set-Cookie") ?? "";
  const match = setCookie.match(/bukatsu_session=([^;]+)/);
  if (!match?.[1]) throw new Error("Missing session cookie");
  return { id, handle: user.handle, cookie: `bukatsu_session=${match[1]}` };
}

async function createWorkspace(
  env: AppEnv,
  cookie: string,
  params: {
    title: string;
    scope: "personal" | "shared";
    memberUserIds?: string[];
  },
): Promise<string> {
  const res = await apiFetch(env, "/api/workspaces", {
    method: "POST",
    cookie,
    body: {
      title: params.title,
      scope: params.scope,
      contextSensitivity: "internal_club",
      memberUserIds: params.memberUserIds,
    },
  });
  expect(res.status).toBe(201);
  const json = (await res.json()) as { workspace: { id: string } };
  return json.workspace.id;
}

async function connectWorkspaceWs(
  env: AppEnv,
  wsId: string,
  cookie: string,
  extraHeaders: Record<string, string> = {},
) {
  const res = await apiFetch(env, `/api/workspaces/${wsId}/ws`, {
    cookie,
    headers: {
      Origin: BASE_URL,
      Upgrade: "websocket",
      ...extraHeaders,
    },
  });
  expect(res.status).toBe(101);
  const ws = (res as unknown as { webSocket?: WebSocket }).webSocket;
  expect(ws).toBeDefined();
  if (!ws) throw new Error("Expected upgraded WebSocket");

  const received: Array<Record<string, unknown>> = [];
  const closedEvents: Array<{ code: number; reason: string; wasClean: boolean }> =
    [];

  ws.addEventListener("message", (ev) => {
    const raw = (ev as MessageEvent).data;
    received.push(JSON.parse(String(raw)) as Record<string, unknown>);
  });
  ws.addEventListener("close", (ev) => {
    const ce = ev as Event & { code: number; reason: string; wasClean: boolean };
    closedEvents.push({
      code: ce.code,
      reason: ce.reason,
      wasClean: ce.wasClean,
    });
  });

  return { res, ws, received, closedEvents };
}

describe("WorkspaceRoomDO & WebSocket Hibernation (Issue #19)", () => {
  describe("1. WebSocket Upgrade Security, Auth & Validation", () => {
    it("enforces auth, Origin CSWSH check, Upgrade header, shared scope, membership, binding check, and header sanitization", async () => {
      const { env, sqlite } = createTestEnv();
      const owner = await seedAndLogin(env, sqlite, {
        loginId: "ws-owner",
        handle: "オーナー",
      });
      const outsider = await seedAndLogin(env, sqlite, {
        loginId: "ws-outsider",
        handle: "部外者",
      });

      const sharedId = await createWorkspace(env, owner.cookie, {
        title: "共有部屋",
        scope: "shared",
      });
      const personalId = await createWorkspace(env, owner.cookie, {
        title: "個人メモ",
        scope: "personal",
      });

      // Unauthenticated -> 401
      const unauth = await apiFetch(env, `/api/workspaces/${sharedId}/ws`, {
        headers: { Origin: BASE_URL, Upgrade: "websocket" },
      });
      expect(unauth.status).toBe(401);

      // Missing Origin -> 403 CSRF_ORIGIN_MISMATCH
      const missingOrigin = await apiFetch(
        env,
        `/api/workspaces/${sharedId}/ws`,
        {
          cookie: owner.cookie,
          headers: { Upgrade: "websocket" },
        },
      );
      expect(missingOrigin.status).toBe(403);
      expect(((await missingOrigin.json()) as { code: string }).code).toBe(
        "CSRF_ORIGIN_MISMATCH",
      );

      // Mismatched Origin -> 403 CSRF_ORIGIN_MISMATCH
      const evilOrigin = await apiFetch(env, `/api/workspaces/${sharedId}/ws`, {
        cookie: owner.cookie,
        headers: {
          Origin: "https://evil.example.com",
          Upgrade: "websocket",
        },
      });
      expect(evilOrigin.status).toBe(403);
      expect(((await evilOrigin.json()) as { code: string }).code).toBe(
        "CSRF_ORIGIN_MISMATCH",
      );

      // Missing Upgrade: websocket -> 426 UPGRADE_REQUIRED
      const noUpgrade = await apiFetch(env, `/api/workspaces/${sharedId}/ws`, {
        cookie: owner.cookie,
        headers: { Origin: BASE_URL },
      });
      expect(noUpgrade.status).toBe(426);
      expect(((await noUpgrade.json()) as { code: string }).code).toBe(
        "UPGRADE_REQUIRED",
      );

      // Personal workspace -> 400
      const personalRes = await apiFetch(
        env,
        `/api/workspaces/${personalId}/ws`,
        {
          cookie: owner.cookie,
          headers: { Origin: BASE_URL, Upgrade: "websocket" },
        },
      );
      expect(personalRes.status).toBe(400);

      // Non-member -> 404
      const outsiderRes = await apiFetch(
        env,
        `/api/workspaces/${sharedId}/ws`,
        {
          cookie: outsider.cookie,
          headers: { Origin: BASE_URL, Upgrade: "websocket" },
        },
      );
      expect(outsiderRes.status).toBe(404);

      // Missing WORKSPACE_ROOM_DO -> 503 BINDINGS_UNAVAILABLE
      const envNoWsDo = { ...env } as unknown as Record<string, unknown>;
      delete envNoWsDo.WORKSPACE_ROOM_DO;
      const missingDoRes = await apiFetch(
        envNoWsDo as unknown as AppEnv,
        `/api/workspaces/${sharedId}/ws`,
        {
          cookie: owner.cookie,
          headers: { Origin: BASE_URL, Upgrade: "websocket" },
        },
      );
      expect(missingDoRes.status).toBe(503);
      expect(((await missingDoRes.json()) as { code: string }).code).toBe(
        "BINDINGS_UNAVAILABLE",
      );

      // Valid member with spoofed X-Bukatsu-User-* headers -> 101 & headers overwritten
      const conn = await connectWorkspaceWs(env, sharedId, owner.cookie, {
        "X-Bukatsu-User-Id": "spoofed-admin-id",
        "X-Bukatsu-User-Handle": "SpoofedAdmin",
      });

      const controller = getMockDoController(env.WORKSPACE_ROOM_DO);
      expect(controller.getAcceptedWebSockets(sharedId)).toHaveLength(1);
      expect(controller.getAcceptedWebSockets(sharedId, owner.id)).toHaveLength(
        1,
      );
      expect(
        controller.getAcceptedWebSockets(sharedId, "spoofed-admin-id"),
      ).toHaveLength(0);

      const serverWs = controller.getAcceptedWebSockets(sharedId, owner.id)[0]! as unknown as {
        deserializeAttachment: () => { userId: string; handle: string };
      };
      expect(serverWs.deserializeAttachment()).toEqual({
        userId: owner.id,
        handle: owner.handle,
      });

      conn.ws.close();
    });
  });

  describe("2. Push-Only Behavior & Ping/Pong", () => {
    it("responds to ping with pong JSON and ignores arbitrary client WebSocket writes without mutating D1 or broadcasting", async () => {
      const { env, sqlite } = createTestEnv();
      const owner = await seedAndLogin(env, sqlite, {
        loginId: "ws-ping-owner",
        handle: "オーナーP",
      });
      const member = await seedAndLogin(env, sqlite, {
        loginId: "ws-ping-member",
        handle: "部員P",
      });

      const wsId = await createWorkspace(env, owner.cookie, {
        title: "プッシュ専用確認",
        scope: "shared",
        memberUserIds: [member.id],
      });

      const ownerConn = await connectWorkspaceWs(env, wsId, owner.cookie);
      const memberConn = await connectWorkspaceWs(env, wsId, member.cookie);

      // Both plain "ping" and {"type":"ping"} receive pong
      ownerConn.ws.send("ping");
      ownerConn.ws.send(JSON.stringify({ type: "ping" }));
      await new Promise((r) => setTimeout(r, 0));

      expect(ownerConn.received).toHaveLength(2);
      expect(ownerConn.received[0]?.type).toBe("pong");
      expect(ownerConn.received[1]?.type).toBe("pong");
      expect(memberConn.received).toHaveLength(0);

      // Arbitrary client writes must NOT persist to D1 or broadcast to peer
      ownerConn.ws.send("client-injected-message");
      ownerConn.ws.send(
        JSON.stringify({ type: "message.created", content: "forged" }),
      );
      await new Promise((r) => setTimeout(r, 0));

      expect(ownerConn.received).toHaveLength(2);
      expect(memberConn.received).toHaveLength(0);

      const countRow = sqlite
        .prepare(
          `SELECT COUNT(*) AS cnt FROM workspace_messages WHERE workspace_id = ?`,
        )
        .get(wsId) as { cnt: number };
      expect(countRow.cnt).toBe(0);
    });
  });

  describe("3. Real-Time Broadcasts (D1 as Source of Truth)", () => {
    it("broadcasts message.created, approval.updated, and members.updated to connected shared workspace peers", async () => {
      const { env, sqlite } = createTestEnv();
      const owner = await seedAndLogin(env, sqlite, {
        loginId: "ws-bc-owner",
        handle: "部長",
        role: "officer",
      });
      const member = await seedAndLogin(env, sqlite, {
        loginId: "ws-bc-member",
        handle: "部員M",
      });
      const newcomer = await seedAndLogin(env, sqlite, {
        loginId: "ws-bc-new",
        handle: "新入部員",
      });

      const wsId = await createWorkspace(env, owner.cookie, {
        title: "文化祭開発室",
        scope: "shared",
        memberUserIds: [member.id],
      });

      const ownerConn = await connectWorkspaceWs(env, wsId, owner.cookie);
      const memberConn = await connectWorkspaceWs(env, wsId, member.cookie);

      // 1) POST message (no_agent) -> persisted in D1 + pushed as message.created
      const noAgentRes = await apiFetch(
        env,
        `/api/workspaces/${wsId}/messages`,
        {
          method: "POST",
          cookie: owner.cookie,
          body: { content: "共有メモ: 進捗確認", mode: "no_agent" },
        },
      );
      expect(noAgentRes.status).toBe(200);

      expect(memberConn.received).toHaveLength(1);
      expect(memberConn.received[0]).toMatchObject({
        type: "message.created",
        workspaceId: wsId,
      });
      expect(
        (
          memberConn.received[0]?.messages as
            | Array<{ content: string }>
            | undefined
        )?.[0]?.content,
      ).toBe("共有メモ: 進捗確認");

      // Verify D1 is Source of Truth via GET /api/workspaces/:id
      const detailRes = await apiFetch(env, `/api/workspaces/${wsId}`, {
        cookie: member.cookie,
      });
      expect(detailRes.status).toBe(200);
      const detailJson = (await detailRes.json()) as {
        messages: Array<{ content: string }>;
      };
      expect(detailJson.messages.map((m) => m.content)).toContain(
        "共有メモ: 進捗確認",
      );

      // 2) POST chat message with proposeTool -> creates approval + approve pushes approval.updated
      const chatRes = await apiFetch(env, `/api/workspaces/${wsId}/messages`, {
        method: "POST",
        cookie: member.cookie,
        body: {
          content: "展示チェックリストを下書きして",
          mode: "chat",
          proposeTool: "propose_output",
        },
      });
      expect(chatRes.status).toBe(200);
      const chatJson = (await chatRes.json()) as {
        proposedApprovals: Array<{ id: string }>;
      };
      const approvalId = chatJson.proposedApprovals[0]?.id;
      expect(approvalId).toBeTruthy();

      expect(ownerConn.received).toHaveLength(2);
      expect(ownerConn.received[1]?.type).toBe("message.created");

      const approveRes = await apiFetch(
        env,
        `/api/gatekeeper/approvals/${approvalId}/approve`,
        {
          method: "POST",
          cookie: member.cookie,
          body: { reviewNote: "承認します" },
        },
      );
      expect(approveRes.status).toBe(200);

      expect(ownerConn.received).toHaveLength(3);
      expect(ownerConn.received[2]).toMatchObject({
        type: "approval.updated",
        workspaceId: wsId,
        approvalId,
        status: "approved",
      });

      // 3) POST /api/workspaces/:id/members -> pushes members.updated
      const addMemberRes = await apiFetch(
        env,
        `/api/workspaces/${wsId}/members`,
        {
          method: "POST",
          cookie: owner.cookie,
          body: { userId: newcomer.id, memberRole: "editor" },
        },
      );
      expect(addMemberRes.status).toBe(201);

      expect(memberConn.received).toHaveLength(4);
      expect(memberConn.received[3]).toMatchObject({
        type: "members.updated",
        workspaceId: wsId,
      });
    });
  });

  describe("4. Revocation & Workspace Deletion", () => {
    it("closes removed member sockets with 4003, prevents further pushes, and closes all sockets with 4004 on workspace delete", async () => {
      const { env, sqlite } = createTestEnv();
      const owner = await seedAndLogin(env, sqlite, {
        loginId: "ws-rev-owner",
        handle: "オーナーR",
      });
      const memberA = await seedAndLogin(env, sqlite, {
        loginId: "ws-rev-a",
        handle: "部員A",
      });
      const memberB = await seedAndLogin(env, sqlite, {
        loginId: "ws-rev-b",
        handle: "部員B",
      });

      const wsId = await createWorkspace(env, owner.cookie, {
        title: "退出テスト部屋",
        scope: "shared",
        memberUserIds: [memberA.id, memberB.id],
      });

      const ownerConn = await connectWorkspaceWs(env, wsId, owner.cookie);
      const memberAConn = await connectWorkspaceWs(env, wsId, memberA.cookie);
      const memberBConn = await connectWorkspaceWs(env, wsId, memberB.cookie);

      // Remove memberA -> memberA closed with 4003, remaining members receive members.updated
      const removeRes = await apiFetch(
        env,
        `/api/workspaces/${wsId}/members/${memberA.id}`,
        {
          method: "DELETE",
          cookie: owner.cookie,
        },
      );
      expect(removeRes.status).toBe(200);

      expect(memberAConn.ws.readyState).toBe(3);
      expect(memberAConn.closedEvents).toHaveLength(1);
      expect(memberAConn.closedEvents[0]?.code).toBe(4003);
      expect(memberAConn.received).toHaveLength(0);

      expect(ownerConn.received).toHaveLength(1);
      expect(ownerConn.received[0]?.type).toBe("members.updated");
      expect(memberBConn.received).toHaveLength(1);
      expect(memberBConn.received[0]?.type).toBe("members.updated");

      // Post new message -> delivered to owner and memberB, NEVER to removed memberA
      const msgRes = await apiFetch(env, `/api/workspaces/${wsId}/messages`, {
        method: "POST",
        cookie: owner.cookie,
        body: { content: "除外後の連絡", mode: "no_agent" },
      });
      expect(msgRes.status).toBe(200);

      expect(ownerConn.received).toHaveLength(2);
      expect(memberBConn.received).toHaveLength(2);
      expect(memberAConn.received).toHaveLength(0);

      // Delete workspace -> closes all remaining sockets with code 4004
      const deleteRes = await apiFetch(env, `/api/workspaces/${wsId}`, {
        method: "DELETE",
        cookie: owner.cookie,
      });
      expect(deleteRes.status).toBe(200);

      expect(ownerConn.ws.readyState).toBe(3);
      expect(ownerConn.closedEvents).toHaveLength(1);
      expect(ownerConn.closedEvents[0]?.code).toBe(4004);

      expect(memberBConn.ws.readyState).toBe(3);
      expect(memberBConn.closedEvents).toHaveLength(1);
      expect(memberBConn.closedEvents[0]?.code).toBe(4004);
    });
  });
});
