<script lang="ts">
  import { onMount } from "svelte";
  import AuthView from "./components/AuthView.svelte";
  import DirectoryView from "./components/DirectoryView.svelte";
  import AuditView from "./components/AuditView.svelte";
  import WorkspacesView from "./components/WorkspacesView.svelte";
  import KnowledgeView from "./components/KnowledgeView.svelte";
  import OutputsView from "./components/OutputsView.svelte";
  import ExploreView from "./components/ExploreView.svelte";
  import {
    ApiError,
    CONTEXT_SENSITIVITY_LABELS,
    createWorkspace,
    fetchAiProviders,
    fetchAiQuota,
    fetchHealth,
    fetchMe,
    formatApiError,
    formatDateTime,
    listGatekeeperApprovals,
    listWorkspaces,
    logout,
    ROLE_LABELS,
    runGatekeeperPreflight,
    sendWorkspaceMessage,
    WORKSPACE_SCOPE_LABELS,
    type AiProviderMeta,
    type AiQuotaResponse,
    type AuthUser,
    type ContextSensitivity,
    type GatekeeperApprovalItem,
    type GatekeeperPreflightResponse,
    type HealthPayload,
    type UserPermissions,
    type WorkspaceScope,
    type WorkspaceSummary,
  } from "./lib/api";

  type NavKey =
    | "home"
    | "workspaces"
    | "progress"
    | "directory"
    | "knowledge"
    | "outputs"
    | "explore"
    | "audit";

  interface NavItem {
    key: NavKey;
    label: string;
    group?: string;
    desc: string;
    advisorOnly?: boolean;
  }

  const ALL_NAV_ITEMS: ReadonlyArray<NavItem> = [
    {
      key: "home",
      label: "Home",
      desc: "部活のタスク・AIワークスペースをここから開始",
    },
    {
      key: "workspaces",
      label: "Workspaces",
      desc: "個人・チーム共有の永続AIワークスペース（D1 + 軽量ポーリング）",
    },
    {
      key: "progress",
      label: "Progress",
      group: "Apps",
      desc: "GitHub App / Webhook 連携による文化祭・コンテスト進捗集約（読み取り専用）",
    },
    {
      key: "directory",
      label: "Directory",
      group: "Apps",
      desc: "4段階RBAC・カテゴリ別暗号化・閲覧監査ログ付き部員名簿（AI完全隔離）",
    },
    {
      key: "knowledge",
      label: "Knowledge",
      group: "Apps",
      desc: "D1 FTS5 による部内ナレッジベース検索とドキュメント管理",
    },
    {
      key: "outputs",
      label: "Outputs",
      desc: "Gatekeeper 承認を経て保存・共有される成果物・議事録・チェックリスト",
    },
    {
      key: "explore",
      label: "Explore",
      desc: "ハイブリッド拡張機能（AI / Auth / Storage / Search / Notification / MCP）",
    },
    {
      key: "audit",
      label: "Audit Logs",
      group: "Security",
      desc: "個人情報閲覧・権限付与・認証・DLPブロックの追記専用監査ログ",
      advisorOnly: true,
    },
  ];

  const THEME_STORAGE_KEY = "bukatsu-theme";

  let activeNav = $state<NavKey>("home");
  let theme = $state<"dark" | "light">("dark");
  let sidebarOpen = $state(false);

  let health = $state<HealthPayload | null>(null);
  let healthError = $state<string | null>(null);

  // Auth session state
  let authChecking = $state(true);
  let currentUser = $state<AuthUser | null>(null);
  let permissions = $state<UserPermissions | null>(null);
  let inviteToken = $state<string | null>(null);
  let loggingOut = $state(false);

  // Cross-view navigation targets
  let pendingWorkspaceTargetId = $state<string | null>(null);
  let pendingKnowledgeTargetId = $state<string | null>(null);
  let pendingOutputTargetId = $state<string | null>(null);

  // Home dashboard & AI prompt launcher state
  let providers = $state<AiProviderMeta[]>([]);
  let quota = $state<AiQuotaResponse | null>(null);
  let recentWorkspaces = $state<WorkspaceSummary[]>([]);
  let pendingApprovals = $state<GatekeeperApprovalItem[]>([]);
  let pendingApprovalCount = $state(0);

  let prompt = $state("");
  let homeProviderId = $state("workers-ai");
  let homeMode = $state<"chat" | "no_agent">("chat");
  let homeScope = $state<WorkspaceScope>("personal");
  let contextSensitivity = $state<ContextSensitivity>("internal_club");
  let homeUseKnowledge = $state(true);
  let launchLoading = $state(false);
  let preflightLoading = $state(false);
  let preflightResult = $state<GatekeeperPreflightResponse | null>(null);
  let preflightError = $state<string | null>(null);

  const visibleNavItems = $derived(
    ALL_NAV_ITEMS.filter(
      (item) => !item.advisorOnly || Boolean(permissions?.canViewAuditLogs),
    ),
  );

  const currentView = $derived(
    visibleNavItems.find((item) => item.key === activeNav) ??
      visibleNavItems[0]!,
  );

  const selectedHomeProvider = $derived(
    providers.find((p) => p.id === homeProviderId) ?? providers[0] ?? null,
  );

  function applyTheme(next: "dark" | "light", persist = true) {
    theme = next;
    document.documentElement.setAttribute("data-theme", next);
    if (persist) {
      try {
        localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        // Ignore storage quota / privacy mode errors
      }
    }
  }

  function toggleTheme() {
    applyTheme(theme === "dark" ? "light" : "dark", true);
  }

  function selectNav(key: NavKey) {
    activeNav = key;
    sidebarOpen = false;
    if (key === "home" && currentUser) {
      void loadHomeDashboard();
    }
  }

  function openWorkspaceById(id: string) {
    pendingWorkspaceTargetId = id;
    activeNav = "workspaces";
    sidebarOpen = false;
  }

  function handleNavigateToEntity(kind: "output" | "knowledge", id: string) {
    if (kind === "output") {
      pendingOutputTargetId = id;
      activeNav = "outputs";
    } else {
      pendingKnowledgeTargetId = id;
      activeNav = "knowledge";
    }
  }

  function clearInviteQuery() {
    inviteToken = null;
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    if (url.searchParams.has("invite")) {
      url.searchParams.delete("invite");
      window.history.replaceState({}, "", url.pathname + url.search + url.hash);
    }
  }

  async function loadHealth() {
    try {
      const data = await fetchHealth();
      health = data;
      healthError = null;
      let saved: string | null = null;
      try {
        saved = localStorage.getItem(THEME_STORAGE_KEY);
      } catch {
        saved = null;
      }
      if (
        !saved &&
        (data.club.defaultTheme === "light" ||
          data.club.defaultTheme === "dark")
      ) {
        applyTheme(data.club.defaultTheme, false);
      }
    } catch (err) {
      healthError =
        err instanceof Error ? err.message : "APIへ接続できませんでした";
    }
  }

  async function loadHomeDashboard() {
    try {
      const [provRes, quotaRes, wsRes, appRes] = await Promise.all([
        fetchAiProviders().catch(() => null),
        fetchAiQuota().catch(() => null),
        listWorkspaces().catch(() => ({ workspaces: [] })),
        listGatekeeperApprovals({ status: "pending" }).catch(() => ({
          approvals: [],
        })),
      ]);
      if (provRes) {
        providers = provRes.providers;
        if (!provRes.providers.some((p) => p.id === homeProviderId)) {
          homeProviderId = provRes.defaultProviderId;
        }
      }
      if (quotaRes) {
        quota = quotaRes;
      }
      recentWorkspaces = wsRes.workspaces.slice(0, 4);
      pendingApprovals = appRes.approvals;
      pendingApprovalCount = appRes.approvals.length;
    } catch {
      // Non-fatal dashboard fetch failure
    }
  }

  async function refreshSession() {
    authChecking = true;
    try {
      const me = await fetchMe();
      currentUser = me.user;
      permissions = me.permissions;
      if (me.user.role === "alumni") {
        contextSensitivity = "public";
      }
      if (activeNav === "audit" && !me.permissions.canViewAuditLogs) {
        activeNav = "home";
      }
      void loadHomeDashboard();
    } catch {
      currentUser = null;
      permissions = null;
    } finally {
      authChecking = false;
    }
  }

  async function handleAuthenticated(_user: AuthUser) {
    await refreshSession();
    activeNav = "home";
  }

  async function handleLogout() {
    if (loggingOut) return;
    loggingOut = true;
    try {
      await logout();
    } catch {
      // Even if session already expired, clear local auth state
    } finally {
      currentUser = null;
      permissions = null;
      preflightResult = null;
      preflightError = null;
      recentWorkspaces = [];
      pendingApprovals = [];
      pendingApprovalCount = 0;
      quota = null;
      sidebarOpen = false;
      activeNav = "home";
      loggingOut = false;
    }
  }

  async function launchWorkspaceFromHome(event: SubmitEvent) {
    event.preventDefault();
    const text = prompt.trim();
    if (!text || launchLoading || preflightLoading) return;

    launchLoading = true;
    preflightError = null;
    preflightResult = null;

    try {
      // Pre-check DLP & Policy before creating a workspace when in AI chat mode
      if (homeMode === "chat") {
        const pre = await runGatekeeperPreflight({
          prompt: text,
          providerId: homeProviderId,
          contextSensitivity,
          includesInternalKnowledge:
            homeUseKnowledge && contextSensitivity === "internal_club",
        });
        if (!pre.allowed) {
          preflightResult = pre;
          return;
        }
      }

      const firstLine = text.split(/\r?\n/)[0]?.trim() ?? text;
      const autoTitle =
        firstLine.length > 36 ? `${firstLine.slice(0, 36)}…` : firstLine;

      const created = await createWorkspace({
        title: autoTitle || "新しいワークスペース",
        scope: homeScope,
        contextSensitivity,
      });

      await sendWorkspaceMessage(created.workspace.id, {
        content: text,
        mode: homeMode,
        providerId: homeMode === "chat" ? homeProviderId : undefined,
        useKnowledgeSearch: homeMode === "chat" ? homeUseKnowledge : false,
      });

      prompt = "";
      void loadHomeDashboard();
      openWorkspaceById(created.workspace.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        currentUser = null;
        permissions = null;
        return;
      }
      preflightError = formatApiError(
        err,
        "ワークスペースの開始に失敗しました。",
      );
    } finally {
      launchLoading = false;
    }
  }

  async function runPreflightOnly() {
    const text = prompt.trim();
    if (!text || preflightLoading || launchLoading) return;

    preflightLoading = true;
    preflightError = null;
    try {
      preflightResult = await runGatekeeperPreflight({
        prompt: text,
        providerId: homeProviderId,
        contextSensitivity,
        includesInternalKnowledge:
          homeUseKnowledge && contextSensitivity === "internal_club",
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        currentUser = null;
        permissions = null;
        return;
      }
      preflightError = formatApiError(err, "Gatekeeper確認に失敗しました。");
      preflightResult = null;
    } finally {
      preflightLoading = false;
    }
  }

  function handleWindowKeydown(event: KeyboardEvent) {
    if (event.key === "Escape" && sidebarOpen) {
      sidebarOpen = false;
    }
  }

  onMount(() => {
    let savedTheme: string | null = null;
    try {
      savedTheme = localStorage.getItem(THEME_STORAGE_KEY);
    } catch {
      savedTheme = null;
    }
    if (savedTheme === "light" || savedTheme === "dark") {
      applyTheme(savedTheme, false);
    } else {
      const attrTheme = document.documentElement.getAttribute("data-theme");
      theme = attrTheme === "light" ? "light" : "dark";
    }

    const params = new URLSearchParams(window.location.search);
    const token = params.get("invite")?.trim() || null;
    if (token) {
      inviteToken = token;
    }

    void loadHealth();
    void refreshSession();
  });
</script>

<svelte:window onkeydown={handleWindowKeydown} />

{#if authChecking}
  <div class="boot-screen" role="status" aria-live="polite">
    <div class="boot-card">
      <div class="brand-mark">B</div>
      <p>セッションを確認しています...</p>
    </div>
  </div>
{:else if !currentUser || !permissions}
  <AuthView
    {health}
    initialInviteToken={inviteToken}
    {theme}
    onToggleTheme={toggleTheme}
    onAuthenticated={handleAuthenticated}
    onClearInvite={clearInviteQuery}
  />
{:else}
  <div class="shell">
    {#if sidebarOpen}
      <button
        type="button"
        class="sidebar-backdrop"
        aria-label="メニューを閉じる"
        onclick={() => (sidebarOpen = false)}
      ></button>
    {/if}

    <aside id="app-sidebar" class={["sidebar", sidebarOpen && "open"]}>
      <div class="brand">
        <div class="brand-mark" aria-hidden="true">B</div>
        <div class="brand-text">
          <div class="brand-title">BukatsuOS</div>
          <div class="brand-sub">
            {health?.club.shortName ?? "School Club OS"}
          </div>
        </div>
      </div>

      <nav class="nav" aria-label="Primary">
        {#each visibleNavItems as item, idx (item.key)}
          {#if item.group && item.group !== visibleNavItems[idx - 1]?.group}
            <div class="nav-group">{item.group}</div>
          {/if}
          <button
            type="button"
            class={["nav-item", activeNav === item.key && "active"]}
            aria-current={activeNav === item.key ? "page" : undefined}
            onclick={() => selectNav(item.key)}
          >
            <span>{item.label}</span>
            {#if item.key === "workspaces" && pendingApprovalCount > 0}
              <span class="badge badge-warn">{pendingApprovalCount}</span>
            {/if}
          </button>
        {/each}
      </nav>

      <div class="sidebar-footer">
        <div class={["status-pill", Boolean(health?.ok) && "online"]}>
          <span class="dot" aria-hidden="true"></span>
          <span>
            {#if health?.ok}
              API Online · v{health.version}
            {:else if healthError}
              Offline ({healthError})
            {:else}
              Connecting...
            {/if}
          </span>
        </div>

        <div class="user-card">
          <div class="user-avatar" aria-hidden="true">
            {currentUser.handle.slice(0, 1).toUpperCase()}
          </div>
          <div class="user-info">
            <div class="user-name-row">
              <span class="user-handle">{currentUser.handle}</span>
              <span class="badge badge-accent">
                {ROLE_LABELS[currentUser.role]}
              </span>
            </div>
            <div class="user-login mono">@{currentUser.loginId}</div>
          </div>
        </div>

        <div class="footer-actions">
          <button
            type="button"
            class="btn btn-sm footer-btn"
            onclick={toggleTheme}
          >
            {theme === "dark" ? "Light Theme" : "Dark Theme"}
          </button>
          <button
            type="button"
            class="btn btn-danger btn-sm"
            onclick={handleLogout}
            disabled={loggingOut}
          >
            {loggingOut ? "..." : "ログアウト"}
          </button>
        </div>
      </div>
    </aside>

    <main class="main">
      <header class="topbar">
        <div class="topbar-left">
          <button
            type="button"
            class="menu-btn"
            aria-label="ナビゲーションを開閉"
            aria-controls="app-sidebar"
            aria-expanded={sidebarOpen}
            onclick={() => (sidebarOpen = !sidebarOpen)}
          >
            ☰
          </button>
          <div class="topbar-title">{currentView.label}</div>
        </div>
        <div class="topbar-meta">
          {#if pendingApprovalCount > 0}
            <button
              type="button"
              class="badge badge-warn topbar-badge-btn"
              onclick={() => selectNav("workspaces")}
            >
              承認待ち {pendingApprovalCount} 件
            </button>
          {/if}
          <span class="badge badge-accent">
            {ROLE_LABELS[currentUser.role]}
          </span>
          <span class="topbar-meta-text">
            Cloudflare Workers Free · 4-Layer AI Gatekeeper
          </span>
        </div>
      </header>

      {#if inviteToken}
        <div class="invite-logged-in-banner">
          <span>
            すでに <strong>{currentUser.handle}</strong> としてログイン中です。別アカウントで招待登録する場合は一度ログアウトしてください。
          </span>
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            onclick={clearInviteQuery}
          >
            閉じる
          </button>
        </div>
      {/if}

      {#if activeNav === "home"}
        <section class="home-stage">
          <div class="hero">
            <p class="eyebrow">{health?.club.name ?? "BukatsuOS Workspace"}</p>
            <h1>何に取り組みますか？</h1>
            <p class="subtitle">
              部内ナレッジ検索（D1 FTS5）・永続ワークスペース・成果物管理を 4層 AI Gatekeeper で安全に支援します。
            </p>
          </div>

          <form class="prompt-card" onsubmit={launchWorkspaceFromHome}>
            <label class="sr-only" for="home-prompt">
              新規ワークスペース開始プロンプト
            </label>
            <textarea
              id="home-prompt"
              bind:value={prompt}
              rows="3"
              placeholder="例: 文化祭展示の環境構築手順を部内ナレッジから調べて、チェックリスト案を作って"
            ></textarea>

            <div class="prompt-options">
              <label class="opt-item">
                <span>プロバイダ:</span>
                <select bind:value={homeProviderId} disabled={homeMode === "no_agent"}>
                  {#each providers as p (p.id)}
                    <option value={p.id}>{p.label}</option>
                  {/each}
                  {#if providers.length === 0}
                    <option value="workers-ai">Workers AI (no_training)</option>
                  {/if}
                </select>
              </label>

              {#if selectedHomeProvider && homeMode === "chat"}
                <span
                  class={[
                    "badge",
                    selectedHomeProvider.dataPolicy === "no_training"
                      ? "badge-ok"
                      : "badge-warn",
                  ]}
                >
                  {selectedHomeProvider.dataPolicy}
                </span>
              {/if}

              <label class="opt-item">
                <span>種別:</span>
                <select bind:value={homeScope}>
                  <option value="personal">個人ワークスペース</option>
                  <option value="shared">班共有ワークスペース</option>
                </select>
              </label>

              <label class="opt-item">
                <span>機密区分:</span>
                <select bind:value={contextSensitivity}>
                  {#if currentUser.role !== "alumni"}
                    <option value="internal_club">部内限定 (no_training必須)</option>
                  {/if}
                  <option value="public">公開情報のみ</option>
                </select>
              </label>
            </div>

            <div class="prompt-actions">
              <div class="prompt-toggles">
                <label class="check-opt">
                  <input
                    type="checkbox"
                    checked={homeMode === "no_agent"}
                    onchange={(e) => {
                      homeMode = (e.currentTarget as HTMLInputElement).checked
                        ? "no_agent"
                        : "chat";
                    }}
                  />
                  <span>No agent（メモのみ）</span>
                </label>

                {#if homeMode === "chat"}
                  <label class="check-opt">
                    <input type="checkbox" bind:checked={homeUseKnowledge} />
                    <span>部内ナレッジ FTS5 検索</span>
                  </label>
                {/if}
              </div>

              <div class="prompt-btns">
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={preflightLoading || launchLoading || !prompt.trim()}
                  onclick={runPreflightOnly}
                >
                  {preflightLoading ? "検査中..." : "Gatekeeper 事前チェック"}
                </button>
                <button
                  type="submit"
                  class="btn btn-primary"
                  disabled={launchLoading || preflightLoading || !prompt.trim()}
                >
                  {launchLoading
                    ? "ワークスペース作成中..."
                    : "ワークスペースを開始 →"}
                </button>
              </div>
            </div>
          </form>

          {#if preflightError}
            <div class="alert alert-danger" role="alert">
              <strong>エラー:</strong> {preflightError}
            </div>
          {:else if preflightResult}
            <div
              class={[
                "result-card",
                preflightResult.allowed ? "ok" : "danger",
              ]}
              role="status"
            >
              <div class="result-head">
                <strong>
                  {preflightResult.allowed
                    ? "Gatekeeper 通過（送信可能）"
                    : "Gatekeeper ブロック"}
                </strong>
                <span class="badge">
                  {preflightResult.provider.id} ({preflightResult.provider.dataPolicy})
                </span>
              </div>
              {#if preflightResult.dlp.blocked && preflightResult.dlp.userMessage}
                <p>{preflightResult.dlp.userMessage}</p>
                {#if preflightResult.dlp.findings.length > 0}
                  <ul>
                    {#each preflightResult.dlp.findings as finding (finding.code)}
                      <li>{finding.genericWarning}</li>
                    {/each}
                  </ul>
                {/if}
              {:else if !preflightResult.policy.allowed}
                <p>{preflightResult.policy.message}</p>
              {:else}
                <p>
                  DLP スキャン（登録済み部員実名照合含む）およびデータポリシー検査を通過しました。
                </p>
              {/if}
            </div>
          {/if}

          <!-- v0.3 Dashboard Row: Quota + Pending Approvals + Recent Workspaces -->
          <div class="dash-grid">
            <div class="card">
              <div class="card-head-row">
                <span class="badge badge-info">AI 共有クォータ</span>
                {#if quota}
                  <span class="mono field-hint">{quota.utcDate}</span>
                {/if}
              </div>
              <h3>本日の利用残量</h3>
              {#if quota}
                <div class="quota-stats">
                  <div>
                    <span class="quota-label">あなた</span>
                    <strong class="quota-num">
                      {quota.userRemaining} / {quota.userLimit}
                    </strong>
                  </div>
                  <div>
                    <span class="quota-label">部活全体</span>
                    <strong class="quota-num">
                      {quota.clubRemaining} / {quota.clubLimit}
                    </strong>
                  </div>
                </div>
                <p>
                  {quota.allowPersonalByok
                    ? "個人BYOKキー利用時は共有枠を消費しません。"
                    : "部活共有クォータで運用中です。"}
                </p>
              {:else}
                <p>ワークスペースで AI チャットを利用すると残量が表示されます。</p>
              {/if}
            </div>

            <div class="card">
              <div class="card-head-row">
                <span
                  class={[
                    "badge",
                    pendingApprovalCount > 0 ? "badge-warn" : "badge-ok",
                  ]}
                >
                  Gatekeeper 承認キュー
                </span>
                <span class="mono field-hint">{pendingApprovalCount} 件</span>
              </div>
              <h3>未承認の書き込み提案</h3>
              {#if pendingApprovals.length === 0}
                <p>
                  現在、承認待ちの AI 書き込み提案はありません。AI が成果物やナレッジ下書きを提案するとここに表示されます。
                </p>
              {:else}
                <ul class="mini-list">
                  {#each pendingApprovals.slice(0, 3) as app (app.id)}
                    <li>
                      <button
                        type="button"
                        class="mini-link"
                        onclick={() => openWorkspaceById(app.workspaceId)}
                      >
                        <span class="badge badge-warn">{app.toolName}</span>
                        <span>{app.payload.title}</span>
                      </button>
                    </li>
                  {/each}
                </ul>
              {/if}
            </div>

            <div class="card">
              <div class="card-head-row">
                <span class="badge badge-accent">最近のワークスペース</span>
                <button
                  type="button"
                  class="link-inline"
                  onclick={() => selectNav("workspaces")}
                >
                  すべて見る
                </button>
              </div>
              <h3>続きから再開</h3>
              {#if recentWorkspaces.length === 0}
                <p>
                  まだワークスペースがありません。上のプロンプトバーから最初のワークスペースを作成できます。
                </p>
              {:else}
                <ul class="mini-list">
                  {#each recentWorkspaces as ws (ws.id)}
                    <li>
                      <button
                        type="button"
                        class="mini-link"
                        onclick={() => openWorkspaceById(ws.id)}
                      >
                        <span class="badge">
                          {WORKSPACE_SCOPE_LABELS[ws.scope]}
                        </span>
                        <span class="ws-mini-title">{ws.title}</span>
                        <span class="mono field-hint">
                          {CONTEXT_SENSITIVITY_LABELS[ws.contextSensitivity]}
                        </span>
                      </button>
                    </li>
                  {/each}
                </ul>
              {/if}
            </div>
          </div>

          <div class="grid">
            <button
              type="button"
              class="card card-action"
              onclick={() => selectNav("knowledge")}
            >
              <span class="badge badge-accent">D1 FTS5</span>
              <h3>部内ナレッジベース</h3>
              <p>
                環境構築手順・部則・ノウハウを FTS5 全文検索と DLP 保護付きで共有します。
              </p>
            </button>

            <button
              type="button"
              class="card card-action"
              onclick={() => selectNav("outputs")}
            >
              <span class="badge badge-info">Markdown Library</span>
              <h3>成果物 (Outputs)</h3>
              <p>
                Gatekeeper 承認済みの議事録・レポート・チェックリストを閲覧・ダウンロードします。
              </p>
            </button>

            <button
              type="button"
              class="card card-action"
              onclick={() => selectNav("directory")}
            >
              <span class="badge badge-ok">Encrypted PII</span>
              <h3>部員名簿 & 招待管理</h3>
              <p>
                公開プロフィール、AES-GCM 暗号化 PII、招待リンク発行・権限委譲を管理します。
              </p>
            </button>
          </div>
        </section>
      {:else if activeNav === "workspaces"}
        <WorkspacesView
          {currentUser}
          initialWorkspaceId={pendingWorkspaceTargetId}
          onConsumeInitialWorkspace={() => (pendingWorkspaceTargetId = null)}
          onNavigateToEntity={handleNavigateToEntity}
          onPendingCountChange={(c) => (pendingApprovalCount = c)}
          onQuotaUpdated={(q) => (quota = q)}
        />
      {:else if activeNav === "knowledge"}
        <KnowledgeView
          {currentUser}
          initialDocId={pendingKnowledgeTargetId}
          onConsumeInitialDoc={() => (pendingKnowledgeTargetId = null)}
        />
      {:else if activeNav === "outputs"}
        <OutputsView
          {currentUser}
          initialOutputId={pendingOutputTargetId}
          onConsumeInitialOutput={() => (pendingOutputTargetId = null)}
        />
      {:else if activeNav === "directory"}
        <DirectoryView {currentUser} {permissions} />
      {:else if activeNav === "explore"}
        <ExploreView {currentUser} />
      {:else if activeNav === "audit" && permissions.canViewAuditLogs}
        <AuditView />
      {:else}
        <section class="placeholder-stage">
          <div class="placeholder-card">
            <span class="badge">Roadmap · Coming Next</span>
            <h2>{currentView.label}</h2>
            <p>{currentView.desc}</p>
            <p class="hint">
              このビューは次マイルストーンで接続予定です。Workspaces / Knowledge / Outputs / Directory / Audit Logs はすでに利用可能です。
            </p>
            {#if health}
              <p class="field-hint mono">
                Server v{health.version} · {formatDateTime(new Date().toISOString())}
              </p>
            {/if}
          </div>
        </section>
      {/if}
    </main>
  </div>
{/if}

<style>
  .boot-screen {
    min-height: 100vh;
    display: grid;
    place-items: center;
    padding: 24px;
  }

  .boot-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    color: var(--text-muted);
    font-size: 0.9rem;
  }

  .shell {
    display: grid;
    grid-template-columns: 260px 1fr;
    min-height: 100vh;
  }

  .sidebar-backdrop {
    display: none;
  }

  .sidebar {
    display: flex;
    flex-direction: column;
    border-right: 1px solid var(--border);
    background: var(--bg-elevated);
    padding: 16px 12px;
    gap: 14px;
  }

  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 4px 8px;
  }

  .brand-mark {
    width: 32px;
    height: 32px;
    border-radius: 8px;
    background: var(--accent);
    color: #fff;
    font-weight: 700;
    display: grid;
    place-items: center;
    flex-shrink: 0;
  }

  .brand-text {
    min-width: 0;
  }

  .brand-title {
    font-weight: 700;
    font-size: 0.95rem;
  }

  .brand-sub {
    font-size: 0.75rem;
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .nav {
    display: flex;
    flex-direction: column;
    gap: 4px;
    flex: 1;
  }

  .nav-group {
    margin: 12px 10px 4px;
    font-size: 0.72rem;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-muted);
  }

  .nav-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    text-align: left;
    border: 0;
    background: transparent;
    padding: 9px 12px;
    border-radius: 8px;
    cursor: pointer;
    color: var(--text-muted);
    font-weight: 500;
  }

  .nav-item:hover {
    background: var(--bg-hover);
    color: var(--text);
  }

  .nav-item.active {
    background: var(--accent-soft);
    color: var(--accent);
    font-weight: 600;
  }

  .sidebar-footer {
    display: flex;
    flex-direction: column;
    gap: 10px;
    border-top: 1px solid var(--border);
    padding-top: 12px;
  }

  .status-pill {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 0.76rem;
    color: var(--text-muted);
    padding: 2px 6px;
  }

  .dot {
    width: 8px;
    height: 8px;
    border-radius: 999px;
    background: var(--warn);
    flex-shrink: 0;
  }

  .status-pill.online .dot {
    background: var(--ok);
  }

  .user-card {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    border-radius: var(--radius-sm);
    background: var(--bg-subtle);
    border: 1px solid var(--border);
  }

  .user-avatar {
    width: 30px;
    height: 30px;
    border-radius: 8px;
    background: var(--accent-soft);
    color: var(--accent);
    font-weight: 700;
    font-size: 0.85rem;
    display: grid;
    place-items: center;
    flex-shrink: 0;
  }

  .user-info {
    min-width: 0;
    flex: 1;
  }

  .user-name-row {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .user-handle {
    font-size: 0.84rem;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .user-login {
    font-size: 0.72rem;
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .footer-actions {
    display: flex;
    gap: 6px;
  }

  .footer-btn {
    flex: 1;
  }

  .main {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }

  .topbar {
    height: 54px;
    border-bottom: 1px solid var(--border);
    padding: 0 20px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    background: var(--bg-elevated);
  }

  .topbar-left {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  .menu-btn {
    display: none;
    border: 1px solid var(--border);
    background: transparent;
    border-radius: 6px;
    padding: 4px 9px;
    cursor: pointer;
  }

  .topbar-title {
    font-weight: 600;
  }

  .topbar-meta {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 0.78rem;
    color: var(--text-muted);
  }

  .topbar-badge-btn {
    border: 0;
    cursor: pointer;
  }

  .invite-logged-in-banner {
    background: var(--info-soft);
    border-bottom: 1px solid var(--border);
    padding: 8px 20px;
    font-size: 0.84rem;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }

  .home-stage {
    width: 100%;
    max-width: 960px;
    margin: 0 auto;
    padding: 38px 20px 64px;
    display: flex;
    flex-direction: column;
    gap: 20px;
  }

  .hero {
    text-align: center;
  }

  .eyebrow {
    margin: 0 0 8px;
    font-size: 0.8rem;
    color: var(--accent);
    font-weight: 600;
  }

  .hero h1 {
    margin: 0 0 10px;
    font-size: clamp(1.55rem, 3vw, 2.15rem);
    letter-spacing: -0.02em;
  }

  .subtitle {
    margin: 0;
    color: var(--text-muted);
    font-size: 0.94rem;
  }

  .prompt-card {
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .prompt-card textarea {
    width: 100%;
    border: 0;
    background: transparent;
    resize: vertical;
    outline: none;
    line-height: 1.5;
  }

  .prompt-options {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    border-top: 1px solid var(--border);
    padding-top: 10px;
  }

  .opt-item {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 0.8rem;
    color: var(--text-muted);
  }

  .opt-item select {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 4px 8px;
    color: var(--text);
    font-size: 0.82rem;
  }

  .prompt-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    border-top: 1px solid var(--border);
    padding-top: 10px;
  }

  .prompt-toggles {
    display: flex;
    flex-wrap: wrap;
    gap: 14px;
    align-items: center;
  }

  .check-opt {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 0.82rem;
    color: var(--text-muted);
    cursor: pointer;
  }

  .prompt-btns {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }

  .result-card {
    border-radius: var(--radius);
    border: 1px solid var(--border);
    background: var(--bg-elevated);
    padding: 14px 16px;
    font-size: 0.9rem;
  }

  .result-card.ok {
    border-color: var(--ok);
  }

  .result-card.danger {
    border-color: var(--danger);
  }

  .result-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
    margin-bottom: 6px;
  }

  .dash-grid,
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(250px, 1fr));
    gap: 14px;
  }

  .card {
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 16px;
    text-align: left;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
  }

  .card-head-row {
    width: 100%;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }

  .quota-stats {
    width: 100%;
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
    padding: 8px 10px;
    border-radius: var(--radius-sm);
    background: var(--bg-subtle);
    border: 1px solid var(--border);
  }

  .quota-stats > div {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .quota-label {
    font-size: 0.72rem;
    color: var(--text-muted);
  }

  .quota-num {
    font-size: 1rem;
  }

  .mini-list {
    list-style: none;
    margin: 0;
    padding: 0;
    width: 100%;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .mini-link {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 6px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--bg-subtle);
    padding: 6px 8px;
    font-size: 0.8rem;
    cursor: pointer;
    text-align: left;
  }

  .mini-link:hover {
    border-color: var(--accent);
    background: var(--bg-hover);
  }

  .ws-mini-title {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .link-inline {
    border: 0;
    background: transparent;
    color: var(--accent);
    font-size: 0.78rem;
    font-weight: 600;
    cursor: pointer;
    padding: 0;
  }

  .link-inline:hover {
    text-decoration: underline;
  }

  .card-action {
    cursor: pointer;
    transition:
      border-color 0.15s ease,
      background-color 0.15s ease;
  }

  .card-action:hover {
    border-color: var(--accent);
    background: var(--bg-hover);
  }

  .card h3 {
    margin: 0;
    font-size: 0.95rem;
  }

  .card p {
    margin: 0;
    font-size: 0.84rem;
    color: var(--text-muted);
    line-height: 1.5;
  }

  .placeholder-stage {
    padding: 40px 20px;
    max-width: 720px;
    margin: 0 auto;
    width: 100%;
  }

  .placeholder-card {
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 28px;
  }

  .placeholder-card h2 {
    margin: 12px 0 8px;
  }

  .hint {
    color: var(--text-muted);
    font-size: 0.88rem;
  }

  @media (max-width: 768px) {
    .shell {
      grid-template-columns: 1fr;
    }

    .menu-btn {
      display: inline-block;
    }

    .topbar-meta-text {
      display: none;
    }

    .sidebar-backdrop {
      display: block;
      position: fixed;
      inset: 0;
      border: 0;
      background: rgba(0, 0, 0, 0.55);
      z-index: 25;
      cursor: pointer;
    }

    .sidebar {
      display: none;
      position: fixed;
      inset: 0 auto 0 0;
      width: 264px;
      z-index: 30;
      box-shadow: var(--shadow-lg);
    }

    .sidebar.open {
      display: flex;
    }
  }
</style>
