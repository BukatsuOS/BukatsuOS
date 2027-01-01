import { describe, expect, it, vi } from "vitest";
import { app } from "../src/index.js";
import { hashPassword } from "../src/auth/password.js";
import { consumeAiQuota } from "../src/ai/quota.js";
import bukatsuConfig from "../bukatsu.config.js";
import { createTestEnv } from "./helpers/mock-cf.js";
import type { AppEnv } from "../src/types/env.js";

const BASE_URL = "https://bukatsu.example.test";

async function apiFetch(
  env: AppEnv,
  path: string,
  options: {
    method?: string;
    cookie?: string;
    body?: unknown;
  } = {},
) {
  const method = options.method ?? "GET";
  const headers = new Headers();
  if (options.body !== undefined) {
    headers.set("Content-Type", "application/json");
  }
  if (options.cookie) {
    headers.set("Cookie", options.cookie);
  }
  if (method !== "GET" && method !== "HEAD") {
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
    role: "advisor" | "officer" | "member" | "alumni";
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
    .run(id, user.loginId, passwordHash, user.handle, user.role);

  const loginRes = await apiFetch(env, "/api/auth/login", {
    method: "POST",
    body: { loginId: user.loginId, password },
  });
  expect(loginRes.status).toBe(200);
  const setCookie = loginRes.headers.get("Set-Cookie") ?? "";
  const match = setCookie.match(/bukatsu_session=([^;]+)/);
  if (!match?.[1]) throw new Error("Missing session cookie");
  return { id, cookie: `bukatsu_session=${match[1]}` };
}

describe("v0.3 D1 FTS5 Knowledge Search, Outputs, BYOK Isolation & 4-Layer Gatekeeper", () => {
  it("supports FTS5 knowledge search, sanitizes hostile FTS5 operators, enforces alumni isolation, and blocks PII on save", async () => {
    const { env, sqlite } = createTestEnv();
    const member = await seedAndLogin(env, sqlite, {
      loginId: "mem_k1",
      handle: "部員A",
      role: "member",
    });
    const alumni = await seedAndLogin(env, sqlite, {
      loginId: "ob_k1",
      handle: "OB先輩",
      role: "alumni",
    });

    // Member creates public & internal_club knowledge docs
    const pubRes = await apiFetch(env, "/api/knowledge", {
      method: "POST",
      cookie: member.cookie,
      body: {
        slug: "svelte5-guide",
        title: "Svelte 5 入門ガイド",
        bodyMd: "Runes を使った軽量 SPA 開発手順です。",
        tags: ["frontend", "svelte"],
        sensitivity: "public",
      },
    });
    expect(pubRes.status).toBe(201);

    const internalRes = await apiFetch(env, "/api/knowledge", {
      method: "POST",
      cookie: member.cookie,
      body: {
        slug: "club-wifi-setup",
        title: "部室サーバー設定メモ",
        bodyMd: "Svelte 5 ビルド用 CI ランナーの部内限定設定手順です。",
        tags: ["infra"],
        sensitivity: "internal_club",
      },
    });
    expect(internalRes.status).toBe(201);
    const { doc: internalDoc } = (await internalRes.json()) as {
      doc: { id: string };
    };

    // Alumni cannot create knowledge
    const alumniCreate = await apiFetch(env, "/api/knowledge", {
      method: "POST",
      cookie: alumni.cookie,
      body: {
        title: "OB記事",
        bodyMd: "本文",
        sensitivity: "public",
      },
    });
    expect(alumniCreate.status).toBe(403);

    // DLP blocks PII inside knowledge creation
    const piiBlocked = await apiFetch(env, "/api/knowledge", {
      method: "POST",
      cookie: member.cookie,
      body: {
        title: "連絡網",
        bodyMd: "緊急連絡先 090-1234-5678",
        sensitivity: "internal_club",
      },
    });
    expect(piiBlocked.status).toBe(422);

    // Member FTS5 search finds both docs
    const memberSearch = await apiFetch(env, "/api/knowledge?q=Svelte", {
      cookie: member.cookie,
    });
    expect(memberSearch.status).toBe(200);
    const memberJson = (await memberSearch.json()) as {
      usedFts: boolean;
      docs: Array<{ slug: string }>;
    };
    expect(memberJson.usedFts).toBe(true);
    expect(memberJson.docs.map((d) => d.slug).sort()).toEqual([
      "club-wifi-setup",
      "svelte5-guide",
    ]);

    // Hostile FTS5 syntax/operators never crash
    const hostileQuery = encodeURIComponent('"Svelte"* OR NEAR(a,b) NOT () : ^');
    const hostileRes = await apiFetch(env, `/api/knowledge?q=${hostileQuery}`, {
      cookie: member.cookie,
    });
    expect(hostileRes.status).toBe(200);

    const onlyPunctRes = await apiFetch(
      env,
      `/api/knowledge?q=${encodeURIComponent('*** """ ()')}`,
      { cookie: member.cookie },
    );
    expect(onlyPunctRes.status).toBe(200);

    // Alumni FTS5 search sees ONLY public doc, and direct GET to internal doc is 403
    const alumniSearch = await apiFetch(env, "/api/knowledge?q=Svelte", {
      cookie: alumni.cookie,
    });
    expect(alumniSearch.status).toBe(200);
    const alumniJson = (await alumniSearch.json()) as {
      docs: Array<{ slug: string; sensitivity: string }>;
    };
    expect(alumniJson.docs).toHaveLength(1);
    expect(alumniJson.docs[0]?.slug).toBe("svelte5-guide");

    const alumniDirect = await apiFetch(
      env,
      `/api/knowledge/${internalDoc.id}`,
      { cookie: alumni.cookie },
    );
    expect(alumniDirect.status).toBe(403);
  });

  it("enforces strict BYOK isolation in shared workspaces, provider data-policy gating, and quota bypass", async () => {
    const { env, sqlite } = createTestEnv();
    const memberA = await seedAndLogin(env, sqlite, {
      loginId: "mem_a",
      handle: "部員A",
      role: "member",
    });
    const memberB = await seedAndLogin(env, sqlite, {
      loginId: "mem_b",
      handle: "部員B",
      role: "member",
    });

    // Member A stores personal BYOK key for groq-free (may_train)
    const secretApiKey = "gsk_super_secret_personal_key_9876";
    const putKeyRes = await apiFetch(env, "/api/ai/keys/groq-free", {
      method: "PUT",
      cookie: memberA.cookie,
      body: { apiKey: secretApiKey, label: "自分のGroq" },
    });
    expect(putKeyRes.status).toBe(200);
    const putKeyJson = (await putKeyRes.json()) as {
      key: { providerId: string; last4: string };
    };
    expect(putKeyJson.key.last4).toBe("9876");

    // Verify raw key is AES-GCM encrypted in D1 and NEVER returned by GET /api/ai/keys
    const rawKeyRow = sqlite
      .prepare("SELECT encrypted_api_key FROM user_ai_keys WHERE user_id = ?")
      .get(memberA.id) as { encrypted_api_key: string };
    expect(rawKeyRow.encrypted_api_key.startsWith("v1:")).toBe(true);
    expect(rawKeyRow.encrypted_api_key).not.toContain(secretApiKey);

    const listKeysText = await (
      await apiFetch(env, "/api/ai/keys", { cookie: memberA.cookie })
    ).text();
    expect(listKeysText).not.toContain(secretApiKey);
    expect(listKeysText).toContain("9876");

    // Create shared PUBLIC workspace and shared INTERNAL workspace
    const pubWsRes = await apiFetch(env, "/api/workspaces", {
      method: "POST",
      cookie: memberA.cookie,
      body: {
        title: "公開アルゴリズム勉強会",
        scope: "shared",
        contextSensitivity: "public",
        memberUserIds: [memberB.id],
      },
    });
    expect(pubWsRes.status).toBe(201);
    const { workspace: pubWs } = (await pubWsRes.json()) as {
      workspace: { id: string };
    };

    const internalWsRes = await apiFetch(env, "/api/workspaces", {
      method: "POST",
      cookie: memberA.cookie,
      body: {
        title: "文化祭部内企画",
        scope: "shared",
        contextSensitivity: "internal_club",
        memberUserIds: [memberB.id],
      },
    });
    expect(internalWsRes.status).toBe(201);
    const { workspace: internalWs } = (await internalWsRes.json()) as {
      workspace: { id: string };
    };

    // Member B CANNOT use Member A's BYOK key in shared workspace!
    const bByokAttempt = await apiFetch(
      env,
      `/api/workspaces/${pubWs.id}/messages`,
      {
        method: "POST",
        cookie: memberB.cookie,
        body: {
          content: "動的計画法の解説をして",
          mode: "chat",
          providerId: "groq-free",
          useByok: true,
        },
      },
    );
    expect(bByokAttempt.status).toBe(400);
    expect(((await bByokAttempt.json()) as { code: string }).code).toBe(
      "BYOK_KEY_NOT_FOUND",
    );

    // Layer 3: Member A CANNOT send internal_club workspace to may_train provider even with BYOK!
    const internalPolicyBlock = await apiFetch(
      env,
      `/api/workspaces/${internalWs.id}/messages`,
      {
        method: "POST",
        cookie: memberA.cookie,
        body: {
          content: "文化祭の部内進行を整理して",
          mode: "chat",
          providerId: "groq-free",
          useByok: true,
        },
      },
    );
    expect(internalPolicyBlock.status).toBe(422);
    expect(((await internalPolicyBlock.json()) as { code: string }).code).toBe(
      "PROVIDER_POLICY_VIOLATION",
    );

    // Exhaust Member A's shared daily quota via ClubStateDO -> shared Workers AI call returns 429
    for (let i = 0; i < bukatsuConfig.ai.quotas.dailyRequestsPerUser; i++) {
      const consumed = await consumeAiQuota(env.CLUB_STATE_DO, memberA.id);
      expect(consumed.allowed).toBe(true);
    }

    const quotaExceeded = await apiFetch(
      env,
      `/api/workspaces/${internalWs.id}/messages`,
      {
        method: "POST",
        cookie: memberA.cookie,
        body: {
          content: "テスト質問",
          mode: "chat",
          providerId: "workers-ai",
        },
      },
    );
    expect(quotaExceeded.status).toBe(429);
    expect(((await quotaExceeded.json()) as { code: string }).code).toBe(
      "AI_QUOTA_EXCEEDED",
    );

    // Member A CAN bypass exhausted shared quota using own BYOK on public workspace
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          model: "llama-3.3-70b-versatile",
          choices: [{ message: { content: "DP の基本解説です。" } }],
          usage: { total_tokens: 55 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    try {
      const byokOk = await apiFetch(
        env,
        `/api/workspaces/${pubWs.id}/messages`,
        {
          method: "POST",
          cookie: memberA.cookie,
          body: {
            content: "DP を教えて",
            mode: "chat",
            providerId: "groq-free",
            useByok: true,
          },
        },
      );
      expect(byokOk.status).toBe(200);
      const byokJson = (await byokOk.json()) as {
        providerUsed: { id: string; usedByok: boolean };
        assistantMessage: { content: string };
      };
      expect(byokJson.providerUsed.id).toBe("groq-free");
      expect(byokJson.providerUsed.usedByok).toBe(true);
      expect(byokJson.assistantMessage.content).toContain("DP の基本解説");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const calledInit = fetchMock.mock.calls[0]?.[1];
      const authHeader = (calledInit?.headers as Record<string, string>)
        ?.Authorization;
      expect(authHeader).toBe(`Bearer ${secretApiKey}`);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("enforces fail-closed real-name DLP in chat and Gatekeeper write-tool approvals (other user 403, re-DLP before write, expiry 410)", async () => {
    let aiMode: "clean_proposal" | "pii_proposal" = "clean_proposal";
    const { env, sqlite } = createTestEnv({
      async aiRun() {
        if (aiMode === "clean_proposal") {
          return {
            response: [
              "文化祭デモ手順書の下書きを提案します。",
              "```bukatsu-tool",
              JSON.stringify({
                tool: "propose_output",
                args: {
                  title: "文化祭デモ手順書",
                  contentMd: "# デモ手順\n1. 電源確認\n2. 起動確認",
                  outputType: "checklist",
                  visibility: "club",
                },
              }),
              "```",
            ].join("\n"),
            usage: { total_tokens: 80 },
          };
        }
        return {
          response: [
            "下書き案です。",
            "```bukatsu-tool",
            JSON.stringify({
              tool: "propose_output",
              args: {
                title: "連絡メモ",
                contentMd: "担当は 高橋美咲 さんです",
                outputType: "document",
                visibility: "club",
              },
            }),
            "```",
          ].join("\n"),
          usage: { total_tokens: 60 },
        };
      },
    });

    const memberA = await seedAndLogin(env, sqlite, {
      loginId: "gk_a",
      handle: "部員A",
      role: "member",
    });
    const memberB = await seedAndLogin(env, sqlite, {
      loginId: "gk_b",
      handle: "部員B",
      role: "member",
    });

    // Member A registers encrypted real name in `identity`
    const realName = "高橋美咲";
    const savePii = await apiFetch(
      env,
      `/api/directory/members/${memberA.id}/pii/identity`,
      {
        method: "PUT",
        cookie: memberA.cookie,
        body: {
          fields: [
            { fieldKey: "real_name", fieldLabel: "本名", value: realName },
          ],
        },
      },
    );
    expect(savePii.status).toBe(200);

    // Create shared workspace with A & B
    const wsRes = await apiFetch(env, "/api/workspaces", {
      method: "POST",
      cookie: memberA.cookie,
      body: {
        title: "文化祭準備",
        scope: "shared",
        contextSensitivity: "internal_club",
        memberUserIds: [memberB.id],
      },
    });
    const { workspace: ws } = (await wsRes.json()) as {
      workspace: { id: string };
    };

    // Layer 2: Chat blocks registered real name WITHOUT oracle leak
    const nameBlocked = await apiFetch(
      env,
      `/api/workspaces/${ws.id}/messages`,
      {
        method: "POST",
        cookie: memberB.cookie,
        body: {
          content: "高 橋　美 咲 さんの担当を確認したい",
          mode: "chat",
        },
      },
    );
    expect(nameBlocked.status).toBe(422);
    const blockedText = await nameBlocked.text();
    expect(blockedText).not.toContain("高橋");
    expect(blockedText).not.toContain("美咲");
    expect(blockedText).not.toContain("member_real_name");
    expect(blockedText).not.toContain("氏名");

    // Layer 2 Fail-Closed: Missing PII_MASTER_KEY with encrypted names -> 503
    const envNoKey = { ...env, PII_MASTER_KEY: undefined } as AppEnv;
    const failClosed = await apiFetch(
      envNoKey,
      `/api/workspaces/${ws.id}/messages`,
      {
        method: "POST",
        cookie: memberA.cookie,
        body: { content: "普通の質問", mode: "chat" },
      },
    );
    expect(failClosed.status).toBe(503);
    expect(((await failClosed.json()) as { code: string }).code).toBe(
      "DLP_UNAVAILABLE",
    );

    // Layer 4: Clean AI chat produces `pending` approval without writing to `outputs`
    const chatRes = await apiFetch(env, `/api/workspaces/${ws.id}/messages`, {
      method: "POST",
      cookie: memberA.cookie,
      body: { content: "文化祭のデモ手順書を作って", mode: "chat" },
    });
    expect(chatRes.status).toBe(200);
    const chatJson = (await chatRes.json()) as {
      proposedApprovals: Array<{ id: string; status: string; toolName: string }>;
    };
    expect(chatJson.proposedApprovals).toHaveLength(1);
    const approvalId = chatJson.proposedApprovals[0]!.id;
    expect(chatJson.proposedApprovals[0]!.status).toBe("pending");

    // Verify outputs table is STILL empty before approval
    const outputsBefore = sqlite
      .prepare("SELECT COUNT(*) as cnt FROM outputs")
      .get() as { cnt: number };
    expect(outputsBefore.cnt).toBe(0);

    // Member B (not requester, not advisor) CANNOT approve Member A's proposal -> 403
    const bApprove = await apiFetch(
      env,
      `/api/gatekeeper/approvals/${approvalId}/approve`,
      { method: "POST", cookie: memberB.cookie, body: {} },
    );
    expect(bApprove.status).toBe(403);

    // Member A approves -> Output is written to D1 and linked via resultEntityId
    const aApprove = await apiFetch(
      env,
      `/api/gatekeeper/approvals/${approvalId}/approve`,
      {
        method: "POST",
        cookie: memberA.cookie,
        body: { reviewNote: "内容確認OK" },
      },
    );
    expect(aApprove.status).toBe(200);
    const approveJson = (await aApprove.json()) as {
      approval: { status: string };
      resultEntityId: string;
      resultKind: string;
    };
    expect(approveJson.approval.status).toBe("approved");
    expect(approveJson.resultKind).toBe("output");

    const getOutRes = await apiFetch(
      env,
      `/api/outputs/${approveJson.resultEntityId}`,
      { cookie: memberB.cookie },
    );
    expect(getOutRes.status).toBe(200);

    // Re-DLP on approve: AI proposal containing a real name is BLOCKED at approval time
    aiMode = "pii_proposal";
    const piiPropChat = await apiFetch(
      env,
      `/api/workspaces/${ws.id}/messages`,
      {
        method: "POST",
        cookie: memberA.cookie,
        body: { content: "連絡メモを作って", mode: "chat" },
      },
    );
    const { proposedApprovals: piiApprovals } = (await piiPropChat.json()) as {
      proposedApprovals: Array<{ id: string }>;
    };
    const piiApprovalId = piiApprovals[0]!.id;

    const piiApproveRes = await apiFetch(
      env,
      `/api/gatekeeper/approvals/${piiApprovalId}/approve`,
      { method: "POST", cookie: memberA.cookie, body: {} },
    );
    expect(piiApproveRes.status).toBe(422);
    const piiApproveText = await piiApproveRes.text();
    expect(piiApproveText).not.toContain("高橋");
    expect(piiApproveText).not.toContain("member_real_name");

    // Expired approval (>24h old) is rejected with 410 APPROVAL_EXPIRED
    const oldCreatedAt = new Date(
      Date.now() - 25 * 60 * 60 * 1000,
    ).toISOString();
    sqlite
      .prepare("UPDATE gatekeeper_approvals SET created_at = ? WHERE id = ?")
      .run(oldCreatedAt, piiApprovalId);
    const expiredRes = await apiFetch(
      env,
      `/api/gatekeeper/approvals/${piiApprovalId}/approve`,
      { method: "POST", cookie: memberA.cookie, body: {} },
    );
    expect(expiredRes.status).toBe(410);
    expect(((await expiredRes.json()) as { code: string }).code).toBe(
      "APPROVAL_EXPIRED",
    );
  });

  it("blocks alumni RBAC bypasses across outputs PATCH, internal_club workspaces, and Gatekeeper approvals", async () => {
    const { env, sqlite } = createTestEnv();
    const member = await seedAndLogin(env, sqlite, {
      loginId: "rbac_mem",
      handle: "現役部員",
      role: "member",
    });
    const alumni = await seedAndLogin(env, sqlite, {
      loginId: "rbac_ob",
      handle: "OB部員",
      role: "alumni",
    });

    // 1. Alumni cannot PATCH a private output to club visibility
    const privOut = await apiFetch(env, "/api/outputs", {
      method: "POST",
      cookie: alumni.cookie,
      body: {
        title: "OBメモ",
        contentMd: "公開前メモ",
        visibility: "private",
      },
    });
    expect(privOut.status).toBe(201);
    const { output } = (await privOut.json()) as { output: { id: string } };

    const patchClub = await apiFetch(env, `/api/outputs/${output.id}`, {
      method: "PATCH",
      cookie: alumni.cookie,
      body: { visibility: "club" },
    });
    expect(patchClub.status).toBe(403);

    // 2. Member cannot create an internal_club shared workspace including alumni
    const internalWithAlumni = await apiFetch(env, "/api/workspaces", {
      method: "POST",
      cookie: member.cookie,
      body: {
        title: "部内会議",
        scope: "shared",
        contextSensitivity: "internal_club",
        memberUserIds: [alumni.id],
      },
    });
    expect(internalWithAlumni.status).toBe(403);
    expect(((await internalWithAlumni.json()) as { code: string }).code).toBe(
      "FORBIDDEN_ALUMNI_INTERNAL",
    );

    // 3. Member cannot upgrade a public shared workspace with alumni to internal_club
    const pubShared = await apiFetch(env, "/api/workspaces", {
      method: "POST",
      cookie: member.cookie,
      body: {
        title: "公開交流",
        scope: "shared",
        contextSensitivity: "public",
        memberUserIds: [alumni.id],
      },
    });
    expect(pubShared.status).toBe(201);
    const { workspace: pubWs } = (await pubShared.json()) as {
      workspace: { id: string };
    };

    const upgradeRes = await apiFetch(env, `/api/workspaces/${pubWs.id}`, {
      method: "PATCH",
      cookie: member.cookie,
      body: { contextSensitivity: "internal_club" },
    });
    expect(upgradeRes.status).toBe(403);
    expect(((await upgradeRes.json()) as { code: string }).code).toBe(
      "FORBIDDEN_ALUMNI_INTERNAL",
    );

    // 4. Alumni cannot request propose_knowledge_draft in chat
    const alumniDraftReq = await apiFetch(
      env,
      `/api/workspaces/${pubWs.id}/messages`,
      {
        method: "POST",
        cookie: alumni.cookie,
        body: {
          content: "ナレッジ下書きを作って",
          mode: "chat",
          proposeTool: "propose_knowledge_draft",
        },
      },
    );
    expect(alumniDraftReq.status).toBe(403);

    // 5. Even if a pending approval row exists for alumni (knowledge draft or club output),
    // POST /api/gatekeeper/approvals/:id/approve MUST reject with 403 and write 0 rows
    const kApprovalId = crypto.randomUUID();
    const oApprovalId = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    sqlite
      .prepare(
        `INSERT INTO gatekeeper_approvals (id, workspace_id, requested_by, tool_name, payload_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        kApprovalId,
        pubWs.id,
        alumni.id,
        "propose_knowledge_draft",
        JSON.stringify({
          slug: "alumni-bypass-attempt",
          title: "OBバイパス検証",
          bodyMd: "テスト本文",
          tags: [],
          sensitivity: "public",
        }),
        nowIso,
      );
    sqlite
      .prepare(
        `INSERT INTO gatekeeper_approvals (id, workspace_id, requested_by, tool_name, payload_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        oApprovalId,
        pubWs.id,
        alumni.id,
        "propose_output",
        JSON.stringify({
          title: "OB部内出力検証",
          contentMd: "テスト本文",
          outputType: "document",
          visibility: "club",
        }),
        nowIso,
      );

    expect(
      (
        await apiFetch(
          env,
          `/api/gatekeeper/approvals/${kApprovalId}/approve`,
          { method: "POST", cookie: alumni.cookie, body: {} },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await apiFetch(
          env,
          `/api/gatekeeper/approvals/${oApprovalId}/approve`,
          { method: "POST", cookie: alumni.cookie, body: {} },
        )
      ).status,
    ).toBe(403);

    const kCount = sqlite
      .prepare("SELECT COUNT(*) as cnt FROM knowledge_docs")
      .get() as { cnt: number };
    expect(kCount.cnt).toBe(0);
  });
});
