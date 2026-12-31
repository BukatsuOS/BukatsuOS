import { Hono } from "hono";
import bukatsuConfig from "../bukatsu.config.js";
import type { AppEnv } from "./types/env.js";
import { GATEKEEPER_TOOL_CATALOG } from "./gatekeeper/tools.js";
import { evaluateProviderDataPolicy } from "./gatekeeper/policy.js";
import { scanTextForPii, toClientSafeDlpResult } from "./gatekeeper/dlp.js";
import { z } from "zod";

const app = new Hono<{ Bindings: AppEnv }>();

// Structured JSON logging & global error handling (never use passThroughOnException)
app.onError((err, c) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(
    JSON.stringify({
      level: "error",
      message: "unhandled_api_error",
      path: c.req.path,
      method: c.req.method,
      error: message,
    }),
  );
  return c.json(
    {
      error: "Internal server error",
      code: "INTERNAL_ERROR",
    },
    500,
  );
});

/**
 * Public health & non-sensitive runtime status endpoint.
 * Note: BukatsuOS intentionally has NO unauthenticated `/api/setup` route;
 * initial setup is performed strictly via `npm run setup` CLI + Wrangler secrets.
 */
app.get("/api/health", (c) => {
  return c.json({
    ok: true,
    service: "bukatsu-os",
    version: "0.1.0",
    club: {
      name: bukatsuConfig.club.name,
      shortName: bukatsuConfig.club.shortName,
      locale: bukatsuConfig.club.locale,
      defaultTheme: bukatsuConfig.club.defaultTheme,
    },
    runtime: {
      hasD1: Boolean(c.env?.DB),
      hasKv: Boolean(c.env?.KV),
      hasWorkersAi: Boolean(c.env?.AI),
      hasPiiMasterKey: Boolean(c.env?.PII_MASTER_KEY),
    },
    gatekeeper: {
      layers: [
        "structural_tool_isolation",
        "server_side_dlp",
        "provider_data_policy",
        "write_tool_approval_queue",
      ],
      allowedTools: GATEKEEPER_TOOL_CATALOG.map((t) => ({
        name: t.name,
        mode: t.mode,
      })),
    },
    timestamp: new Date().toISOString(),
  });
});

/**
 * Returns non-sensitive AI provider metadata (never exposes API keys or secrets).
 */
app.get("/api/ai/providers", (c) => {
  const providers = bukatsuConfig.ai.providers.map((p) => ({
    id: p.id,
    label: p.label,
    kind: p.kind,
    model: p.model,
    dataPolicy: p.dataPolicy,
    enabled: p.enabled,
  }));
  return c.json({
    defaultProviderId: bukatsuConfig.ai.defaultProviderId,
    allowPersonalByok: bukatsuConfig.ai.allowPersonalByok,
    providers,
  });
});

const gatekeeperPreflightSchema = z.object({
  prompt: z.string().min(1).max(8000),
  providerId: z.string().min(1).optional(),
  contextSensitivity: z.enum(["public", "internal_club"]).default("internal_club"),
  includesInternalKnowledge: z.boolean().default(false),
  includesPrivateGithubData: z.boolean().default(false),
});

/**
 * Phase 1 Gatekeeper preflight preview endpoint for the starter UI shell.
 * Runs Layer 2 (regex DLP) and Layer 3 (provider data-policy guard) without
 * calling any external LLM or accessing PII tables.
 */
app.post("/api/gatekeeper/preflight", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = gatekeeperPreflightSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: "Invalid request payload",
        issues: parsed.error.issues.map((i) => i.message),
      },
      400,
    );
  }

  const providerId = parsed.data.providerId ?? bukatsuConfig.ai.defaultProviderId;
  const provider = bukatsuConfig.ai.providers.find((p) => p.id === providerId);
  if (!provider) {
    return c.json({ error: `Unknown provider: ${providerId}` }, 404);
  }

  const dlp = toClientSafeDlpResult(scanTextForPii(parsed.data.prompt));
  const policy = evaluateProviderDataPolicy({
    provider,
    contextSensitivity: parsed.data.contextSensitivity,
    includesInternalKnowledge: parsed.data.includesInternalKnowledge,
    includesPrivateGithubData: parsed.data.includesPrivateGithubData,
  });

  const allowed = !dlp.blocked && policy.allowed;
  return c.json(
    {
      allowed,
      dlp,
      policy,
      provider: {
        id: provider.id,
        label: provider.label,
        dataPolicy: provider.dataPolicy,
      },
    },
    allowed ? 200 : 422,
  );
});

app.all("/api/*", (c) => {
  return c.json({ error: "API route not found" }, 404);
});

// Serve Svelte 5 SPA via Cloudflare Workers Static Assets for non-API routes
app.all("*", (c) => {
  if (c.env?.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.text("BukatsuOS Worker is running. Build static assets with `npm run build:web`.", 200);
});

export { app };

export default {
  fetch(request: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> | Response {
    return app.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<AppEnv>;
