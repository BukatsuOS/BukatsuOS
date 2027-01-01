import type {
  AiDataPolicy,
  ClubRole,
  ContextSensitivity,
  PiiSensitivity,
} from "../../../src/config/types.js";
import type {
  AddWorkspaceMemberRequest,
  AiQuotaResponse,
  ApiErrorResponse,
  ApprovalActionRequest,
  ApproveActionResponse,
  AuditLogEntry,
  AuthUser,
  CategoryGrantView,
  CreateGrantRequest,
  CreateGrantResponse,
  CreateInviteRequest,
  CreateInviteResponse,
  CreateKnowledgeRequest,
  CreateOutputRequest,
  CreateWorkspaceRequest,
  DirectoryCategoryView,
  ExtensionStateItem,
  GatekeeperApprovalItem,
  GatekeeperApprovalStatus,
  GatekeeperApprovalToolName,
  GatekeeperPreflightRequest,
  GatekeeperPreflightResponse,
  GetKnowledgeResponse,
  GetOutputResponse,
  InvitePreviewResponse,
  InviteSummary,
  KnowledgeDocDetail,
  KnowledgeDocSummary,
  KnowledgeStatus,
  ListApprovalsResponse,
  ListAuditLogsResponse,
  ListByokKeysResponse,
  ListCategoriesResponse,
  ListExtensionsResponse,
  ListGrantsResponse,
  ListInvitesResponse,
  ListKnowledgeResponse,
  ListMembersResponse,
  ListNotificationDeliveriesResponse,
  ListOutputsResponse,
  ListWorkspacesResponse,
  LoginRequest,
  LoginResponse,
  MemberCategoryData,
  MemberDetailResponse,
  MemberPiiFieldItem,
  MeResponse,
  NotificationDeliveryRecord,
  NotificationDeliveryStatus,
  OutputItem,
  OutputType,
  OutputVisibility,
  ProposeKnowledgeDraftPayload,
  ProposeOutputPayload,
  PublicMemberProfile,
  RegisterRequest,
  RegisterResponse,
  RejectActionResponse,
  RetryNotificationDeliveryResponse,
  SendTestNotificationRequest,
  SendTestNotificationResponse,
  SendWorkspaceMessageRequest,
  SendWorkspaceMessageResponse,
  UpdateExtensionRequest,
  UpdateExtensionResponse,
  UpdateKnowledgeRequest,
  UpdateOutputRequest,
  UpdateWorkspaceRequest,
  UpsertByokKeyRequest,
  UpsertByokKeyResponse,
  UpsertMemberPiiRequest,
  UpsertMemberPiiResponse,
  UserByokKeySummary,
  UserPermissions,
  WorkspaceDetailResponse,
  WorkspaceMemberItem,
  WorkspaceMemberRole,
  WorkspaceMessageItem,
  WorkspacePushEvent,
  WorkspaceScope,
  WorkspaceSummary,
} from "../../../src/types/api.js";

