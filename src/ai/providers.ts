import bukatsuConfig from "../../bukatsu.config.js";
import type {
  AiProviderConfig,
  ContextSensitivity,
} from "../config/types.js";
import type { AppEnv } from "../types/env.js";
import {
  assertByokOwnership,
  evaluateProviderDataPolicy,
  type PolicyDecision,
} from "../gatekeeper/policy.js";
import {
  validateToolCall,
  type ApprovalRequiredAiToolName,
} from "../gatekeeper/tools.js";
import type {
  ProposeKnowledgeDraftPayload,
  ProposeOutputPayload,
} from "../types/api.js";

export interface LlmChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmCallResult {
  content: string;
  model: string;
  tokensUsed: number | null;
}

export type RunAiResult =
  | {
      ok: true;
      content: string;
      model: string;
      tokensUsed: number | null;
      provider: AiProviderConfig;
      usedByok: boolean;
      fallbackFrom: string | null;
    }
  | {
      ok: false;
      status: 400 | 404 | 422 | 502 | 503;
      code: string;
      error: string;
      policy?: PolicyDecision;
    };

function resolveSharedApiKey(
  provider: AiProviderConfig,
  env: AppEnv,
): string | null {
  if (!provider.apiKeySecretName) return null;
  const raw = (env as unknown as Record<string, unknown>)[
    provider.apiKeySecretName
  ];
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}

async function callWorkersAi(
  provider: AiProviderConfig,
  messages: readonly LlmChatMessage[],
  env: AppEnv,
): Promise<LlmCallResult> {
  if (!env?.AI) {
    throw new Error("Cloudflare Workers AI binding (AI) is not configured.");
  }

  const aiRunner = env.AI as unknown as {
    run: (
      model: string,
      input: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
  };

  const result = await aiRunner.run(provider.model, {
    messages: messages.map((m) => ({ role: m.role, content: m.content })),
    max_tokens: 1024,
  });

  if (typeof result?.response === "string") {
    const usage = result.usage as { total_tokens?: number } | undefined;
    return {
      content: result.response,
      model: provider.model,
      tokensUsed:
        typeof usage?.total_tokens === "number" ? usage.total_tokens : null,
    };
  }

  const choices = result?.choices as
    | Array<{ message?: { content?: string } }>
    | undefined;
  const choiceText = choices?.[0]?.message?.content;
  if (typeof choiceText === "string") {
    const usage = result.usage as { total_tokens?: number } | undefined;
    return {
      content: choiceText,
      model: provider.model,
      tokensUsed:
        typeof usage?.total_tokens === "number" ? usage.total_tokens : null,
    };
  }

  throw new Error("Workers AI returned an unexpected response payload.");
}

async function callOpenAiCompat(
  provider: AiProviderConfig,
  messages: readonly LlmChatMessage[],
  apiKey: string,
): Promise<LlmCallResult> {
  const baseUrl = (
    provider.baseUrl ?? "https://api.openai.com/v1"
  ).replace(/\/$/, "");
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: provider.model,
      messages,
      max_tokens: 1024,
    }),
  });

  if (!res.ok) {
    throw new Error(
      `Provider "${provider.id}" responded with HTTP ${res.status}.`,
    );
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { total_tokens?: number };
    model?: string;
  };
  const content = data.choices?.[0]?.message?.content;
  if (typeof content !== "string") {
    throw new Error(`Provider "${provider.id}" returned no completion text.`);
  }

  return {
    content,
    model: data.model ?? provider.model,
    tokensUsed:
      typeof data.usage?.total_tokens === "number"
        ? data.usage.total_tokens
        : null,
  };
}

