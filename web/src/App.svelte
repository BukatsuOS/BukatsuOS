<script lang="ts">
  import { onMount } from "svelte";
  import AuthView from "./components/AuthView.svelte";
  import DirectoryView from "./components/DirectoryView.svelte";
  import AuditView from "./components/AuditView.svelte";
  import {
    ApiError,
    fetchHealth,
    fetchMe,
    formatApiError,
    logout,
    ROLE_LABELS,
    runGatekeeperPreflight,
    type AuthUser,
    type ContextSensitivity,
    type GatekeeperPreflightResponse,
    type HealthPayload,
    type UserPermissions,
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

  // Home Gatekeeper Preflight state
  let prompt = $state("");
  let contextSensitivity = $state<ContextSensitivity>("internal_club");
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

  async function refreshSession() {
    authChecking = true;
    try {
      const me = await fetchMe();
      currentUser = me.user;
      permissions = me.permissions;
      if (activeNav === "audit" && !me.permissions.canViewAuditLogs) {
        activeNav = "home";
      }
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
      sidebarOpen = false;
      activeNav = "home";
      loggingOut = false;
    }
  }

  async function submitPrompt(event: SubmitEvent) {
    event.preventDefault();
    const text = prompt.trim();
    if (!text || preflightLoading) return;

    preflightLoading = true;
    preflightError = null;
    try {
      preflightResult = await runGatekeeperPreflight({
        prompt: text,
        contextSensitivity,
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
          <span class="badge badge-accent">
            {ROLE_LABELS[currentUser.role]}
          </span>
          <span class="topbar-meta-text">
            Cloudflare Workers Free · Zero-PII Gatekeeper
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
              部内ナレッジ検索・GitHub進捗確認・成果物作成を 4層 AI Gatekeeper で安全に支援します。
            </p>
          </div>

          <form class="prompt-card" onsubmit={submitPrompt}>
            <label class="sr-only" for="gatekeeper-prompt">
              AIプロンプト事前チェック入力
            </label>
            <textarea
              id="gatekeeper-prompt"
              bind:value={prompt}
              rows="3"
              placeholder="例: 文化祭展示リポジトリの未完了Issueを整理して、デモ手順書の案を作って"
            ></textarea>
            <div class="prompt-actions">
              <label class="context-select">
                <span>コンテキスト:</span>
                <select bind:value={contextSensitivity}>
                  <option value="internal_club">
                    部内限定 (no_training必須)
                  </option>
                  <option value="public">公開情報のみ</option>
                </select>
              </label>
              <button
                type="submit"
                class="btn btn-primary"
                disabled={preflightLoading || !prompt.trim()}
              >
                {preflightLoading
                  ? "Gatekeeper確認中..."
                  : "Gatekeeper 事前チェック"}
              </button>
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

          <div class="grid">
            <button
              type="button"
              class="card card-action"
              onclick={() => selectNav("directory")}
            >
              <span class="badge badge-accent">v0.2 Available</span>
              <h3>部員名簿 & カテゴリ別 PII</h3>
              <p>
                公開プロフィール閲覧、暗号化PII編集、招待リンク発行・権限委譲を管理します。
              </p>
            </button>

            {#if permissions.canViewAuditLogs}
              <button
                type="button"
                class="card card-action"
                onclick={() => selectNav("audit")}
              >
                <span class="badge badge-info">Advisor Only</span>
                <h3>監査ログ (Audit Logs)</h3>
                <p>
                  他部員の非公開カテゴリ閲覧・編集や認証・DLPブロック履歴を確認します。
                </p>
              </button>
            {:else}
              <div class="card">
                <span class="badge">4-Layer Defense</span>
                <h3>4層 AI 情報漏えい防止</h3>
                <p>
                  構造的PII隔離・送信前DLP（実名照合）・プロバイダーポリシー制御・D1 AES-GCM暗号化を標準装備。
                </p>
              </div>
            {/if}

            <div class="card">
              <span class="badge">Free Tier</span>
              <h3>クレカ不要・無料枠完結</h3>
              <p>
                Workers Free + D1 (FTS5) + KV + Workers AI のみで動作。拡張機能で段階的にスケール可能。
              </p>
            </div>
          </div>
        </section>
      {:else if activeNav === "directory"}
        <DirectoryView {currentUser} {permissions} />
      {:else if activeNav === "audit" && permissions.canViewAuditLogs}
        <AuditView />
      {:else}
        <section class="placeholder-stage">
          <div class="placeholder-card">
            <span class="badge">Roadmap · Coming Next</span>
            <h2>{currentView.label}</h2>
            <p>{currentView.desc}</p>
            <p class="hint">
              このビューは次マイルストーンで接続予定です。認証・RBAC・カテゴリ別PII・監査ログはすでに利用可能です。
            </p>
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
    max-width: 860px;
    margin: 0 auto;
    padding: 44px 20px 64px;
    display: flex;
    flex-direction: column;
    gap: 22px;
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

  .prompt-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    border-top: 1px solid var(--border);
    padding-top: 10px;
  }

  .context-select {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 0.84rem;
    color: var(--text-muted);
  }

  .context-select select {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 5px 8px;
    color: var(--text);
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

  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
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
