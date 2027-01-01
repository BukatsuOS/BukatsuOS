<script lang="ts">
  import { onMount } from "svelte";
  import {
    DELIVERY_STATUS_LABELS,
    EXTENSION_KIND_LABELS,
    formatApiError,
    formatDateTime,
    listExtensions,
    listNotificationDeliveries,
    retryNotificationDelivery,
    sendTestNotification,
    updateExtensionEnabled,
    type AuthUser,
    type ExtensionStateItem,
    type NotificationDeliveryRecord,
    type NotificationDeliveryStatus,
  } from "../lib/api";

  interface Props {
    currentUser: AuthUser;
  }

  let { currentUser }: Props = $props();

  const isAdvisor = $derived(currentUser.role === "advisor");
  const canViewDeliveries = $derived(
    currentUser.role === "advisor" || currentUser.role === "officer",
  );

  let extensions = $state<ExtensionStateItem[]>([]);
  let failedDeliveryCount = $state(0);
  let loadingExtensions = $state(false);
  let extensionsError = $state<string | null>(null);
  let togglingId = $state<string | null>(null);
  let actionBanner = $state<{
    kind: "ok" | "danger" | "warn";
    message: string;
  } | null>(null);

  // Test notification form (advisor only)
  let testTitle = $state("BukatsuOS テスト通知");
  let testBody = $state(
    "Discord Webhook 通知拡張機能の疎通確認テストです（個人情報を含みません）。",
  );
  let sendingTest = $state(false);

  // Delivery history (advisor + officer)
  let deliveries = $state<NotificationDeliveryRecord[]>([]);
  let statusFilter = $state<NotificationDeliveryStatus | "">("");
  let loadingDeliveries = $state(false);
  let deliveriesError = $state<string | null>(null);
  let retryingId = $state<string | null>(null);

  function deliveryBadgeClass(status: NotificationDeliveryStatus): string {
    switch (status) {
      case "delivered":
        return "badge-ok";
      case "retrying":
        return "badge-warn";
      case "failed":
        return "badge-danger";
      default:
        return "badge-info";
    }
  }

  async function loadExtensions() {
    loadingExtensions = true;
    extensionsError = null;
    try {
      const res = await listExtensions();
      extensions = res.extensions;
      failedDeliveryCount = res.failedDeliveryCount;
    } catch (err) {
      extensionsError = formatApiError(
        err,
        "拡張機能一覧の取得に失敗しました。",
      );
    } finally {
      loadingExtensions = false;
    }
  }

  async function loadDeliveries() {
    if (!canViewDeliveries) return;
    loadingDeliveries = true;
    deliveriesError = null;
    try {
      const res = await listNotificationDeliveries({
        status: statusFilter,
        limit: 50,
      });
      deliveries = res.deliveries;
    } catch (err) {
      deliveriesError = formatApiError(
        err,
        "通知配信履歴の取得に失敗しました。",
      );
    } finally {
      loadingDeliveries = false;
    }
  }

  async function refreshAll() {
    await Promise.all([loadExtensions(), loadDeliveries()]);
  }

  async function handleToggleExtension(ext: ExtensionStateItem) {
    if (!isAdvisor || togglingId) return;
    togglingId = ext.id;
    actionBanner = null;
    try {
      const res = await updateExtensionEnabled(ext.id, {
        enabled: !ext.enabled,
      });
      extensions = extensions.map((item) =>
        item.id === ext.id ? res.extension : item,
      );
      actionBanner = {
        kind: "ok",
        message: `「${res.extension.name}」を${res.extension.enabled ? "有効化" : "無効化"}しました。`,
      };
    } catch (err) {
      actionBanner = {
        kind: "danger",
        message: formatApiError(err, "拡張機能の状態変更に失敗しました。"),
      };
    } finally {
      togglingId = null;
    }
  }

  async function handleSendTestNotification(event: SubmitEvent) {
    event.preventDefault();
    if (!isAdvisor || sendingTest) return;
    sendingTest = true;
    actionBanner = null;
    try {
      const res = await sendTestNotification({
        title: testTitle.trim() || undefined,
        body: testBody.trim() || undefined,
      });
      if (res.delivery) {
        actionBanner = {
          kind:
            res.delivery.status === "delivered"
              ? "ok"
              : res.delivery.status === "failed"
                ? "danger"
                : "warn",
          message: `テスト通知を実行しました (${DELIVERY_STATUS_LABELS[res.delivery.status]}${res.delivery.lastError ? `: ${res.delivery.lastError}` : ""})。`,
        };
      } else {
        actionBanner = {
          kind: "ok",
          message: "テスト通知をキューに登録しました。",
        };
      }
      await refreshAll();
    } catch (err) {
      actionBanner = {
        kind: "danger",
        message: formatApiError(err, "テスト通知の送信に失敗しました。"),
      };
    } finally {
      sendingTest = false;
    }
  }

  async function handleRetryDelivery(delivery: NotificationDeliveryRecord) {
    if (!isAdvisor || retryingId) return;
    retryingId = delivery.id;
    actionBanner = null;
    try {
      const res = await retryNotificationDelivery(delivery.id);
      deliveries = deliveries.map((d) =>
        d.id === delivery.id ? res.delivery : d,
      );
      actionBanner = {
        kind:
          res.delivery.status === "delivered"
            ? "ok"
            : res.delivery.status === "failed"
              ? "danger"
              : "warn",
        message: `通知 (${delivery.payload.title}) の再送を実行しました: ${DELIVERY_STATUS_LABELS[res.delivery.status]}`,
      };
      await loadExtensions();
      if (statusFilter && res.delivery.status !== statusFilter) {
        await loadDeliveries();
      }
    } catch (err) {
      actionBanner = {
        kind: "danger",
        message: formatApiError(err, "通知の手動再送に失敗しました。"),
      };
    } finally {
      retryingId = null;
    }
  }

  onMount(() => {
    void refreshAll();
  });