async function callGemini(
  provider: AiProviderConfig,
  messages: readonly LlmChatMessage[],
  apiKey: string,
): Promise<LlmCallResult> {
  const systemText = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");
  const contents = messages
    .filter((m) => m.role !== "system")
    .map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    }));

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(provider.model)}:generateContent`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify({
      ...(systemText
        ? { systemInstruction: { parts: [{ text: systemText }] } }
        : {}),
      contents,
      generationConfig: { maxOutputTokens: 1024 },
    }),
  });

  if (!res.ok) {
    throw new Error(
      `Gemini provider "${provider.id}" responded with HTTP ${res.status}.`,
    );
  }

  const data = (await res.json()) as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string }> };
    }>;
    usageMetadata?: { totalTokenCount?: number };
  };
  const content =
    data.candidates?.[0]?.content?.parts
      ?.map((p) => p.text ?? "")
      .join("") ?? "";
  if (!content) {
    throw new Error(`Gemini provider "${provider.id}" returned empty content.`);
  }

  return {
    content,
    model: provider.model,
    tokensUsed:
      typeof data.usageMetadata?.totalTokenCount === "number"
        ? data.usageMetadata.totalTokenCount
        : null,
  };
}

async function invokeProvider(
  provider: AiProviderConfig,
  messages: readonly LlmChatMessage[],
  env: AppEnv,
  byokApiKey?: string,
): Promise<LlmCallResult> {
  if (provider.kind === "workers-ai") {
    return callWorkersAi(provider, messages, env);
  }

  const apiKey = byokApiKey ?? resolveSharedApiKey(provider, env);
  if (!apiKey) {
    throw new Error(
      `API key is not configured for provider "${provider.id}".`,
    );
  }

  if (provider.kind === "gemini") {
    return callGemini(provider, messages, apiKey);
  }

  return callOpenAiCompat(provider, messages, apiKey);
}

/**
 * Executes an AI completion while strictly enforcing Layer 3 (provider data-policy)
 * and personal BYOK ownership isolation, with safe policy-compliant fallback.
 */
export async function runAiWithPolicyAndFallback(params: {
  env: AppEnv;
  requesterUserId: string;
  requestedProviderId?: string;
  messages: readonly LlmChatMessage[];
  contextSensitivity: ContextSensitivity;
  includesInternalKnowledge: boolean;
  includesPrivateGithubData?: boolean;
  byok?: {
    ownerUserId: string;
    apiKey: string;
  } | null;
  /** Optional override for tests */
  providers?: readonly AiProviderConfig[];
  fallbackOrder?: readonly string[];
}): Promise<RunAiResult> {
  const providers = params.providers ?? bukatsuConfig.ai.providers;
  const fallbackOrder = params.fallbackOrder ?? bukatsuConfig.ai.fallbackOrder;
  const requestedId =
    params.requestedProviderId ?? bukatsuConfig.ai.defaultProviderId;
  const requestedProvider = providers.find((p) => p.id === requestedId);

  if (!requestedProvider) {
    return {
      ok: false,
      status: 404,
      code: "PROVIDER_NOT_FOUND",
      error: `指定された AI プロバイダー "${requestedId}" は存在しません。`,
    };
  }

  // Personal BYOK mode: strictly verify ownership and evaluate data policy
  if (params.byok) {
    assertByokOwnership(params.requesterUserId, params.byok.ownerUserId);

    // Even for BYOK, allow user to use an external provider if its data policy permits
    // (treat BYOK-configured provider as enabled for policy evaluation)
    const byokPolicy = evaluateProviderDataPolicy({
      provider: { ...requestedProvider, enabled: true },
      contextSensitivity: params.contextSensitivity,
      includesInternalKnowledge: params.includesInternalKnowledge,
      includesPrivateGithubData: params.includesPrivateGithubData,
    });
    if (!byokPolicy.allowed) {
      return {
        ok: false,
        status: 422,
        code: byokPolicy.reasonCode,
        error: byokPolicy.message,
        policy: byokPolicy,
      };
    }

    try {
      const res = await invokeProvider(
        requestedProvider,
        params.messages,
        params.env,
        params.byok.apiKey,
      );
      return {
        ok: true,
        content: res.content,
        model: res.model,
        tokensUsed: res.tokensUsed,
        provider: requestedProvider,
        usedByok: true,
        fallbackFrom: null,
      };
    } catch (err) {
      return {
        ok: false,
        status: 502,
        code: "AI_PROVIDER_ERROR",
        error:
          err instanceof Error
            ? err.message
            : "BYOK AI プロバイダー呼び出しに失敗しました。",
      };
    }
  }

  // Shared quota mode: enforce data policy on requested provider first
  const primaryPolicy = evaluateProviderDataPolicy({
    provider: requestedProvider,
    contextSensitivity: params.contextSensitivity,
    includesInternalKnowledge: params.includesInternalKnowledge,
    includesPrivateGithubData: params.includesPrivateGithubData,
  });

  if (!primaryPolicy.allowed) {
    return {
      ok: false,
      status: 422,
      code: primaryPolicy.reasonCode,
      error: primaryPolicy.message,
      policy: primaryPolicy,
    };
  }

  // Build ordered candidate list: primary first, then policy-compliant fallbacks
  const candidates: AiProviderConfig[] = [requestedProvider];
  const seen = new Set<string>([requestedProvider.id]);
  for (const fallbackId of fallbackOrder) {
    if (seen.has(fallbackId)) continue;
    const candidate = providers.find((p) => p.id === fallbackId);
    if (!candidate) continue;
    const decision = evaluateProviderDataPolicy({
      provider: candidate,
      contextSensitivity: params.contextSensitivity,
      includesInternalKnowledge: params.includesInternalKnowledge,
      includesPrivateGithubData: params.includesPrivateGithubData,
    });
    if (decision.allowed) {
      seen.add(candidate.id);
      candidates.push(candidate);
    }
  }

  let lastError = "利用可能な AI プロバイダーが見つかりませんでした。";
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    try {
      const res = await invokeProvider(candidate, params.messages, params.env);
      return {
        ok: true,
        content: res.content,
        model: res.model,
        tokensUsed: res.tokensUsed,
        provider: candidate,
        usedByok: false,
        fallbackFrom: i === 0 ? null : requestedProvider.id,
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    ok: false,
    status: 503,
    code: "AI_PROVIDER_UNAVAILABLE",
    error: `AI プロバイダーの呼び出しに失敗しました: ${lastError}`,
  };
}

export interface ParsedToolProposal {
  toolName: ApprovalRequiredAiToolName;
  payload: ProposeOutputPayload | ProposeKnowledgeDraftPayload;
}

const TOOL_BLOCK_RE = /```bukatsu-tool\s*([\s\S]*?)```/g;

function slugifyTitle(title: string): string {
  const ascii = title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const suffix = crypto.randomUUID().slice(0, 8);
  return ascii.length >= 2 ? `${ascii}-${suffix}` : `draft-${suffix}`;
}

/**
 * Extracts validated Gatekeeper write-tool proposals (`propose_output` /
 * `propose_knowledge_draft`) from an AI response or explicit user draft request.
 * Strictly enforces Layer 1 allowlist via `validateToolCall()`.
 */
export function extractGatekeeperProposals(params: {
  assistantContent: string;
  userPrompt: string;
  workspaceTitle: string;
  contextSensitivity: ContextSensitivity;
  explicitProposeTool?: ApprovalRequiredAiToolName | null;
}): ParsedToolProposal[] {
  const proposals: ParsedToolProposal[] = [];

  for (const match of params.assistantContent.matchAll(TOOL_BLOCK_RE)) {
    const rawBlock = match[1]?.trim();
    if (!rawBlock) continue;
    try {
      const parsedJson = JSON.parse(rawBlock) as {
        tool?: unknown;
        args?: unknown;
      };
      if (typeof parsedJson.tool !== "string") continue;
      const validated = validateToolCall(parsedJson.tool, parsedJson.args);
      if (validated.ok && validated.requiresApproval) {
        proposals.push({
          toolName: validated.toolName as ApprovalRequiredAiToolName,
          payload: validated.args as
            | ProposeOutputPayload
            | ProposeKnowledgeDraftPayload,
        });
      }
    } catch {
      // Ignore malformed tool block safely
    }
  }

  // If user explicitly asked to draft an Output or Knowledge article and the LLM
  // didn't emit a structured block, wrap the assistant response cleanly as a pending proposal.
  if (proposals.length === 0 && params.explicitProposeTool) {
    const cleanBody = params.assistantContent.trim();
    const firstHeading = cleanBody.match(/^#\s+(.+)$/m)?.[1]?.trim();
    const fallbackTitle = (
      firstHeading ||
      params.userPrompt.trim().slice(0, 60) ||
      `${params.workspaceTitle} 下書き`
    ).slice(0, 160);

    if (params.explicitProposeTool === "propose_output") {
      const validated = validateToolCall("propose_output", {
        title: fallbackTitle,
        contentMd: cleanBody,
        outputType: "document",
        visibility: "workspace",
      });
      if (validated.ok && validated.requiresApproval) {
        proposals.push({
          toolName: "propose_output",
          payload: validated.args as ProposeOutputPayload,
        });
      }
    } else if (params.explicitProposeTool === "propose_knowledge_draft") {
      const validated = validateToolCall("propose_knowledge_draft", {
        slug: slugifyTitle(fallbackTitle),
        title: fallbackTitle,
        bodyMd: cleanBody,
        tags: ["ai-draft"],
        sensitivity: params.contextSensitivity,
      });
      if (validated.ok && validated.requiresApproval) {
        proposals.push({
          toolName: "propose_knowledge_draft",
          payload: validated.args as ProposeKnowledgeDraftPayload,
        });
      }
    }
  }

  return proposals;
}
