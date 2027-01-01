import type { ContextSensitivity } from "../config/types.js";
import {
  sanitizeExternalMcpResult,
  sanitizeExternalSearchHits,
  type InboundEnvelope,
  type InboundPipelineOptions,
} from "./inbound.js";
import {
  assertSafeExtensionDeclarations,
  createScopedExtensionEnv,
  type ScopedExtensionEnv,
} from "./scoped-env.js";
import type {
  AIProviderAdapter,
  AiCompletionRequest,
  AiCompletionResponse,
  AuthProviderAdapter,
  BukatsuExtension,
  ExtensionKind,
  ExternalMcpAdapter,
  ExternalMcpToolDef,
  NotificationAdapter,
  NotificationPayload,
  OAuthUserIdentity,
  SearchAdapter,
  SearchHit,
  StorageAdapter,
  StorageObject,
} from "./types.js";

/**
 * In-memory per-isolate immutable registry of loaded BukatsuOS extensions.
 * Runtime enable/disable state is read per-request from `bukatsu.config.ts`
 * and D1 `extension_settings` (never stored in mutable request globals).
 *
 * Security:
 * - `register()` validates `requiredSecrets` / `requiredBindings` via
 *   `assertSafeExtensionDeclarations()` and rejects forbidden core keys.
 * - `buildScopedEnv()` and `run*()` helpers construct a strictly scoped,
 *   frozen, null-prototype `ScopedExtensionEnv` so extensions never receive
 *   the raw Worker `env`.
 * - `runSearchKnowledge()` and `runMcpCallTool()` pass external outputs
 *   through the inbound sanitization + DLP + provenance pipeline.
 */
export class ExtensionRegistry {
  private readonly extensions = new Map<string, BukatsuExtension>();

  register(extension: BukatsuExtension): this {
    assertSafeExtensionDeclarations(extension);
    if (this.extensions.has(extension.id)) {
      throw new Error(`Duplicate extension id: "${extension.id}"`);
    }
    this.extensions.set(extension.id, extension);
    return this;
  }

  get(id: string): BukatsuExtension | undefined {
    return this.extensions.get(id);
  }

  listAll(): BukatsuExtension[] {
    return Array.from(this.extensions.values());
  }

  listByKind<K extends ExtensionKind>(
    kind: K,
    enabledFlags?: Record<string, boolean>,
  ): Array<Extract<BukatsuExtension, { kind: K }>> {
    const result: Array<Extract<BukatsuExtension, { kind: K }>> = [];
    for (const ext of this.extensions.values()) {
      if (ext.kind !== kind) continue;
      if (enabledFlags && enabledFlags[ext.id] === false) continue;
      result.push(ext as Extract<BukatsuExtension, { kind: K }>);
    }
    return result;
  }

  getAiProvider(id: string): AIProviderAdapter | undefined {
    const ext = this.extensions.get(id);
    return ext?.kind === "ai" ? ext : undefined;
  }

  getAuthProvider(id: string): AuthProviderAdapter | undefined {
    const ext = this.extensions.get(id);
    return ext?.kind === "auth" ? ext : undefined;
  }

  getStorage(id: string): StorageAdapter | undefined {
    const ext = this.extensions.get(id);
    return ext?.kind === "storage" ? ext : undefined;
  }

  getSearch(id: string): SearchAdapter | undefined {
    const ext = this.extensions.get(id);
    return ext?.kind === "search" ? ext : undefined;
  }

  getNotification(id: string): NotificationAdapter | undefined {
    const ext = this.extensions.get(id);
    return ext?.kind === "notification" ? ext : undefined;
  }

  getMcp(id: string): ExternalMcpAdapter | undefined {
    const ext = this.extensions.get(id);
    return ext?.kind === "mcp" ? ext : undefined;
  }

  /**
   * Builds a strictly scoped, frozen, null-prototype environment object for
   * a registered extension, containing ONLY its declared secrets/bindings.
   */
  buildScopedEnv(extensionId: string, fullEnv: object): ScopedExtensionEnv {
    const ext = this.extensions.get(extensionId);
    if (!ext) {
      throw new Error(`Unknown extension id: "${extensionId}"`);
    }
    return createScopedExtensionEnv(ext, fullEnv);
  }

  async runAiComplete(
    extensionId: string,
    req: AiCompletionRequest,
    fullEnv: object,
  ): Promise<AiCompletionResponse> {
    const ext = this.getAiProvider(extensionId);
    if (!ext) {
      throw new Error(`Unknown AI provider extension: "${extensionId}"`);
    }
    const scopedEnv = createScopedExtensionEnv(ext, fullEnv);
    return ext.complete(req, scopedEnv);
  }

