<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import SafeMarkdown from "./SafeMarkdown.svelte";
  import {
    CONTEXT_SENSITIVITY_LABELS,
    createKnowledge,
    deleteKnowledge,
    formatApiError,
    formatDateTime,
    getKnowledge,
    KNOWLEDGE_STATUS_LABELS,
    listKnowledge,
    updateKnowledge,
    type AuthUser,
    type ContextSensitivity,
    type KnowledgeDocDetail,
    type KnowledgeDocSummary,
    type KnowledgeStatus,
  } from "../lib/api";

  interface Props {
    currentUser: AuthUser;
    initialDocId?: string | null;
    onConsumeInitialDoc?: () => void;
  }

  let { currentUser, initialDocId = null, onConsumeInitialDoc }: Props =
    $props();

  const canCreate = $derived(currentUser.role !== "alumni");

  // Search & filter state
  let searchQuery = $state("");
  let tagFilter = $state("");
  let sensitivityFilter = $state<ContextSensitivity | "">("");
  let statusFilter = $state<KnowledgeStatus | "">("");

  let docs = $state<KnowledgeDocSummary[]>([]);
  let total = $state(0);
  let usedFts = $state(false);
  let loading = $state(false);
  let listError = $state<string | null>(null);

  // Selected article detail
  let selectedId = $state<string | null>(null);
  let selectedDoc = $state<KnowledgeDocDetail | null>(null);
  let detailLoading = $state(false);
  let detailError = $state<string | null>(null);
  let actionNotice = $state<string | null>(null);

  // Create / Edit dialog
  let editorDialog = $state<HTMLDialogElement | null>(null);
  let editingId = $state<string | null>(null);
  let formTitle = $state("");
  let formSlug = $state("");
  let formTags = $state("");
  let formSensitivity = $state<ContextSensitivity>("internal_club");
  let formStatus = $state<KnowledgeStatus>("published");
  let formBodyMd = $state("");
  let editorPreviewTab = $state<"write" | "preview">("write");
  let saving = $state(false);
  let saveError = $state<string | null>(null);
  let deleting = $state(false);

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  async function loadDocs() {
    loading = true;
    listError = null;
    try {
      const res = await listKnowledge({
        q: searchQuery,
        tag: tagFilter,
        sensitivity:
          currentUser.role === "alumni" ? "public" : sensitivityFilter,
        status: statusFilter,
        limit: 50,
        offset: 0,
      });
      docs = res.docs;
      total = res.total;
      usedFts = res.usedFts;
    } catch (err) {
      listError = formatApiError(err, "ナレッジ一覧の取得に失敗しました。");
    } finally {
      loading = false;
    }
  }

  function scheduleSearch() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      void loadDocs();
    }, 260);
  }

  async function openDoc(id: string) {
    selectedId = id;
    detailLoading = true;
    detailError = null;
    actionNotice = null;
    try {
      const res = await getKnowledge(id);
      selectedDoc = res.doc;
    } catch (err) {
      detailError = formatApiError(err, "ナレッジ記事の取得に失敗しました。");
      selectedDoc = null;
    } finally {
      detailLoading = false;
    }
  }

  function openCreateDialog() {
    editingId = null;
    formTitle = "";
    formSlug = "";
    formTags = "";
    formSensitivity = "internal_club";
    formStatus = "published";
    formBodyMd = "";
    editorPreviewTab = "write";
    saveError = null;
    if (editorDialog && !editorDialog.open) {
      editorDialog.showModal();
    }
  }

  function openEditDialog(doc: KnowledgeDocDetail) {
    editingId = doc.id;
    formTitle = doc.title;
    formSlug = doc.slug;
    formTags = doc.tags.join(", ");
    formSensitivity = doc.sensitivity;
    formStatus = doc.status;
    formBodyMd = doc.bodyMd;
    editorPreviewTab = "write";
    saveError = null;
    if (editorDialog && !editorDialog.open) {
      editorDialog.showModal();
    }
  }

  function closeEditorDialog() {
    if (editorDialog?.open) {
      editorDialog.close();
    }
  }

  function parseTagInput(raw: string): string[] {
    return raw
      .split(/[,、\s]+/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0);
  }

  async function handleSaveDoc(event: SubmitEvent) {
    event.preventDefault();
    if (saving) return;

    const title = formTitle.trim();
    const bodyMd = formBodyMd.trim();
    if (!title || !bodyMd) {
      saveError = "タイトルと本文（Markdown）を入力してください。";
      return;
    }

    const tags = parseTagInput(formTags);
    saving = true;
    saveError = null;
    actionNotice = null;
    try {
      if (editingId) {
        const res = await updateKnowledge(editingId, {
          title,
          bodyMd,
          tags,
          sensitivity: formSensitivity,
          status: formStatus,
        });
        selectedDoc = res.doc;
        selectedId = res.doc.id;
        actionNotice = "ナレッジ記事を更新しました（DLP検査・FTS5インデックス更新済み）。";
      } else {
        const res = await createKnowledge({
          slug: formSlug.trim() || undefined,
          title,
          bodyMd,
          tags,
          sensitivity: formSensitivity,
          status: formStatus,
        });
        selectedDoc = res.doc;
        selectedId = res.doc.id;
        actionNotice = "新しいナレッジ記事を作成しました（DLP検査・FTS5登録済み）。";
      }
      closeEditorDialog();
      await loadDocs();
    } catch (err) {
      saveError = formatApiError(err, "ナレッジの保存に失敗しました。");
    } finally {
      saving = false;
    }
  }

  async function handleDeleteDoc(doc: KnowledgeDocDetail) {
    if (deleting) return;
    if (!window.confirm(`「${doc.title}」を削除しますか？この操作は元に戻せません。`)) {
      return;
    }
    deleting = true;
    detailError = null;
    actionNotice = null;
    try {
      await deleteKnowledge(doc.id);
      selectedDoc = null;
      selectedId = null;
      actionNotice = `「${doc.title}」を削除しました。`;
      await loadDocs();
    } catch (err) {
      detailError = formatApiError(err, "記事の削除に失敗しました。");
    } finally {
      deleting = false;
    }
  }

  $effect(() => {
    if (initialDocId) {
      const target = initialDocId;
      onConsumeInitialDoc?.();
      void openDoc(target);
    }
  });

  onMount(() => {
    void loadDocs();
  });

  onDestroy(() => {
    if (debounceTimer) clearTimeout(debounceTimer);
  });