export type {
  AddWorkspaceMemberRequest,
  AiDataPolicy,
  AiQuotaResponse,
  ApiErrorResponse,
  ApprovalActionRequest,
  ApproveActionResponse,
  AuditLogEntry,
  AuthUser,
  CategoryGrantView,
  ClubRole,
  ContextSensitivity,
  CreateGrantRequest,
  CreateGrantResponse,
  CreateInviteRequest,
  CreateInviteResponse,
  CreateKnowledgeRequest,
  CreateOutputRequest,
  CreateWorkspaceRequest,
  DirectoryCategoryView,
  ExtensionStateItem,
  GatekeeperApprovalItem,
  GatekeeperApprovalStatus,
  GatekeeperApprovalToolName,
  GatekeeperPreflightRequest,
  GatekeeperPreflightResponse,
  GetKnowledgeResponse,
  GetOutputResponse,
  InvitePreviewResponse,
  InviteSummary,
  KnowledgeDocDetail,
  KnowledgeDocSummary,
  KnowledgeStatus,
  ListApprovalsResponse,
  ListAuditLogsResponse,
  ListByokKeysResponse,
  ListCategoriesResponse,
  ListExtensionsResponse,
  ListGrantsResponse,
  ListInvitesResponse,
  ListKnowledgeResponse,
  ListMembersResponse,
  ListNotificationDeliveriesResponse,
  ListOutputsResponse,
  ListWorkspacesResponse,
  LoginRequest,
  LoginResponse,
  MemberCategoryData,
  MemberDetailResponse,
  MemberPiiFieldItem,
  MeResponse,
  NotificationDeliveryRecord,
  NotificationDeliveryStatus,
  OutputItem,
  OutputType,
  OutputVisibility,
  PiiSensitivity,
  ProposeKnowledgeDraftPayload,
  ProposeOutputPayload,
  PublicMemberProfile,
  RegisterRequest,
  RegisterResponse,
  RejectActionResponse,
  RetryNotificationDeliveryResponse,
  SendTestNotificationRequest,
  SendTestNotificationResponse,
  SendWorkspaceMessageRequest,
  SendWorkspaceMessageResponse,
  UpdateExtensionRequest,
  UpdateExtensionResponse,
  UpdateKnowledgeRequest,
  UpdateOutputRequest,
  UpdateWorkspaceRequest,
  UpsertByokKeyRequest,
  UpsertByokKeyResponse,
  UpsertMemberPiiRequest,
  UpsertMemberPiiResponse,
  UserByokKeySummary,
  UserPermissions,
  WorkspaceDetailResponse,
  WorkspaceMemberItem,
  WorkspaceMemberRole,
  WorkspaceMessageItem,
  WorkspacePushEvent,
  WorkspaceScope,
  WorkspaceSummary,
};

export interface HealthPayload {
  ok: boolean;
  service?: string;
  version: string;
  club: {
    name: string;
    shortName: string;
    locale?: "ja" | "en";
    defaultTheme: "dark" | "light" | "system";
  };
  runtime: {
    hasD1: boolean;
    hasKv: boolean;
    hasWorkersAi: boolean;
    hasPiiMasterKey: boolean;
  };
  gatekeeper: {
    layers: string[];
    allowedTools: Array<{ name: string; mode: string }>;
  };
}

export interface AiProviderMeta {
  id: string;
  label: string;
  kind: "workers-ai" | "openai-compat" | "gemini" | "groq";
  model: string;
  dataPolicy: AiDataPolicy;
  enabled: boolean;
}

export interface ListAiProvidersResponse {
  defaultProviderId: string;
  allowPersonalByok: boolean;
  providers: AiProviderMeta[];
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly issues?: string[];
  readonly payload?: Record<string, unknown>;

  constructor(
    message: string,
    status: number,
    code: string,
    issues?: string[],
    payload?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.issues = issues;
    this.payload = payload;
  }
}

const CSRF_HEADER_NAME = "X-Requested-With";
const CSRF_HEADER_VALUE = "BukatsuOS";

