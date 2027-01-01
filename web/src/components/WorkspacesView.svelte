<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import SafeMarkdown from "./SafeMarkdown.svelte";
  import {
    addWorkspaceMember,
    ApiError,
    approveGatekeeperAction,
    buildWorkspaceWebSocketUrl,
    CONTEXT_SENSITIVITY_LABELS,
    createWorkspace,
    deleteByokKey,
    deleteWorkspace,
    fetchAiProviders,
    fetchAiQuota,
    formatApiError,
    formatDateTime,
    getWorkspaceDetail,
    listByokKeys,
    listDirectoryMembers,
    listWorkspaces,
    OUTPUT_TYPE_LABELS,
    OUTPUT_VISIBILITY_LABELS,
    rejectGatekeeperAction,
    removeWorkspaceMember,
    ROLE_LABELS,
    sendWorkspaceMessage,
    upsertByokKey,
    WORKSPACE_SCOPE_LABELS,
    type AiProviderMeta,
    type AiQuotaResponse,
    type AuthUser,
    type ContextSensitivity,
    type GatekeeperApprovalItem,
    type GatekeeperApprovalToolName,
    type ProposeKnowledgeDraftPayload,
    type ProposeOutputPayload,
    type PublicMemberProfile,
    type UserByokKeySummary,
    type WorkspaceMemberItem,
    type WorkspaceMessageItem,
    type WorkspacePushEvent,
    type WorkspaceScope,
    type WorkspaceSummary,
  } from "../lib/api";

  interface Props {
    currentUser: AuthUser;
    initialWorkspaceId?: string | null;
    onConsumeInitialWorkspace?: () => void;
    onNavigateToEntity?: (kind: "output" | "knowledge", id: string) => void;
    onPendingCountChange?: (count: number) => void;
    onQuotaUpdated?: (quota: AiQuotaResponse) => void;
  }

  let {
    currentUser,
    initialWorkspaceId = null,
    onConsumeInitialWorkspace,
    onNavigateToEntity,
    onPendingCountChange,
    onQuotaUpdated,
  }: Props = $props();

  // Workspace list state
  let scopeFilter = $state<WorkspaceScope | "">("");
  let workspaces = $state<WorkspaceSummary[]>([]);
  let listLoading = $state(false);
  let listError = $state<string | null>(null);
  let mobileListOpen = $state(false);

  // Active workspace detail state
  let activeWorkspaceId = $state<string | null>(null);
  let activeWorkspace = $state<WorkspaceSummary | null>(null);
  let members = $state<WorkspaceMemberItem[]>([]);
  let messages = $state<WorkspaceMessageItem[]>([]);
  let pendingApprovals = $state<GatekeeperApprovalItem[]>([]);
  let lastPolledAt = $state<string | null>(null);
  let detailLoading = $state(false);
  let syncing = $state(false);
  let detailError = $state<string | null>(null);

  // AI providers, quota, BYOK state
  let providers = $state<AiProviderMeta[]>([]);
  let defaultProviderId = $state("workers-ai");
  let allowPersonalByok = $state(true);
  let quota = $state<AiQuotaResponse | null>(null);
  let byokKeys = $state<UserByokKeySummary[]>([]);

  // Composer state
  let composerText = $state("");
  let selectedProviderId = $state("workers-ai");
  let chatMode = $state<"chat" | "no_agent">("chat");
  let useKnowledgeSearch = $state(true);
  let useByok = $state(false);
  let proposeTool = $state<GatekeeperApprovalToolName | "">("");
  let sending = $state(false);
  let sendError = $state<string | null>(null);
  let gatekeeperBlockDetails = $state<{
    title: string;
    message: string;
    warnings: string[];
  } | null>(null);
  let lastKnowledgeHits = $state<
    Array<{
      id: string;
      slug: string;
      title: string;
      sensitivity: ContextSensitivity;
    }>
  >([]);
  let lastFallbackNotice = $state<string | null>(null);

  // Approval action state
  let reviewNotes = $state<Record<string, string>>({});
  let reviewingId = $state<string | null>(null);
  let approvalBanner = $state<{
    kind: "ok" | "danger";
    message: string;
    entityKind?: "output" | "knowledge";
    entityId?: string;
  } | null>(null);

  // New Workspace modal
  let createWsDialog = $state<HTMLDialogElement | null>(null);
  let newWsTitle = $state("");
  let newWsScope = $state<WorkspaceScope>("personal");
  let newWsSensitivity = $state<ContextSensitivity>("internal_club");
  let creatingWs = $state(false);
  let createWsError = $state<string | null>(null);

  // Members modal (shared workspaces)
  let membersDialog = $state<HTMLDialogElement | null>(null);
  let clubMembers = $state<PublicMemberProfile[]>([]);
  let addMemberUserId = $state("");
  let addMemberRole = $state<"editor" | "viewer">("editor");
  let memberActionLoading = $state(false);
  let memberActionError = $state<string | null>(null);

  // BYOK Keys modal
  let byokDialog = $state<HTMLDialogElement | null>(null);
  let byokProviderId = $state("gemini-free");
  let byokApiKeyInput = $state("");
  let byokLabelInput = $state("");
  let byokSaving = $state(false);
  let byokError = $state<string | null>(null);
  let byokNotice = $state<string | null>(null);
  let deletingByokProvider = $state<string | null>(null);

  // WebSocket real-time sync + 20s polling fallback (shared workspaces only)
  const SHARED_POLL_INTERVAL_MS = 20_000;
  const MAX_WS_RECONNECT_ATTEMPTS = 4;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let wsSocket: WebSocket | null = null;
  let wsTargetId: string | null = null;
  let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let wsReconnectAttempts = 0;
  let wsHadFallback = false;
  let wsSyncMode = $state<"idle" | "connecting" | "websocket" | "fallback">(
    "idle",
  );
  let tabVisible = $state(true);

  const selectedProvider = $derived(
    providers.find((p) => p.id === selectedProviderId) ?? providers[0] ?? null,
  );

  const byokCapableProviders = $derived(
    providers.filter((p) => p.kind !== "workers-ai"),
  );

  const hasSavedByokForSelected = $derived(
    byokKeys.some((k) => k.providerId === selectedProviderId),
  );

  const canManageActiveMembers = $derived(
    Boolean(
      activeWorkspace &&
        activeWorkspace.scope === "shared" &&
        (activeWorkspace.ownerId === currentUser.id ||
          currentUser.role === "advisor"),
    ),
  );

  const canDeleteActiveWorkspace = $derived(
    Boolean(
      activeWorkspace &&
        (activeWorkspace.ownerId === currentUser.id ||
          currentUser.role === "advisor"),
    ),
  );

  const availableClubMembersToInvite = $derived(
    clubMembers.filter(
      (cm) =>
        cm.status === "active" &&
        !members.some((m) => m.userId === cm.id) &&
        !(
          activeWorkspace?.contextSensitivity === "internal_club" &&
          cm.role === "alumni"
        ),
    ),
  );

  function isOutputPayload(
    item: GatekeeperApprovalItem,
  ): item is GatekeeperApprovalItem & { payload: ProposeOutputPayload } {
    return item.toolName === "propose_output";
  }

  function isKnowledgePayload(
    item: GatekeeperApprovalItem,
  ): item is GatekeeperApprovalItem & {
    payload: ProposeKnowledgeDraftPayload;
  } {
    return item.toolName === "propose_knowledge_draft";
  }

  function recomputePendingBadge(list: WorkspaceSummary[]) {
    const total = list.reduce((sum, w) => sum + (w.pendingApprovalCount || 0), 0);
    onPendingCountChange?.(total);
  }

  // -------------------------------------------------------------------------
  // Loaders
  // -------------------------------------------------------------------------
  async function loadProvidersAndQuota() {
    try {
      const [provRes, quotaRes, keysRes] = await Promise.all([
        fetchAiProviders(),
        fetchAiQuota().catch(() => null),
        listByokKeys().catch(() => ({ keys: [] })),
      ]);
      providers = provRes.providers;
      defaultProviderId = provRes.defaultProviderId;
      allowPersonalByok = provRes.allowPersonalByok;
      if (!providers.some((p) => p.id === selectedProviderId)) {
        selectedProviderId = provRes.defaultProviderId;
      }
      const firstExt = provRes.providers.find((p) => p.kind !== "workers-ai");
      if (firstExt && !provRes.providers.some((p) => p.id === byokProviderId)) {
        byokProviderId = firstExt.id;
      }
      if (quotaRes) {
        quota = quotaRes;
        onQuotaUpdated?.(quotaRes);
      }
      byokKeys = keysRes.keys;
    } catch {
      // Non-fatal; fallback defaults remain usable
    }
  }

  async function loadWorkspacesList(selectIfEmpty = true) {
    listLoading = true;
    listError = null;
    try {
      const res = await listWorkspaces(scopeFilter);
      workspaces = res.workspaces;
      recomputePendingBadge(res.workspaces);

      if (
        selectIfEmpty &&
        !activeWorkspaceId &&
        res.workspaces.length > 0 &&
        res.workspaces[0]
      ) {
        await selectWorkspace(res.workspaces[0].id);
      }
    } catch (err) {
      listError = formatApiError(err, "ワークスペース一覧の取得に失敗しました。");
    } finally {
      listLoading = false;
    }
  }

  async function selectWorkspace(id: string) {
    disconnectWorkspaceSocket();
    stopPollingFallback();
    wsReconnectAttempts = 0;
    wsHadFallback = false;
    activeWorkspaceId = id;
    mobileListOpen = false;
    detailLoading = true;
    detailError = null;
    sendError = null;
    gatekeeperBlockDetails = null;
    approvalBanner = null;
    lastKnowledgeHits = [];
    lastFallbackNotice = null;
    lastPolledAt = null;
    try {
      const res = await getWorkspaceDetail(id);
      activeWorkspace = res.workspace;
      members = res.members;
      messages = res.messages;
      pendingApprovals = res.pendingApprovals;
      lastPolledAt = res.polledAt;
      syncWorkspaceSummaryCount(id, res.pendingApprovals.length);
    } catch (err) {
      detailError = formatApiError(err, "ワークスペースの読み込みに失敗しました。");
      activeWorkspace = null;
    } finally {
      detailLoading = false;
    }
  }

  function syncWorkspaceSummaryCount(wsId: string, pendingCount: number) {
    workspaces = workspaces.map((w) =>
      w.id === wsId ? { ...w, pendingApprovalCount: pendingCount } : w,
    );
    recomputePendingBadge(workspaces);
  }

  async function pollActiveWorkspace(manual = false) {
    const id = activeWorkspaceId;
    if (!id || detailLoading || syncing) return;
    if (!manual && (!tabVisible || activeWorkspace?.scope !== "shared")) {
      return;
    }

    syncing = true;
    try {
      const prevPolledAt = lastPolledAt;
      const res = await getWorkspaceDetail(
        id,
        manual ? undefined : (prevPolledAt ?? undefined),
      );
      if (activeWorkspaceId !== id) return;

      activeWorkspace = res.workspace;
      members = res.members;
      pendingApprovals = res.pendingApprovals;
      lastPolledAt = res.polledAt;

      if (manual || !prevPolledAt) {
        messages = res.messages;
      } else if (res.messages.length > 0) {
        const existingIds = new Set(messages.map((m) => m.id));
        const incoming = res.messages.filter((m) => !existingIds.has(m.id));
        if (incoming.length > 0) {
          messages = [...messages, ...incoming];
        }
      }
      syncWorkspaceSummaryCount(id, res.pendingApprovals.length);
    } catch {
      // Quietly skip transient background poll errors
    } finally {
      syncing = false;
    }
  }

  function startPollingFallback() {
    if (pollTimer) return;
    if (activeWorkspace?.scope === "shared") {
      pollTimer = setInterval(() => {
        void pollActiveWorkspace(false);
      }, SHARED_POLL_INTERVAL_MS);
    }
  }

  function stopPollingFallback() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function clearWsReconnectTimer() {
    if (wsReconnectTimer) {
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
  }

  function disconnectWorkspaceSocket() {
    clearWsReconnectTimer();
    if (wsSocket) {
      const old = wsSocket;
      wsSocket = null;
      wsTargetId = null;
      try {
        if (old.readyState === 0 || old.readyState === 1) {
          old.close(1000, "Workspace switched");
        }
      } catch {
        // Ignore close errors
      }
    }
    wsSyncMode = "idle";
  }

  function handleWorkspacePushEvent(workspaceId: string, rawData: string) {
    let parsed: (WorkspacePushEvent | { type: "pong"; timestamp?: string }) | null =
      null;
    try {
      parsed = JSON.parse(rawData) as
        | WorkspacePushEvent
        | { type: "pong"; timestamp?: string };
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    if (parsed.type === "pong") return;
    if (parsed.workspaceId !== workspaceId || activeWorkspaceId !== workspaceId) {
      return;
    }

    if (parsed.type === "message.created") {
      if (Array.isArray(parsed.messages) && parsed.messages.length > 0) {
        const existingIds = new Set(messages.map((m) => m.id));
        const incoming = parsed.messages.filter((m) => !existingIds.has(m.id));
        if (incoming.length > 0) {
          messages = [...messages, ...incoming];
        }
      }
      if (
        Array.isArray(parsed.proposedApprovals) &&
        parsed.proposedApprovals.length > 0
      ) {
        const existingAppIds = new Set(pendingApprovals.map((a) => a.id));
        const incomingApps = parsed.proposedApprovals
          .filter((a) => !existingAppIds.has(a.id))
          .map((a) => ({
            ...a,
            canReview:
              a.status === "pending" &&
              (a.requestedBy === currentUser.id ||
                currentUser.role === "advisor"),
          }));
        if (incomingApps.length > 0) {
          pendingApprovals = [...incomingApps, ...pendingApprovals];
          syncWorkspaceSummaryCount(workspaceId, pendingApprovals.length);
        }
      }
      if (parsed.timestamp) {
        lastPolledAt = parsed.timestamp;
      }
      return;
    }

    if (parsed.type === "approval.updated") {
      const nextApprovals = pendingApprovals.filter(
        (a) => a.id !== parsed.approvalId,
      );
      if (nextApprovals.length !== pendingApprovals.length) {
        pendingApprovals = nextApprovals;
        syncWorkspaceSummaryCount(workspaceId, nextApprovals.length);
      }
      return;
    }

    if (parsed.type === "members.updated") {
      void pollActiveWorkspace(true);
    }
  }

  function scheduleWsReconnect(workspaceId: string) {
    clearWsReconnectTimer();
    if (
      !tabVisible ||
      activeWorkspaceId !== workspaceId ||
      activeWorkspace?.scope !== "shared" ||
      wsReconnectAttempts >= MAX_WS_RECONNECT_ATTEMPTS
    ) {
      return;
    }
    const delayMs = 5_000 * 2 ** wsReconnectAttempts;
    wsReconnectAttempts += 1;
    wsReconnectTimer = setTimeout(() => {
      wsReconnectTimer = null;
      if (
        tabVisible &&
        activeWorkspaceId === workspaceId &&
        activeWorkspace?.scope === "shared"
      ) {
        connectWorkspaceSocket(workspaceId);
      }
    }, delayMs);
  }

  function connectWorkspaceSocket(workspaceId: string) {
    disconnectWorkspaceSocket();
    if (typeof WebSocket === "undefined") {
      wsSyncMode = "fallback";
      wsHadFallback = true;
      startPollingFallback();
      return;
    }

    wsSyncMode = "connecting";
    wsTargetId = workspaceId;

    let socket: WebSocket;
    try {
      socket = new WebSocket(buildWorkspaceWebSocketUrl(workspaceId));
    } catch {
      wsTargetId = null;
      wsSyncMode = "fallback";
      wsHadFallback = true;
      startPollingFallback();
      return;
    }

    wsSocket = socket;

    socket.onopen = () => {
      if (wsSocket !== socket || activeWorkspaceId !== workspaceId) return;
      const shouldCatchUp = wsHadFallback;
      wsSyncMode = "websocket";
      wsReconnectAttempts = 0;
      wsHadFallback = false;
      stopPollingFallback();
      if (shouldCatchUp) {
        void pollActiveWorkspace(true);
      }
    };

    socket.onmessage = (ev) => {
      if (wsSocket !== socket || activeWorkspaceId !== workspaceId) return;
      if (typeof ev.data === "string") {
        handleWorkspacePushEvent(workspaceId, ev.data);
      }
    };

    socket.onerror = () => {
      if (wsSocket !== socket) return;
      wsSyncMode = "fallback";
      wsHadFallback = true;
      startPollingFallback();
    };

    socket.onclose = (ev) => {
      if (wsSocket !== socket) return;
      wsSocket = null;
      wsTargetId = null;

      if (ev.code === 4003 || ev.code === 4004) {
        wsSyncMode = "idle";
        stopPollingFallback();
        if (activeWorkspaceId === workspaceId) {
          detailError =
            ev.code === 4003
              ? "この共有ワークスペースから削除されました。"
              : "このワークスペースは削除されました。";
          activeWorkspace = null;
          activeWorkspaceId = null;
          messages = [];
          members = [];
          pendingApprovals = [];
          void loadWorkspacesList(true);
        }
        return;
      }

      wsSyncMode = "fallback";
      wsHadFallback = true;
      startPollingFallback();
      scheduleWsReconnect(workspaceId);
    };
  }

  $effect(() => {
    const ws = activeWorkspace;
    const id = activeWorkspaceId;
    if (id && ws && ws.id === id && ws.scope === "shared") {
      if (wsTargetId !== id && wsSyncMode === "idle") {
        connectWorkspaceSocket(id);
      }
    } else {
      disconnectWorkspaceSocket();
      stopPollingFallback();
    }
  });

  $effect(() => {
    if (!hasSavedByokForSelected && useByok) {
      useByok = false;
    }
  });

  $effect(() => {
    if (initialWorkspaceId) {
      const target = initialWorkspaceId;
      onConsumeInitialWorkspace?.();
      void selectWorkspace(target);
    }
  });

  // -------------------------------------------------------------------------
  // Send Message & Gatekeeper Handling
  // -------------------------------------------------------------------------
  async function handleSendMessage(event: SubmitEvent) {
    event.preventDefault();
    const id = activeWorkspaceId;
    const content = composerText.trim();
    if (!id || !content || sending) return;

    sending = true;
    sendError = null;
    gatekeeperBlockDetails = null;
    lastFallbackNotice = null;
    try {
      const res = await sendWorkspaceMessage(id, {
        content,
        mode: chatMode,
        providerId: chatMode === "chat" ? selectedProviderId : undefined,
        useByok: chatMode === "chat" ? useByok : false,
        useKnowledgeSearch: chatMode === "chat" ? useKnowledgeSearch : false,
        proposeTool:
          chatMode === "chat" && proposeTool ? proposeTool : undefined,
      });

      const appended: WorkspaceMessageItem[] = [res.userMessage];
      if (res.assistantMessage) {
        appended.push(res.assistantMessage);
      }
      const existingIds = new Set(messages.map((m) => m.id));
      messages = [
        ...messages,
        ...appended.filter((m) => !existingIds.has(m.id)),
      ];

      if (res.proposedApprovals.length > 0) {
        const existingAppIds = new Set(pendingApprovals.map((a) => a.id));
        pendingApprovals = [
          ...res.proposedApprovals.filter((a) => !existingAppIds.has(a.id)),
          ...pendingApprovals,
        ];
        syncWorkspaceSummaryCount(id, pendingApprovals.length);
      }

      lastKnowledgeHits = res.knowledgeHits;
      if (res.providerUsed?.fallbackFrom) {
        lastFallbackNotice = `プロバイダ ${res.providerUsed.fallbackFrom} から ${res.providerUsed.label} (${res.providerUsed.dataPolicy}) へ安全にフォールバックしました。`;
      }
      if (res.quota) {
        quota = res.quota;
        onQuotaUpdated?.(res.quota);
      }
      composerText = "";
      proposeTool = "";
    } catch (err) {
      if (err instanceof ApiError && err.status === 422 && err.payload) {
        const dlp = err.payload["dlp"] as
          | {
              blocked?: boolean;
              userMessage?: string | null;
              findings?: Array<{ genericWarning: string }>;
            }
          | undefined;
        const policy = err.payload["policy"] as
          | { allowed?: boolean; message?: string }
          | undefined;

        if (dlp?.blocked) {
          gatekeeperBlockDetails = {
            title: "Gatekeeper Layer 2 (DLP) ブロック",
            message:
              dlp.userMessage ??
              "個人情報が含まれている可能性があるため送信をブロックしました。",
            warnings: (dlp.findings ?? []).map((f) => f.genericWarning),
          };
        } else if (policy && policy.allowed === false) {
          gatekeeperBlockDetails = {
            title: "Gatekeeper Layer 3 (データポリシー) ブロック",
            message:
              policy.message ??
              "部内限定コンテキストは no_training プロバイダのみ送信可能です。",
            warnings: [],
          };
        } else {
          sendError = formatApiError(err, "Gatekeeper によりブロックされました。");
        }
      } else {
        sendError = formatApiError(err, "メッセージの送信に失敗しました。");
      }
    } finally {
      sending = false;
    }
  }

  // -------------------------------------------------------------------------
  // Gatekeeper Approval Actions
  // -------------------------------------------------------------------------
  async function handleApprove(item: GatekeeperApprovalItem) {
    if (reviewingId) return;
    reviewingId = item.id;
    approvalBanner = null;
    try {
      const note = reviewNotes[item.id]?.trim() || undefined;
      const res = await approveGatekeeperAction(item.id, { reviewNote: note });
      pendingApprovals = pendingApprovals.filter((a) => a.id !== item.id);
      if (activeWorkspaceId) {
        syncWorkspaceSummaryCount(activeWorkspaceId, pendingApprovals.length);
      }
      approvalBanner = {
        kind: "ok",
        message:
          res.resultKind === "output"
            ? "承認して成果物（Outputs）へ保存しました（保存前DLP再検査通過）。"
            : "承認して部内ナレッジ（Knowledge）へ保存しました（保存前DLP再検査通過）。",
        entityKind: res.resultKind,
        entityId: res.resultEntityId,
      };
    } catch (err) {
      approvalBanner = {
        kind: "danger",
        message: formatApiError(err, "承認実行に失敗しました。"),
      };
    } finally {
      reviewingId = null;
    }
  }

  async function handleReject(item: GatekeeperApprovalItem) {
    if (reviewingId) return;
    reviewingId = item.id;
    approvalBanner = null;
    try {
      const note = reviewNotes[item.id]?.trim() || undefined;
      await rejectGatekeeperAction(item.id, { reviewNote: note });
      pendingApprovals = pendingApprovals.filter((a) => a.id !== item.id);
      if (activeWorkspaceId) {
        syncWorkspaceSummaryCount(activeWorkspaceId, pendingApprovals.length);
      }
      approvalBanner = {
        kind: "ok",
        message: "提案を却下しました（D1 への書き込みは行われていません）。",
      };
    } catch (err) {
      approvalBanner = {
        kind: "danger",
        message: formatApiError(err, "却下処理に失敗しました。"),
      };
    } finally {
      reviewingId = null;
    }
  }

  // -------------------------------------------------------------------------
  // Workspace Create / Delete / Members
  // -------------------------------------------------------------------------
  function openCreateWorkspaceDialog() {
    newWsTitle = "";
    newWsScope = "personal";
    newWsSensitivity =
      currentUser.role === "alumni" ? "public" : "internal_club";
    createWsError = null;
    if (createWsDialog && !createWsDialog.open) {
      createWsDialog.showModal();
    }
  }

  async function handleCreateWorkspace(event: SubmitEvent) {
    event.preventDefault();
    if (creatingWs) return;
    const title = newWsTitle.trim();
    if (!title) {
      createWsError = "ワークスペース名を入力してください。";
      return;
    }
    creatingWs = true;
    createWsError = null;
    try {
      const res = await createWorkspace({
        title,
        scope: newWsScope,
        contextSensitivity: newWsSensitivity,
      });
      createWsDialog?.close();
      await loadWorkspacesList(false);
      await selectWorkspace(res.workspace.id);
    } catch (err) {
      createWsError = formatApiError(err, "ワークスペース作成に失敗しました。");
    } finally {
      creatingWs = false;
    }
  }

  async function handleDeleteWorkspace() {
    if (!activeWorkspace) return;
    if (
      !window.confirm(
        `ワークスペース「${activeWorkspace.title}」を削除しますか？会話履歴も削除されます。`,
      )
    ) {
      return;
    }
    try {
      await deleteWorkspace(activeWorkspace.id);
      activeWorkspaceId = null;
      activeWorkspace = null;
      messages = [];
      members = [];
      pendingApprovals = [];
      await loadWorkspacesList(true);
    } catch (err) {
      detailError = formatApiError(err, "ワークスペースの削除に失敗しました。");
    }
  }

  async function openMembersDialog() {
    memberActionError = null;
    addMemberUserId = "";
    addMemberRole = "editor";
    if (membersDialog && !membersDialog.open) {
      membersDialog.showModal();
    }
    try {
      const res = await listDirectoryMembers({ status: "active" });
      clubMembers = res.members;
    } catch {
      clubMembers = [];
    }
  }

  async function handleAddMember(event: SubmitEvent) {
    event.preventDefault();
    if (!activeWorkspaceId || !addMemberUserId || memberActionLoading) return;
    memberActionLoading = true;
    memberActionError = null;
    try {
      const res = await addWorkspaceMember(activeWorkspaceId, {
        userId: addMemberUserId,
        memberRole: addMemberRole,
      });
      members = res.members;
      addMemberUserId = "";
      await loadWorkspacesList(false);
    } catch (err) {
      memberActionError = formatApiError(err, "メンバー招待に失敗しました。");
    } finally {
      memberActionLoading = false;
    }
  }

  async function handleRemoveMember(userId: string) {
    if (!activeWorkspaceId || memberActionLoading) return;
    memberActionLoading = true;
    memberActionError = null;
    try {
      await removeWorkspaceMember(activeWorkspaceId, userId);
      members = members.filter((m) => m.userId !== userId);
      await loadWorkspacesList(false);
    } catch (err) {
      memberActionError = formatApiError(err, "メンバー削除に失敗しました。");
    } finally {
      memberActionLoading = false;
    }
  }

  // -------------------------------------------------------------------------
  // Personal BYOK Dialog
  // -------------------------------------------------------------------------
  function openByokDialog() {
    byokError = null;
    byokNotice = null;
    byokApiKeyInput = "";
    byokLabelInput = "";
    if (byokDialog && !byokDialog.open) {
      byokDialog.showModal();
    }
  }

  async function handleSaveByok(event: SubmitEvent) {
    event.preventDefault();
    if (byokSaving) return;
    const rawKey = byokApiKeyInput.trim();
    if (!byokProviderId || rawKey.length < 8) {
      byokError = "プロバイダを選択し、有効なAPIキー（8文字以上）を入力してください。";
      return;
    }
    byokSaving = true;
    byokError = null;
    byokNotice = null;
    try {
      await upsertByokKey(byokProviderId, {
        apiKey: rawKey,
        label: byokLabelInput.trim() || null,
      });
      byokApiKeyInput = "";
      byokLabelInput = "";
      const listRes = await listByokKeys();
      byokKeys = listRes.keys;
      byokNotice =
        "個人BYOKキーを AES-256-GCM で暗号化して保存しました（生キーは再表示されません）。";
    } catch (err) {
      byokError = formatApiError(err, "BYOKキーの保存に失敗しました。");
    } finally {
      byokSaving = false;
    }
  }

  async function handleDeleteByok(providerId: string) {
    if (deletingByokProvider) return;
    deletingByokProvider = providerId;
    byokError = null;
    byokNotice = null;
    try {
      await deleteByokKey(providerId);
      byokKeys = byokKeys.filter((k) => k.providerId !== providerId);
      if (selectedProviderId === providerId) {
        useByok = false;
      }
      byokNotice = `${providerId} の個人BYOKキーを削除しました。`;
    } catch (err) {
      byokError = formatApiError(err, "BYOKキーの削除に失敗しました。");
    } finally {
      deletingByokProvider = null;
    }
  }

  function handleVisibilityChange() {
    tabVisible = document.visibilityState === "visible";
    if (tabVisible && activeWorkspace?.scope === "shared") {
      if (
        wsSyncMode === "fallback" ||
        !wsSocket ||
        (wsSocket.readyState !== 0 && wsSocket.readyState !== 1)
      ) {
        void pollActiveWorkspace(false);
        connectWorkspaceSocket(activeWorkspace.id);
      }
    }
  }

  onMount(() => {
    tabVisible = document.visibilityState === "visible";
    document.addEventListener("visibilitychange", handleVisibilityChange);
    void loadProvidersAndQuota();
    void loadWorkspacesList(!initialWorkspaceId);
  });

  onDestroy(() => {
    disconnectWorkspaceSocket();
    stopPollingFallback();
    document.removeEventListener("visibilitychange", handleVisibilityChange);
  });
</script>

<section class="ws-shell">
  <!-- Left: Workspace List -->
  <aside class={["ws-sidebar", mobileListOpen && "open"]}>
    <div class="ws-side-head">
      <div>
        <h2>Workspaces</h2>
        <p class="ws-side-sub">永続タスク別 AI ワークスペース</p>
      </div>
      <button
        type="button"
        class="btn btn-primary btn-sm"
        onclick={openCreateWorkspaceDialog}
      >
        + 新規
      </button>
    </div>

    <div class="scope-tabs" role="tablist" aria-label="ワークスペース種別">
      <button
        type="button"
        role="tab"
        aria-selected={scopeFilter === ""}
        class={["scope-tab", scopeFilter === "" && "active"]}
        onclick={() => {
          scopeFilter = "";
          void loadWorkspacesList(false);
        }}
      >
        すべて
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={scopeFilter === "personal"}
        class={["scope-tab", scopeFilter === "personal" && "active"]}
        onclick={() => {
          scopeFilter = "personal";
          void loadWorkspacesList(false);
        }}
      >
        個人
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={scopeFilter === "shared"}
        class={["scope-tab", scopeFilter === "shared" && "active"]}
        onclick={() => {
          scopeFilter = "shared";
          void loadWorkspacesList(false);
        }}
      >
        班共有
      </button>
    </div>

    {#if listError}
      <div class="alert alert-danger" role="alert">{listError}</div>
    {/if}

    <div class="ws-list">
      {#if listLoading && workspaces.length === 0}
        <div class="ws-empty">読み込み中...</div>
      {:else if workspaces.length === 0}
        <div class="ws-empty">
          ワークスペースがまだありません。<br />「+ 新規」から作成してください。
        </div>
      {:else}
        {#each workspaces as ws (ws.id)}
          <button
            type="button"
            class={["ws-item", activeWorkspaceId === ws.id && "selected"]}
            onclick={() => selectWorkspace(ws.id)}
          >
            <div class="ws-item-top">
              <strong>{ws.title}</strong>
              {#if ws.pendingApprovalCount > 0}
                <span class="badge badge-warn">
                  承認待ち {ws.pendingApprovalCount}
                </span>
              {/if}
            </div>
            <div class="ws-item-badges">
              <span
                class={[
                  "badge",
                  ws.scope === "shared" ? "badge-info" : "",
                ]}
              >
                {WORKSPACE_SCOPE_LABELS[ws.scope]}
              </span>
              <span class="badge">
                {CONTEXT_SENSITIVITY_LABELS[ws.contextSensitivity]}
              </span>
              {#if ws.scope === "shared"}
                <span class="ws-meta-text">{ws.memberCount}名</span>
              {/if}
            </div>
          </button>
        {/each}
      {/if}
    </div>
  </aside>

  <!-- Right: Active Workspace Workbench -->
  <div class="ws-main">
    <div class="ws-mobile-bar">
      <button
        type="button"
        class="btn btn-sm"
        onclick={() => (mobileListOpen = !mobileListOpen)}
      >
        {mobileListOpen ? "一覧を閉じる" : "ワークスペース一覧"}
      </button>
      <button
        type="button"
        class="btn btn-primary btn-sm"
        onclick={openCreateWorkspaceDialog}
      >
        + 新規作成
      </button>
    </div>

    {#if detailLoading && !activeWorkspace}
      <div class="ws-placeholder">ワークスペースを読み込んでいます...</div>
    {:else if detailError && !activeWorkspace}
      <div class="alert alert-danger" role="alert">{detailError}</div>
    {:else if !activeWorkspace}
      <div class="ws-placeholder">
        <h3>ワークスペースを選択または作成</h3>
        <p>
          個人用・班共有の永続ワークスペースで、4層 Gatekeeper 保護のもと AI と協働できます。
        </p>
        <button
          type="button"
          class="btn btn-primary"
          onclick={openCreateWorkspaceDialog}
        >
          + 新しいワークスペースを作成
        </button>
      </div>
    {:else}
      <header class="ws-header">
        <div class="ws-header-info">
          <div class="ws-title-row">
            <h3>{activeWorkspace.title}</h3>
            <span
              class={[
                "badge",
                activeWorkspace.scope === "shared" ? "badge-info" : "",
              ]}
            >
              {WORKSPACE_SCOPE_LABELS[activeWorkspace.scope]}
            </span>
            <span
              class={[
                "badge",
                activeWorkspace.contextSensitivity === "internal_club"
                  ? "badge-accent"
                  : "badge-ok",
              ]}
            >
              {CONTEXT_SENSITIVITY_LABELS[activeWorkspace.contextSensitivity]}
            </span>
          </div>
          <div class="ws-header-sub">
            {#if activeWorkspace.scope === "shared"}
              <span>
                メンバー {members.length} 名 ·
                {#if !tabVisible}
                  非表示のため同期一時停止
                {:else if wsSyncMode === "websocket"}
                  <span class="sync-status sync-ws">リアルタイム同期中 (WebSocket)</span>
                {:else if wsSyncMode === "connecting"}
                  <span class="sync-status">WebSocket 接続中...</span>
                {:else}
                  <span class="sync-status sync-poll">ポーリング自動同期 (フォールバック)</span>
                {/if}
              </span>
            {:else}
              <span>個人専用ワークスペース</span>
            {/if}
            {#if quota}
              <span>
                · 本日残枠: 個人 {quota.userRemaining}/{quota.userLimit} / 部全体 {quota.clubRemaining}/{quota.clubLimit}
              </span>
            {/if}
          </div>
        </div>

        <div class="ws-header-actions">
          <button
            type="button"
            class="btn btn-sm"
            disabled={syncing}
            onclick={() => pollActiveWorkspace(true)}
          >
            {syncing ? "同期中..." : "手動更新"}
          </button>
          {#if activeWorkspace.scope === "shared"}
            <button
              type="button"
              class="btn btn-sm"
              onclick={openMembersDialog}
            >
              メンバー ({members.length})
            </button>
          {/if}
          {#if allowPersonalByok}
            <button type="button" class="btn btn-sm" onclick={openByokDialog}>
              BYOK キー ({byokKeys.length})
            </button>
          {/if}
          {#if canDeleteActiveWorkspace}
            <button
              type="button"
              class="btn btn-danger btn-sm"
              onclick={handleDeleteWorkspace}
            >
              削除
            </button>
          {/if}
        </div>
      </header>

      <!-- Gatekeeper Approval Result Banner -->
      {#if approvalBanner}
        <div
          class={[
            "alert",
            approvalBanner.kind === "ok" ? "alert-ok" : "alert-danger",
            "banner-flex",
          ]}
          role="status"
        >
          <span>{approvalBanner.message}</span>
          {#if approvalBanner.entityKind && approvalBanner.entityId && onNavigateToEntity}
            <button
              type="button"
              class="btn btn-sm"
              onclick={() => {
                if (approvalBanner?.entityKind && approvalBanner?.entityId) {
                  onNavigateToEntity?.(
                    approvalBanner.entityKind,
                    approvalBanner.entityId,
                  );
                }
              }}
            >
              {approvalBanner.entityKind === "output"
                ? "保存された成果物を開く →"
                : "保存されたナレッジを開く →"}
            </button>
          {/if}
        </div>
      {/if}

      <!-- Pending Gatekeeper Write-Tool Approvals -->
      {#if pendingApprovals.length > 0}
        <section class="approvals-panel" aria-label="Gatekeeper 書き込み承認待ち">
          <div class="approvals-head">
            <strong>
              Gatekeeper 書き込み承認待ち ({pendingApprovals.length} 件)
            </strong>
            <span class="field-hint">
              AI による D1 書き込みは必ず本人の承認と再 DLP 検査を経て実行されます。
            </span>
          </div>

          <div class="approval-list">
            {#each pendingApprovals as item (item.id)}
              <article class="approval-card">
                <div class="approval-top">
                  <div class="approval-badges">
                    <span class="badge badge-warn">
                      {item.toolName === "propose_output"
                        ? "成果物保存提案 (propose_output)"
                        : "ナレッジ下書き提案 (propose_knowledge_draft)"}
                    </span>
                    <span class="field-hint">
                      起票: {item.requestedByHandle ??
                        item.requestedBy.slice(0, 8)} · 期限: {formatDateTime(
                        item.expiresAt,
                      )}
                    </span>
                  </div>
                </div>

                {#if isOutputPayload(item)}
                  <div class="approval-preview">
                    <div class="preview-meta">
                      <strong>{item.payload.title}</strong>
                      <span class="badge">
                        {OUTPUT_TYPE_LABELS[item.payload.outputType]}
                      </span>
                      <span class="badge badge-info">
                        {OUTPUT_VISIBILITY_LABELS[item.payload.visibility]}
                      </span>
                    </div>
                    <div class="preview-md">
                      <SafeMarkdown content={item.payload.contentMd} compact />
                    </div>
                  </div>
                {:else if isKnowledgePayload(item)}
                  <div class="approval-preview">
                    <div class="preview-meta">
                      <strong>{item.payload.title}</strong>
                      <span class="mono field-hint">/{item.payload.slug}</span>
                      <span class="badge badge-accent">
                        {CONTEXT_SENSITIVITY_LABELS[item.payload.sensitivity]}
                      </span>
                    </div>
                    {#if item.payload.tags.length > 0}
                      <div class="tag-inline-row">
                        {#each item.payload.tags as tag (tag)}
                          <span class="badge">#{tag}</span>
                        {/each}
                      </div>
                    {/if}
                    <div class="preview-md">
                      <SafeMarkdown content={item.payload.bodyMd} compact />
                    </div>
                  </div>
                {/if}

                {#if item.canReview}
                  <div class="approval-actions">
                    <input
                      class="input review-note-input"
                      type="text"
                      placeholder="承認・却下メモ（任意・監査ログに記録）"
                      value={reviewNotes[item.id] ?? ""}
                      oninput={(e) => {
                        reviewNotes = {
                          ...reviewNotes,
                          [item.id]: (e.currentTarget as HTMLInputElement).value,
                        };
                      }}
                    />
                    <button
                      type="button"
                      class="btn btn-primary btn-sm"
                      disabled={reviewingId === item.id}
                      onclick={() => handleApprove(item)}
                    >
                      {reviewingId === item.id
                        ? "処理中..."
                        : "承認して保存"}
                    </button>
                    <button
                      type="button"
                      class="btn btn-danger btn-sm"
                      disabled={reviewingId === item.id}
                      onclick={() => handleReject(item)}
                    >
                      却下
                    </button>
                  </div>
                {:else}
                  <div class="field-hint">
                    この提案は起票者本人または顧問（advisor）のみ承認・却下できます。
                  </div>
                {/if}
              </article>
            {/each}
          </div>
        </section>
      {/if}

      <!-- Messages Thread -->
      <div class="thread" aria-live="polite">
        {#if messages.length === 0}
          <div class="thread-empty">
            まだメッセージがありません。下の入力欄から AI への相談やメモの記録を開始してください。
          </div>
        {:else}
          {#each messages as msg (msg.id)}
            <article class={["msg-bubble", `msg-${msg.role}`]}>
              <header class="msg-meta">
                <div class="msg-author-row">
                  <strong>
                    {msg.role === "assistant"
                      ? "BukatsuOS AI"
                      : (msg.senderHandle ??
                        (msg.role === "user" ? "部員" : msg.role))}
                  </strong>
                  {#if msg.providerId}
                    <span class="badge">{msg.providerId}</span>
                  {/if}
                  {#if msg.usedByok}
                    <span class="badge badge-info">個人BYOK</span>
                  {/if}
                </div>
                <span class="mono msg-time">{formatDateTime(msg.createdAt)}</span>
              </header>
              <div class="msg-content">
                <SafeMarkdown content={msg.content} />
              </div>
            </article>
          {/each}
        {/if}

        {#if lastKnowledgeHits.length > 0}
          <div class="citations-bar">
            <span class="field-hint">参照した部内ナレッジ (FTS5):</span>
            {#each lastKnowledgeHits as hit (hit.id)}
              <button
                type="button"
                class="badge badge-accent citation-btn"
                onclick={() => onNavigateToEntity?.("knowledge", hit.id)}
              >
                {hit.title}
              </button>
            {/each}
          </div>
        {/if}

        {#if lastFallbackNotice}
          <div class="alert alert-info" role="status">{lastFallbackNotice}</div>
        {/if}
      </div>

      <!-- Gatekeeper / Send Error Alerts -->
      {#if gatekeeperBlockDetails}
        <div class="alert alert-danger" role="alert">
          <strong>{gatekeeperBlockDetails.title}</strong>
          <p class="block-msg">{gatekeeperBlockDetails.message}</p>
          {#if gatekeeperBlockDetails.warnings.length > 0}
            <ul class="block-list">
              {#each gatekeeperBlockDetails.warnings as w, idx (idx)}
                <li>{w}</li>
              {/each}
            </ul>
          {/if}
        </div>
      {:else if sendError}
        <div class="alert alert-danger" role="alert">{sendError}</div>
      {/if}

      <!-- Composer -->
      <form class="composer" onsubmit={handleSendMessage}>
        <div class="composer-controls">
          <label class="ctrl-item">
            <span>モード</span>
            <select class="select ctrl-select" bind:value={chatMode}>
              <option value="chat">AI チャット</option>
              <option value="no_agent">No agent (メモ保存のみ)</option>
            </select>
          </label>

          {#if chatMode === "chat"}
            <label class="ctrl-item">
              <span>プロバイダ</span>
              <select class="select ctrl-select" bind:value={selectedProviderId}>
                {#each providers as p (p.id)}
                  <option value={p.id}>
                    {p.label} ({p.dataPolicy})
                  </option>
                {/each}
              </select>
            </label>

            {#if selectedProvider}
              <span
                class={[
                  "badge",
                  selectedProvider.dataPolicy === "no_training"
                    ? "badge-ok"
                    : "badge-warn",
                ]}
              >
                {selectedProvider.dataPolicy === "no_training"
                  ? "no_training (部内安全)"
                  : "may_train (公開用途のみ)"}
              </span>
            {/if}

            <label class="ctrl-item">
              <span>書き込み提案</span>
              <select class="select ctrl-select" bind:value={proposeTool}>
                <option value="">通常応答</option>
                <option value="propose_output">成果物を提案 (要承認)</option>
                {#if currentUser.role !== "alumni"}
                  <option value="propose_knowledge_draft">
                    ナレッジ下書きを提案 (要承認)
                  </option>
                {/if}
              </select>
            </label>
          {/if}
        </div>

        {#if chatMode === "chat"}
          <div class="composer-toggles">
            <label class="toggle-chip">
              <input type="checkbox" bind:checked={useKnowledgeSearch} />
              <span>部内ナレッジ FTS5 検索を含める</span>
            </label>

            {#if allowPersonalByok}
              <label
                class={["toggle-chip", !hasSavedByokForSelected && "disabled"]}
              >
                <input
                  type="checkbox"
                  bind:checked={useByok}
                  disabled={!hasSavedByokForSelected}
                />
                <span>
                  自分の BYOK キーを使用
                  {#if !hasSavedByokForSelected}
                    (未登録)
                  {/if}
                </span>
              </label>
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                onclick={openByokDialog}
              >
                BYOK キー管理
              </button>
            {/if}
          </div>
        {/if}

        <div class="composer-input-row">
          <label class="sr-only" for="ws-message-input">メッセージを入力</label>
          <textarea
            id="ws-message-input"
            class="textarea"
            rows="3"
            bind:value={composerText}
            placeholder={chatMode === "no_agent"
              ? "AI を呼ばずにワークスペースへメモを保存します..."
              : "質問やタスクを入力（個人情報は送信前 DLP で自動ブロックされます）..."}
          ></textarea>
          <button
            type="submit"
            class="btn btn-primary send-btn"
            disabled={sending || !composerText.trim()}
          >
            {sending
              ? "送信中..."
              : chatMode === "no_agent"
                ? "メモを保存"
                : "送信"}
          </button>
        </div>
      </form>
    {/if}
  </div>
</section>

<!-- New Workspace Modal -->
<dialog
  bind:this={createWsDialog}
  class="modal-dialog"
  aria-labelledby="create-ws-title"
  onclick={(e) => {
    if (e.target === createWsDialog) createWsDialog?.close();
  }}
>
  <div class="modal-inner">
    <header class="modal-header">
      <h3 id="create-ws-title">新しいワークスペースを作成</h3>
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        onclick={() => createWsDialog?.close()}
      >
        ✕ 閉じる
      </button>
    </header>
    <form class="modal-form" onsubmit={handleCreateWorkspace}>
      {#if createWsError}
        <div class="alert alert-danger" role="alert">{createWsError}</div>
      {/if}
      <div class="field">
        <label for="new-ws-title">ワークスペース名</label>
        <input
          id="new-ws-title"
          class="input"
          type="text"
          required
          bind:value={newWsTitle}
          placeholder="例: 文化祭展示ポスター企画 / Web班レビュー"
        />
      </div>
      <div class="form-row-2">
        <div class="field">
          <label for="new-ws-scope">種別</label>
          <select id="new-ws-scope" class="select" bind:value={newWsScope}>
            <option value="personal">個人用 (personal)</option>
            <option value="shared">班・チーム共有 (shared)</option>
          </select>
        </div>
        <div class="field">
          <label for="new-ws-sens">コンテキスト機密区分</label>
          <select
            id="new-ws-sens"
            class="select"
            bind:value={newWsSensitivity}
          >
            {#if currentUser.role !== "alumni"}
              <option value="internal_club">
                部内限定 (no_training 必須)
              </option>
            {/if}
            <option value="public">公開情報のみ (public)</option>
          </select>
        </div>
      </div>
      <footer class="modal-footer">
        <button
          type="button"
          class="btn"
          onclick={() => createWsDialog?.close()}
        >
          キャンセル
        </button>
        <button type="submit" class="btn btn-primary" disabled={creatingWs}>
          {creatingWs ? "作成中..." : "作成する"}
        </button>
      </footer>
    </form>
  </div>
</dialog>

<!-- Shared Workspace Members Modal -->
<dialog
  bind:this={membersDialog}
  class="modal-dialog"
  aria-labelledby="members-modal-title"
  onclick={(e) => {
    if (e.target === membersDialog) membersDialog?.close();
  }}
>
  <div class="modal-inner">
    <header class="modal-header">
      <h3 id="members-modal-title">共有ワークスペースのメンバー管理</h3>
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        onclick={() => membersDialog?.close()}
      >
        ✕ 閉じる
      </button>
    </header>
    <div class="modal-form">
      {#if memberActionError}
        <div class="alert alert-danger" role="alert">{memberActionError}</div>
      {/if}

      {#if canManageActiveMembers}
        <form class="add-member-form" onsubmit={handleAddMember}>
          <select class="select" bind:value={addMemberUserId}>
            <option value="">招待する部員を選択...</option>
            {#each availableClubMembersToInvite as cm (cm.id)}
              <option value={cm.id}>
                {cm.handle} ({ROLE_LABELS[cm.role]})
              </option>
            {/each}
          </select>
          <select class="select role-sel" bind:value={addMemberRole}>
            <option value="editor">編集可 (editor)</option>
            <option value="viewer">閲覧のみ (viewer)</option>
          </select>
          <button
            type="submit"
            class="btn btn-primary btn-sm"
            disabled={memberActionLoading || !addMemberUserId}
          >
            追加
          </button>
        </form>
      {/if}

      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>部員</th>
              <th>部内ロール</th>
              <th>WS権限</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {#each members as m (m.userId)}
              <tr>
                <td><strong>{m.handle}</strong></td>
                <td><span class="badge">{ROLE_LABELS[m.role]}</span></td>
                <td><span class="badge badge-info">{m.memberRole}</span></td>
                <td>
                  {#if canManageActiveMembers && m.memberRole !== "owner"}
                    <button
                      type="button"
                      class="btn btn-danger btn-sm"
                      disabled={memberActionLoading}
                      onclick={() => handleRemoveMember(m.userId)}
                    >
                      削除
                    </button>
                  {:else}
                    <span class="field-hint">—</span>
                  {/if}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    </div>
  </div>
</dialog>

<!-- Personal BYOK Keys Modal -->
<dialog
  bind:this={byokDialog}
  class="modal-dialog"
  aria-labelledby="byok-modal-title"
  onclick={(e) => {
    if (e.target === byokDialog) byokDialog?.close();
  }}
>
  <div class="modal-inner">
    <header class="modal-header">
      <h3 id="byok-modal-title">個人 BYOK API キー管理</h3>
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        onclick={() => byokDialog?.close()}
      >
        ✕ 閉じる
      </button>
    </header>
    <div class="modal-form">
      <div class="alert alert-info">
        <strong>BYOK 厳格分離ポリシー:</strong>
        共有ワークスペースでもあなたの送信時のみ使用されます。他メンバーがあなたのキーを参照・利用することはできません。キーは AES-256-GCM で暗号化保存され、登録後は末尾4桁のみ表示されます。
      </div>

      {#if byokError}
        <div class="alert alert-danger" role="alert">{byokError}</div>
      {/if}
      {#if byokNotice}
        <div class="alert alert-ok" role="status">{byokNotice}</div>
      {/if}

      <form class="byok-form" onsubmit={handleSaveByok}>
        <div class="form-row-2">
          <div class="field">
            <label for="byok-provider">プロバイダ</label>
            <select
              id="byok-provider"
              class="select"
              bind:value={byokProviderId}
            >
              {#each byokCapableProviders as p (p.id)}
                <option value={p.id}>{p.label} ({p.id})</option>
              {/each}
            </select>
          </div>
          <div class="field">
            <label for="byok-label">ラベル（任意）</label>
            <input
              id="byok-label"
              class="input"
              type="text"
              bind:value={byokLabelInput}
              placeholder="例: 個人用無料枠キー"
            />
          </div>
        </div>
        <div class="field">
          <label for="byok-secret">API キー</label>
          <input
            id="byok-secret"
            class="input mono"
            type="password"
            autocomplete="off"
            bind:value={byokApiKeyInput}
            placeholder="sk-... / AIza... / gsk_..."
          />
        </div>
        <div class="byok-submit-row">
          <button
            type="submit"
            class="btn btn-primary btn-sm"
            disabled={byokSaving}
          >
            {byokSaving ? "暗号化保存中..." : "暗号化して登録・更新"}
          </button>
        </div>
      </form>

      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>プロバイダ</th>
              <th>ラベル</th>
              <th>末尾4桁</th>
              <th>更新日時</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {#if byokKeys.length === 0}
              <tr>
                <td colspan="5" class="empty-cell">
                  登録済みの個人BYOKキーはありません。
                </td>
              </tr>
            {:else}
              {#each byokKeys as k (k.id)}
                <tr>
                  <td class="mono">{k.providerId}</td>
                  <td>{k.label ?? "—"}</td>
                  <td class="mono">****{k.last4}</td>
                  <td class="mono">{formatDateTime(k.updatedAt)}</td>
                  <td>
                    <button
                      type="button"
                      class="btn btn-danger btn-sm"
                      disabled={deletingByokProvider === k.providerId}
                      onclick={() => handleDeleteByok(k.providerId)}
                    >
                      削除
                    </button>
                  </td>
                </tr>
              {/each}
            {/if}
          </tbody>
        </table>
      </div>
    </div>
  </div>
</dialog>

<style>
  .ws-shell {
    display: grid;
    grid-template-columns: 290px 1fr;
    min-height: calc(100vh - 54px);
  }

  .ws-sidebar {
    border-right: 1px solid var(--border);
    background: var(--bg-subtle);
    padding: 16px 12px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .ws-side-head {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 8px;
  }

  .ws-side-head h2 {
    margin: 0;
    font-size: 1.05rem;
  }

  .ws-side-sub {
    margin: 2px 0 0;
    font-size: 0.75rem;
    color: var(--text-muted);
  }

  .scope-tabs {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 4px;
    padding: 3px;
    border-radius: var(--radius-sm);
    background: var(--bg);
    border: 1px solid var(--border);
  }

  .scope-tab {
    border: 0;
    background: transparent;
    color: var(--text-muted);
    font-size: 0.78rem;
    font-weight: 600;
    padding: 5px 4px;
    border-radius: 6px;
    cursor: pointer;
  }

  .scope-tab.active {
    background: var(--accent-soft);
    color: var(--accent);
  }

  .ws-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    overflow-y: auto;
    flex: 1;
  }

  .ws-empty {
    text-align: center;
    font-size: 0.82rem;
    color: var(--text-muted);
    padding: 24px 10px;
    border: 1px dashed var(--border);
    border-radius: var(--radius-sm);
  }

  .ws-item {
    text-align: left;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-elevated);
    padding: 10px 12px;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .ws-item:hover {
    background: var(--bg-hover);
    border-color: var(--border-strong);
  }

  .ws-item.selected {
    border-color: var(--accent);
    background: var(--accent-soft);
  }

  .ws-item-top {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 6px;
  }

  .ws-item-top strong {
    font-size: 0.88rem;
    line-height: 1.3;
    word-break: break-word;
  }

  .ws-item-badges {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
  }

  .ws-meta-text {
    font-size: 0.72rem;
    color: var(--text-muted);
  }

  .ws-main {
    display: flex;
    flex-direction: column;
    min-width: 0;
    padding: 16px 20px 24px;
    gap: 14px;
    max-width: 980px;
    width: 100%;
    margin: 0 auto;
  }

  .ws-mobile-bar {
    display: none;
    justify-content: space-between;
    gap: 8px;
  }

  .ws-placeholder {
    margin: auto;
    max-width: 440px;
    text-align: center;
    padding: 36px 20px;
    border: 1px dashed var(--border);
    border-radius: var(--radius);
    color: var(--text-muted);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
  }

  .ws-placeholder h3 {
    margin: 0;
    color: var(--text);
  }

  .ws-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
    flex-wrap: wrap;
    border-bottom: 1px solid var(--border);
    padding-bottom: 12px;
  }

  .ws-title-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .ws-title-row h3 {
    margin: 0;
    font-size: 1.15rem;
  }

  .ws-header-sub {
    margin-top: 4px;
    font-size: 0.78rem;
    color: var(--text-muted);
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .sync-status {
    font-weight: 600;
  }

  .sync-ws {
    color: var(--ok, #16a34a);
  }

  .sync-poll {
    color: var(--warn, #d97706);
  }

  .ws-header-actions {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
  }

  .banner-flex {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }

  /* Gatekeeper Approvals */
  .approvals-panel {
    border: 1px solid color-mix(in srgb, var(--warn) 55%, var(--border));
    background: var(--warn-soft);
    border-radius: var(--radius);
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .approvals-head {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 8px;
    flex-wrap: wrap;
  }

  .approval-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .approval-card {
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-elevated);
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .approval-badges {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .approval-preview {
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--bg);
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .preview-meta {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    font-size: 0.9rem;
  }

  .tag-inline-row {
    display: flex;
    gap: 5px;
    flex-wrap: wrap;
  }

  .preview-md {
    max-height: 200px;
    overflow-y: auto;
    border-top: 1px solid var(--border);
    padding-top: 8px;
  }

  .approval-actions {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    align-items: center;
  }

  .review-note-input {
    flex: 1 1 200px;
    font-size: 0.82rem;
    padding: 6px 10px;
  }

  /* Thread */
  .thread {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-height: 220px;
  }

  .thread-empty {
    text-align: center;
    padding: 36px 20px;
    color: var(--text-muted);
    font-size: 0.88rem;
    border: 1px dashed var(--border);
    border-radius: var(--radius);
  }

  .msg-bubble {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elevated);
    padding: 12px 15px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .msg-bubble.msg-user {
    border-color: color-mix(in srgb, var(--accent) 40%, var(--border));
    background: var(--bg-subtle);
  }

  .msg-meta {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    font-size: 0.8rem;
  }

  .msg-author-row {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .msg-time {
    font-size: 0.72rem;
    color: var(--text-muted);
  }

  .citations-bar {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    padding: 8px 10px;
    border-radius: var(--radius-sm);
    background: var(--bg-subtle);
    border: 1px solid var(--border);
  }

  .citation-btn {
    border: 0;
    cursor: pointer;
  }

  .block-msg {
    margin: 6px 0 0;
  }

  .block-list {
    margin: 6px 0 0;
    padding-left: 18px;
  }

  /* Composer */
  .composer {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elevated);
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .composer-controls {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    align-items: center;
  }

  .ctrl-item {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 0.78rem;
    color: var(--text-muted);
  }

  .ctrl-select {
    width: auto;
    padding: 4px 8px;
    font-size: 0.8rem;
  }

  .composer-toggles {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    align-items: center;
    padding-top: 6px;
    border-top: 1px solid var(--border);
  }

  .toggle-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 0.8rem;
    cursor: pointer;
  }

  .toggle-chip.disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  .composer-input-row {
    display: flex;
    gap: 10px;
    align-items: flex-end;
  }

  .composer-input-row .textarea {
    flex: 1;
    resize: vertical;
  }

  .send-btn {
    min-width: 92px;
    height: 40px;
  }

  /* Modals */
  .modal-inner {
    display: flex;
    flex-direction: column;
    max-height: calc(100dvh - 32px);
  }

  .modal-header {
    padding: 14px 20px;
    border-bottom: 1px solid var(--border);
    background: var(--bg-subtle);
    display: flex;
    justify-content: space-between;
    align-items: center;
  }

  .modal-header h3 {
    margin: 0;
    font-size: 1.05rem;
  }

  .modal-form {
    padding: 18px 20px 20px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .form-row-2 {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }

  .modal-footer {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    border-top: 1px solid var(--border);
    padding-top: 12px;
  }

  .add-member-form {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }

  .add-member-form .select {
    flex: 1 1 180px;
  }

  .add-member-form .role-sel {
    flex: 0 1 150px;
  }

  .byok-form {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-subtle);
  }

  .byok-submit-row {
    display: flex;
    justify-content: flex-end;
  }

  .empty-cell {
    text-align: center;
    padding: 20px 12px;
    color: var(--text-muted);
  }

  @media (max-width: 900px) {
    .ws-shell {
      grid-template-columns: 1fr;
    }

    .ws-mobile-bar {
      display: flex;
    }

    .ws-sidebar {
      display: none;
      border-right: 0;
      border-bottom: 1px solid var(--border);
    }

    .ws-sidebar.open {
      display: flex;
    }

    .composer-input-row {
      flex-direction: column;
      align-items: stretch;
    }

    .form-row-2 {
      grid-template-columns: 1fr;
    }
  }
</style>
