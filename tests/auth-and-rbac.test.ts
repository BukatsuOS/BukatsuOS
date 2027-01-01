import { describe, expect, it } from "vitest";
import { app } from "../src/index.js";
import { hashPassword } from "../src/auth/password.js";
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
    includeCsrf?: boolean;
    origin?: string;
    ip?: string;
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
  if (options.includeCsrf !== false && method !== "GET" && method !== "HEAD") {
    headers.set("X-Requested-With", "BukatsuOS");
  }
  if (options.origin) {
    headers.set("Origin", options.origin);
  }
  if (options.ip) {
    headers.set("CF-Connecting-IP", options.ip);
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

function extractSessionCookie(res: Response): string {
  const setCookie = res.headers.get("Set-Cookie") ?? "";
  const match = setCookie.match(/bukatsu_session=([^;]+)/);
  if (!match?.[1]) {
    throw new Error(`Expected bukatsu_session cookie, got: ${setCookie}`);
  }
  return `bukatsu_session=${match[1]}`;
}

async function seedAdvisor(
  sqlite: ReturnType<typeof createTestEnv>["sqlite"],
  loginId = "advisor01",
  password = "AdvisorSuperSecret123!",
) {
  const id = crypto.randomUUID();
  const passwordHash = await hashPassword(password);
  sqlite
    .prepare(
      `INSERT INTO users (id, login_id, password_hash, handle, role, status)
       VALUES (?, ?, ?, ?, 'advisor', 'active')`,
    )
    .run(id, loginId, passwordHash, "顧問先生");
  return { id, loginId, password };
}

describe("v0.2 Auth, Invites, 4-Tier RBAC, Encrypted PII & Audit Logs", () => {
  it("enforces CSRF header & origin checks on state-changing routes", async () => {
    const { env } = createTestEnv();

    const missingHeader = await apiFetch(env, "/api/auth/login", {
      method: "POST",
      includeCsrf: false,
      body: { loginId: "a", password: "b" },
    });
    expect(missingHeader.status).toBe(403);
    expect(((await missingHeader.json()) as { code: string }).code).toBe(
      "CSRF_HEADER_MISSING",
    );

    const crossOrigin = await apiFetch(env, "/api/auth/login", {
      method: "POST",
      origin: "https://evil.example.com",
      body: { loginId: "a", password: "b" },
    });
    expect(crossOrigin.status).toBe(403);
    expect(((await crossOrigin.json()) as { code: string }).code).toBe(
      "CSRF_ORIGIN_MISMATCH",
    );
  });

  it("completes full invite -> register -> login -> me -> logout lifecycle with secure cookies and hashed invite tokens", async () => {
    const { env, sqlite } = createTestEnv();
    const advisor = await seedAdvisor(sqlite);

    // 1. Advisor logs in
    const loginRes = await apiFetch(env, "/api/auth/login", {
      method: "POST",
      body: { loginId: advisor.loginId, password: advisor.password },
    });
    expect(loginRes.status).toBe(200);
    const setCookieHeader = loginRes.headers.get("Set-Cookie") ?? "";
    expect(setCookieHeader).toContain("HttpOnly");
    expect(setCookieHeader).toContain("SameSite=Lax");
    expect(setCookieHeader).toContain("Secure");
    const advisorCookie = extractSessionCookie(loginRes);

    // 2. GET /api/auth/me
    const meRes = await apiFetch(env, "/api/auth/me", { cookie: advisorCookie });
    expect(meRes.status).toBe(200);
    const meJson = (await meRes.json()) as {
      user: { role: string };
      permissions: { canManageGrants: boolean; canViewAuditLogs: boolean };
    };
    expect(meJson.user.role).toBe("advisor");
    expect(meJson.permissions.canManageGrants).toBe(true);
    expect(meJson.permissions.canViewAuditLogs).toBe(true);

    // 3. Create single-use officer invite
    const invRes = await apiFetch(env, "/api/auth/invites", {
      method: "POST",
      cookie: advisorCookie,
      body: { role: "officer", maxUses: 1, expiresInHours: 24 },
    });
    expect(invRes.status).toBe(201);
    const invJson = (await invRes.json()) as {
      invite: { id: string; role: string };
      rawToken: string;
    };
    expect(invJson.rawToken.length).toBeGreaterThanOrEqual(32);

    // Verify D1 stores ONLY token_hash (never rawToken)
    const dbInvite = sqlite
      .prepare("SELECT token_hash FROM invite_links WHERE id = ?")
      .get(invJson.invite.id) as { token_hash: string };
    expect(dbInvite.token_hash).not.toBe(invJson.rawToken);
    expect(dbInvite.token_hash).toHaveLength(64);

    // Verify GET /api/auth/invites never exposes token_hash
    const listInvRes = await apiFetch(env, "/api/auth/invites", {
      cookie: advisorCookie,
    });
    const listInvText = await listInvRes.text();
    expect(listInvText).not.toContain(dbInvite.token_hash);
    expect(listInvText).not.toContain(invJson.rawToken);

    // 4. Preview invite (public)
    const previewRes = await apiFetch(
      env,
      `/api/auth/invites/${encodeURIComponent(invJson.rawToken)}/preview`,
    );
    expect(previewRes.status).toBe(200);
    const previewJson = (await previewRes.json()) as {
      valid: boolean;
      role: string;
    };
    expect(previewJson.valid).toBe(true);
    expect(previewJson.role).toBe("officer");

    // 5. Reject password < 10 chars
    const shortPwRes = await apiFetch(env, "/api/auth/register", {
      method: "POST",
      body: {
        inviteToken: invJson.rawToken,
        loginId: "officer01",
        password: "short",
        handle: "部長",
      },
    });
    expect(shortPwRes.status).toBe(400);

    // 6. Register officer cleanly
    const regRes = await apiFetch(env, "/api/auth/register", {
      method: "POST",
      body: {
        inviteToken: invJson.rawToken,
        loginId: "officer01",
        password: "OfficerPassword2026!",
        handle: "部長",
        grade: 3,
        team: "web",
        githubUsername: "bucho-dev",
      },
    });
    expect(regRes.status).toBe(201);
    const officerCookie = extractSessionCookie(regRes);

    // 7. Reusing exhausted single-use invite fails
    const reuseRes = await apiFetch(env, "/api/auth/register", {
      method: "POST",
      body: {
        inviteToken: invJson.rawToken,
        loginId: "another01",
        password: "AnotherPassword2026!",
        handle: "別人",
      },
    });
    expect(reuseRes.status).toBe(400);

    // 8. Logout invalidates session
    const logoutRes = await apiFetch(env, "/api/auth/logout", {
      method: "POST",
      cookie: officerCookie,
    });
    expect(logoutRes.status).toBe(200);
    const afterLogoutMe = await apiFetch(env, "/api/auth/me", {
      cookie: officerCookie,
    });
    expect(afterLogoutMe.status).toBe(401);
  });

  it("prevents privilege escalation, enforces categorized encrypted PII + grants + audit logs (zero plaintext PII in DB/logs), and blocks member real names in Gatekeeper DLP without oracle leak", async () => {
    const { env, sqlite } = createTestEnv();
    const advisor = await seedAdvisor(sqlite);

    const advisorLogin = await apiFetch(env, "/api/auth/login", {
      method: "POST",
      body: { loginId: advisor.loginId, password: advisor.password },
    });
    const advisorCookie = extractSessionCookie(advisorLogin);

    // Helper to create & register a user of a given role
    async function registerWithRole(
      creatorCookie: string,
      role: "officer" | "member",
      loginId: string,
      handle: string,
    ) {
      const invRes = await apiFetch(env, "/api/auth/invites", {
        method: "POST",
        cookie: creatorCookie,
        body: { role, maxUses: 1 },
      });
      expect(invRes.status).toBe(201);
      const { rawToken } = (await invRes.json()) as { rawToken: string };
      const regRes = await apiFetch(env, "/api/auth/register", {
        method: "POST",
        body: {
          inviteToken: rawToken,
          loginId,
          password: `${loginId}-StrongPass2026!`,
          handle,
          grade: 2,
          team: "ai",
        },
      });
      expect(regRes.status).toBe(201);
      const { user } = (await regRes.json()) as { user: { id: string } };
      return { userId: user.id, cookie: extractSessionCookie(regRes) };
    }

    const officer = await registerWithRole(
      advisorCookie,
      "officer",
      "officer_a",
      "副部長A",
    );
    // Officer CANNOT invite advisor or officer (privilege escalation blocked)
    const escAdvisor = await apiFetch(env, "/api/auth/invites", {
      method: "POST",
      cookie: officer.cookie,
      body: { role: "advisor" },
    });
    expect(escAdvisor.status).toBe(403);
    const escOfficer = await apiFetch(env, "/api/auth/invites", {
      method: "POST",
      cookie: officer.cookie,
      body: { role: "officer" },
    });
    expect(escOfficer.status).toBe(403);

    // Officer CAN invite member
    const member1 = await registerWithRole(
      officer.cookie,
      "member",
      "member_1",
      "タロウ",
    );
    const member2 = await registerWithRole(
      officer.cookie,
      "member",
      "member_2",
      "ジロウ",
    );

    // Member 1 saves own confidential identity & emergency_contact PII
    const realName = "鈴木一郎";
    const studentId = "26S0421";
    const guardianPhone = "090-9999-8888";

    const saveIdRes = await apiFetch(
      env,
      `/api/directory/members/${member1.userId}/pii/identity`,
      {
        method: "PUT",
        cookie: member1.cookie,
        body: {
          fields: [
            { fieldKey: "real_name", fieldLabel: "本名", value: realName },
            { fieldKey: "student_id", fieldLabel: "学籍番号", value: studentId },
          ],
        },
      },
    );
    expect(saveIdRes.status).toBe(200);

    const saveEmgRes = await apiFetch(
      env,
      `/api/directory/members/${member1.userId}/pii/emergency_contact`,
      {
        method: "PUT",
        cookie: member1.cookie,
        body: {
          fields: [
            {
              fieldKey: "guardian_phone",
              fieldLabel: "保護者電話",
              value: guardianPhone,
            },
          ],
        },
      },
    );
    expect(saveEmgRes.status).toBe(200);

    // Verify raw D1 ciphertext is AES-GCM encrypted (v1:...) with ZERO plaintext
    const rawPiiRows = sqlite
      .prepare("SELECT field_key, ciphertext FROM member_pii_fields WHERE user_id = ?")
      .all(member1.userId) as Array<{ field_key: string; ciphertext: string }>;
    expect(rawPiiRows).toHaveLength(3);
    for (const row of rawPiiRows) {
      expect(row.ciphertext.startsWith("v1:")).toBe(true);
      expect(row.ciphertext).not.toContain(realName);
      expect(row.ciphertext).not.toContain(studentId);
      expect(row.ciphertext).not.toContain(guardianPhone);
    }

    // Member 2 CANNOT read or write Member 1's confidential PII
    const m2ReadM1 = await apiFetch(
      env,
      `/api/directory/members/${member1.userId}`,
      { cookie: member2.cookie },
    );
    expect(m2ReadM1.status).toBe(200);
    const m2ReadText = await m2ReadM1.text();
    expect(m2ReadText).not.toContain(realName);
    expect(m2ReadText).not.toContain(studentId);
    expect(m2ReadText).not.toContain(guardianPhone);

    const m2WriteM1 = await apiFetch(
      env,
      `/api/directory/members/${member1.userId}/pii/identity`,
      {
        method: "PUT",
        cookie: member2.cookie,
        body: {
          fields: [{ fieldKey: "real_name", fieldLabel: "本名", value: "改ざん" }],
        },
      },
    );
    expect(m2WriteM1.status).toBe(403);

    // Officer WITHOUT grant CANNOT read Member 1's `identity`
    const offBeforeGrant = await apiFetch(
      env,
      `/api/directory/members/${member1.userId}`,
      { cookie: officer.cookie },
    );
    const offBeforeJson = (await offBeforeGrant.json()) as {
      categories: Array<{
        category: { id: string };
        accessible: boolean;
        fields: unknown[];
      }>;
    };
    const identityBefore = offBeforeJson.categories.find(
      (c) => c.category.id === "identity",
    );
    expect(identityBefore?.accessible).toBe(false);
    expect(identityBefore?.fields).toHaveLength(0);

    // Officer CANNOT manage grants or view audit logs
    expect(
      (
        await apiFetch(env, "/api/directory/grants", {
          cookie: officer.cookie,
        })
      ).status,
    ).toBe(403);
    expect(
      (await apiFetch(env, "/api/audit-logs", { cookie: officer.cookie }))
        .status,
    ).toBe(403);

    // Advisor grants officer read-only access to `identity`
    const grantRes = await apiFetch(env, "/api/directory/grants", {
      method: "POST",
      cookie: advisorCookie,
      body: {
        userId: officer.userId,
        categoryId: "identity",
        canRead: true,
        canWrite: false,
        reason: "大会エントリー名簿確認のため",
      },
    });
    expect(grantRes.status).toBe(201);
    const { grant } = (await grantRes.json()) as { grant: { id: string } };

    // Officer WITH grant CAN read decrypted `identity`, CANNOT read `emergency_contact`, CANNOT write `identity`
    const offWithGrant = await apiFetch(
      env,
      `/api/directory/members/${member1.userId}`,
      { cookie: officer.cookie },
    );
    const offWithJson = (await offWithGrant.json()) as {
      categories: Array<{
        category: { id: string };
        accessible: boolean;
        canWrite: boolean;
        fields: Array<{ fieldKey: string; value: string }>;
      }>;
    };
    const identityAfter = offWithJson.categories.find(
      (c) => c.category.id === "identity",
    );
    expect(identityAfter?.accessible).toBe(true);
    expect(identityAfter?.canWrite).toBe(false);
    expect(
      identityAfter?.fields.find((f) => f.fieldKey === "real_name")?.value,
    ).toBe(realName);
    const emergencyAfter = offWithJson.categories.find(
      (c) => c.category.id === "emergency_contact",
    );
    expect(emergencyAfter?.accessible).toBe(false);

    // Officer write on read-only grant fails with 403
    const offWriteAttempt = await apiFetch(
      env,
      `/api/directory/members/${member1.userId}/pii/identity`,
      {
        method: "PUT",
        cookie: officer.cookie,
        body: {
          fields: [{ fieldKey: "real_name", fieldLabel: "本名", value: "変更" }],
        },
      },
    );
    expect(offWriteAttempt.status).toBe(403);

    // Advisor revokes grant -> officer immediately loses access
    const revokeRes = await apiFetch(
      env,
      `/api/directory/grants/${grant.id}`,
      { method: "DELETE", cookie: advisorCookie },
    );
    expect(revokeRes.status).toBe(200);
    const offAfterRevoke = await apiFetch(
      env,
      `/api/directory/members/${member1.userId}`,
      { cookie: officer.cookie },
    );
    const offRevokeJson = (await offAfterRevoke.json()) as {
      categories: Array<{ category: { id: string }; accessible: boolean }>;
    };
    expect(
      offRevokeJson.categories.find((c) => c.category.id === "identity")
        ?.accessible,
    ).toBe(false);

    // Authenticated Gatekeeper DLP blocks Member 1's encrypted real name WITHOUT oracle leak
    const dlpRes = await apiFetch(env, "/api/gatekeeper/preflight", {
      method: "POST",
      cookie: member2.cookie,
      body: {
        prompt: "文化祭展示の担当は 鈴 木　一 郎 さんです",
        contextSensitivity: "internal_club",
      },
    });
    expect(dlpRes.status).toBe(422);
    const dlpBodyText = await dlpRes.text();
    expect(dlpBodyText).not.toContain("member_real_name");
    expect(dlpBodyText).not.toContain("鈴木");
    expect(dlpBodyText).not.toContain("一郎");
    expect(dlpBodyText).not.toContain("氏名");
    expect(dlpBodyText).not.toContain("実名");
    const dlpJson = JSON.parse(dlpBodyText) as {
      allowed: boolean;
      dlp: { blocked: boolean; findings: Array<{ code: string }> };
    };
    expect(dlpJson.allowed).toBe(false);
    expect(dlpJson.dlp.blocked).toBe(true);
    expect(dlpJson.dlp.findings[0]?.code).toBe("pii_policy_violation");

    // Fail-closed real-name DLP: if encrypted real-name rows exist and PII_MASTER_KEY is missing,
    // preflight MUST reject (503 DLP_UNAVAILABLE) rather than silently failing open!
    const envWithoutMasterKey = { ...env, PII_MASTER_KEY: undefined } as AppEnv;
    const failClosedRes = await apiFetch(
      envWithoutMasterKey,
      "/api/gatekeeper/preflight",
      {
        method: "POST",
        cookie: member2.cookie,
        body: {
          prompt: "文化祭展示の担当は 鈴木一郎 さんです",
          contextSensitivity: "internal_club",
        },
      },
    );
    expect(failClosedRes.status).toBe(503);
    expect(((await failClosedRes.json()) as { code: string }).code).toBe(
      "DLP_UNAVAILABLE",
    );

    // Audit logs: Advisor sees pii.read, pii.write, pii.grant_created, pii.grant_revoked, ai.dlp_blocked
    // AND ZERO plaintext PII values ever appear in audit_logs!
    const auditRes = await apiFetch(env, "/api/audit-logs?limit=100", {
      cookie: advisorCookie,
    });
    expect(auditRes.status).toBe(200);
    const auditText = await auditRes.text();
    expect(auditText).not.toContain(realName);
    expect(auditText).not.toContain(studentId);
    expect(auditText).not.toContain(guardianPhone);
    expect(auditText).not.toContain(advisor.password);

    const auditJson = JSON.parse(auditText) as {
      logs: Array<{ action: string; categoryId: string | null }>;
    };
    const actions = new Set(auditJson.logs.map((l) => l.action));
    expect(actions.has("pii.write")).toBe(true);
    expect(actions.has("pii.read")).toBe(true);
    expect(actions.has("pii.grant_created")).toBe(true);
    expect(actions.has("pii.grant_revoked")).toBe(true);
    expect(actions.has("ai.dlp_blocked")).toBe(true);
  });

  it("rate-limits repeated failed login attempts via Durable Object with zero KV writes", async () => {
    const { env, kvStore } = createTestEnv();
    let lastStatus = 0;
    for (let i = 0; i < 16; i++) {
      const res = await apiFetch(env, "/api/auth/login", {
        method: "POST",
        ip: "203.0.113.42",
        body: { loginId: "nobody", password: "wrong-password" },
      });
      lastStatus = res.status;
    }
    expect(lastStatus).toBe(429);
    expect(kvStore.size).toBe(0);
  });
});
