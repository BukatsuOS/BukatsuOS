import type {
  AiDataPolicy,
  ClubRole,
  ContextSensitivity,
  PiiSensitivity,
} from "../config/types.js";
import type { ClientSafeDlpScanResult } from "../gatekeeper/dlp.js";
import type { PolicyDecision } from "../gatekeeper/policy.js";

export interface ApiErrorResponse {
  error: string;
  code: string;
  issues?: string[];
}

// ---------------------------------------------------------------------------
// Auth & Invites
// ---------------------------------------------------------------------------
export interface AuthUser {
  id: string;
  loginId: string;
  handle: string;
  role: ClubRole;
  grade: number | null;
  graduationYear: number | null;
  team: string | null;
  githubUsername: string | null;
  avatarUrl: string | null;
  status: "active" | "alumni" | "suspended";
}

export interface UserPermissions {
  canCreateInvites: boolean;
  canInviteAdvisor: boolean;
  canManageGrants: boolean;
  canViewAuditLogs: boolean;
}

export interface LoginRequest {
  loginId: string;
  password: string;
}

export interface LoginResponse {
  user: AuthUser;
}

export interface MeResponse {
  user: AuthUser;
  permissions: UserPermissions;
}

export interface CreateInviteRequest {
  role: ClubRole;
  maxUses?: number;
  expiresInHours?: number;
}

export interface InviteSummary {
  id: string;
  role: ClubRole;
  maxUses: number;
  usedCount: number;
  expiresAt: string;
  createdBy: string;
  createdByHandle: string | null;
  revokedAt: string | null;
  createdAt: string;
  active: boolean;
}

export interface CreateInviteResponse {
  invite: InviteSummary;
  /** Returned ONCE at creation time; only its SHA-256 hash is persisted in D1 */
  rawToken: string;
  invitePath: string;
}

export interface ListInvitesResponse {
  invites: InviteSummary[];
}

export interface InvitePreviewResponse {
  valid: boolean;
  reason?: "not_found" | "revoked" | "expired" | "exhausted";
  role?: ClubRole;
  expiresAt?: string;
  clubName: string;
  clubShortName: string;
}

export interface RegisterRequest {
  inviteToken: string;
  loginId: string;
  password: string;
  handle: string;
  grade?: number | null;
  team?: string | null;
  githubUsername?: string | null;
}

export interface RegisterResponse {
  user: AuthUser;
}

// ---------------------------------------------------------------------------
// Directory, Categorized PII & Grants
// ---------------------------------------------------------------------------
export interface PublicMemberProfile {
  id: string;
  handle: string;
  role: ClubRole;
  grade: number | null;
  graduationYear: number | null;
  team: string | null;
  githubUsername: string | null;
  avatarUrl: string | null;
  status: "active" | "alumni" | "suspended";
  createdAt: string;
}

export interface DirectoryCategoryView {
  id: string;
  label: string;
  description: string | null;
  sensitivity: PiiSensitivity;
  encryptAtRest: boolean;
  allowedRoles: ClubRole[];
  includeInDlpNameGuard: boolean;
  canReadOthers: boolean;
  canWriteOthers: boolean;
  canEditSelf: boolean;
}

export interface ListCategoriesResponse {
  categories: DirectoryCategoryView[];
}

export interface ListMembersResponse {
  members: PublicMemberProfile[];
}

export interface MemberPiiFieldItem {
  fieldKey: string;
  fieldLabel: string;
  value: string;
  updatedAt: string;
}

export interface MemberCategoryData {
  category: DirectoryCategoryView;
  accessible: boolean;
  canWrite: boolean;
  fields: MemberPiiFieldItem[];
}

export interface MemberDetailResponse {
  member: PublicMemberProfile;
  isSelf: boolean;
  categories: MemberCategoryData[];
}

export interface UpsertMemberPiiRequest {
  fields: Array<{
    fieldKey: string;
    fieldLabel: string;
    value: string;
  }>;
  reason?: string;
}

export interface UpsertMemberPiiResponse {
  ok: true;
  categoryId: string;
  updatedCount: number;
  encrypted: boolean;
}

export interface CategoryGrantView {
  id: string;
  userId: string;
  userHandle: string | null;
  userRole: ClubRole | null;
  categoryId: string;
  categoryLabel: string | null;
  canRead: boolean;
  canWrite: boolean;
  grantedBy: string;
  grantedByHandle: string | null;
  expiresAt: string | null;
  createdAt: string;
  active: boolean;
}

export interface ListGrantsResponse {
  grants: CategoryGrantView[];
}

export interface CreateGrantRequest {
  userId: string;
  categoryId: string;
  canRead?: boolean;
  canWrite?: boolean;
  expiresAt?: string | null;
  reason?: string;
}

export interface CreateGrantResponse {
  grant: CategoryGrantView;
}

// ---------------------------------------------------------------------------
// Audit Logs
// ---------------------------------------------------------------------------
export interface AuditLogEntry {
  id: string;
  actorId: string | null;
  actorHandle: string | null;
  action: string;
  targetType: string;
  targetId: string | null;
  categoryId: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface ListAuditLogsResponse {
  logs: AuditLogEntry[];
  total: number;
  limit: number;
  offset: number;
}

// ---------------------------------------------------------------------------
// Gatekeeper Preflight
// ---------------------------------------------------------------------------
export interface GatekeeperPreflightRequest {
  prompt: string;
  providerId?: string;
  contextSensitivity?: ContextSensitivity;
  includesInternalKnowledge?: boolean;
  includesPrivateGithubData?: boolean;
}

export interface GatekeeperPreflightResponse {
  allowed: boolean;
  dlp: ClientSafeDlpScanResult;
  policy: PolicyDecision;
  provider: {
    id: string;
    label: string;
    dataPolicy: AiDataPolicy;
  };
}