const ERROR_CODE_MESSAGES: Record<string, string> = {
  UNAUTHORIZED: "ログインが必要です。再度ログインしてください。",
  FORBIDDEN: "この操作を行う権限がありません。",
  INVALID_CREDENTIALS: "ログインIDまたはパスワードが正しくありません。",
  ACCOUNT_INACTIVE: "このアカウントは現在利用停止または無効です。",
  RATE_LIMITED:
    "リクエスト回数が上限に達しました。しばらく待ってから再試行してください。",
  QUOTA_EXCEEDED:
    "本日のAI共有利用枠の上限に達しました。個人BYOKキーを利用するか、明日再度お試しください。",
  CSRF_FAILED:
    "セキュリティ検証（CSRF）に失敗しました。ページを再読み込みしてください。",
  CONFLICT: "すでに使用されている値があります。",
  LOGIN_ID_TAKEN: "そのログインIDは既に使用されています。",
  INVALID_INVITE: "招待リンクが無効または期限切れです。",
  NOT_FOUND: "対象のデータが見つかりませんでした。",
  VALIDATION_ERROR: "入力内容を確認してください。",
  DLP_BLOCKED:
    "個人情報が含まれている可能性があるため送信・保存がブロックされました。",
  DLP_UNAVAILABLE:
    "暗号化個人情報保護キー（PII_MASTER_KEY）が未設定のため安全側で送信を停止しました。",
  PROVIDER_POLICY_VIOLATION:
    "選択されたAIプロバイダは部内機密コンテキストには利用できません。",
  BYOK_KEY_NOT_FOUND:
    "選択されたプロバイダの個人BYOKキーが登録されていません。",
  APPROVAL_EXPIRED: "このGatekeeper承認リクエストは有効期限が切れています。",
  EXTENSION_DISABLED: "対象の拡張機能が無効化されています。",
  INVALID_DELIVERY_STATE: "この配信は手動再送できる状態ではありません。",
  BINDINGS_UNAVAILABLE: "必要なサーバーバインディングが構成されていません。",
  INTERNAL_ERROR: "サーバー内部でエラーが発生しました。",
};

export function formatApiError(
  err: unknown,
  fallback = "通信エラーが発生しました。",
): string {
  if (err instanceof ApiError) {
    const hasJapaneseServerMsg =
      Boolean(err.message) && /[\u3040-\u30ff\u3400-\u9fff]/.test(err.message);
    const base = hasJapaneseServerMsg
      ? err.message
      : (ERROR_CODE_MESSAGES[err.code] ?? (err.message || fallback));
    if (err.issues && err.issues.length > 0) {
      return `${base} (${err.issues[0]})`;
    }
    return base;
  }
  if (err instanceof Error) {
    return err.message || fallback;
  }
  return fallback;
}

async function apiRequest<T>(
  path: string,
  options: {
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    body?: unknown;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = {
    Accept: "application/json",
  };

  if (method !== "GET") {
    headers[CSRF_HEADER_NAME] = CSRF_HEADER_VALUE;
  }

  let bodyText: string | undefined;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    bodyText = JSON.stringify(options.body);
  }

  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers,
      body: bodyText,
      credentials: "same-origin",
      signal: options.signal,
    });
  } catch {
    throw new ApiError("APIサーバーに接続できませんでした。", 0, "NETWORK_ERROR");
  }

  const contentType = response.headers.get("content-type") ?? "";
  const isJson = contentType.includes("application/json");
  const payload = isJson
    ? ((await response.json().catch(() => null)) as unknown)
    : null;

  if (!response.ok) {
    if (payload && typeof payload === "object") {
      const record = payload as Record<string, unknown>;
      const apiErr = payload as Partial<ApiErrorResponse>;
      throw new ApiError(
        typeof apiErr.error === "string"
          ? apiErr.error
          : `HTTP ${response.status}`,
        response.status,
        typeof apiErr.code === "string"
          ? apiErr.code
          : `HTTP_${response.status}`,
        Array.isArray(apiErr.issues) ? apiErr.issues : undefined,
        record,
      );
    }
    throw new ApiError(
      `HTTP ${response.status}`,
      response.status,
      `HTTP_${response.status}`,
    );
  }

  return payload as T;
}

// ---------------------------------------------------------------------------
// Health & Auth APIs
// ---------------------------------------------------------------------------
export function fetchHealth(): Promise<HealthPayload> {
  return apiRequest<HealthPayload>("/api/health");
}

export function fetchMe(): Promise<MeResponse> {
  return apiRequest<MeResponse>("/api/auth/me");
}

export function login(payload: LoginRequest): Promise<LoginResponse> {
  return apiRequest<LoginResponse>("/api/auth/login", {
    method: "POST",
    body: payload,
  });
}

export function logout(): Promise<{ ok: true }> {
  return apiRequest<{ ok: true }>("/api/auth/logout", {
    method: "POST",
  });
}

