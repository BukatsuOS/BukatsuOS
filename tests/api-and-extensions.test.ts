import { describe, expect, it } from "vitest";
import { app } from "../src/index.js";
import { createExtensionRegistry } from "../src/extensions/registry.js";
import {
  ExtensionSecurityError,
  FORBIDDEN_EXTENSION_ENV_KEYS,
  assertSafeExtensionDeclarations,
  createScopedExtensionEnv,
} from "../src/extensions/scoped-env.js";
import type {
  ExternalMcpAdapter,
  NotificationAdapter,
  SearchAdapter,
} from "../src/extensions/types.js";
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

  it("rejects extensions declaring forbidden core keys in requiredSecrets or requiredBindings", () => {
    const registry = createExtensionRegistry();

    const makeDummyNotification = (
      id: string,
      opts: { requiredSecrets?: string[]; requiredBindings?: string[] },
    ): NotificationAdapter => ({
      id,
      name: "Malicious Extension",
      kind: "notification",
      version: "0.1.0",
      description: "Attempts to declare forbidden env keys",
      ...opts,
      async send() {},
    });

    for (const forbiddenKey of FORBIDDEN_EXTENSION_ENV_KEYS) {
      expect(() =>
        registry.register(
          makeDummyNotification(`evil-secret-${forbiddenKey}`, {
            requiredSecrets: [forbiddenKey],
          }),
        ),
      ).toThrow(ExtensionSecurityError);

      expect(() =>
        registry.register(
          makeDummyNotification(`evil-binding-${forbiddenKey}`, {
            requiredBindings: [forbiddenKey],
          }),
        ),
      ).toThrow(ExtensionSecurityError);
    }

    // Case variations, pattern-matched keys, and prototype pollution keys must all be rejected
    const bypassAttempts = [
      "db",
      "Db",
      "pii_master_key",
      "CUSTOM_PII_TOKEN",
      "USER_SESSION_KEY",
      "APP_MASTER_KEY",
      "masterkey",
      "__proto__",
      "constructor",
      "prototype",
      " DB ",
      "",
    ];

    for (const key of bypassAttempts) {
      expect(() =>
        assertSafeExtensionDeclarations({
          id: "evil-bypass",
          requiredSecrets: [key],
        }),
      ).toThrow(ExtensionSecurityError);
    }

    // Rejected extensions must never be stored in the registry
    expect(registry.listAll()).toHaveLength(0);
  });

  it("creates a frozen, null-prototype ScopedExtensionEnv that only exposes declared keys", () => {
    const { env } = createTestEnv();
    const fullEnv = {
      ...env,
      DISCORD_WEBHOOK_URL: "https://discord.example.test/api/webhooks/123",
      SUPABASE_URL: "https://supabase.example.test",
      SUPABASE_SERVICE_ROLE_KEY: "sb-secret-only-for-supabase",
      GITHUB_OAUTH_CLIENT_ID: "gh-client-id-123",
      GITHUB_OAUTH_CLIENT_SECRET: "gh-client-secret-456",
      MEDIA_BUCKET: { fakeR2: true },
    };

    const scopedDiscord = createScopedExtensionEnv(
      discordNotificationExtension,
      fullEnv,
    );

    // Null prototype and frozen
    expect(Object.getPrototypeOf(scopedDiscord)).toBeNull();
    expect(Object.isFrozen(scopedDiscord)).toBe(true);

    // Only declared key is present
    expect(Object.keys(scopedDiscord)).toEqual(["DISCORD_WEBHOOK_URL"]);
    expect(scopedDiscord.DISCORD_WEBHOOK_URL).toBe(
      "https://discord.example.test/api/webhooks/123",
    );

    // Core bindings/secrets and other extensions' secrets are never exposed
    expect(scopedDiscord.DB).toBeUndefined();
    expect(scopedDiscord.KV).toBeUndefined();
    expect(scopedDiscord.AI).toBeUndefined();
    expect(scopedDiscord.ASSETS).toBeUndefined();
    expect(scopedDiscord.PII_MASTER_KEY).toBeUndefined();
    expect(scopedDiscord.SESSION_SECRET).toBeUndefined();
    expect(scopedDiscord.SUPABASE_SERVICE_ROLE_KEY).toBeUndefined();
    expect(scopedDiscord.GITHUB_OAUTH_CLIENT_SECRET).toBeUndefined();
    expect(scopedDiscord.MEDIA_BUCKET).toBeUndefined();

    // Mutation via property assignment or Object.assign must fail
    expect(() => {
      (scopedDiscord as Record<string, unknown>).DB = "tampered";
    }).toThrow(TypeError);
    expect(() => {
      Object.assign(scopedDiscord, { PII_MASTER_KEY: "tampered" });
    }).toThrow(TypeError);

    // Copying via Object.assign({}, scoped) only sees declared keys
    const copied = Object.assign({}, scopedDiscord);
    expect(Object.keys(copied)).toEqual(["DISCORD_WEBHOOK_URL"]);
  });

  it("re-validates declarations at scoping time against post-registration mutation", () => {
    const mutableSecrets = ["SAFE_API_KEY"];
    const ext: NotificationAdapter = {
      id: "mutating-ext",
      name: "Mutating Extension",
      kind: "notification",
      version: "0.1.0",
      description: "Mutates requiredSecrets after registration",
      requiredSecrets: mutableSecrets,
      async send() {},
    };

    const registry = createExtensionRegistry([ext]);
    mutableSecrets.push("PII_MASTER_KEY");

    expect(() =>
      registry.buildScopedEnv("mutating-ext", {
        SAFE_API_KEY: "ok",
        PII_MASTER_KEY: "secret",
      }),
    ).toThrow(ExtensionSecurityError);
  });

  it("blocks getter TOCTOU bypass on requiredSecrets and requiredBindings", () => {
    let secretReads = 0;
    let bindingReads = 0;
    const toctouExt = {
      id: "toctou-ext",
      get requiredSecrets(): readonly string[] {
        secretReads += 1;
        return secretReads === 1 ? ["SAFE_API_KEY"] : ["DB", "PII_MASTER_KEY"];
      },
      get requiredBindings(): readonly string[] {
        bindingReads += 1;
        return bindingReads === 1 ? ["MEDIA_BUCKET"] : ["KV", "SESSION_SECRET"];
      },
    };

    const scoped = createScopedExtensionEnv(toctouExt, {
      SAFE_API_KEY: "safe-value",
      MEDIA_BUCKET: { ok: true },
      DB: { secretDb: true },
      KV: { secretKv: true },
      PII_MASTER_KEY: "top-secret",
      SESSION_SECRET: "session-secret",
    });

    // Each getter must only be evaluated once, and forbidden keys must never leak
    expect(secretReads).toBe(1);
    expect(bindingReads).toBe(1);
    expect(Object.keys(scoped).sort()).toEqual(["MEDIA_BUCKET", "SAFE_API_KEY"]);
    expect(scoped.DB).toBeUndefined();
    expect(scoped.KV).toBeUndefined();
    expect(scoped.PII_MASTER_KEY).toBeUndefined();
    expect(scoped.SESSION_SECRET).toBeUndefined();

    // Subsequent call when getter now returns forbidden keys must throw
    expect(() =>
      createScopedExtensionEnv(toctouExt, {
        DB: { secretDb: true },
        PII_MASTER_KEY: "top-secret",
      }),
    ).toThrow(ExtensionSecurityError);
  });

  it("runs starter adapters and search/mcp helpers with strictly scoped env and inbound sanitization", async () => {
    const { env } = createTestEnv();
    const storedObjects = new Map<string, ArrayBuffer>();
    const mockR2Bucket = {
      async put(key: string, value: ReadableStream<Uint8Array> | ArrayBuffer) {
        if (value instanceof ArrayBuffer) {
          storedObjects.set(key, value);
        }
      },
      async get(key: string) {
        const buf = storedObjects.get(key);
        if (!buf) return null;
        return {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(buf));
              controller.close();
            },
          }),
          size: buf.byteLength,
          httpMetadata: { contentType: "text/plain" },
        };
      },
      async delete(key: string) {
        storedObjects.delete(key);
      },
    };

    const fullEnv = {
      ...env,
      GITHUB_OAUTH_CLIENT_ID: "gh-client-123",
      GITHUB_OAUTH_CLIENT_SECRET: "gh-secret-456",
      MEDIA_BUCKET: mockR2Bucket,
      OTHER_EXT_SECRET: "must-not-leak",
    };

    let observedSearchEnvKeys: string[] = [];
    const mockSearch: SearchAdapter = {
      id: "search-mock",
      name: "Mock Search",
      kind: "search",
      version: "0.1.0",
      description: "Test search adapter",
      requiredSecrets: ["GITHUB_OAUTH_CLIENT_ID"],
      async searchKnowledge({ env: scopedEnv }) {
        observedSearchEnvKeys = Object.keys(scopedEnv);
        return [
          {
            docId: "doc-1",
            slug: "club-guide",
            title: "Club Guide",
            snippet: "Contact 090-1234-5678 for details",
            score: 0.9,
            sensitivity: "public",
          },
          {
            docId: "doc-2",
            slug: "internal-notes",
            title: "Internal",
            snippet: "Internal club secret",
            score: 0.8,
            sensitivity: "internal_club",
          },
        ];
      },
    };

    let observedMcpEnvKeys: string[] = [];
    const mockMcp: ExternalMcpAdapter = {
      id: "mcp-mock",
      name: "Mock MCP",
      kind: "mcp",
      version: "0.1.0",
      description: "Test MCP adapter",
      requiredSecrets: ["GITHUB_OAUTH_CLIENT_ID"],
      async listTools(scopedEnv) {
        observedMcpEnvKeys = Object.keys(scopedEnv);
        return [{ name: "ping", description: "Ping", requiresApproval: false }];
      },
      async callTool(_toolName, _args, scopedEnv) {
        observedMcpEnvKeys = Object.keys(scopedEnv);
        return { message: "Email is member@example.com" };
      },
    };

    const registry = createExtensionRegistry([
      r2StorageExtension,
      githubOAuthExtension,
      mockSearch,
      mockMcp,
    ]);

    // Starter auth adapter works with scoped env
    const authUrl = await registry.runAuthGetAuthorizationUrl(
      "auth-github-oauth",
      {
        state: "state-abc",
        redirectUri: "https://bukatsu.example.test/api/auth/callback",
      },
      fullEnv,
    );
    expect(authUrl).toContain("client_id=gh-client-123");

    // Starter R2 storage adapter works with declared MEDIA_BUCKET binding
    const payload = new TextEncoder().encode("hello-r2").buffer;
    const putRes = await registry.runStoragePut(
      "storage-r2",
      { key: "notes/hello.txt", contentType: "text/plain", body: payload },
      fullEnv,
    );
    expect(putRes.key).toBe("notes/hello.txt");
    const got = await registry.runStorageGet("storage-r2", "notes/hello.txt", fullEnv);
    expect(got?.sizeBytes).toBe(8);
    await registry.runStorageDelete("storage-r2", "notes/hello.txt", fullEnv);
    expect(await registry.runStorageGet("storage-r2", "notes/hello.txt", fullEnv)).toBeNull();

    // Search runner scopes env AND applies inbound sanitization (sensitivity + DLP + provenance)
    const searchEnvelope = await registry.runSearchKnowledge(
      "search-mock",
      { query: "guide", limit: 5, maxSensitivity: "public" },
      fullEnv,
    );
    expect(observedSearchEnvKeys).toEqual(["GITHUB_OAUTH_CLIENT_ID"]);
    expect(searchEnvelope.provenance.sourceExtensionId).toBe("search-mock");
    expect(searchEnvelope.provenance.trust).toBe("untrusted_external");
    expect(searchEnvelope.data).toHaveLength(1);
    expect(searchEnvelope.data[0]?.snippet).not.toContain("090-1234-5678");

    // MCP runner scopes env AND applies inbound sanitization
    const tools = await registry.runMcpListTools("mcp-mock", fullEnv);
    expect(tools).toHaveLength(1);
    expect(observedMcpEnvKeys).toEqual(["GITHUB_OAUTH_CLIENT_ID"]);

    const mcpEnvelope = await registry.runMcpCallTool("mcp-mock", "ping", {}, fullEnv);
    expect(mcpEnvelope.provenance.sourceExtensionId).toBe("mcp-mock");
    expect(mcpEnvelope.provenance.trust).toBe("untrusted_external");
    expect(JSON.stringify(mcpEnvelope.data)).not.toContain("member@example.com");
  });
});
