<script lang="ts">
  import { onMount } from "svelte";

  type NavKey =
    | "home"
    | "workspaces"
    | "progress"
    | "directory"
    | "knowledge"
    | "outputs"
    | "explore";

  interface HealthPayload {
    ok: boolean;
    version: string;
    club: {
      name: string;
      shortName: string;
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

  interface PreflightResult {
    allowed: boolean;
    dlp: {
      blocked: boolean;
      findings: Array<{ code: string; genericWarning: string }>;
      userMessage: string | null;
    };
    policy: {
      allowed: boolean;
      reasonCode: string;
      message: string;
    };
    provider: {
      id: string;
      label: string;
      dataPolicy: string;
    };
  }

  const navItems: ReadonlyArray<{
    key: NavKey;
    label: string;
    group?: string;
    desc: string;
  }> = [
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
  ];

  let activeNav = $state<NavKey>("home");
  let theme = $state<"dark" | "light">("dark");
  let sidebarOpen = $state(false);
  let health = $state<HealthPayload | null>(null);
  let healthError = $state<string | null>(null);

  let prompt = $state("");
  let contextSensitivity = $state<"internal_club" | "public">("internal_club");
  let preflightLoading = $state(false);
  let preflightResult = $state<PreflightResult | null>(null);
  let preflightError = $state<string | null>(null);

  function applyTheme(next: "dark" | "light") {
    theme = next;
    document.documentElement.setAttribute("data-theme", next);
  }

  function toggleTheme() {
    applyTheme(theme === "dark" ? "light" : "dark");
  }

  function selectNav(key: NavKey) {
    activeNav = key;
    sidebarOpen = false;
  }

  async function loadHealth() {
    try {
      const res = await fetch("/api/health");
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as HealthPayload;
      health = data;
      healthError = null;
      if (data.club.defaultTheme === "light" || data.club.defaultTheme === "dark") {
        applyTheme(data.club.defaultTheme);
      }
    } catch (err) {
      healthError =
        err instanceof Error ? err.message : "APIへ接続できませんでした";
    }
  }

  async function submitPrompt(event: SubmitEvent) {
    event.preventDefault();
    const text = prompt.trim();
    if (!text || preflightLoading) return;

    preflightLoading = true;
    preflightError = null;
    try {
      const res = await fetch("/api/gatekeeper/preflight", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: text,
          contextSensitivity,
        }),
      });
      const data = (await res.json()) as PreflightResult | { error: string };
      if ("error" in data) {
        preflightError = data.error;
        preflightResult = null;
      } else {
        preflightResult = data;
      }
    } catch (err) {
      preflightError =
        err instanceof Error ? err.message : "Gatekeeper確認に失敗しました";
    } finally {
      preflightLoading = false;
    }
  }

  const currentView = $derived(
    navItems.find((item) => item.key === activeNav) ?? navItems[0]!,
  );

  onMount(() => {
    void loadHealth();
  });
</script>

