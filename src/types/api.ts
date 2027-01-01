import type {
  AiDataPolicy,
  ClubRole,
  ContextSensitivity,
  PiiSensitivity,
} from "../config/types.js";
import type {
  ExtensionKind,
  NotificationPayload,
} from "../extensions/types.js";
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

// ---------------------------------------------------------------------------
// v0.3: AI Quota & Personal BYOK Keys
// ---------------------------------------------------------------------------
export interface AiQuotaResponse {
  utcDate: string;
  userUsed: number;
  userLimit: number;
  userRemaining: number;
  clubUsed: number;
  clubLimit: number;
  clubRemaining: number;
  allowPersonalByok: boolean;
}

export interface UserByokKeySummary {
  id: string;
  providerId: string;
  label: string | null;
  /** Masked last 4 characters only (never the full key) */
  last4: string;
  updatedAt: string;
}

export interface ListByokKeysResponse {
  keys: UserByokKeySummary[];
}

export interface UpsertByokKeyRequest {
  apiKey: string;
  label?: string | null;
}

export interface UpsertByokKeyResponse {
  key: UserByokKeySummary;
}

// ---------------------------------------------------------------------------
// v0.3: Club Knowledge Base (D1 FTS5)
// ---------------------------------------------------------------------------
export type KnowledgeStatus = "draft" | "published" | "archived";

