<script lang="ts">
  import { onMount } from "svelte";
  import {
    formatApiError,
    formatDateTime,
    listAuditLogs,
    type AuditLogEntry,
  } from "../lib/api";

  let logs = $state<AuditLogEntry[]>([]);
  let total = $state(0);
  let limit = $state(25);
  let offset = $state(0);

  let actionFilter = $state("");
  let categoryFilter = $state("");
  let actorIdFilter = $state("");

  let loading = $state(false);
  let error = $state<string | null>(null);

  const ACTION_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
    { value: "", label: "すべてのアクション" },
    { value: "pii.read", label: "pii.read (個人情報閲覧)" },
    { value: "pii.write", label: "pii.write (個人情報更新)" },
    { value: "pii.grant_created", label: "pii.grant_created (閲覧権限付与)" },
    { value: "pii.grant_revoked", label: "pii.grant_revoked (閲覧権限剥奪)" },
    { value: "auth.login", label: "auth.login (ログイン成功)" },
    { value: "auth.login_failed", label: "auth.login_failed (ログイン失敗)" },
    { value: "auth.logout", label: "auth.logout (ログアウト)" },
    { value: "auth.registered", label: "auth.registered (招待登録)" },
    { value: "auth.invite_created", label: "auth.invite_created (招待発行)" },
    { value: "auth.invite_revoked", label: "auth.invite_revoked (招待無効化)" },
    { value: "ai.dlp_blocked", label: "ai.dlp_blocked (DLPブロック)" },
    { value: "ai.policy_blocked", label: "ai.policy_blocked (ポリシーブロック)" },
    { value: "ai.byok_updated", label: "ai.byok_updated (BYOK登録・更新)" },
    { value: "ai.byok_deleted", label: "ai.byok_deleted (BYOK削除)" },
    { value: "gatekeeper.approved", label: "gatekeeper.approved (書き込み承認)" },
    { value: "gatekeeper.rejected", label: "gatekeeper.rejected (書き込み却下)" },
    { value: "knowledge.created", label: "knowledge.created (ナレッジ作成)" },
    { value: "output.created", label: "output.created (成果物作成)" },
  ];

  const CATEGORY_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
    { value: "", label: "すべてのカテゴリ" },
    { value: "public_profile", label: "public_profile (公開プロフィール)" },
    { value: "identity", label: "identity (本人確認・学籍)" },
    { value: "contact", label: "contact (部員連絡先)" },
    { value: "emergency_contact", label: "emergency_contact (緊急連絡先)" },
  ];

  function actionBadgeClass(action: string): string {
    if (action === "pii.write" || action === "pii.grant_revoked") {
      return "badge-warn";
    }
    if (action.startsWith("pii.")) {
      return "badge-accent";
    }
    if (
      action === "auth.login_failed" ||
      action === "ai.dlp_blocked" ||
      action === "ai.policy_blocked"
    ) {
      return "badge-danger";
    }
    if (action.startsWith("auth.")) {
      return "badge-info";
    }
    return "badge";
  }

  function formatMetadataEntries(
    metadata: Record<string, unknown> | null,
  ): Array<{ key: string; value: string }> {
    if (!metadata) return [];
    return Object.entries(metadata).map(([key, val]) => {
      if (val === null || val === undefined) {
        return { key, value: "null" };
      }
      if (typeof val === "object") {
        return { key, value: JSON.stringify(val) };
      }
      return { key, value: String(val) };
    });
  }

  async function fetchLogs(nextOffset = offset) {
    loading = true;
    error = null;
    try {
      const res = await listAuditLogs({
        action: actionFilter || undefined,
        categoryId: categoryFilter || undefined,
        actorId: actorIdFilter.trim() || undefined,
        limit,
        offset: nextOffset,
      });
      logs = res.logs;
      total = res.total;
      offset = res.offset;
    } catch (err) {
      error = formatApiError(err, "監査ログの取得に失敗しました。");
    } finally {
      loading = false;
    }
  }

  function handleFilterSubmit(event: SubmitEvent) {
    event.preventDefault();
    void fetchLogs(0);
  }

  function resetFilters() {
    actionFilter = "";
    categoryFilter = "";
    actorIdFilter = "";
    void fetchLogs(0);
  }

  const rangeStart = $derived(total === 0 ? 0 : offset + 1);
  const rangeEnd = $derived(Math.min(offset + logs.length, total));
  const hasPrev = $derived(offset > 0);
  const hasNext = $derived(offset + limit < total);

  onMount(() => {
    void fetchLogs(0);
  });