  async runAuthGetAuthorizationUrl(
    extensionId: string,
    params: { state: string; redirectUri: string },
    fullEnv: object,
  ): Promise<string> {
    const ext = this.getAuthProvider(extensionId);
    if (!ext) {
      throw new Error(`Unknown auth provider extension: "${extensionId}"`);
    }
    const scopedEnv = createScopedExtensionEnv(ext, fullEnv);
    return ext.getAuthorizationUrl({ ...params, env: scopedEnv });
  }

  async runAuthExchangeCode(
    extensionId: string,
    params: { code: string; redirectUri: string },
    fullEnv: object,
  ): Promise<OAuthUserIdentity> {
    const ext = this.getAuthProvider(extensionId);
    if (!ext) {
      throw new Error(`Unknown auth provider extension: "${extensionId}"`);
    }
    const scopedEnv = createScopedExtensionEnv(ext, fullEnv);
    return ext.exchangeCode({ ...params, env: scopedEnv });
  }

  async runStoragePut(
    extensionId: string,
    object: StorageObject,
    fullEnv: object,
  ): Promise<{ key: string }> {
    const ext = this.getStorage(extensionId);
    if (!ext) {
      throw new Error(`Unknown storage extension: "${extensionId}"`);
    }
    const scopedEnv = createScopedExtensionEnv(ext, fullEnv);
    return ext.put(object, scopedEnv);
  }

  async runStorageGet(
    extensionId: string,
    key: string,
    fullEnv: object,
  ): Promise<StorageObject | null> {
    const ext = this.getStorage(extensionId);
    if (!ext) {
      throw new Error(`Unknown storage extension: "${extensionId}"`);
    }
    const scopedEnv = createScopedExtensionEnv(ext, fullEnv);
    return ext.get(key, scopedEnv);
  }

  async runStorageDelete(
    extensionId: string,
    key: string,
    fullEnv: object,
  ): Promise<void> {
    const ext = this.getStorage(extensionId);
    if (!ext) {
      throw new Error(`Unknown storage extension: "${extensionId}"`);
    }
    const scopedEnv = createScopedExtensionEnv(ext, fullEnv);
    return ext.delete(key, scopedEnv);
  }

  async runNotificationSend(
    extensionId: string,
    payload: NotificationPayload,
    fullEnv: object,
  ): Promise<void> {
    const ext = this.getNotification(extensionId);
    if (!ext) {
      throw new Error(`Unknown notification extension: "${extensionId}"`);
    }
    const scopedEnv = createScopedExtensionEnv(ext, fullEnv);
    return ext.send(payload, scopedEnv);
  }

  async runSearchKnowledge(
    extensionId: string,
    params: {
      query: string;
      limit: number;
      maxSensitivity: ContextSensitivity;
    },
    fullEnv: object,
    inboundOptions?: InboundPipelineOptions,
  ): Promise<InboundEnvelope<SearchHit[]>> {
    const ext = this.getSearch(extensionId);
    if (!ext) {
      throw new Error(`Unknown search extension: "${extensionId}"`);
    }
    const scopedEnv = createScopedExtensionEnv(ext, fullEnv);
    const rawHits = await ext.searchKnowledge({ ...params, env: scopedEnv });
    return sanitizeExternalSearchHits(rawHits, {
      ...inboundOptions,
      sourceExtensionId: ext.id,
      maxSensitivity: params.maxSensitivity,
      limit: params.limit,
    });
  }

  async runMcpListTools(
    extensionId: string,
    fullEnv: object,
  ): Promise<ExternalMcpToolDef[]> {
    const ext = this.getMcp(extensionId);
    if (!ext) {
      throw new Error(`Unknown MCP extension: "${extensionId}"`);
    }
    const scopedEnv = createScopedExtensionEnv(ext, fullEnv);
    return ext.listTools(scopedEnv);
  }

  async runMcpCallTool(
    extensionId: string,
    toolName: string,
    args: Record<string, unknown>,
    fullEnv: object,
    inboundOptions?: InboundPipelineOptions,
  ): Promise<InboundEnvelope<unknown>> {
    const ext = this.getMcp(extensionId);
    if (!ext) {
      throw new Error(`Unknown MCP extension: "${extensionId}"`);
    }
    const scopedEnv = createScopedExtensionEnv(ext, fullEnv);
    const rawResult = await ext.callTool(toolName, args, scopedEnv);
    return sanitizeExternalMcpResult(rawResult, {
      ...inboundOptions,
      sourceExtensionId: ext.id,
    });
  }
}

export function createExtensionRegistry(
  initial: readonly BukatsuExtension[] = [],
): ExtensionRegistry {
  const registry = new ExtensionRegistry();
  for (const ext of initial) {
    registry.register(ext);
  }
  return registry;
}