</script>

<section class="knowledge-view">
  <header class="view-header">
    <div>
      <h2>Knowledge — 部内ナレッジベース (D1 FTS5)</h2>
      <p class="view-sub">
        環境構築手順・引き継ぎ資料・部則を D1 FTS5 全文検索と DLP 保護付きで管理します。
      </p>
    </div>
    {#if canCreate}
      <button type="button" class="btn btn-primary btn-sm" onclick={openCreateDialog}>
        + 新規ナレッジ作成
      </button>
    {/if}
  </header>

  <form
    class="search-bar"
    onsubmit={(e) => {
      e.preventDefault();
      void loadDocs();
    }}
  >
    <div class="search-grow">
      <label class="sr-only" for="kn-search">ナレッジを全文検索</label>
      <input
        id="kn-search"
        class="input"
        type="search"
        bind:value={searchQuery}
        oninput={scheduleSearch}
        placeholder="キーワードで D1 FTS5 全文検索（例: 文化祭 GitHub 環境構築）..."
      />
    </div>

    <div class="tag-input-wrap">
      <label class="sr-only" for="kn-tag">タグ・カテゴリ</label>
      <input
        id="kn-tag"
        class="input"
        type="text"
        bind:value={tagFilter}
        oninput={scheduleSearch}
        placeholder="タグ / カテゴリ"
      />
    </div>

    {#if currentUser.role !== "alumni"}
      <label class="sr-only" for="kn-sens">公開範囲</label>
      <select
        id="kn-sens"
        class="select compact-select"
        bind:value={sensitivityFilter}
        onchange={() => loadDocs()}
      >
        <option value="">すべての範囲</option>
        <option value="internal_club">部内限定 (internal_club)</option>
        <option value="public">公開 (public)</option>
      </select>

      <label class="sr-only" for="kn-status">ステータス</label>
      <select
        id="kn-status"
        class="select compact-select"
        bind:value={statusFilter}
        onchange={() => loadDocs()}
      >
        <option value="">すべての状態</option>
        <option value="published">公開中</option>
        <option value="draft">下書き</option>
        <option value="archived">アーカイブ</option>
      </select>
    {:else}
      <span class="badge badge-info">OB/OG: 公開ナレッジのみ表示</span>
    {/if}

    <button type="submit" class="btn btn-sm" disabled={loading}>検索</button>
  </form>

  {#if listError}
    <div class="alert alert-danger" role="alert">{listError}</div>
  {/if}
  {#if actionNotice}
    <div class="alert alert-ok" role="status">{actionNotice}</div>
  {/if}

  <div class="meta-strip">
    <span>{total} 件のナレッジ</span>
    {#if usedFts}
      <span class="badge badge-accent">FTS5 BM25 全文検索ヒット</span>
    {/if}
  </div>

  <div class="split-layout">
    <div class="doc-list" aria-label="ナレッジ一覧">
      {#if loading && docs.length === 0}
        <div class="empty-box">ナレッジを読み込んでいます...</div>
      {:else if docs.length === 0}
        <div class="empty-box">
          該当するナレッジがありません。
          {#if canCreate}
            <div class="empty-cta">
              <button
                type="button"
                class="btn btn-primary btn-sm"
                onclick={openCreateDialog}
              >
                最初のナレッジを作成
              </button>
            </div>
          {/if}
        </div>
      {:else}
        {#each docs as doc (doc.id)}
          <button
            type="button"
            class={["doc-card", selectedId === doc.id && "selected"]}
            onclick={() => openDoc(doc.id)}
          >
            <div class="doc-card-head">
              <strong>{doc.title}</strong>
              <span
                class={[
                  "badge",
                  doc.sensitivity === "public" ? "badge-ok" : "badge-accent",
                ]}
              >
                {CONTEXT_SENSITIVITY_LABELS[doc.sensitivity]}
              </span>
            </div>
            {#if doc.snippet}
              <p class="doc-snippet">{doc.snippet}</p>
            {/if}
            <div class="doc-card-foot">
              <div class="tag-row">
                {#if doc.status !== "published"}
                  <span class="badge badge-warn">
                    {KNOWLEDGE_STATUS_LABELS[doc.status]}
                  </span>
                {/if}
                {#each doc.tags as tag (tag)}
                  <span class="tag-chip">#{tag}</span>
                {/each}
              </div>
              <span class="doc-time mono">{formatDateTime(doc.updatedAt)}</span>
            </div>
          </button>
        {/each}
      {/if}
    </div>

    <article class="doc-detail-pane">
      {#if detailLoading}
        <div class="empty-box">記事を読み込んでいます...</div>
      {:else if detailError}
        <div class="alert alert-danger" role="alert">{detailError}</div>
      {:else if selectedDoc}
        <header class="detail-head">
          <div>
            <div class="detail-badges">
              <span
                class={[
                  "badge",
                  selectedDoc.sensitivity === "public"
                    ? "badge-ok"
                    : "badge-accent",
                ]}
              >
                {CONTEXT_SENSITIVITY_LABELS[selectedDoc.sensitivity]}
              </span>
              <span class="badge">
                {KNOWLEDGE_STATUS_LABELS[selectedDoc.status]}
              </span>
              <span class="mono slug-text">/{selectedDoc.slug}</span>
            </div>
            <h3>{selectedDoc.title}</h3>
            <p class="detail-meta">
              作成: {selectedDoc.authorHandle ?? selectedDoc.authorId.slice(0, 8)} ·
              更新: {formatDateTime(selectedDoc.updatedAt)}
            </p>
            {#if selectedDoc.tags.length > 0}
              <div class="tag-row">
                {#each selectedDoc.tags as tag (tag)}
                  <button
                    type="button"
                    class="tag-chip clickable"
                    onclick={() => {
                      tagFilter = tag;
                      void loadDocs();
                    }}
                  >
                    #{tag}
                  </button>
                {/each}
              </div>
            {/if}
          </div>

          {#if selectedDoc.canEdit}
            <div class="detail-actions">
              <button
                type="button"
                class="btn btn-sm"
                onclick={() => selectedDoc && openEditDialog(selectedDoc)}
              >
                編集
              </button>
              <button
                type="button"
                class="btn btn-danger btn-sm"
                disabled={deleting}
                onclick={() => selectedDoc && handleDeleteDoc(selectedDoc)}
              >
                {deleting ? "削除中..." : "削除"}
              </button>
            </div>
          {/if}
        </header>

        <div class="detail-body">
          <SafeMarkdown content={selectedDoc.bodyMd} />
        </div>
      {:else}
        <div class="empty-box">
          左の一覧からナレッジ記事を選択すると、ここに安全にフォーマットされた本文が表示されます。
        </div>
      {/if}
    </article>
  </div>
</section>

<!-- Create / Edit Knowledge Modal -->
<dialog
  bind:this={editorDialog}
  class="modal-dialog"
  aria-labelledby="kn-modal-title"
  onclick={(e) => {
    if (e.target === editorDialog) closeEditorDialog();
  }}
>
  <div class="modal-inner">
    <header class="modal-header">
      <h3 id="kn-modal-title">
        {editingId ? "ナレッジ記事を編集" : "新規ナレッジを作成"}
      </h3>
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        onclick={closeEditorDialog}
      >
        ✕ 閉じる
      </button>
    </header>

    <form class="modal-form" onsubmit={handleSaveDoc}>
      {#if saveError}
        <div class="alert alert-danger" role="alert">{saveError}</div>
      {/if}

      <div class="alert alert-info">
        保存前にサーバーサイド DLP（登録済み実名・連絡先・学籍番号チェック）が自動実行されます。個人情報は記載しないでください。
      </div>

      <div class="field">
        <label for="kn-form-title">タイトル</label>
        <input
          id="kn-form-title"
          class="input"
          type="text"
          required
          bind:value={formTitle}
          placeholder="例: 文化祭展示リポジトリのセットアップ手順"
        />
      </div>

      <div class="form-row-2">
        {#if !editingId}
          <div class="field">
            <label for="kn-form-slug">スラッグ（任意・自動生成可）</label>
            <input
              id="kn-form-slug"
              class="input mono"
              type="text"
              bind:value={formSlug}
              placeholder="例: festival-setup-guide"
            />
          </div>
        {/if}

        <div class="field">
          <label for="kn-form-tags">タグ / カテゴリ（カンマ区切り）</label>
          <input
            id="kn-form-tags"
            class="input"
            type="text"
            bind:value={formTags}
            placeholder="例: 文化祭, github, setup"
          />
        </div>
      </div>

      <div class="form-row-2">
        <div class="field">
          <label for="kn-form-sens">機密・公開範囲</label>
          <select
            id="kn-form-sens"
            class="select"
            bind:value={formSensitivity}
          >
            <option value="internal_club">部内限定 (internal_club · OB閲覧不可)</option>
            <option value="public">公開 (public · OB含む全員閲覧可)</option>
          </select>
        </div>

        <div class="field">
          <label for="kn-form-status">ステータス</label>
          <select id="kn-form-status" class="select" bind:value={formStatus}>
            <option value="published">公開中 (published)</option>
            <option value="draft">下書き (draft)</option>
            <option value="archived">アーカイブ (archived)</option>
          </select>
        </div>
      </div>

      <div class="field">
        <div class="md-editor-head">
          <label for="kn-form-body">本文（Markdown）</label>
          <div class="preview-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={editorPreviewTab === "write"}
              class={["btn btn-sm", editorPreviewTab === "write" && "btn-primary"]}
              onclick={() => (editorPreviewTab = "write")}
            >
              編集
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={editorPreviewTab === "preview"}
              class={["btn btn-sm", editorPreviewTab === "preview" && "btn-primary"]}
              onclick={() => (editorPreviewTab = "preview")}
            >
              プレビュー
            </button>
          </div>
        </div>

        {#if editorPreviewTab === "write"}
          <textarea
            id="kn-form-body"
            class="textarea mono"
            rows="11"
            required
            bind:value={formBodyMd}
            placeholder="## 概要&#10;Markdown 形式で記述してください..."
          ></textarea>
        {:else}
          <div class="md-preview-box">
            {#if formBodyMd.trim()}
              <SafeMarkdown content={formBodyMd} />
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
          onclick={closeEditorDialog}
          disabled={saving}
        >
          キャンセル
        </button>
        <button type="submit" class="btn btn-primary" disabled={saving}>
          {saving ? "保存中..." : editingId ? "更新を保存" : "ナレッジを作成"}
        </button>
      </footer>
    </form>
  </div>
</dialog>

<style>
  .knowledge-view {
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

  .tag-input-wrap {
    flex: 0 1 165px;
  }

  .compact-select {
    width: auto;
    min-width: 150px;
  }

  .meta-strip {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 0.82rem;
    color: var(--text-muted);
  }

  .split-layout {
    display: grid;
    grid-template-columns: minmax(280px, 370px) 1fr;
    gap: 16px;
    align-items: start;
  }

  .doc-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .doc-card {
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

  .doc-card:hover {
    border-color: var(--border-strong);
    background: var(--bg-hover);
  }

  .doc-card.selected {
    border-color: var(--accent);
    background: var(--accent-soft);
  }

  .doc-card-head {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 8px;
  }

  .doc-card-head strong {
    font-size: 0.94rem;
    line-height: 1.35;
  }

  .doc-snippet {
    margin: 0;
    font-size: 0.82rem;
    color: var(--text-muted);
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  .doc-card-foot {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .tag-row {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }

  .tag-chip {
    font-size: 0.72rem;
    padding: 1px 7px;
    border-radius: 999px;
    background: var(--bg-subtle);
    border: 1px solid var(--border);
    color: var(--text-muted);
  }

  .tag-chip.clickable {
    cursor: pointer;
  }

  .tag-chip.clickable:hover {
    border-color: var(--accent);
    color: var(--accent);
  }

  .doc-time {
    font-size: 0.72rem;
    color: var(--text-muted);
  }

  .doc-detail-pane {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elevated);
    padding: 20px;
    min-height: 360px;
    display: flex;
    flex-direction: column;
    gap: 16px;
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
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    margin-bottom: 6px;
  }

  .slug-text {
    font-size: 0.76rem;
    color: var(--text-muted);
  }

  .detail-head h3 {
    margin: 0 0 4px;
    font-size: 1.2rem;
  }

  .detail-meta {
    margin: 0 0 8px;
    font-size: 0.8rem;
    color: var(--text-muted);
  }

  .detail-actions {
    display: flex;
    gap: 8px;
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

  .empty-cta {
    margin-top: 12px;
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
