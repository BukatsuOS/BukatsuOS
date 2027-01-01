import type { AiDataPolicy, ContextSensitivity } from "../config/types.js";
import type { ScopedExtensionEnv } from "./scoped-env.js";

export type { ScopedExtensionEnv } from "./scoped-env.js";

export type ExtensionKind =
  | "ai"
  | "auth"
  | "storage"
  | "search"
  | "notification"
  | "mcp";

export interface ExtensionMeta {
  id: string;
  name: string;
  kind: ExtensionKind;
  version: string;
  description: string;
  /** Whether this adapter is bundled in core (toggleable in Admin UI) vs custom code */
  bundled?: boolean;
  /** Required Wrangler secrets (names only, never values) */
  requiredSecrets?: readonly string[];
  /** Required non-core Cloudflare bindings (e.g., MEDIA_BUCKET for R2) */
  requiredBindings?: readonly string[];
  /** Optional paid Cloudflare / external services required */
  externalRequirements?: readonly string[];
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
}

export interface AiCompletionRequest {
  model: string;
  messages: readonly ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  /** Personal BYOK key (already verified for strict sender ownership) */
  byokApiKey?: string;
}

export interface AiCompletionResponse {
  content: string;
  model: string;
  tokensUsed?: number;
}

export interface AIProviderAdapter extends ExtensionMeta {
  kind: "ai";
  dataPolicy: AiDataPolicy;
  complete(
    req: AiCompletionRequest,
    env: ScopedExtensionEnv,
  ): Promise<AiCompletionResponse>;
}

export interface OAuthUserIdentity {
  provider: string;
  providerAccountId: string;
  suggestedHandle: string;
  avatarUrl?: string;
}

export interface AuthProviderAdapter extends ExtensionMeta {
  kind: "auth";
  getAuthorizationUrl(params: {
    state: string;
    redirectUri: string;
    env: ScopedExtensionEnv;
  }): Promise<string>;
  exchangeCode(params: {
    code: string;
    redirectUri: string;
    env: ScopedExtensionEnv;
  }): Promise<OAuthUserIdentity>;
}

export interface StorageObject {
  key: string;
  contentType: string;
  body: ReadableStream<Uint8Array> | ArrayBuffer;
  sizeBytes?: number;
}

export interface StorageAdapter extends ExtensionMeta {
  kind: "storage";
  put(
    object: StorageObject,
    env: ScopedExtensionEnv,
  ): Promise<{ key: string }>;
  get(
    key: string,
    env: ScopedExtensionEnv,
  ): Promise<StorageObject | null>;
  delete(key: string, env: ScopedExtensionEnv): Promise<void>;
}

export interface SearchHit {
  docId: string;
  slug: string;
  title: string;
  snippet: string;
  score: number;
  sensitivity: ContextSensitivity;
}

export interface SearchAdapter extends ExtensionMeta {
  kind: "search";
  /**
   * Searches club knowledge ONLY (never PII tables).
   * Must filter out `internal_club` hits when `maxSensitivity === "public"`.
   */
  searchKnowledge(params: {
    query: string;
    limit: number;
    maxSensitivity: ContextSensitivity;
    env: ScopedExtensionEnv;
  }): Promise<SearchHit[]>;
}

export interface NotificationPayload {
  event: "gatekeeper.approval_requested" | "github.milestone_update" | "club.announcement";
  title: string;
  body: string;
  url?: string;
  /** Must NEVER include raw PII */
  metadata?: Record<string, string | number | boolean>;
}

export interface NotificationAdapter extends ExtensionMeta {
  kind: "notification";
  send(
    payload: NotificationPayload,
    env: ScopedExtensionEnv,
  ): Promise<void>;
}

export interface ExternalMcpToolDef {
  name: string;
  description: string;
  requiresApproval: boolean;
}

export interface ExternalMcpAdapter extends ExtensionMeta {
  kind: "mcp";
  /** External MCP adapters inherit Layer 2 DLP & Layer 3 provider-policy checks */
  listTools(env: ScopedExtensionEnv): Promise<ExternalMcpToolDef[]>;
  callTool(
    toolName: string,
    args: Record<string, unknown>,
    env: ScopedExtensionEnv,
  ): Promise<unknown>;
}

export type BukatsuExtension =
  | AIProviderAdapter
  | AuthProviderAdapter
  | StorageAdapter
  | SearchAdapter
  | NotificationAdapter
  | ExternalMcpAdapter;