<div class="shell">
  <aside class={["sidebar", sidebarOpen && "open"]}>
    <div class="brand">
      <div class="brand-mark">B</div>
      <div>
        <div class="brand-title">BukatsuOS</div>
        <div class="brand-sub">{health?.club.shortName ?? "School Club OS"}</div>
      </div>
    </div>

    <nav class="nav" aria-label="Primary">
      {#each navItems as item, idx (item.key)}
        {#if item.group && item.group !== navItems[idx - 1]?.group}
          <div class="nav-group">{item.group}</div>
        {/if}
        <button
          type="button"
          class={["nav-item", activeNav === item.key && "active"]}
          onclick={() => selectNav(item.key)}
        >
          <span>{item.label}</span>
        </button>
      {/each}
    </nav>

    <div class="sidebar-footer">
      <div class={["status-pill", Boolean(health?.ok) && "online"]}>
        <span class="dot"></span>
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
      <button type="button" class="theme-btn" onclick={toggleTheme}>
        {theme === "dark" ? "Light Theme" : "Dark Theme"}
      </button>
    </div>
  </aside>

  <main class="main">
    <header class="topbar">
      <button
        type="button"
        class="menu-btn"
        aria-label="Toggle navigation"
        onclick={() => (sidebarOpen = !sidebarOpen)}
      >
        ☰
      </button>
      <div class="topbar-title">{currentView.label}</div>
      <div class="topbar-meta">
        <span>Cloudflare Workers Free · Zero-PII Gatekeeper</span>
      </div>
    </header>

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
          <textarea
            bind:value={prompt}
            rows="3"
            placeholder="例: 文化祭展示リポジトリの未完了Issueを整理して、デモ手順書の案を作って"
          ></textarea>
          <div class="prompt-actions">
            <label class="context-select">
              <span>コンテキスト:</span>
              <select bind:value={contextSensitivity}>
                <option value="internal_club">部内限定 (no_training必須)</option>
                <option value="public">公開情報のみ</option>
              </select>
            </label>
            <button
              type="submit"
              class="primary-btn"
              disabled={preflightLoading || !prompt.trim()}
            >
              {preflightLoading ? "Gatekeeper確認中..." : "Gatekeeper 事前チェック"}
            </button>
          </div>
        </form>

        {#if preflightError}
          <div class="result-card danger">
            <strong>エラー:</strong> {preflightError}
          </div>
        {:else if preflightResult}
          <div
            class={[
              "result-card",
              preflightResult.allowed ? "ok" : "danger",
            ]}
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
              <ul>
                {#each preflightResult.dlp.findings as finding (finding.code)}
                  <li>{finding.genericWarning}</li>
                {/each}
              </ul>
            {:else if !preflightResult.policy.allowed}
              <p>{preflightResult.policy.message}</p>
            {:else}
              <p>
                DLP スキャンおよびデータポリシー検査を通過しました。次フェーズで Workers AI 応答とツール実行が接続されます。
              </p>
            {/if}
          </div>
        {/if}

        <div class="grid">
          <div class="card">
            <h3>4層 AI 情報漏えい防止</h3>
            <p>構造的PII隔離・送信前DLP・プロバイダーポリシー制御・D1 AES-GCM暗号化を標準装備。</p>
          </div>
          <div class="card">
            <h3>GitHub 読み取り専用進捗</h3>
            <p>全プロジェクトは GitHub リポジトリを正とし、文化祭・大会マイルストーン単位で自動集約。</p>
          </div>
          <div class="card">
            <h3>クレカ不要・無料枠完結</h3>
            <p>Workers Free + D1 (FTS5) + KV + Workers AI のみで動作。拡張機能で段階的にスケール可能。</p>
          </div>
        </div>
      </section>
    {:else}
      <section class="placeholder-stage">
        <div class="placeholder-card">
          <span class="badge">Phase 1 Scaffold</span>
          <h2>{currentView.label}</h2>
          <p>{currentView.desc}</p>
          <p class="hint">
            このビューは次フェーズの実装ワーカー向けに予約されたプレースホルダーです。API基盤・D1スキーマ・Gatekeeper契約は整備済みです。
          </p>
        </div>
      </section>
    {/if}
  </main>
</div>

<style>
  .shell {
    display: grid;
    grid-template-columns: 248px 1fr;
    min-height: 100vh;
  }

  .sidebar {
    display: flex;
    flex-direction: column;
    border-right: 1px solid var(--border);
    background: var(--bg-elevated);
    padding: 16px 12px;
    gap: 16px;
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
  }

  .brand-title {
    font-weight: 700;
    font-size: 0.95rem;
  }

  .brand-sub {
    font-size: 0.75rem;
    color: var(--text-muted);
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
  }

  .sidebar-footer {
    display: flex;
    flex-direction: column;
    gap: 8px;
    border-top: 1px solid var(--border);
    padding-top: 12px;
  }

  .status-pill {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 0.78rem;
    color: var(--text-muted);
    padding: 4px 8px;
  }

  .dot {
    width: 8px;
    height: 8px;
    border-radius: 999px;
    background: var(--warn);
  }

  .status-pill.online .dot {
    background: var(--ok);
  }

  .theme-btn {
    border: 1px solid var(--border);
    background: transparent;
    border-radius: 8px;
    padding: 7px 10px;
    font-size: 0.82rem;
    cursor: pointer;
  }

  .theme-btn:hover {
    background: var(--bg-hover);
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
    font-size: 0.78rem;
    color: var(--text-muted);
  }

  .home-stage {
    width: 100%;
    max-width: 860px;
    margin: 0 auto;
    padding: 48px 24px 64px;
    display: flex;
    flex-direction: column;
    gap: 24px;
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
    font-size: clamp(1.6rem, 3vw, 2.2rem);
    letter-spacing: -0.02em;
  }

  .subtitle {
    margin: 0;
    color: var(--text-muted);
    font-size: 0.95rem;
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
    padding: 4px 8px;
    color: var(--text);
  }

  .primary-btn {
    border: 0;
    border-radius: 8px;
    background: var(--accent);
    color: #fff;
    font-weight: 600;
    padding: 8px 16px;
    cursor: pointer;
  }

  .primary-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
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
    margin-bottom: 6px;
  }

  .badge {
    font-size: 0.74rem;
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--bg-hover);
    color: var(--text-muted);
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
  }

  .card h3 {
    margin: 0 0 6px;
    font-size: 0.95rem;
  }

  .card p {
    margin: 0;
    font-size: 0.85rem;
    color: var(--text-muted);
    line-height: 1.5;
  }

  .placeholder-stage {
    padding: 40px 24px;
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

    .sidebar {
      display: none;
      position: fixed;
      inset: 0 auto 0 0;
      width: 248px;
      z-index: 20;
    }

    .sidebar.open {
      display: flex;
    }
  }
</style>
