<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import SafeMarkdown from "./SafeMarkdown.svelte";
  import {
    createOutput,
    deleteOutput,
    formatApiError,
    formatDateTime,
    getOutput,
    listOutputs,
    OUTPUT_TYPE_LABELS,
    OUTPUT_VISIBILITY_LABELS,
    updateOutput,
    type AuthUser,
    type OutputItem,
    type OutputType,
    type OutputVisibility,
  } from "../lib/api";

  interface Props {
    currentUser: AuthUser;
    initialOutputId?: string | null;
    onConsumeInitialOutput?: () => void;
  }

  let { currentUser, initialOutputId = null, onConsumeInitialOutput }: Props =
    $props();

  let searchQuery = $state("");
  let visibilityFilter = $state<OutputVisibility | "">("");

  let outputs = $state<OutputItem[]>([]);
  let loading = $state(false);
  let listError = $state<string | null>(null);

  let selectedId = $state<string | null>(null);
  let selectedOutput = $state<OutputItem | null>(null);
  let detailLoading = $state(false);
  let detailError = $state<string | null>(null);
  let notice = $state<string | null>(null);
  let copiedId = $state<string | null>(null);

  // Create / Edit modal
  let editorDialog = $state<HTMLDialogElement | null>(null);
  let editingId = $state<string | null>(null);
  let formTitle = $state("");
  let formType = $state<OutputType>("document");
  let formVisibility = $state<OutputVisibility>("club");
  let formContentMd = $state("");
  let editorTab = $state<"write" | "preview">("write");
  let saving = $state(false);
  let saveError = $state<string | null>(null);
  let deleting = $state(false);

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  function visibilityBadgeClass(v: OutputVisibility): string {
    switch (v) {
      case "public_link":
        return "badge-ok";
      case "club":
        return "badge-accent";
      case "workspace":
        return "badge-info";
      case "private":
        return "badge";
    }
  }

  async function loadOutputs() {
    loading = true;
    listError = null;
    try {
      const res = await listOutputs({
        q: searchQuery,
        visibility: visibilityFilter,
      });
      outputs = res.outputs;
      if (selectedId) {
        const refreshed = res.outputs.find((o) => o.id === selectedId);
        if (refreshed) {
          selectedOutput = refreshed;
        }
      }
    } catch (err) {
      listError = formatApiError(err, "成果物一覧の取得に失敗しました。");
    } finally {
      loading = false;
    }
  }

  function scheduleSearch() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      void loadOutputs();
    }, 240);
  }

  async function openOutput(id: string) {
    selectedId = id;
    detailLoading = true;
    detailError = null;
    notice = null;
    try {
      const res = await getOutput(id);
      selectedOutput = res.output;
    } catch (err) {
      detailError = formatApiError(err, "成果物の取得に失敗しました。");
      selectedOutput = null;
    } finally {
      detailLoading = false;
    }
  }

  function openCreateModal() {
    editingId = null;
    formTitle = "";
    formType = "document";
    formVisibility = currentUser.role === "alumni" ? "private" : "club";
    formContentMd = "";
    editorTab = "write";
    saveError = null;
    if (editorDialog && !editorDialog.open) {
      editorDialog.showModal();
    }
  }

  function openEditModal(item: OutputItem) {
    editingId = item.id;
    formTitle = item.title;
    formType = item.outputType;
    formVisibility = item.visibility;
    formContentMd = item.contentMd;
    editorTab = "write";
    saveError = null;
    if (editorDialog && !editorDialog.open) {
      editorDialog.showModal();
    }
  }

  function closeModal() {
    if (editorDialog?.open) {
      editorDialog.close();
    }
  }

  async function handleSave(event: SubmitEvent) {
    event.preventDefault();
    if (saving) return;

    const title = formTitle.trim();
    const contentMd = formContentMd.trim();
    if (!title || !contentMd) {
      saveError = "タイトルと Markdown 本文を入力してください。";
      return;
    }

    saving = true;
    saveError = null;
    notice = null;
    try {
      if (editingId) {
        const res = await updateOutput(editingId, {
          title,
          contentMd,
          outputType: formType,
          visibility: formVisibility,
        });
        selectedOutput = res.output;
        selectedId = res.output.id;
        notice = "成果物を更新しました（DLP検査済み）。";
      } else {
        const res = await createOutput({
          title,
          contentMd,
          outputType: formType,
          visibility: formVisibility,
        });
        selectedOutput = res.output;
        selectedId = res.output.id;
        notice = "成果物を作成しました（DLP検査済み）。";
      }
      closeModal();
      await loadOutputs();
    } catch (err) {
      saveError = formatApiError(err, "成果物の保存に失敗しました。");
    } finally {
      saving = false;
    }
  }

  async function handleQuickVisibilityChange(
    item: OutputItem,
    next: OutputVisibility,
  ) {
    if (!item.canEdit || item.visibility === next) return;
    detailError = null;
    notice = null;
    try {
      const res = await updateOutput(item.id, { visibility: next });
      selectedOutput = res.output;
      notice = `公開範囲を「${OUTPUT_VISIBILITY_LABELS[next]}」に変更しました。`;
      await loadOutputs();
    } catch (err) {
      detailError = formatApiError(err, "公開範囲の変更に失敗しました。");
    }
  }

  async function handleDelete(item: OutputItem) {
    if (deleting) return;
    if (!window.confirm(`成果物「${item.title}」を削除しますか？`)) {
      return;
    }
    deleting = true;
    detailError = null;
    notice = null;
    try {
      await deleteOutput(item.id);
      selectedOutput = null;
      selectedId = null;
      notice = `「${item.title}」を削除しました。`;
      await loadOutputs();
    } catch (err) {
      detailError = formatApiError(err, "削除に失敗しました。");
    } finally {
      deleting = false;
    }
  }

  async function copyMarkdown(item: OutputItem) {
    try {
      await navigator.clipboard.writeText(item.contentMd);
      copiedId = item.id;
      setTimeout(() => {
        if (copiedId === item.id) copiedId = null;
      }, 2000);
    } catch {
      copiedId = null;
    }
  }

  function downloadMarkdown(item: OutputItem) {
    const safeName =
      item.title
        .replace(/[\\/:*?"<>|]+/g, "_")
        .trim()
        .slice(0, 60) || "output";
    const blob = new Blob([item.contentMd], {
      type: "text/markdown;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${safeName}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  $effect(() => {
    if (initialOutputId) {
      const target = initialOutputId;
      onConsumeInitialOutput?.();
      void openOutput(target);
    }
  });

  onMount(() => {
    void loadOutputs();
  });

  onDestroy(() => {
    if (debounceTimer) clearTimeout(debounceTimer);
  });
</script>

<section class="outputs-view">
  <header class="view-header">
    <div>
      <h2>Outputs — 成果物・議事録・チェックリスト</h2>
      <p class="view-sub">
        Gatekeeper 承認や手動作成で保存された Markdown 成果物を、可視性範囲（workspace / club / public）ごとに管理・共有します。
      </p>
    </div>
    <button
      type="button"
      class="btn btn-primary btn-sm"
      onclick={openCreateModal}
    >
      + 新規成果物を作成
    </button>
  </header>

  <form
    class="search-bar"
    onsubmit={(e) => {
      e.preventDefault();
      void loadOutputs();
    }}
  >
    <div class="search-grow">
      <label class="sr-only" for="out-search">成果物を検索</label>
      <input
        id="out-search"
        class="input"
        type="search"
        bind:value={searchQuery}
        oninput={scheduleSearch}
        placeholder="タイトル・本文キーワードで検索..."
      />
    </div>

    <label class="sr-only" for="out-vis">公開範囲フィルタ</label>
    <select
      id="out-vis"
      class="select compact-select"
      bind:value={visibilityFilter}
      onchange={() => loadOutputs()}
    >
      <option value="">すべての公開範囲</option>
      <option value="club">部内共有 (club)</option>
      <option value="workspace">ワークスペース限定 (workspace)</option>
      <option value="public_link">公開 (public)</option>
      <option value="private">自分のみ (private)</option>
    </select>

    <button type="submit" class="btn btn-sm" disabled={loading}>更新</button>
  </form>

  {#if listError}
    <div class="alert alert-danger" role="alert">{listError}</div>
  {/if}
  {#if notice}
    <div class="alert alert-ok" role="status">{notice}</div>
  {/if}

  <div class="split-layout">
    <div class="output-list" aria-label="成果物一覧">
      {#if loading && outputs.length === 0}
        <div class="empty-box">成果物を読み込んでいます...</div>
      {:else if outputs.length === 0}
        <div class="empty-box">
          表示できる成果物がまだありません。ワークスペースでの Gatekeeper 提案承認、または新規作成から追加できます。
        </div>
      {:else}
        {#each outputs as item (item.id)}
          <button
            type="button"
            class={["output-card", selectedId === item.id && "selected"]}
            onclick={() => openOutput(item.id)}
          >
            <div class="output-card-head">
              <strong>{item.title}</strong>
              <span class={["badge", visibilityBadgeClass(item.visibility)]}>
                {OUTPUT_VISIBILITY_LABELS[item.visibility]}
              </span>
            </div>
            <div class="output-card-meta">
              <span class="badge">{OUTPUT_TYPE_LABELS[item.outputType]}</span>
              <span class="muted">
                {item.createdByHandle ?? item.createdBy.slice(0, 8)}
              </span>
              <span class="mono muted">{formatDateTime(item.updatedAt)}</span>
            </div>
          </button>
        {/each}
      {/if}
    </div>

    <article class="output-detail-pane">
      {#if detailLoading}
        <div class="empty-box">成果物を読み込んでいます...</div>
      {:else if detailError}
        <div class="alert alert-danger" role="alert">{detailError}</div>
      {:else if selectedOutput}
        <header class="detail-head">
          <div>
            <div class="detail-badges">
              <span class="badge">
                {OUTPUT_TYPE_LABELS[selectedOutput.outputType]}
              </span>
              <span
                class={[
                  "badge",
                  visibilityBadgeClass(selectedOutput.visibility),
                ]}
              >
                {OUTPUT_VISIBILITY_LABELS[selectedOutput.visibility]}
              </span>
            </div>
            <h3>{selectedOutput.title}</h3>
            <p class="detail-meta">
              作成者: {selectedOutput.createdByHandle ??
                selectedOutput.createdBy.slice(0, 8)} · 更新: {formatDateTime(
                selectedOutput.updatedAt,
              )}
            </p>
          </div>

          <div class="detail-actions">
            <button
              type="button"
              class="btn btn-sm"
              onclick={() => selectedOutput && copyMarkdown(selectedOutput)}
            >
              {copiedId === selectedOutput.id ? "コピー済み" : "コピー"}
            </button>
            <button
              type="button"
              class="btn btn-sm"
              onclick={() => selectedOutput && downloadMarkdown(selectedOutput)}
            >
              .md 保存
            </button>
            {#if selectedOutput.canEdit}
              <button
                type="button"
                class="btn btn-sm"
                onclick={() => selectedOutput && openEditModal(selectedOutput)}
              >
                編集
              </button>
              <button
                type="button"
                class="btn btn-danger btn-sm"
                disabled={deleting}
                onclick={() => selectedOutput && handleDelete(selectedOutput)}
              >
                削除
              </button>
            {/if}
          </div>
        </header>

        {#if selectedOutput.canEdit}
          <div class="quick-vis-bar">
            <label for="quick-vis-select">公開範囲を切替:</label>
            <select
              id="quick-vis-select"
              class="select compact-select"
              value={selectedOutput.visibility}
              onchange={(e) => {
                const val = (e.currentTarget as HTMLSelectElement)
                  .value as OutputVisibility;
                if (selectedOutput) {
                  void handleQuickVisibilityChange(selectedOutput, val);
                }
              }}
            >
              <option value="private">自分のみ (private)</option>
              {#if selectedOutput.workspaceId}
                <option value="workspace">ワークスペース限定 (workspace)</option>
              {/if}
              {#if currentUser.role !== "alumni"}
                <option value="club">部内共有 (club)</option>
              {/if}
              <option value="public_link">公開 (public)</option>
            </select>
          </div>
        {/if}

        <div class="detail-body">
          <SafeMarkdown content={selectedOutput.contentMd} />
        </div>
      {:else}
        <div class="empty-box">
          左の一覧から成果物を選択するとプレビュー・コピー・Markdown ダウンロードができます。
        </div>
      {/if}
    </article>
  </div>
</section>

<!-- Create / Edit Output Modal -->
<dialog
  bind:this={editorDialog}
  class="modal-dialog"
  aria-labelledby="out-modal-title"
  onclick={(e) => {
    if (e.target === editorDialog) closeModal();
  }}
>
  <div class="modal-inner">
    <header class="modal-header">
      <h3 id="out-modal-title">
        {editingId ? "成果物を編集" : "新規成果物を作成"}
      </h3>
      <button type="button" class="btn btn-ghost btn-sm" onclick={closeModal}>
        ✕ 閉じる
      </button>
    </header>

    <form class="modal-form" onsubmit={handleSave}>
      {#if saveError}
        <div class="alert alert-danger" role="alert">{saveError}</div>
      {/if}

      <div class="field">
        <label for="out-title">タイトル</label>
        <input
          id="out-title"
          class="input"
          type="text"
          required
          bind:value={formTitle}
          placeholder="例: 文化祭デモ手順チェックリスト"
        />
      </div>

      <div class="form-row-2">
        <div class="field">
          <label for="out-type">種別</label>
          <select id="out-type" class="select" bind:value={formType}>
            <option value="document">ドキュメント</option>
            <option value="summary">要約</option>
            <option value="report">レポート</option>
            <option value="checklist">チェックリスト</option>
          </select>
        </div>

        <div class="field">
          <label for="out-visibility">公開範囲</label>
          <select id="out-visibility" class="select" bind:value={formVisibility}>
            <option value="private">自分のみ (private)</option>
            {#if currentUser.role !== "alumni"}
              <option value="club">部内共有 (club)</option>
            {/if}
            <option value="public_link">公開・OB含む (public)</option>
          </select>
        </div>
      </div>

      <div class="field">
        <div class="md-editor-head">
          <label for="out-body">本文（Markdown）</label>
          <div class="preview-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={editorTab === "write"}
              class={["btn btn-sm", editorTab === "write" && "btn-primary"]}
              onclick={() => (editorTab = "write")}
            >
              編集
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={editorTab === "preview"}
              class={["btn btn-sm", editorTab === "preview" && "btn-primary"]}
              onclick={() => (editorTab = "preview")}
            >
              プレビュー
            </button>
          </div>
        </div>

        {#if editorTab === "write"}
          <textarea
            id="out-body"
            class="textarea mono"
            rows="11"
            required
            bind:value={formContentMd}
            placeholder="# 成果物タイトル&#10;- 項目 1&#10;- 項目 2"
          ></textarea>
        {:else}
          <div class="md-preview-box">
            {#if formContentMd.trim()}
              <SafeMarkdown content={formContentMd} />
            {:else}
              <p class="field-hint">プレビューする本文がまだありません。</p>
            {/if}
          </div>
        {/if}
      </div>

      <footer class="modal-footer">
        <button
          type="button"
          class="btn"
          onclick={closeModal}
          disabled={saving}
        >
          キャンセル
        </button>
        <button type="submit" class="btn btn-primary" disabled={saving}>
          {saving ? "保存中..." : editingId ? "更新を保存" : "成果物を保存"}
        </button>
      </footer>
    </form>
  </div>
</dialog>

<style>
  .outputs-view {
    width: 100%;
    max-width: 1180px;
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

  .search-bar {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    align-items: center;
  }

  .search-grow {
    flex: 1 1 260px;
  }

  .compact-select {
    width: auto;
    min-width: 175px;
  }

  .split-layout {
    display: grid;
    grid-template-columns: minmax(280px, 360px) 1fr;
    gap: 16px;
    align-items: start;
  }

  .output-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .output-card {
    text-align: left;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elevated);
    padding: 14px;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    gap: 8px;
    transition:
      border-color 0.15s ease,
      background-color 0.15s ease;
  }

  .output-card:hover {
    border-color: var(--border-strong);
    background: var(--bg-hover);
  }

  .output-card.selected {
    border-color: var(--accent);
    background: var(--accent-soft);
  }

  .output-card-head {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 8px;
  }

  .output-card-head strong {
    font-size: 0.94rem;
    line-height: 1.35;
  }

  .output-card-meta {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    font-size: 0.76rem;
  }

  .muted {
    color: var(--text-muted);
  }

  .output-detail-pane {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elevated);
    padding: 20px;
    min-height: 360px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .detail-head {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
    flex-wrap: wrap;
    border-bottom: 1px solid var(--border);
    padding-bottom: 14px;
  }

  .detail-badges {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
    margin-bottom: 6px;
  }

  .detail-head h3 {
    margin: 0 0 4px;
    font-size: 1.2rem;
  }

  .detail-meta {
    margin: 0;
    font-size: 0.8rem;
    color: var(--text-muted);
  }

  .detail-actions {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
  }

  .quick-vis-bar {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    font-size: 0.82rem;
    color: var(--text-muted);
    padding: 8px 12px;
    border-radius: var(--radius-sm);
    background: var(--bg-subtle);
    border: 1px solid var(--border);
  }

  .detail-body {
    padding-top: 2px;
  }

  .empty-box {
    border: 1px dashed var(--border);
    border-radius: var(--radius);
    padding: 32px 20px;
    text-align: center;
    color: var(--text-muted);
    font-size: 0.88rem;
  }

  /* Modal */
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

  .md-editor-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }

  .preview-tabs {
    display: flex;
    gap: 6px;
  }

  .md-preview-box {
    min-height: 220px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg);
    padding: 14px;
  }

  .modal-footer {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    border-top: 1px solid var(--border);
    padding-top: 12px;
  }

  @media (max-width: 860px) {
    .split-layout {
      grid-template-columns: 1fr;
    }

    .form-row-2 {
      grid-template-columns: 1fr;
    }
  }
</style>