</script>

<section class="explore-view">
  <header class="view-header">
    <div>
      <div class="title-row">
        <h2>Explore（拡張機能 &amp; 通知配信）</h2>
        {#if failedDeliveryCount > 0}
          <span class="badge badge-danger">
            配信失敗 {failedDeliveryCount} 件
          </span>
        {/if}
      </div>
      <p class="view-sub">
        Discord Webhook 通知などのハイブリッド拡張機能と Durable Object リトライキューを管理します。
      </p>
    </div>

    <button
      type="button"
      class="btn btn-sm"
      onclick={refreshAll}
      disabled={loadingExtensions || loadingDeliveries}
    >
      {loadingExtensions || loadingDeliveries ? "更新中..." : "再読み込み"}
    </button>
  </header>

  <div class="alert alert-info">
    <strong>シークレットとプライバシー保護:</strong>
    Webhook URL や API キーなどの機密値は Wrangler Secrets（例:
    <code class="mono">wrangler secret put DISCORD_WEBHOOK_URL</code>
    ）で管理され、UI や D1 には保存されません。外部通知は送信前に必ず Layer 2 DLP チェックを通過します。
  </div>

  {#if actionBanner}
    <div
      class={[
        "alert",
        actionBanner.kind === "ok"
          ? "alert-ok"
          : actionBanner.kind === "warn"
            ? "alert-warn"
            : "alert-danger",
      ]}
      role={actionBanner.kind === "danger" ? "alert" : "status"}
      aria-live="polite"
    >
      {actionBanner.message}
    </div>
  {/if}

  {#if extensionsError}
    <div class="alert alert-danger" role="alert">{extensionsError}</div>
  {/if}

  <section aria-labelledby="ext-catalog-heading" class="section-block">
    <div class="section-head">
      <h3 id="ext-catalog-heading">登録済み拡張機能</h3>
      {#if !isAdvisor}
        <span class="field-hint">有効化・無効化の切り替えは顧問のみ操作可能です</span>
      {/if}
    </div>

    {#if loadingExtensions && extensions.length === 0}
      <div class="card empty-card">拡張機能一覧を読み込んでいます...</div>
    {:else if extensions.length === 0}
      <div class="card empty-card">登録済みの拡張機能はありません。</div>
    {:else}
      <div class="ext-grid">
        {#each extensions as ext (ext.id)}
          <article class="ext-card">
            <div class="ext-card-head">
              <div class="ext-badges">
                <span class="badge badge-accent">
                  {EXTENSION_KIND_LABELS[ext.kind]}
                </span>
                <span class={["badge", ext.enabled ? "badge-ok" : ""]}>
                  {ext.enabled ? "有効" : "無効"}
                </span>
                <span class="badge mono">v{ext.version}</span>
              </div>

              {#if isAdvisor}
                <button
                  type="button"
                  role="switch"
                  aria-checked={ext.enabled}
                  aria-label={`${ext.name} を${ext.enabled ? "無効化" : "有効化"}`}
                  class={["switch-btn", ext.enabled && "on"]}
                  disabled={togglingId === ext.id}
                  onclick={() => handleToggleExtension(ext)}
                >
                  <span class="switch-knob" aria-hidden="true"></span>
                  <span class="switch-text">
                    {togglingId === ext.id
                      ? "更新中..."
                      : ext.enabled
                        ? "ON"
                        : "OFF"}
                  </span>
                </button>
              {/if}
            </div>

            <div class="ext-title-group">
              <h4>{ext.name}</h4>
              <div class="mono ext-id">{ext.id}</div>
            </div>

            <p class="ext-desc">{ext.description}</p>

            {#if ext.missingSecrets.length > 0}
              <div class="alert alert-warn compact-alert">
                <strong>未設定シークレット:</strong>
                <span class="mono">{ext.missingSecrets.join(", ")}</span>
              </div>
            {:else if ext.requiredSecrets.length > 0}
              <div class="secret-ok field-hint">
                必須シークレット設定済み:
                <span class="mono">{ext.requiredSecrets.join(", ")}</span>
              </div>
            {/if}

            {#if ext.externalRequirements.length > 0}
              <div class="field-hint">
                外部要件: {ext.externalRequirements.join(" / ")}
              </div>
            {/if}
          </article>
        {/each}
      </div>
    {/if}
  </section>

  {#if isAdvisor}
    <section aria-labelledby="test-notify-heading" class="section-block">
      <div class="section-head">
        <h3 id="test-notify-heading">Discord 通知テスト送信</h3>
        <span class="field-hint">
          有効化された <code class="mono">notify-discord-webhook</code> へ非PIIテスト通知を送信します
        </span>
      </div>

      <form class="test-form card" onsubmit={handleSendTestNotification}>
        <div class="test-fields">
          <div class="field">
            <label for="test-notify-title">タイトル</label>
            <input
              id="test-notify-title"
              class="input"
              type="text"
              maxlength="200"
              bind:value={testTitle}
              required
            />
          </div>

          <div class="field">
            <label for="test-notify-body">本文（個人情報を含めないでください）</label>
            <textarea
              id="test-notify-body"
              class="textarea"
              rows="2"
              maxlength="2000"
              bind:value={testBody}
              required
            ></textarea>
          </div>
        </div>

        <div class="test-actions">
          <button
            type="submit"
            class="btn btn-primary btn-sm"
            disabled={sendingTest}
          >
            {sendingTest ? "送信中..." : "テスト通知を送信"}
          </button>
        </div>
      </form>
    </section>
  {/if}

  {#if canViewDeliveries}
    <section aria-labelledby="delivery-history-heading" class="section-block">
      <div class="section-head">
        <div>
          <h3 id="delivery-history-heading">通知配信履歴（NotificationQueueDO）</h3>
          <p class="field-hint">
            429 レート制限・5xx 障害時は指数バックオフと Retry-After で自動再試行し、上限超過時は「配信失敗」として記録します。
          </p>
        </div>

        <div class="filter-inline">
          <label for="delivery-status-filter" class="sr-only">
            ステータスで絞り込み
          </label>
          <select
            id="delivery-status-filter"
            class="select select-sm"
            bind:value={statusFilter}
            onchange={loadDeliveries}
          >
            <option value="">すべてのステータス</option>
            <option value="failed">配信失敗 (failed)</option>
            <option value="retrying">再試行待ち (retrying)</option>
            <option value="delivered">配信完了 (delivered)</option>
            <option value="pending">待機中 (pending)</option>
          </select>
        </div>
      </div>

      {#if deliveriesError}
        <div class="alert alert-danger" role="alert">{deliveriesError}</div>
      {/if}

      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th scope="col">更新日時</th>
              <th scope="col">イベント</th>
              <th scope="col">通知内容</th>
              <th scope="col">ステータス</th>
              <th scope="col">試行</th>
              <th scope="col">エラー / 次回予定</th>
              {#if isAdvisor}
                <th scope="col">操作</th>
              {/if}
            </tr>
          </thead>
          <tbody>
            {#if loadingDeliveries && deliveries.length === 0}
              <tr>
                <td colspan={isAdvisor ? 7 : 6} class="empty-cell">
                  配信履歴を読み込んでいます...
                </td>
              </tr>
            {:else if deliveries.length === 0}
              <tr>
                <td colspan={isAdvisor ? 7 : 6} class="empty-cell">
                  通知配信履歴はまだありません。
                </td>
              </tr>
            {:else}
              {#each deliveries as d (d.id)}
                <tr>
                  <td class="nowrap mono time-cell">
                    {formatDateTime(d.updatedAt)}
                  </td>
                  <td>
                    <span class="badge mono">{d.event}</span>
                  </td>
                  <td>
                    <div class="payload-cell">
                      <strong class="payload-title">{d.payload.title}</strong>
                      <span class="payload-body">{d.payload.body}</span>
                    </div>
                  </td>
                  <td>
                    <span class={["badge", deliveryBadgeClass(d.status)]}>
                      {DELIVERY_STATUS_LABELS[d.status]}
                    </span>
                  </td>
                  <td class="nowrap mono">
                    {d.attemptCount} / {d.maxAttempts}
                  </td>
                  <td>
                    {#if d.lastError}
                      <div class="error-summary">
                        {#if d.lastHttpStatus}
                          <span class="badge badge-danger mono">
                            HTTP {d.lastHttpStatus}
                          </span>
                        {/if}
                        <span>{d.lastError}</span>
                      </div>
                    {:else if d.nextAttemptAt && d.status === "retrying"}
                      <span class="field-hint mono">
                        次回: {formatDateTime(d.nextAttemptAt)}
                      </span>
                    {:else}
                      <span class="muted">—</span>
                    {/if}
                  </td>
                  {#if isAdvisor}
                    <td class="nowrap">
                      {#if d.status === "failed"}
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={retryingId === d.id}
                          onclick={() => handleRetryDelivery(d)}
                        >
                          {retryingId === d.id ? "再送中..." : "再送する"}
                        </button>
                      {:else}
                        <span class="muted">—</span>
                      {/if}
                    </td>
                  {/if}
                </tr>
              {/each}
            {/if}
          </tbody>
        </table>
      </div>
    </section>
  {/if}
</section>

<style>
  .explore-view {
    width: 100%;
    max-width: 1120px;
    margin: 0 auto;
    padding: 24px 20px 56px;
    display: flex;
    flex-direction: column;
    gap: 20px;
  }

  .view-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
    flex-wrap: wrap;
  }

  .title-row {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    margin-bottom: 4px;
  }

  .title-row h2 {
    margin: 0;
    font-size: 1.3rem;
  }

  .view-sub {
    margin: 0;
    font-size: 0.87rem;
    color: var(--text-muted);
  }

  .section-block {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .section-head {
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    gap: 12px;
    flex-wrap: wrap;
  }

  .section-head h3 {
    margin: 0;
    font-size: 1.02rem;
  }

  .ext-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
    gap: 14px;
  }

  .ext-card,
  .card {
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .empty-card {
    color: var(--text-muted);
    font-size: 0.9rem;
  }

  .ext-card-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }

  .ext-badges {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .switch-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    border: 1px solid var(--border-strong);
    border-radius: 999px;
    background: var(--bg-subtle);
    padding: 3px 10px 3px 4px;
    cursor: pointer;
    font-size: 0.76rem;
    font-weight: 600;
    color: var(--text-muted);
    transition:
      background-color 0.15s ease,
      border-color 0.15s ease;
  }

  .switch-btn.on {
    border-color: var(--ok);
    background: var(--ok-soft);
    color: var(--ok);
  }

  .switch-btn:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  .switch-knob {
    width: 14px;
    height: 14px;
    border-radius: 999px;
    background: currentColor;
  }

  .ext-title-group h4 {
    margin: 0;
    font-size: 0.98rem;
  }

  .ext-id {
    font-size: 0.75rem;
    color: var(--text-muted);
  }

  .ext-desc {
    margin: 0;
    font-size: 0.85rem;
    color: var(--text-muted);
    line-height: 1.5;
  }

  .compact-alert {
    padding: 7px 10px;
    font-size: 0.79rem;
  }

  .secret-ok {
    color: var(--ok);
  }

  .test-form {
    gap: 12px;
  }

  .test-fields {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: 12px;
  }

  .test-actions {
    display: flex;
    justify-content: flex-end;
  }

  .filter-inline {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .select-sm {
    padding: 5px 10px;
    font-size: 0.82rem;
    width: auto;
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

  .payload-cell {
    display: flex;
    flex-direction: column;
    gap: 2px;
    max-width: 320px;
  }

  .payload-title {
    font-size: 0.85rem;
  }

  .payload-body {
    font-size: 0.78rem;
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
  }

  .error-summary {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
    max-width: 280px;
    font-size: 0.78rem;
    color: var(--danger);
    word-break: break-word;
  }

  .muted {
    color: var(--text-muted);
  }
</style>
