import { describe, expect, it } from "vitest";
import { app } from "../src/index.js";
import { createExtensionRegistry } from "../src/extensions/registry.js";
import { r2StorageExtension } from "../extensions/storage-r2.js";
import { supabaseSearchExtension } from "../extensions/search-supabase.js";
import { githubOAuthExtension } from "../extensions/auth-oauth.js";
import { discordNotificationExtension } from "../extensions/notify-discord.js";
import { createTestEnv } from "./helpers/mock-cf.js";
import { hashPassword } from "../src/auth/password.js";

describe("Core Hono API routes", () => {
  it("GET /api/health returns club metadata and 4-layer Gatekeeper info", async () => {
    const res = await app.request("/api/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      service: string;
      gatekeeper: { layers: string[]; allowedTools: Array<{ name: string }> };
    };
    expect(body.ok).toBe(true);
    expect(body.service).toBe("bukatsu-os");
    expect(body.gatekeeper.layers).toHaveLength(4);
    expect(body.gatekeeper.allowedTools.map((t) => t.name)).toContain(
      "search_knowledge",
    );
  });

  it("exposes NO unauthenticated /api/setup endpoint", async () => {
    const res = await app.request("/api/setup", {
      method: "POST",
      headers: { "X-Requested-With": "BukatsuOS" },
    });
    expect(res.status).toBe(404);
  });

  it("POST /api/gatekeeper/preflight requires authentication and blocks PII when authenticated", async () => {
    const { env, sqlite } = createTestEnv();

    // Unauthenticated call must be rejected with 401
    const unauth = await app.fetch(
      new Request("https://bukatsu.example.test/api/gatekeeper/preflight", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "BukatsuOS",
        },
        body: JSON.stringify({
          prompt: "文化祭の展示チェックリストを作って",
          contextSensitivity: "internal_club",
        }),
      }),
      env,
    );
    expect(unauth.status).toBe(401);

    // Log in as seeded user
    const pwHash = await hashPassword("MemberPass12345!");
    sqlite
      .prepare(
        `INSERT INTO users (id, login_id, password_hash, handle, role, status)
         VALUES (?, ?, ?, ?, 'member', 'active')`,
      )
      .run("u-1", "member1", pwHash, "テスト部員");

    const loginRes = await app.fetch(
      new Request("https://bukatsu.example.test/api/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "BukatsuOS",
        },
        body: JSON.stringify({
          loginId: "member1",
          password: "MemberPass12345!",
        }),
      }),
      env,
    );
    expect(loginRes.status).toBe(200);
    const cookie = (loginRes.headers.get("Set-Cookie") ?? "").split(";")[0]!;

    const dlpBlocked = await app.fetch(
      new Request("https://bukatsu.example.test/api/gatekeeper/preflight", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "BukatsuOS",
          Cookie: cookie,
        },
        body: JSON.stringify({
          prompt: "緊急連絡先は 090-1111-2222 です",
          contextSensitivity: "internal_club",
        }),
      }),
      env,
    );
    expect(dlpBlocked.status).toBe(422);
    const dlpJson = (await dlpBlocked.json()) as {
      allowed: boolean;
      dlp: { blocked: boolean };
    };
    expect(dlpJson.allowed).toBe(false);
    expect(dlpJson.dlp.blocked).toBe(true);

    const cleanAllowed = await app.fetch(
      new Request("https://bukatsu.example.test/api/gatekeeper/preflight", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "BukatsuOS",
          Cookie: cookie,
        },
        body: JSON.stringify({
          prompt: "文化祭の展示チェックリストを作って",
          contextSensitivity: "internal_club",
        }),
      }),
      env,
    );
    expect(cleanAllowed.status).toBe(200);
    const okJson = (await cleanAllowed.json()) as { allowed: boolean };
    expect(okJson.allowed).toBe(true);
  });
});

describe("Hybrid ExtensionRegistry", () => {
  it("registers and filters extensions by kind and runtime enable flags", () => {
    const registry = createExtensionRegistry([
      r2StorageExtension,
      supabaseSearchExtension,
      githubOAuthExtension,
      discordNotificationExtension,
    ]);

    expect(registry.listAll()).toHaveLength(4);
    expect(registry.getStorage("storage-r2")?.name).toContain("R2");
    expect(registry.getSearch("search-supabase-pgvector")?.kind).toBe("search");
    expect(registry.getAuthProvider("auth-github-oauth")?.kind).toBe("auth");
    expect(registry.getNotification("notify-discord-webhook")?.kind).toBe(
      "notification",
    );

    const enabledOnly = registry.listByKind("storage", { "storage-r2": false });
    expect(enabledOnly).toHaveLength(0);
  });
});
