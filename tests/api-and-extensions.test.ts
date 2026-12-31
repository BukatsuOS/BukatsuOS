import { describe, expect, it } from "vitest";
import { app } from "../src/index.js";
import { createExtensionRegistry } from "../src/extensions/registry.js";
import { r2StorageExtension } from "../extensions/storage-r2.js";
import { supabaseSearchExtension } from "../extensions/search-supabase.js";
import { githubOAuthExtension } from "../extensions/auth-oauth.js";
import { discordNotificationExtension } from "../extensions/notify-discord.js";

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
    const res = await app.request("/api/setup", { method: "POST" });
    expect(res.status).toBe(404);
  });

  it("POST /api/gatekeeper/preflight blocks PII and may_train internal requests", async () => {
    const dlpBlocked = await app.request("/api/gatekeeper/preflight", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "緊急連絡先は 090-1111-2222 です",
        contextSensitivity: "internal_club",
      }),
    });
    expect(dlpBlocked.status).toBe(422);
    const dlpJson = (await dlpBlocked.json()) as {
      allowed: boolean;
      dlp: { blocked: boolean };
    };
    expect(dlpJson.allowed).toBe(false);
    expect(dlpJson.dlp.blocked).toBe(true);

    const cleanAllowed = await app.request("/api/gatekeeper/preflight", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "文化祭の展示チェックリストを作って",
        contextSensitivity: "internal_club",
      }),
    });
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