export function previewInvite(token: string): Promise<InvitePreviewResponse> {
  return apiRequest<InvitePreviewResponse>(
    `/api/auth/invites/${encodeURIComponent(token)}/preview`,
  );
}

export function registerWithInvite(
  payload: RegisterRequest,
): Promise<RegisterResponse> {
  return apiRequest<RegisterResponse>("/api/auth/register", {
    method: "POST",
    body: payload,
  });
}

export function listInvites(): Promise<ListInvitesResponse> {
  return apiRequest<ListInvitesResponse>("/api/auth/invites");
}

export function createInvite(
  payload: CreateInviteRequest,
): Promise<CreateInviteResponse> {
  return apiRequest<CreateInviteResponse>("/api/auth/invites", {
    method: "POST",
    body: payload,
  });
}

export function revokeInvite(
  id: string,
): Promise<{ ok: true; id: string; revokedAt: string }> {
  return apiRequest<{ ok: true; id: string; revokedAt: string }>(
    `/api/auth/invites/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

// ---------------------------------------------------------------------------
// Directory, Categorized PII & Grants APIs
// ---------------------------------------------------------------------------
export function listDirectoryCategories(): Promise<ListCategoriesResponse> {
  return apiRequest<ListCategoriesResponse>("/api/directory/categories");
}

export function listDirectoryMembers(params?: {
  q?: string;
  role?: ClubRole | "";
  status?: "active" | "alumni" | "suspended" | "";
}): Promise<ListMembersResponse> {
  const sp = new URLSearchParams();
  if (params?.q?.trim()) sp.set("q", params.q.trim());
  if (params?.role) sp.set("role", params.role);
  if (params?.status) sp.set("status", params.status);
  const query = sp.toString();
  return apiRequest<ListMembersResponse>(
    query ? `/api/directory/members?${query}` : "/api/directory/members",
  );
}

export function getMemberDetail(id: string): Promise<MemberDetailResponse> {
  return apiRequest<MemberDetailResponse>(
    `/api/directory/members/${encodeURIComponent(id)}`,
  );
}

export function upsertMemberPii(
  memberId: string,
  categoryId: string,
  payload: UpsertMemberPiiRequest,
): Promise<UpsertMemberPiiResponse> {
  return apiRequest<UpsertMemberPiiResponse>(
    `/api/directory/members/${encodeURIComponent(memberId)}/pii/${encodeURIComponent(categoryId)}`,
    {
      method: "PUT",
      body: payload,
    },
  );
}

export function listCategoryGrants(): Promise<ListGrantsResponse> {
  return apiRequest<ListGrantsResponse>("/api/directory/grants");
}

export function createCategoryGrant(
  payload: CreateGrantRequest,
): Promise<CreateGrantResponse> {
  return apiRequest<CreateGrantResponse>("/api/directory/grants", {
    method: "POST",
    body: payload,
  });
}

export function revokeCategoryGrant(
  id: string,
): Promise<{ ok: true; id: string }> {
  return apiRequest<{ ok: true; id: string }>(
    `/api/directory/grants/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

// ---------------------------------------------------------------------------
// Audit Logs API
// ---------------------------------------------------------------------------
export function listAuditLogs(params?: {
  action?: string;
  actorId?: string;
  categoryId?: string;
  limit?: number;
  offset?: number;
}): Promise<ListAuditLogsResponse> {
  const sp = new URLSearchParams();
  if (params?.action?.trim()) sp.set("action", params.action.trim());
  if (params?.actorId?.trim()) sp.set("actorId", params.actorId.trim());
  if (params?.categoryId?.trim()) sp.set("categoryId", params.categoryId.trim());
  if (params?.limit !== undefined) sp.set("limit", String(params.limit));
  if (params?.offset !== undefined) sp.set("offset", String(params.offset));
  const query = sp.toString();
  return apiRequest<ListAuditLogsResponse>(
    query ? `/api/audit-logs?${query}` : "/api/audit-logs",
  );
}

// ---------------------------------------------------------------------------
// v0.3: AI Providers, Quota & Personal BYOK Keys
// ---------------------------------------------------------------------------
export function fetchAiProviders(): Promise<ListAiProvidersResponse> {
  return apiRequest<ListAiProvidersResponse>("/api/ai/providers");
}

export function fetchAiQuota(): Promise<AiQuotaResponse> {
  return apiRequest<AiQuotaResponse>("/api/ai/quota");
}

export function listByokKeys(): Promise<ListByokKeysResponse> {
  return apiRequest<ListByokKeysResponse>("/api/ai/keys");
}

export function upsertByokKey(
  providerId: string,
  payload: UpsertByokKeyRequest,
): Promise<UpsertByokKeyResponse> {
  return apiRequest<UpsertByokKeyResponse>(
    `/api/ai/keys/${encodeURIComponent(providerId)}`,
    {
      method: "PUT",
      body: payload,
    },
  );
}

export function deleteByokKey(
  providerId: string,
): Promise<{ ok: true; providerId: string }> {
  return apiRequest<{ ok: true; providerId: string }>(
    `/api/ai/keys/${encodeURIComponent(providerId)}`,
    { method: "DELETE" },
  );
}

// ---------------------------------------------------------------------------
// v0.3: Club Knowledge Base (D1 FTS5)
// ---------------------------------------------------------------------------
export function listKnowledge(params?: {
  q?: string;
  tag?: string;
  sensitivity?: ContextSensitivity | "";
  status?: KnowledgeStatus | "";
  limit?: number;
  offset?: number;
}): Promise<ListKnowledgeResponse> {
  const sp = new URLSearchParams();
  if (params?.q?.trim()) sp.set("q", params.q.trim());
  if (params?.tag?.trim()) sp.set("tag", params.tag.trim());
  if (params?.sensitivity) sp.set("sensitivity", params.sensitivity);
  if (params?.status) sp.set("status", params.status);
  if (params?.limit !== undefined) sp.set("limit", String(params.limit));
  if (params?.offset !== undefined) sp.set("offset", String(params.offset));
  const query = sp.toString();
  return apiRequest<ListKnowledgeResponse>(
    query ? `/api/knowledge?${query}` : "/api/knowledge",
  );
}

export function getKnowledge(id: string): Promise<GetKnowledgeResponse> {
  return apiRequest<GetKnowledgeResponse>(
    `/api/knowledge/${encodeURIComponent(id)}`,
  );
}

export function createKnowledge(
  payload: CreateKnowledgeRequest,
): Promise<GetKnowledgeResponse> {
  return apiRequest<GetKnowledgeResponse>("/api/knowledge", {
    method: "POST",
    body: payload,
  });
}

export function updateKnowledge(
  id: string,
  payload: UpdateKnowledgeRequest,
): Promise<GetKnowledgeResponse> {
  return apiRequest<GetKnowledgeResponse>(
    `/api/knowledge/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      body: payload,
    },
  );
}

export function deleteKnowledge(
  id: string,
): Promise<{ ok: true; id: string }> {
  return apiRequest<{ ok: true; id: string }>(
    `/api/knowledge/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

// ---------------------------------------------------------------------------
// v0.3: Outputs
// ---------------------------------------------------------------------------
export function listOutputs(params?: {
  workspaceId?: string;
  visibility?: OutputVisibility | "";
  q?: string;
}): Promise<ListOutputsResponse> {
  const sp = new URLSearchParams();
  if (params?.workspaceId?.trim()) sp.set("workspaceId", params.workspaceId.trim());
  if (params?.visibility) sp.set("visibility", params.visibility);
  if (params?.q?.trim()) sp.set("q", params.q.trim());
  const query = sp.toString();
  return apiRequest<ListOutputsResponse>(
    query ? `/api/outputs?${query}` : "/api/outputs",
  );
}

export function getOutput(id: string): Promise<GetOutputResponse> {
  return apiRequest<GetOutputResponse>(
    `/api/outputs/${encodeURIComponent(id)}`,
  );
}

export function createOutput(
  payload: CreateOutputRequest,
): Promise<GetOutputResponse> {
  return apiRequest<GetOutputResponse>("/api/outputs", {
    method: "POST",
    body: payload,
  });
}

export function updateOutput(
  id: string,
  payload: UpdateOutputRequest,
): Promise<GetOutputResponse> {
  return apiRequest<GetOutputResponse>(
    `/api/outputs/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      body: payload,
    },
  );
}

export function deleteOutput(id: string): Promise<{ ok: true; id: string }> {
  return apiRequest<{ ok: true; id: string }>(
    `/api/outputs/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

// ---------------------------------------------------------------------------
// v0.3: Workspaces & Chat Messages
// ---------------------------------------------------------------------------
export function listWorkspaces(
  scope?: WorkspaceScope | "",
): Promise<ListWorkspacesResponse> {
  const query = scope ? `?scope=${encodeURIComponent(scope)}` : "";
  return apiRequest<ListWorkspacesResponse>(`/api/workspaces${query}`);
}

export function createWorkspace(
  payload: CreateWorkspaceRequest,
): Promise<{ workspace: WorkspaceSummary }> {
  return apiRequest<{ workspace: WorkspaceSummary }>("/api/workspaces", {
    method: "POST",
    body: payload,
  });
}

export function getWorkspaceDetail(
  id: string,
  since?: string,
): Promise<WorkspaceDetailResponse> {
  const query = since ? `?since=${encodeURIComponent(since)}` : "";
  return apiRequest<WorkspaceDetailResponse>(
    `/api/workspaces/${encodeURIComponent(id)}${query}`,
  );
}

export function updateWorkspace(
  id: string,
  payload: UpdateWorkspaceRequest,
): Promise<{ workspace: WorkspaceSummary }> {
  return apiRequest<{ workspace: WorkspaceSummary }>(
    `/api/workspaces/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      body: payload,
    },
  );
}

export function deleteWorkspace(id: string): Promise<{ ok: true; id: string }> {
  return apiRequest<{ ok: true; id: string }>(
    `/api/workspaces/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

export function addWorkspaceMember(
  workspaceId: string,
  payload: AddWorkspaceMemberRequest,
): Promise<{ members: WorkspaceMemberItem[] }> {
  return apiRequest<{ members: WorkspaceMemberItem[] }>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/members`,
    {
      method: "POST",
      body: payload,
    },
  );
}

export function removeWorkspaceMember(
  workspaceId: string,
  userId: string,
): Promise<{ ok: true; userId: string }> {
  return apiRequest<{ ok: true; userId: string }>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`,
    { method: "DELETE" },
  );
}

export function sendWorkspaceMessage(
  workspaceId: string,
  payload: SendWorkspaceMessageRequest,
): Promise<SendWorkspaceMessageResponse> {
  return apiRequest<SendWorkspaceMessageResponse>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/messages`,
    {
      method: "POST",
      body: payload,
    },
  );
}

export function buildWorkspaceWebSocketUrl(workspaceId: string): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/api/workspaces/${encodeURIComponent(workspaceId)}/ws`;
}

// ---------------------------------------------------------------------------
// v0.3: Gatekeeper Write-Tool Approvals
// ---------------------------------------------------------------------------
export function listGatekeeperApprovals(params?: {
  workspaceId?: string;
  status?: GatekeeperApprovalStatus | "";
}): Promise<ListApprovalsResponse> {
  const sp = new URLSearchParams();
  if (params?.workspaceId?.trim()) sp.set("workspaceId", params.workspaceId.trim());
  if (params?.status) sp.set("status", params.status);
  const query = sp.toString();
  return apiRequest<ListApprovalsResponse>(
    query ? `/api/gatekeeper/approvals?${query}` : "/api/gatekeeper/approvals",
  );
}

export function approveGatekeeperAction(
  id: string,
  payload: ApprovalActionRequest = {},
): Promise<ApproveActionResponse> {
  return apiRequest<ApproveActionResponse>(
    `/api/gatekeeper/approvals/${encodeURIComponent(id)}/approve`,
    {
      method: "POST",
      body: payload,
    },
  );
}

export function rejectGatekeeperAction(
  id: string,
  payload: ApprovalActionRequest = {},
): Promise<RejectActionResponse> {
  return apiRequest<RejectActionResponse>(
    `/api/gatekeeper/approvals/${encodeURIComponent(id)}/reject`,
    {
      method: "POST",
      body: payload,
    },
  );
}

// ---------------------------------------------------------------------------
// Extensions & Notification Delivery Queue (Issues #12 & #21)
// ---------------------------------------------------------------------------
export function listExtensions(): Promise<ListExtensionsResponse> {
  return apiRequest<ListExtensionsResponse>("/api/extensions");
}

export function updateExtensionEnabled(
  id: string,
  payload: UpdateExtensionRequest,
): Promise<UpdateExtensionResponse> {
  return apiRequest<UpdateExtensionResponse>(
    `/api/extensions/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      body: payload,
    },
  );
}

export function listNotificationDeliveries(params?: {
  status?: NotificationDeliveryStatus | "";
  limit?: number;
}): Promise<ListNotificationDeliveriesResponse> {
  const sp = new URLSearchParams();
  if (params?.status) sp.set("status", params.status);
  if (params?.limit !== undefined) sp.set("limit", String(params.limit));
  const query = sp.toString();
  return apiRequest<ListNotificationDeliveriesResponse>(
    query
      ? `/api/extensions/notifications/deliveries?${query}`
      : "/api/extensions/notifications/deliveries",
  );
}

export function retryNotificationDelivery(
  id: string,
): Promise<RetryNotificationDeliveryResponse> {
  return apiRequest<RetryNotificationDeliveryResponse>(
    `/api/extensions/notifications/deliveries/${encodeURIComponent(id)}/retry`,
    {
      method: "POST",
      body: {},
    },
  );
}

export function sendTestNotification(
  payload: SendTestNotificationRequest = {},
): Promise<SendTestNotificationResponse> {
  return apiRequest<SendTestNotificationResponse>(
    "/api/extensions/notifications/test",
    {
      method: "POST",
      body: payload,
    },
  );
}

// ---------------------------------------------------------------------------
// Gatekeeper Preflight API (handles both 200 Allowed and 422 Blocked payloads)
// ---------------------------------------------------------------------------
export async function runGatekeeperPreflight(
  payload: GatekeeperPreflightRequest,
): Promise<GatekeeperPreflightResponse> {
  let response: Response;
  try {
    response = await fetch("/api/gatekeeper/preflight", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
      },
      body: JSON.stringify(payload),
      credentials: "same-origin",
    });
  } catch {
    throw new ApiError("APIサーバーに接続できませんでした。", 0, "NETWORK_ERROR");
  }

  const data = (await response.json().catch(() => null)) as
    | GatekeeperPreflightResponse
    | Partial<ApiErrorResponse>
    | null;

  if (data && typeof data === "object" && "allowed" in data && "dlp" in data) {
    return data as GatekeeperPreflightResponse;
  }

  const apiErr = (data ?? {}) as Partial<ApiErrorResponse>;
  throw new ApiError(
    typeof apiErr.error === "string" ? apiErr.error : `HTTP ${response.status}`,
    response.status,
    typeof apiErr.code === "string" ? apiErr.code : `HTTP_${response.status}`,
    Array.isArray(apiErr.issues) ? apiErr.issues : undefined,
  );
}

// ---------------------------------------------------------------------------
// UI Labels & Formatters
// ---------------------------------------------------------------------------
export const ROLE_LABELS: Record<ClubRole, string> = {
  advisor: "顧問",
  officer: "幹部",
  member: "一般部員",
  alumni: "OB/OG",
};

export const STATUS_LABELS: Record<"active" | "alumni" | "suspended", string> = {
  active: "現役",
  alumni: "卒業",
  suspended: "停止中",
};

export const SENSITIVITY_LABELS: Record<PiiSensitivity, string> = {
  public: "公開",
  restricted: "部内制限",
  confidential: "極秘",
};

export const CONTEXT_SENSITIVITY_LABELS: Record<ContextSensitivity, string> = {
  public: "公開",
  internal_club: "部内限定",
};

export const KNOWLEDGE_STATUS_LABELS: Record<KnowledgeStatus, string> = {
  published: "公開中",
  draft: "下書き",
  archived: "アーカイブ",
};

export const OUTPUT_TYPE_LABELS: Record<OutputType, string> = {
  document: "ドキュメント",
  summary: "要約",
  report: "レポート",
  checklist: "チェックリスト",
};

export const OUTPUT_VISIBILITY_LABELS: Record<OutputVisibility, string> = {
  private: "自分のみ",
  workspace: "ワークスペース限定",
  club: "部内共有",
  public_link: "公開（OB含む）",
};

export const WORKSPACE_SCOPE_LABELS: Record<WorkspaceScope, string> = {
  personal: "個人",
  shared: "班共有",
};

export const EXTENSION_KIND_LABELS: Record<ExtensionStateItem["kind"], string> = {
  ai: "AI",
  auth: "認証",
  storage: "ストレージ",
  search: "検索",
  notification: "通知",
  mcp: "MCP",
};

export const DELIVERY_STATUS_LABELS: Record<NotificationDeliveryStatus, string> = {
  pending: "待機中",
  retrying: "再試行待ち",
  delivered: "配信完了",
  failed: "配信失敗",
};

export const DEFAULT_PII_FIELD_TEMPLATES: Record<
  string,
  ReadonlyArray<{ fieldKey: string; fieldLabel: string; placeholder: string }>
> = {
  public_profile: [
    { fieldKey: "handle", fieldLabel: "ハンドルネーム", placeholder: "例: たろう" },
    { fieldKey: "grade", fieldLabel: "学年 (1〜6)", placeholder: "例: 2" },
    { fieldKey: "team", fieldLabel: "所属班", placeholder: "例: Web班 / 競プロ班" },
    { fieldKey: "github_username", fieldLabel: "GitHub ユーザー名", placeholder: "例: octocat" },
    { fieldKey: "bio", fieldLabel: "自己紹介", placeholder: "得意な言語や興味分野など" },
  ],
  identity: [
    { fieldKey: "full_name", fieldLabel: "氏名（漢字）", placeholder: "山田 太郎" },
    { fieldKey: "full_name_kana", fieldLabel: "ふりがな", placeholder: "やまだ たろう" },
    { fieldKey: "student_id", fieldLabel: "学籍番号 / クラス番号", placeholder: "26S0123 / 2-3-15" },
  ],
  contact: [
    { fieldKey: "email", fieldLabel: "メールアドレス", placeholder: "student@example.jp" },
    { fieldKey: "phone", fieldLabel: "電話番号", placeholder: "090-0000-0000" },
    { fieldKey: "address", fieldLabel: "住所", placeholder: "都道府県・市区町村..." },
  ],
  emergency_contact: [
    { fieldKey: "guardian_name", fieldLabel: "保護者氏名", placeholder: "山田 花子" },
    { fieldKey: "emergency_phone", fieldLabel: "緊急連絡先電話番号", placeholder: "080-0000-0000" },
    {
      fieldKey: "notes",
      fieldLabel: "合宿・遠征時の配慮事項",
      placeholder: "アレルギー・持病等の特記事項があれば記載",
    },
  ],
};

const dateTimeFormatter = new Intl.DateTimeFormat("ja-JP", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return dateTimeFormatter.format(d);
}