export interface KnowledgeDocSummary {
  id: string;
  slug: string;
  title: string;
  snippet: string;
  tags: string[];
  sensitivity: ContextSensitivity;
  status: KnowledgeStatus;
  authorId: string;
  authorHandle: string | null;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeDocDetail extends KnowledgeDocSummary {
  bodyMd: string;
  canEdit: boolean;
}

export interface ListKnowledgeResponse {
  docs: KnowledgeDocSummary[];
  total: number;
  limit: number;
  offset: number;
  usedFts: boolean;
}

export interface GetKnowledgeResponse {
  doc: KnowledgeDocDetail;
}

export interface CreateKnowledgeRequest {
  slug?: string;
  title: string;
  bodyMd: string;
  tags?: string[];
  sensitivity?: ContextSensitivity;
  status?: KnowledgeStatus;
}

export interface UpdateKnowledgeRequest {
  title?: string;
  bodyMd?: string;
  tags?: string[];
  sensitivity?: ContextSensitivity;
  status?: KnowledgeStatus;
}

// ---------------------------------------------------------------------------
// v0.3: Outputs
// ---------------------------------------------------------------------------
export type OutputType = "document" | "summary" | "report" | "checklist";
export type OutputVisibility = "private" | "workspace" | "club" | "public_link";

export interface OutputItem {
  id: string;
  workspaceId: string | null;
  title: string;
  contentMd: string;
  outputType: OutputType;
  visibility: OutputVisibility;
  shareSlug: string | null;
  createdBy: string;
  createdByHandle: string | null;
  canEdit: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ListOutputsResponse {
  outputs: OutputItem[];
}

export interface GetOutputResponse {
  output: OutputItem;
}

export interface CreateOutputRequest {
  workspaceId?: string | null;
  title: string;
  contentMd: string;
  outputType?: OutputType;
  visibility?: OutputVisibility;
}

export interface UpdateOutputRequest {
  title?: string;
  contentMd?: string;
  outputType?: OutputType;
  visibility?: OutputVisibility;
}

// ---------------------------------------------------------------------------
// v0.3: Gatekeeper Write-Tool Approvals
// ---------------------------------------------------------------------------
export type GatekeeperApprovalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "expired";

export type GatekeeperApprovalToolName =
  | "propose_output"
  | "propose_knowledge_draft";

export interface ProposeOutputPayload {
  title: string;
  contentMd: string;
  outputType: OutputType;
  visibility: "private" | "workspace" | "club";
}

export interface ProposeKnowledgeDraftPayload {
  slug: string;
  title: string;
  bodyMd: string;
  tags: string[];
  sensitivity: ContextSensitivity;
}

export interface GatekeeperApprovalItem {
  id: string;
  workspaceId: string;
  messageId: string | null;
  requestedBy: string;
  requestedByHandle: string | null;
  toolName: GatekeeperApprovalToolName;
  payload: ProposeOutputPayload | ProposeKnowledgeDraftPayload;
  status: GatekeeperApprovalStatus;
  reviewedBy: string | null;
  reviewedByHandle: string | null;
  reviewNote: string | null;
  resultEntityId: string | null;
  createdAt: string;
  expiresAt: string;
  reviewedAt: string | null;
  canReview: boolean;
}

export interface ListApprovalsResponse {
  approvals: GatekeeperApprovalItem[];
}

export interface ApprovalActionRequest {
  reviewNote?: string;
}

export interface ApproveActionResponse {
  approval: GatekeeperApprovalItem;
  resultEntityId: string;
  resultKind: "output" | "knowledge";
}

export interface RejectActionResponse {
  approval: GatekeeperApprovalItem;
}

// ---------------------------------------------------------------------------
// v0.3: Workspaces & Chat Messages
// ---------------------------------------------------------------------------
export type WorkspaceScope = "personal" | "shared";
export type WorkspaceMemberRole = "owner" | "editor" | "viewer";

export interface WorkspaceSummary {
  id: string;
  title: string;
  scope: WorkspaceScope;
  contextSensitivity: ContextSensitivity;
  ownerId: string;
  ownerHandle: string | null;
  memberCount: number;
  pendingApprovalCount: number;
  myRole: WorkspaceMemberRole;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceMemberItem {
  userId: string;
  handle: string;
  role: ClubRole;
  memberRole: WorkspaceMemberRole;
  joinedAt: string;
}

export interface WorkspaceMessageItem {
  id: string;
  workspaceId: string;
  senderId: string | null;
  senderHandle: string | null;
  role: "user" | "assistant" | "tool" | "system";
  content: string;
  providerId: string | null;
  modelId: string | null;
  usedByok: boolean;
  tokensUsed: number | null;
  createdAt: string;
}

export interface ListWorkspacesResponse {
  workspaces: WorkspaceSummary[];
}

export interface CreateWorkspaceRequest {
  title: string;
  scope?: WorkspaceScope;
  contextSensitivity?: ContextSensitivity;
  memberUserIds?: string[];
}

export interface UpdateWorkspaceRequest {
  title?: string;
  contextSensitivity?: ContextSensitivity;
}

export interface WorkspaceDetailResponse {
  workspace: WorkspaceSummary;
  members: WorkspaceMemberItem[];
  messages: WorkspaceMessageItem[];
  pendingApprovals: GatekeeperApprovalItem[];
  polledAt: string;
}

export interface AddWorkspaceMemberRequest {
  userId: string;
  memberRole?: Exclude<WorkspaceMemberRole, "owner">;
}

export interface SendWorkspaceMessageRequest {
  content: string;
  mode?: "chat" | "no_agent";
  providerId?: string;
  useByok?: boolean;
  useKnowledgeSearch?: boolean;
  /** Optional explicit write-tool proposal hint for structured drafting */
  proposeTool?: GatekeeperApprovalToolName | null;
}

export interface SendWorkspaceMessageResponse {
  userMessage: WorkspaceMessageItem;
  assistantMessage: WorkspaceMessageItem | null;
  knowledgeHits: Array<{
    id: string;
    slug: string;
    title: string;
    sensitivity: ContextSensitivity;
  }>;
  proposedApprovals: GatekeeperApprovalItem[];
  providerUsed: {
    id: string;
    label: string;
    model: string;
    dataPolicy: AiDataPolicy;
    usedByok: boolean;
    fallbackFrom: string | null;
  } | null;
  quota: AiQuotaResponse | null;
}

// ---------------------------------------------------------------------------
// Workspace Real-Time Push Events (WorkspaceRoomDO WebSocket Hibernation)
// ---------------------------------------------------------------------------
export type WorkspacePushEvent =
  | {
      type: "message.created";
      workspaceId: string;
      timestamp?: string;
      messages: WorkspaceMessageItem[];
      proposedApprovals?: GatekeeperApprovalItem[];
    }
  | {
      type: "approval.updated";
      workspaceId: string;
      timestamp?: string;
      approvalId: string;
      status: GatekeeperApprovalStatus;
      resultEntityId?: string | null;
    }
  | {
      type: "members.updated";
      workspaceId: string;
      timestamp?: string;
    };

// ---------------------------------------------------------------------------
// Extensions & Notification Queue (Issue #12 & #21)
// ---------------------------------------------------------------------------
export interface ExtensionStateItem {
  id: string;
  name: string;
  kind: ExtensionKind;
  version: string;
  description: string;
  bundled: boolean;
  enabled: boolean;
  enabledSource: "db" | "config";
  requiredSecrets: string[];
  /** Missing Wrangler secret names only (never values) */
  missingSecrets: string[];
  externalRequirements: string[];
  updatedAt: string | null;
}

export interface ListExtensionsResponse {
  extensions: ExtensionStateItem[];
  failedDeliveryCount: number;
}

export interface UpdateExtensionRequest {
  enabled: boolean;
}

export interface UpdateExtensionResponse {
  extension: ExtensionStateItem;
}

export type NotificationDeliveryStatus =
  | "pending"
  | "retrying"
  | "delivered"
  | "failed";

export interface NotificationDeliveryRecord {
  id: string;
  idempotencyKey: string;
  adapterId: string;
  event: NotificationPayload["event"];
  payload: NotificationPayload;
  status: NotificationDeliveryStatus;
  attemptCount: number;
  maxAttempts: number;
  nextAttemptAt: string | null;
  lastHttpStatus: number | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ListNotificationDeliveriesResponse {
  deliveries: NotificationDeliveryRecord[];
}

export interface RetryNotificationDeliveryResponse {
  delivery: NotificationDeliveryRecord;
}

export interface SendTestNotificationRequest {
  title?: string;
  body?: string;
  adapterId?: string;
}

export interface SendTestNotificationResponse {
  dispatched: boolean;
  deduplicated?: boolean;
  delivery?: NotificationDeliveryRecord;
  reason?: "disabled" | "bindings_unavailable";
}

