import { Hono } from "hono";
import bukatsuConfig from "../bukatsu.config.js";
import type { AppEnv } from "./types/env.js";
import { GATEKEEPER_TOOL_CATALOG } from "./gatekeeper/tools.js";
import { evaluateProviderDataPolicy } from "./gatekeeper/policy.js";
import { scanTextForPii, toClientSafeDlpResult } from "./gatekeeper/dlp.js";
import {
  DlpKeyUnavailableError,
  loadRegisteredRealNamesForDlp,
} from "./gatekeeper/name-guard.js";
import {
  attachRequestContext,
  csrfGuard,
  requireAuth,
  type AppContextEnv,
} from "./middleware/auth.js";
import { writeAuditLog } from "./db/client.js";
import { authRoutes } from "./routes/auth.js";
import { directoryRoutes } from "./routes/directory.js";
import { auditRoutes } from "./routes/audit.js";
import { z } from "zod";

const app = new Hono<AppContextEnv>();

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

// Apply request context & CSRF guard across all `/api/*` routes
app.use("/api/*", attachRequestContext);
app.use("/api/*", csrfGuard);

/**
 * Public health & non-sensitive runtime status endpoint.
 * Note: BukatsuOS intentionally has NO unauthenticated `/api/setup` route;
 * initial setup is performed strictly via `npm run setup` CLI + Wrangler secrets.
 */
app.get("/api/health", (c) => {
  return c.json({
    ok: true,
    service: "bukatsu-os",
    version: "0.2.0",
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

// v0.2 Core API routes: Auth/Invites, Categorized PII Directory/Grants, Audit Logs
app.route("/api/auth", authRoutes);
app.route("/api/directory", directoryRoutes);
app.route("/api/audit-logs", auditRoutes);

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
 * Authenticated Gatekeeper preflight endpoint.
 * Runs Layer 2 (regex + server-side encrypted real-name DLP) and Layer 3
 * (provider data-policy guard), returning only client-safe redacted warnings.
 */
app.post("/api/gatekeeper/preflight", requireAuth, async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = gatekeeperPreflightSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: "Invalid request payload",
        code: "VALIDATION_ERROR",
        issues: parsed.error.issues.map((i) => i.message),
      },
      400,
    );
  }

  const providerId = parsed.data.providerId ?? bukatsuConfig.ai.defaultProviderId;
  const provider = bukatsuConfig.ai.providers.find((p) => p.id === providerId);
  if (!provider) {
    return c.json(
      { error: `Unknown provider: ${providerId}`, code: "PROVIDER_NOT_FOUND" },
      404,
    );
  }

  const db = c.get("db");
  const authUser = c.get("authUser");
  const ipHash = c.get("ipHash");

  let registeredRealNames: string[];
  try {
    registeredRealNames = await loadRegisteredRealNamesForDlp(db, c.env);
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
  const rawDlp = scanTextForPii(parsed.data.prompt, { registeredRealNames });
  const dlp = toClientSafeDlpResult(rawDlp);

  const policy = evaluateProviderDataPolicy({
    provider,
    contextSensitivity: parsed.data.contextSensitivity,
    includesInternalKnowledge: parsed.data.includesInternalKnowledge,
    includesPrivateGithubData: parsed.data.includesPrivateGithubData,
  });

  if (rawDlp.blocked) {
    await writeAuditLog(db, {
      actorId: authUser.id,
      action: "ai.dlp_blocked",
      targetType: "gatekeeper_preflight",
      metadata: {
        // Record only category class — NEVER log raw prompt or matched member real name
        detectionKinds: Array.from(
          new Set(
            rawDlp.findings.map((f) =>
              f.code === "member_real_name" ? "registered_name" : "pattern",
            ),
          ),
        ),
      },
      ipHash,
    });
  } else if (!policy.allowed) {
    await writeAuditLog(db, {
      actorId: authUser.id,
      action: "ai.policy_blocked",
      targetType: "gatekeeper_preflight",
      metadata: {
        providerId: provider.id,
        reasonCode: policy.reasonCode,
        contextSensitivity: parsed.data.contextSensitivity,
      },
      ipHash,
    });
  }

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
  return c.json({ error: "API route not found", code: "NOT_FOUND" }, 404);
});

// Serve Svelte 5 SPA via Cloudflare Workers Static Assets for non-API routes
app.all("*", (c) => {
  if (c.env?.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.text(
    "BukatsuOS Worker is running. Build static assets with `npm run build:web`.",
    200,
  );
});

export { app };

export default {
  fetch(
    request: Request,
    env: AppEnv,
    ctx: ExecutionContext,
  ): Promise<Response> | Response {
    return app.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<AppEnv>;