</script>

<section class="audit-view">
  <header class="view-header">
    <div>
      <h2>監査ログ（Audit Logs）</h2>
      <p class="view-sub">
        個人情報カテゴリの閲覧・編集、権限委譲、認証イベント、AI DLP ブロック履歴を追記専用で記録します。
      </p>
    </div>
    <button
      type="button"
      class="btn btn-sm"
      onclick={() => fetchLogs(offset)}
      disabled={loading}
    >
      {loading ? "更新中..." : "再読み込み"}
    </button>
  </header>

  <div class="alert alert-info">
    <strong>プライバシー保護原則:</strong>
    監査ログには操作日時・実行者・対象ID・カテゴリ等のメタデータのみ記録されます。復号済みの個人情報・パスワード・DLPに一致した入力文字列は一切保存されません。
  </div>

  <form class="filter-bar" onsubmit={handleFilterSubmit}>
    <div class="field">
      <label for="audit-action">アクション</label>
      <select
        id="audit-action"
        class="select"
        bind:value={actionFilter}
        onchange={() => fetchLogs(0)}
      >
        {#each ACTION_OPTIONS as opt (opt.value)}
          <option value={opt.value}>{opt.label}</option>
        {/each}
      </select>
    </div>

    <div class="field">
      <label for="audit-category">PIIカテゴリ</label>
      <select
        id="audit-category"
        class="select"
        bind:value={categoryFilter}
        onchange={() => fetchLogs(0)}
      >
        {#each CATEGORY_OPTIONS as opt (opt.value)}
          <option value={opt.value}>{opt.label}</option>
        {/each}
      </select>
    </div>

    <div class="field">
      <label for="audit-actor">実行者ID（任意）</label>
      <input
        id="audit-actor"
        class="input"
        type="text"
        bind:value={actorIdFilter}
        placeholder="user ID で絞り込み"
      />
    </div>

    <div class="field limit-field">
      <label for="audit-limit">表示件数</label>
      <select
        id="audit-limit"
        class="select"
        bind:value={limit}
        onchange={() => fetchLogs(0)}
      >
        <option value={25}>25件</option>
        <option value={50}>50件</option>
        <option value={100}>100件</option>
      </select>
    </div>

    <div class="filter-actions">
      <button type="submit" class="btn btn-primary btn-sm" disabled={loading}>
        絞り込み
      </button>
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        onclick={resetFilters}
        disabled={loading}
      >
        クリア
      </button>
    </div>
  </form>

  {#if error}
    <div class="alert alert-danger" role="alert">{error}</div>
  {/if}

  <div class="table-wrap">
    <table class="data-table">
      <thead>
        <tr>
          <th>日時</th>
          <th>実行者</th>
          <th>アクション</th>
          <th>対象</th>
          <th>カテゴリ</th>
          <th>メタデータ</th>
        </tr>
      </thead>
      <tbody>
        {#if loading && logs.length === 0}
          <tr>
            <td colspan="6" class="empty-cell">監査ログを読み込んでいます...</td>
          </tr>
        {:else if logs.length === 0}
          <tr>
            <td colspan="6" class="empty-cell">
              条件に一致する監査ログはありません。
            </td>
          </tr>
        {:else}
          {#each logs as log (log.id)}
            <tr>
              <td class="nowrap mono time-cell">
                {formatDateTime(log.createdAt)}
              </td>
              <td>
                <div class="actor-cell">
                  <span class="actor-handle">
                    {log.actorHandle ?? (log.actorId ? "不明なユーザー" : "System / 未認証")}
                  </span>
                  {#if log.actorId}
                    <span class="mono muted-id" title={log.actorId}>
                      {log.actorId.slice(0, 8)}
                    </span>
                  {/if}
                </div>
              </td>
              <td>
                <span class={["badge", actionBadgeClass(log.action)]}>
                  {log.action}
                </span>
              </td>
              <td>
                <div class="target-cell">
                  <span class="target-type">{log.targetType}</span>
                  {#if log.targetId}
                    <span class="mono muted-id" title={log.targetId}>
                      {log.targetId.length > 14
                        ? `${log.targetId.slice(0, 12)}…`
                        : log.targetId}
                    </span>
                  {/if}
                </div>
              </td>
              <td>
                {#if log.categoryId}
                  <span class="badge">{log.categoryId}</span>
                {:else}
                  <span class="muted">—</span>
                {/if}
              </td>
              <td>
                {#if log.metadata && Object.keys(log.metadata).length > 0}
                  <div class="meta-pills">
                    {#each formatMetadataEntries(log.metadata) as entry (entry.key)}
                      <span class="meta-pill">
                        <span class="meta-k">{entry.key}:</span>
                        <span class="meta-v">{entry.value}</span>
                      </span>
                    {/each}
                  </div>
                {:else}
                  <span class="muted">—</span>
                {/if}
              </td>
            </tr>
          {/each}
        {/if}
      </tbody>
    </table>
  </div>

  <footer class="pagination">
    <span class="page-info">
      {total > 0 ? `${rangeStart}〜${rangeEnd} 件 / 全 ${total} 件` : "0 件"}
    </span>
    <div class="page-btns">
      <button
        type="button"
        class="btn btn-sm"
        disabled={!hasPrev || loading}
        onclick={() => fetchLogs(Math.max(0, offset - limit))}
      >
        前へ
      </button>
      <button
        type="button"
        class="btn btn-sm"
        disabled={!hasNext || loading}
        onclick={() => fetchLogs(offset + limit)}
      >
        次へ
      </button>
    </div>
  </footer>
</section>

<style>
  .audit-view {
    width: 100%;
    max-width: 1120px;
    margin: 0 auto;
    padding: 24px 20px 56px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }

  .view-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
    flex-wrap: wrap;
  }

  .view-header h2 {
    margin: 0 0 4px;
    font-size: 1.3rem;
  }

  .view-sub {
    margin: 0;
    font-size: 0.87rem;
    color: var(--text-muted);
  }

  .filter-bar {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 12px;
    align-items: end;
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 14px;
  }

  .limit-field {
    max-width: 130px;
  }

  .filter-actions {
    display: flex;
    gap: 8px;
    align-items: center;
  }

  .empty-cell {
    text-align: center;
    padding: 28px 16px;
    color: var(--text-muted);
  }

  .nowrap {
    white-space: nowrap;
  }

  .time-cell {
    font-size: 0.8rem;
    color: var(--text-muted);
  }

  .actor-cell,
  .target-cell {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .actor-handle,
  .target-type {
    font-weight: 500;
  }

  .muted-id {
    font-size: 0.74rem;
    color: var(--text-muted);
  }

  .muted {
    color: var(--text-muted);
  }

  .meta-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    max-width: 320px;
  }

  .meta-pill {
    display: inline-flex;
    gap: 4px;
    font-size: 0.74rem;
    padding: 2px 6px;
    border-radius: 6px;
    background: var(--bg-subtle);
    border: 1px solid var(--border);
    word-break: break-all;
  }

  .meta-k {
    color: var(--text-muted);
  }

  .meta-v {
    color: var(--text);
  }

  .pagination {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }

  .page-info {
    font-size: 0.84rem;
    color: var(--text-muted);
  }

  .page-btns {
    display: flex;
    gap: 8px;
  }
</style>
