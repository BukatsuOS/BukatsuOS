import type {
  AIProviderAdapter,
  AuthProviderAdapter,
  BukatsuExtension,
  ExtensionKind,
  ExternalMcpAdapter,
  NotificationAdapter,
  SearchAdapter,
  StorageAdapter,
} from "./types.js";

/**
 * In-memory per-isolate immutable registry of loaded BukatsuOS extensions.
 * Runtime enable/disable state is read per-request from `bukatsu.config.ts`
 * and D1 `extension_settings` (never stored in mutable request globals).
 */
export class ExtensionRegistry {
  private readonly extensions = new Map<string, BukatsuExtension>();

  register(extension: BukatsuExtension): this {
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
