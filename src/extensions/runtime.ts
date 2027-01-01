import bukatsuConfig from "../../bukatsu.config.js";
import { githubOAuthExtension } from "../../extensions/auth-oauth.js";
import { discordNotificationExtension } from "../../extensions/notify-discord.js";
import { supabaseSearchExtension } from "../../extensions/search-supabase.js";
import { r2StorageExtension } from "../../extensions/storage-r2.js";
import type { BukatsuDb } from "../db/client.js";
import { extensionSettings } from "../db/schema.js";
import type { AppEnv } from "../types/env.js";
import { createExtensionRegistry, type ExtensionRegistry } from "./registry.js";
import type { ExtensionKind } from "./types.js";

export interface ResolvedExtensionState {
  id: string;
  name: string;
  kind: ExtensionKind;
  version: string;
  description: string;
  bundled: boolean;
  enabled: boolean;
  enabledSource: "db" | "config";
  requiredSecrets: string[];
  /** Names of missing required secrets only (never secret values) */
  missingSecrets: string[];
  externalRequirements: string[];
  updatedAt: string | null;
}

/**
 * Builds the default BukatsuOS ExtensionRegistry containing all bundled adapters.
 */
export function buildDefaultExtensionRegistry(): ExtensionRegistry {
  return createExtensionRegistry([
    discordNotificationExtension,
    r2StorageExtension,
    supabaseSearchExtension,
    githubOAuthExtension,
  ]);
}

function isNonEmptySecret(
  env: AppEnv | Record<string, unknown> | undefined,
  secretName: string,
): boolean {
  if (!env) return false;
  const val = (env as Record<string, unknown>)[secretName];
  return typeof val === "string" && val.trim().length > 0;
}

/**
 * Resolves effective extension states by merging `bukatsu.config.ts` defaults
 * with D1 `extension_settings` overrides and checking missing Wrangler secrets.
 */
export async function resolveExtensionStates(
  db: BukatsuDb,
  env: AppEnv | Record<string, unknown> | undefined,
  registry: ExtensionRegistry = buildDefaultExtensionRegistry(),
): Promise<ResolvedExtensionState[]> {
  const rows = await db.select().from(extensionSettings);
  const byId = new Map(rows.map((r) => [r.extensionId, r] as const));

  return registry.listAll().map((ext) => {
    const dbRow = byId.get(ext.id);
    const configDefault = bukatsuConfig.extensions.bundled[ext.id] ?? false;
    const enabled = dbRow ? Boolean(dbRow.enabled) : configDefault;
    const requiredSecrets = [...(ext.requiredSecrets ?? [])];
    const missingSecrets = requiredSecrets.filter(
      (name) => !isNonEmptySecret(env, name),
    );

    return {
      id: ext.id,
      name: ext.name,
      kind: ext.kind,
      version: ext.version,
      description: ext.description,
      bundled: Boolean(ext.bundled),
      enabled,
      enabledSource: dbRow ? "db" : "config",
      requiredSecrets,
      missingSecrets,
      externalRequirements: [...(ext.externalRequirements ?? [])],
      updatedAt: dbRow?.updatedAt ?? null,
    };
  });
}

export async function getResolvedExtensionState(
  db: BukatsuDb,
  env: AppEnv | Record<string, unknown> | undefined,
  extensionId: string,
  registry: ExtensionRegistry = buildDefaultExtensionRegistry(),
): Promise<ResolvedExtensionState | null> {
  const states = await resolveExtensionStates(db, env, registry);
  return states.find((s) => s.id === extensionId) ?? null;
}
