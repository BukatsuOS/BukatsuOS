import type { ExtensionMeta } from "./types.js";

/**
 * A strictly scoped, frozen, null-prototype environment object passed to extensions.
 * Contains ONLY the keys explicitly declared in `requiredSecrets` and `requiredBindings`,
 * excluding all forbidden core bindings and secrets.
 */
export type ScopedExtensionEnv = Readonly<Record<string, unknown>>;

/**
 * Core Worker bindings, secrets, and config vars that extensions are NEVER allowed
 * to access, even if they explicitly declare them in `requiredSecrets` or `requiredBindings`.
 */
export const FORBIDDEN_EXTENSION_ENV_KEYS: ReadonlySet<string> = new Set([
  "DB",
  "KV",
  "AI",
  "ASSETS",
  "PII_MASTER_KEY",
  "SESSION_SECRET",
  "GITHUB_APP_PRIVATE_KEY",
  "GITHUB_WEBHOOK_SECRET",
  "APP_ENV",
]);

const FORBIDDEN_PROTOTYPE_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const FORBIDDEN_ENV_KEY_PATTERNS: readonly RegExp[] = [
  /PII/i,
  /SESSION/i,
  /MASTER_?KEY/i,
];

const VALID_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Thrown when an extension attempts to declare or access a forbidden or invalid
 * environment key (e.g., core D1/KV bindings, PII/session secrets, or prototype keys).
 */
export class ExtensionSecurityError extends Error {
  readonly extensionId: string;
  readonly forbiddenKey?: string;

  constructor(message: string, extensionId: string, forbiddenKey?: string) {
    super(message);
    this.name = "ExtensionSecurityError";
    this.extensionId = extensionId;
    this.forbiddenKey = forbiddenKey;
  }
}

/**
 * Returns true if `key` is forbidden for extension access (exact core key match,
 * case-insensitive match, prototype pollution key, or sensitive pattern match).
 */
export function isForbiddenExtensionEnvKey(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed) return true;

  if (FORBIDDEN_PROTOTYPE_KEYS.has(trimmed.toLowerCase())) {
    return true;
  }

  const upper = trimmed.toUpperCase();
  if (FORBIDDEN_EXTENSION_ENV_KEYS.has(upper)) {
    return true;
  }

  for (const pattern of FORBIDDEN_ENV_KEY_PATTERNS) {
    if (pattern.test(upper)) {
      return true;
    }
  }

  return false;
}

/**
 * Validates an extension's `requiredSecrets` and `requiredBindings` declarations.
 * Throws `ExtensionSecurityError` if any declared key is invalid or forbidden.
 */
export function assertSafeExtensionDeclarations(
  extension: Pick<ExtensionMeta, "id" | "requiredSecrets" | "requiredBindings">,
): void {
  const declarations: Array<{
    source: "requiredSecrets" | "requiredBindings";
    keys?: readonly string[];
  }> = [
    { source: "requiredSecrets", keys: extension.requiredSecrets },
    { source: "requiredBindings", keys: extension.requiredBindings },
  ];

  for (const { source, keys } of declarations) {
    if (!keys) continue;

    for (const key of keys) {
      if (
        typeof key !== "string" ||
        key.trim() !== key ||
        !VALID_ENV_KEY_PATTERN.test(key)
      ) {
        throw new ExtensionSecurityError(
          `Extension "${extension.id}" declared invalid env key "${String(key)}" in ${source}.`,
          extension.id,
          String(key),
        );
      }

      if (isForbiddenExtensionEnvKey(key)) {
        throw new ExtensionSecurityError(
          `Extension "${extension.id}" is forbidden from declaring "${key}" in ${source}.`,
          extension.id,
          key,
        );
      }
    }
  }
}

/**
 * Builds a strictly scoped, frozen, null-prototype `ScopedExtensionEnv` containing
 * ONLY the own properties of `fullEnv` explicitly declared in `extension.requiredSecrets`
 * and `extension.requiredBindings`.
 *
 * Always re-validates declarations via `assertSafeExtensionDeclarations` so post-registration
 * mutation of metadata cannot bypass the denylist.
 */
export function createScopedExtensionEnv(
  extension: Pick<ExtensionMeta, "id" | "requiredSecrets" | "requiredBindings">,
  fullEnv: object,
): ScopedExtensionEnv {
  // Snapshot declared keys once into fresh plain arrays to eliminate getter/Proxy TOCTOU.
  const id = extension.id;
  const rawSecrets = extension.requiredSecrets;
  const rawBindings = extension.requiredBindings;
  const secrets = rawSecrets !== undefined ? Array.from(rawSecrets) : undefined;
  const bindings =
    rawBindings !== undefined ? Array.from(rawBindings) : undefined;

  assertSafeExtensionDeclarations({
    id,
    requiredSecrets: secrets,
    requiredBindings: bindings,
  });

  const allowedKeys = new Set<string>();
  for (const key of secrets ?? []) {
    allowedKeys.add(key);
  }
  for (const key of bindings ?? []) {
    allowedKeys.add(key);
  }

  const scoped = Object.create(null) as Record<string, unknown>;
  if (fullEnv && typeof fullEnv === "object") {
    const sourceEnv = fullEnv as Record<string, unknown>;
    for (const key of allowedKeys) {
      if (isForbiddenExtensionEnvKey(key)) {
        throw new ExtensionSecurityError(
          `Extension "${id}" is forbidden from accessing "${key}".`,
          id,
          key,
        );
      }
      if (Object.prototype.hasOwnProperty.call(sourceEnv, key)) {
        const value = sourceEnv[key];
        if (value !== undefined) {
          Object.defineProperty(scoped, key, {
            value,
            enumerable: true,
            writable: false,
            configurable: false,
          });
        }
      }
    }
  }

  return Object.freeze(scoped);
}
