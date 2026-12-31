import type { ClubRole, PiiSensitivity } from "../config/types.js";
import type { UserPermissions } from "../types/api.js";

export function getUserPermissions(role: ClubRole): UserPermissions {
  return {
    canCreateInvites: role === "advisor" || role === "officer",
    canInviteAdvisor: role === "advisor",
    canManageGrants: role === "advisor",
    canViewAuditLogs: role === "advisor",
  };
}

/**
 * RBAC rule for issuing invite links:
 * - `advisor`: may invite any role
 * - `officer`: may invite ONLY `member` or `alumni` (NEVER `advisor` or `officer`)
 * - `member` / `alumni`: cannot create invites
 */
export function canInviteRole(
  actorRole: ClubRole,
  targetRole: ClubRole,
): boolean {
  if (actorRole === "advisor") return true;
  if (actorRole === "officer") {
    return targetRole === "member" || targetRole === "alumni";
  }
  return false;
}

export function isGrantActive(grant: {
  expiresAt: string | null;
}): boolean {
  if (!grant.expiresAt) return true;
  return Date.parse(grant.expiresAt) > Date.now();
}

export function parseAllowedRoles(rawJson: string): ClubRole[] {
  try {
    const parsed = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (r): r is ClubRole =>
        r === "advisor" || r === "officer" || r === "member" || r === "alumni",
    );
  } catch {
    return [];
  }
}

export interface CategoryAccessInput {
  actorId: string;
  actorRole: ClubRole;
  targetUserId: string;
  sensitivity: PiiSensitivity;
  allowedRoles: readonly ClubRole[];
  activeGrant?: {
    canRead: boolean;
    canWrite: boolean;
  } | null;
}

export interface CategoryAccessDecision {
  canRead: boolean;
  canWrite: boolean;
}

/**
 * Evaluates category-level RBAC for reading/writing a member's PII category.
 *
 * Security invariants:
 * - Self can always read and edit own categories.
 * - `advisor` has full read/write access across all categories.
 * - `public` categories are readable by all authenticated club users; writable by self or `advisor`.
 * - For non-self non-public categories:
 *   - `officer` requires either `allowedRoles.includes("officer")` (read) or an active grant (`canRead`/`canWrite`).
 *   - `member` and `alumni` are ALWAYS denied (`canRead: false`, `canWrite: false`).
 */
export function resolveCategoryAccess(
  input: CategoryAccessInput,
): CategoryAccessDecision {
  const isSelf = input.actorId === input.targetUserId;
  if (isSelf) {
    return { canRead: true, canWrite: true };
  }

  if (input.actorRole === "advisor") {
    return { canRead: true, canWrite: true };
  }

  if (input.sensitivity === "public") {
    return { canRead: true, canWrite: false };
  }

  if (input.actorRole === "officer") {
    const roleDefaultRead = input.allowedRoles.includes("officer");
    const grantRead = Boolean(input.activeGrant?.canRead);
    const grantWrite = Boolean(input.activeGrant?.canWrite);
    return {
      canRead: roleDefaultRead || grantRead,
      canWrite: grantWrite,
    };
  }

  return { canRead: false, canWrite: false };
}
