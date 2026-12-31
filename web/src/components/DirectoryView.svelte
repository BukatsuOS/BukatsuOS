<script lang="ts">
  import { onMount } from "svelte";
  import {
    createCategoryGrant,
    createInvite,
    DEFAULT_PII_FIELD_TEMPLATES,
    formatApiError,
    formatDateTime,
    getMemberDetail,
    listCategoryGrants,
    listDirectoryCategories,
    listDirectoryMembers,
    listInvites,
    revokeCategoryGrant,
    revokeInvite,
    ROLE_LABELS,
    SENSITIVITY_LABELS,
    STATUS_LABELS,
    upsertMemberPii,
    type AuthUser,
    type CategoryGrantView,
    type ClubRole,
    type CreateInviteResponse,
    type DirectoryCategoryView,
    type InviteSummary,
    type MemberCategoryData,
    type MemberDetailResponse,
    type PublicMemberProfile,
    type UserPermissions,
  } from "../lib/api";

  interface Props {
    currentUser: AuthUser;
    permissions: UserPermissions;
  }

  let { currentUser, permissions }: Props = $props();

  type SubTab = "members" | "invites" | "grants";
  let activeTab = $state<SubTab>("members");

  // -------------------------------------------------------------------------
  // Members Directory State
  // -------------------------------------------------------------------------
  let members = $state<PublicMemberProfile[]>([]);
  let categories = $state<DirectoryCategoryView[]>([]);
  let membersLoading = $state(false);
  let membersError = $state<string | null>(null);

  let searchQuery = $state("");
  let roleFilter = $state<ClubRole | "">("");
  let statusFilter = $state<"active" | "alumni" | "suspended" | "">("");

  // Member Detail Modal (<dialog>)
  let dialogEl = $state<HTMLDialogElement | null>(null);
  let selectedMemberId = $state<string | null>(null);
  let memberDetail = $state<MemberDetailResponse | null>(null);
  let detailLoading = $state(false);
  let detailError = $state<string | null>(null);
  let detailNotice = $state<string | null>(null);

  // Inline Category Edit State
  interface EditableField {
    uid: string;
    fieldKey: string;
    fieldLabel: string;
    value: string;
    placeholder?: string;
    custom?: boolean;
  }

  let editingCategoryId = $state<string | null>(null);
  let editFields = $state<EditableField[]>([]);
  let editReason = $state("");
  let editSaving = $state(false);
  let editError = $state<string | null>(null);

  // -------------------------------------------------------------------------
  // Invites Manager State (advisor & officer)
  // -------------------------------------------------------------------------
  let invites = $state<InviteSummary[]>([]);
  let invitesLoading = $state(false);
  let invitesError = $state<string | null>(null);
  let inviteRole = $state<ClubRole>("member");
  let inviteMaxUses = $state(1);
  let inviteExpiresInHours = $state(168);
  let inviteCreating = $state(false);
  let createdInvite = $state<CreateInviteResponse | null>(null);
  let copiedInviteUrl = $state(false);
  let revokingInviteId = $state<string | null>(null);

  // -------------------------------------------------------------------------
  // Category Grants Manager State (advisor only)
  // -------------------------------------------------------------------------
  let grants = $state<CategoryGrantView[]>([]);
  let grantsLoading = $state(false);
  let grantsError = $state<string | null>(null);
  let grantSuccess = $state<string | null>(null);
  let grantUserId = $state("");
  let grantCategoryId = $state("");
  let grantCanRead = $state(true);
  let grantCanWrite = $state(false);
  let grantExpiresLocal = $state("");
  let grantReason = $state("");
  let grantSubmitting = $state(false);
  let revokingGrantId = $state<string | null>(null);

  // -------------------------------------------------------------------------
  // Derived helpers
  // -------------------------------------------------------------------------
  const invitableRoles = $derived<ClubRole[]>(
    permissions.canInviteAdvisor
      ? ["member", "officer", "alumni", "advisor"]
      : ["member", "alumni"],
  );

  const nonPublicCategories = $derived(
    categories.filter((c) => c.sensitivity !== "public"),
  );

  const officerMembers = $derived(
    members.filter((m) => m.role === "officer" && m.status === "active"),
  );

  function roleBadgeClass(role: ClubRole): string {
    switch (role) {
      case "advisor":
        return "badge-accent";
      case "officer":
        return "badge-info";
      case "member":
        return "badge-ok";
      case "alumni":
        return "badge";
    }
  }

  function sensitivityBadgeClass(
    sensitivity: DirectoryCategoryView["sensitivity"],
  ): string {
    switch (sensitivity) {
      case "public":
        return "badge-ok";
      case "restricted":
        return "badge-warn";
      case "confidential":
        return "badge-danger";
    }
  }

  function inviteStatusLabel(inv: InviteSummary): string {
    if (inv.revokedAt) return "無効化済";
    if (inv.usedCount >= inv.maxUses) return "上限到達";
    if (new Date(inv.expiresAt).getTime() <= Date.now()) return "期限切れ";
    return inv.active ? "有効" : "無効";
  }

  function inviteStatusClass(inv: InviteSummary): string {
    if (inv.revokedAt) return "badge-danger";
    if (inv.usedCount >= inv.maxUses) return "";
    if (new Date(inv.expiresAt).getTime() <= Date.now()) return "badge-warn";
    return inv.active ? "badge-ok" : "";
  }

  function buildInviteFullUrl(invitePath: string): string {
    if (typeof window === "undefined") return invitePath;
    return `${window.location.origin}${invitePath}`;
  }

  // -------------------------------------------------------------------------
  // Data loaders
  // -------------------------------------------------------------------------
  async function loadMembers() {
    membersLoading = true;
    membersError = null;
    try {
      const res = await listDirectoryMembers({
        q: searchQuery,
        role: roleFilter,
        status: statusFilter,
      });
      members = res.members;
    } catch (err) {
      membersError = formatApiError(err, "部員一覧の取得に失敗しました。");
    } finally {
      membersLoading = false;
    }
  }

  async function loadCategories() {
    try {
      const res = await listDirectoryCategories();
      categories = res.categories;
      if (!grantCategoryId && res.categories.length > 0) {
        const firstNonPublic = res.categories.find(
          (c) => c.sensitivity !== "public",
        );
        grantCategoryId = firstNonPublic?.id ?? res.categories[0]?.id ?? "";
      }
    } catch {
      // Categories are also returned per member detail
    }
  }

  async function loadInvites() {
    if (!permissions.canCreateInvites) return;
    invitesLoading = true;
    invitesError = null;
    try {
      const res = await listInvites();
      invites = res.invites;
    } catch (err) {
      invitesError = formatApiError(err, "招待リンク一覧の取得に失敗しました。");
    } finally {
      invitesLoading = false;
    }
  }

  async function loadGrants() {
    if (!permissions.canManageGrants) return;
    grantsLoading = true;
    grantsError = null;
    try {
      const res = await listCategoryGrants();
      grants = res.grants;
    } catch (err) {
      grantsError = formatApiError(err, "カテゴリ権限一覧の取得に失敗しました。");
    } finally {
      grantsLoading = false;
    }
  }

  function switchTab(tab: SubTab) {
    activeTab = tab;
    if (tab === "invites") {
      void loadInvites();
    } else if (tab === "grants") {
      void loadGrants();
      if (categories.length === 0) void loadCategories();
    }
  }

  // -------------------------------------------------------------------------
  // Member Detail Modal & Inline PII Edit
  // -------------------------------------------------------------------------
  async function openMemberModal(memberId: string) {
    selectedMemberId = memberId;
    memberDetail = null;
    detailError = null;
    detailNotice = null;
    editingCategoryId = null;
    editError = null;

    if (dialogEl && !dialogEl.open) {
      dialogEl.showModal();
    }

    await refreshMemberDetail(memberId);
  }

  async function refreshMemberDetail(memberId: string) {
    detailLoading = true;
    detailError = null;
    try {
      memberDetail = await getMemberDetail(memberId);
    } catch (err) {
      detailError = formatApiError(err, "部員詳細の取得に失敗しました。");
    } finally {
      detailLoading = false;
    }
  }

  function closeMemberModal() {
    if (dialogEl?.open) {
      dialogEl.close();
    }
    selectedMemberId = null;
    editingCategoryId = null;
    editError = null;
  }

  function handleDialogClick(event: MouseEvent) {
    if (event.target === dialogEl) {
      closeMemberModal();
    }
  }

  function startEditingCategory(catData: MemberCategoryData) {
    editingCategoryId = catData.category.id;
    editError = null;
    editReason = "";

    const templates = DEFAULT_PII_FIELD_TEMPLATES[catData.category.id] ?? [];
    const existingByKey = new Map(
      catData.fields.map((f) => [f.fieldKey, f] as const),
    );
    const merged: EditableField[] = [];
    const seen = new Set<string>();

    for (const tpl of templates) {
      const existing = existingByKey.get(tpl.fieldKey);
      let initialVal = existing?.value ?? "";
      if (!initialVal && catData.category.id === "public_profile" && memberDetail) {
        if (tpl.fieldKey === "handle") initialVal = memberDetail.member.handle;
        else if (tpl.fieldKey === "grade" && memberDetail.member.grade !== null) {
          initialVal = String(memberDetail.member.grade);
        } else if (tpl.fieldKey === "team" && memberDetail.member.team) {
          initialVal = memberDetail.member.team;
        } else if (
          tpl.fieldKey === "github_username" &&
          memberDetail.member.githubUsername
        ) {
          initialVal = memberDetail.member.githubUsername;
        }
      }
      merged.push({
        uid: `tpl-${tpl.fieldKey}`,
        fieldKey: tpl.fieldKey,
        fieldLabel: existing?.fieldLabel ?? tpl.fieldLabel,
        value: initialVal,
        placeholder: tpl.placeholder,
        custom: false,
      });
      seen.add(tpl.fieldKey);
    }

    for (const field of catData.fields) {
      if (!seen.has(field.fieldKey)) {
        merged.push({
          uid: `ext-${field.fieldKey}`,
          fieldKey: field.fieldKey,
          fieldLabel: field.fieldLabel,
          value: field.value,
          custom: true,
        });
      }
    }

    if (merged.length === 0) {
      merged.push({
        uid: `custom-${Date.now()}`,
        fieldKey: "",
        fieldLabel: "",
        value: "",
        custom: true,
      });
    }

    editFields = merged;
  }

  function addCustomEditField() {
    editFields = [
      ...editFields,
      {
        uid: `custom-${Date.now()}-${editFields.length}`,
        fieldKey: "",
        fieldLabel: "",
        value: "",
        custom: true,
      },
    ];
  }

  function removeEditField(uid: string) {
    editFields = editFields.filter((f) => f.uid !== uid);
  }

  function cancelEditingCategory() {
    editingCategoryId = null;
    editError = null;
    editReason = "";
  }

  async function saveCategoryFields(catData: MemberCategoryData) {
    if (!memberDetail || editSaving) return;

    const prepared: Array<{
      fieldKey: string;
      fieldLabel: string;
      value: string;
    }> = [];

    for (const row of editFields) {
      const key = row.fieldKey.trim();
      const label = row.fieldLabel.trim();
      const val = row.value.trim();
      if (!val && !row.custom) continue;
      if (!val && !key && !label) continue;
      if (!key || !label) {
        editError = "カスタム項目のキーとラベルを入力してください。";
        return;
      }
      if (!/^[a-zA-Z0-9_.-]+$/.test(key)) {
        editError = `項目キー「${key}」は英数字と _ . - のみ使用できます。`;
        return;
      }
      if (!val) continue;
      prepared.push({ fieldKey: key, fieldLabel: label, value: val });
    }

    if (prepared.length === 0) {
      editError = "保存する項目を1つ以上入力してください。";
      return;
    }

    editSaving = true;
    editError = null;
    detailNotice = null;
    try {
      const res = await upsertMemberPii(
        memberDetail.member.id,
        catData.category.id,
        {
          fields: prepared,
          reason: editReason.trim() || undefined,
        },
      );
      editingCategoryId = null;
      detailNotice = res.encrypted
        ? `「${catData.category.label}」の ${res.updatedCount} 項目を AES-256-GCM で暗号化して保存しました。`
        : `「${catData.category.label}」の ${res.updatedCount} 項目を保存しました。`;
      await refreshMemberDetail(memberDetail.member.id);
      if (catData.category.id === "public_profile") {
        await loadMembers();
      }
    } catch (err) {
      editError = formatApiError(err, "保存に失敗しました。");
    } finally {
      editSaving = false;
    }
  }

  // -------------------------------------------------------------------------
  // Invites Actions
  // -------------------------------------------------------------------------
  async function handleCreateInvite(event: SubmitEvent) {
    event.preventDefault();
    if (inviteCreating) return;

    inviteCreating = true;
    invitesError = null;
    copiedInviteUrl = false;
    try {
      const res = await createInvite({
        role: inviteRole,
        maxUses: Number(inviteMaxUses) || 1,
        expiresInHours: Number(inviteExpiresInHours) || 168,
      });
      createdInvite = res;
      await loadInvites();
    } catch (err) {
      invitesError = formatApiError(err, "招待リンクの作成に失敗しました。");
    } finally {
      inviteCreating = false;
    }
  }

  async function copyCreatedInviteUrl() {
    if (!createdInvite) return;
    const url = buildInviteFullUrl(createdInvite.invitePath);
    try {
      await navigator.clipboard.writeText(url);
      copiedInviteUrl = true;
    } catch {
      copiedInviteUrl = false;
    }
  }

  async function handleRevokeInvite(id: string) {
    if (revokingInviteId) return;
    revokingInviteId = id;
    invitesError = null;
    try {
      await revokeInvite(id);
      await loadInvites();
    } catch (err) {
      invitesError = formatApiError(err, "招待リンクの無効化に失敗しました。");
    } finally {
      revokingInviteId = null;
    }
  }

  // -------------------------------------------------------------------------
  // Grants Actions
  // -------------------------------------------------------------------------
  function applyGrantExpiryPreset(hours: number | null) {
    if (hours === null) {
      grantExpiresLocal = "";
      return;
    }
    const target = new Date(Date.now() + hours * 3600 * 1000);
    const pad = (n: number) => String(n).padStart(2, "0");
    grantExpiresLocal = `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(target.getDate())}T${pad(target.getHours())}:${pad(target.getMinutes())}`;
  }

  async function handleCreateGrant(event: SubmitEvent) {
    event.preventDefault();
    if (grantSubmitting) return;

    if (!grantUserId || !grantCategoryId) {
      grantsError = "対象幹部とカテゴリを選択してください。";
      return;
    }
    if (!grantCanRead && !grantCanWrite) {
      grantsError = "閲覧または編集のいずれか1つ以上を許可してください。";
      return;
    }

    let expiresIso: string | null = null;
    if (grantExpiresLocal.trim()) {
      const d = new Date(grantExpiresLocal);
      if (Number.isNaN(d.getTime())) {
        grantsError = "有効期限の日時形式が正しくありません。";
        return;
      }
      expiresIso = d.toISOString();
    }

    grantSubmitting = true;
    grantsError = null;
    grantSuccess = null;
    try {
      await createCategoryGrant({
        userId: grantUserId,
        categoryId: grantCategoryId,
        canRead: grantCanRead,
        canWrite: grantCanWrite,
        expiresAt: expiresIso,
        reason: grantReason.trim() || undefined,
      });
      grantReason = "";
      grantSuccess = "カテゴリ閲覧・編集権限を付与しました（監査ログに記録済み）。";
      await loadGrants();
    } catch (err) {
      grantsError = formatApiError(err, "権限の付与に失敗しました。");
    } finally {
      grantSubmitting = false;
    }
  }

  async function handleRevokeGrant(id: string) {
    if (revokingGrantId) return;
    revokingGrantId = id;
    grantsError = null;
    grantSuccess = null;
    try {
      await revokeCategoryGrant(id);
      grantSuccess = "カテゴリ権限を剥奪しました（監査ログに記録済み）。";
      await loadGrants();
    } catch (err) {
      grantsError = formatApiError(err, "権限の剥奪に失敗しました。");
    } finally {
      revokingGrantId = null;
    }
  }

  function handleMemberSearchSubmit(event: SubmitEvent) {
    event.preventDefault();
    void loadMembers();
  }

  onMount(() => {
    void loadMembers();
    void loadCategories();
  });
</script>

<section class="directory-view">
  <header class="view-header">
    <div>
      <h2>Directory — 部員名簿 & カテゴリ別個人情報</h2>
      <p class="view-sub">
        4段階RBAC・AES-256-GCM フィールド暗号化・閲覧監査ログ付き名簿（AIツールから完全隔離）
      </p>
    </div>
  </header>

  <div class="subtabs" role="tablist" aria-label="Directory セクション">
    <button
      type="button"
      role="tab"
      aria-selected={activeTab === "members"}
      class={["subtab", activeTab === "members" && "active"]}
      onclick={() => switchTab("members")}
    >
      部員名簿 ({members.length})
    </button>

    {#if permissions.canCreateInvites}
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === "invites"}
        class={["subtab", activeTab === "invites" && "active"]}
        onclick={() => switchTab("invites")}
      >
        招待リンク管理
      </button>
    {/if}

    {#if permissions.canManageGrants}
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === "grants"}
        class={["subtab", activeTab === "grants" && "active"]}
        onclick={() => switchTab("grants")}
      >
        カテゴリ閲覧権限 (Grants)
      </button>
    {/if}
  </div>

  <!-- ===================================================================== -->
  <!-- TAB 1: MEMBERS DIRECTORY -->
  <!-- ===================================================================== -->
  {#if activeTab === "members"}
    <form class="search-bar" onsubmit={handleMemberSearchSubmit}>
      <div class="search-input-wrap">
        <label class="sr-only" for="dir-search">部員を検索</label>
        <input
          id="dir-search"
          class="input"
          type="search"
          bind:value={searchQuery}
          placeholder="ハンドルネーム・所属班・GitHub ID で検索..."
        />
      </div>

      <label class="sr-only" for="dir-role">ロールで絞り込み</label>
      <select
        id="dir-role"
        class="select filter-select"
        bind:value={roleFilter}
        onchange={() => loadMembers()}
      >
        <option value="">すべてのロール</option>
        <option value="advisor">顧問 (advisor)</option>
        <option value="officer">幹部 (officer)</option>
        <option value="member">一般部員 (member)</option>
        <option value="alumni">OB/OG (alumni)</option>
      </select>

      <label class="sr-only" for="dir-status">ステータスで絞り込み</label>
      <select
        id="dir-status"
        class="select filter-select"
        bind:value={statusFilter}
        onchange={() => loadMembers()}
      >
        <option value="">すべての状態</option>
        <option value="active">現役</option>
        <option value="alumni">卒業</option>
        <option value="suspended">停止中</option>
      </select>

      <button type="submit" class="btn btn-primary btn-sm" disabled={membersLoading}>
        検索
      </button>
    </form>

    {#if membersError}
      <div class="alert alert-danger" role="alert">{membersError}</div>
    {/if}

    {#if membersLoading && members.length === 0}
      <div class="empty-panel">部員一覧を読み込んでいます...</div>
    {:else if members.length === 0}
      <div class="empty-panel">条件に一致する部員が見つかりませんでした。</div>
    {:else}
      <div class="member-grid">
        {#each members as member (member.id)}
          <article class="member-card">
            <div class="member-card-head">
              <div class="avatar" aria-hidden="true">
                {member.handle.slice(0, 1).toUpperCase()}
              </div>
              <div class="member-id-block">
                <div class="member-name-row">
                  <h3>{member.handle}</h3>
                  {#if member.id === currentUser.id}
                    <span class="badge badge-accent">あなた</span>
                  {/if}
                </div>
                <div class="member-badges">
                  <span class={["badge", roleBadgeClass(member.role)]}>
                    {ROLE_LABELS[member.role]}
                  </span>
                  <span
                    class={[
                      "badge",
                      member.status === "active"
                        ? "badge-ok"
                        : member.status === "suspended"
                          ? "badge-danger"
                          : "",
                    ]}
                  >
                    {STATUS_LABELS[member.status]}
                  </span>
                </div>
              </div>
            </div>

            <dl class="member-meta">
              <div>
                <dt>学年</dt>
                <dd>{member.grade ? `${member.grade}年` : "—"}</dd>
              </div>
              <div>
                <dt>所属班</dt>
                <dd>{member.team ?? "—"}</dd>
              </div>
              <div>
                <dt>GitHub</dt>
                <dd>
                  {#if member.githubUsername}
                    <a
                      href={`https://github.com/${encodeURIComponent(member.githubUsername)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      @{member.githubUsername}
                    </a>
                  {:else}
                    —
                  {/if}
                </dd>
              </div>
            </dl>

            <div class="member-card-footer">
              <button
                type="button"
                class="btn btn-sm"
                onclick={() => openMemberModal(member.id)}
              >
                {member.id === currentUser.id
                  ? "自分のプロフィール・個人情報を編集"
                  : "詳細・カテゴリ別情報を開く"}
              </button>
            </div>
          </article>
        {/each}
      </div>
    {/if}

  <!-- ===================================================================== -->
  <!-- TAB 2: INVITES MANAGER (advisor & officer) -->
  <!-- ===================================================================== -->
  {:else if activeTab === "invites" && permissions.canCreateInvites}
    <div class="panel">
      <div class="panel-head">
        <h3>招待リンクを発行</h3>
        <p class="panel-sub">
          ワンタイムまたは使用回数・有効期限付きの招待リンクを生成します。DBにはトークンのSHA-256ハッシュのみ保存されます。
        </p>
      </div>

      {#if !permissions.canInviteAdvisor}
        <div class="alert alert-info">
          幹部（officer）は一般部員・OB/OGの招待を発行できます。顧問（advisor）・幹部（officer）ロールの招待は顧問のみ発行可能です。
        </div>
      {/if}

      {#if invitesError}
        <div class="alert alert-danger" role="alert">{invitesError}</div>
      {/if}

      <form class="inline-form" onsubmit={handleCreateInvite}>
        <div class="field">
          <label for="inv-role">割当ロール</label>
          <select id="inv-role" class="select" bind:value={inviteRole}>
            {#each invitableRoles as r (r)}
              <option value={r}>{ROLE_LABELS[r]} ({r})</option>
            {/each}
          </select>
        </div>

        <div class="field">
          <label for="inv-uses">利用回数上限</label>
          <input
            id="inv-uses"
            class="input"
            type="number"
            min="1"
            max="100"
            bind:value={inviteMaxUses}
          />
        </div>

        <div class="field">
          <label for="inv-expiry">有効期限</label>
          <select
            id="inv-expiry"
            class="select"
            bind:value={inviteExpiresInHours}
          >
            <option value={24}>24時間</option>
            <option value={72}>3日間 (72時間)</option>
            <option value={168}>7日間 (168時間)</option>
            <option value={336}>14日間 (336時間)</option>
            <option value={720}>30日間 (720時間)</option>
          </select>
        </div>

        <div class="form-submit-cell">
          <button
            type="submit"
            class="btn btn-primary"
            disabled={inviteCreating}
          >
            {inviteCreating ? "発行中..." : "招待リンクを生成"}
          </button>
        </div>
      </form>

      {#if createdInvite}
        <div class="created-invite-box" role="status">
          <div class="created-invite-head">
            <strong>招待リンクを発行しました（このURLは一度だけ表示されます）</strong>
            <span class="badge badge-accent">
              {ROLE_LABELS[createdInvite.invite.role]}
            </span>
          </div>
          <div class="copy-row">
            <input
              type="text"
              class="input mono"
              readonly
              value={buildInviteFullUrl(createdInvite.invitePath)}
              aria-label="生成された招待URL"
            />
            <button
              type="button"
              class="btn btn-primary btn-sm"
              onclick={copyCreatedInviteUrl}
            >
              {copiedInviteUrl ? "コピー済み" : "URLをコピー"}
            </button>
          </div>
          <p class="field-hint">
            有効期限: {formatDateTime(createdInvite.invite.expiresAt)} · 上限 {createdInvite.invite.maxUses} 回
          </p>
        </div>
      {/if}
    </div>

    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>ロール</th>
            <th>状態</th>
            <th>使用回数</th>
            <th>有効期限</th>
            <th>発行者</th>
            <th>作成日時</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          {#if invitesLoading && invites.length === 0}
            <tr>
              <td colspan="7" class="empty-cell">読み込み中...</td>
            </tr>
          {:else if invites.length === 0}
            <tr>
              <td colspan="7" class="empty-cell">
                発行済みの招待リンクはまだありません。
              </td>
            </tr>
          {:else}
            {#each invites as inv (inv.id)}
              <tr>
                <td>
                  <span class={["badge", roleBadgeClass(inv.role)]}>
                    {ROLE_LABELS[inv.role]}
                  </span>
                </td>
                <td>
                  <span class={["badge", inviteStatusClass(inv)]}>
                    {inviteStatusLabel(inv)}
                  </span>
                </td>
                <td class="mono">{inv.usedCount} / {inv.maxUses}</td>
                <td class="mono">{formatDateTime(inv.expiresAt)}</td>
                <td>{inv.createdByHandle ?? inv.createdBy.slice(0, 8)}</td>
                <td class="mono">{formatDateTime(inv.createdAt)}</td>
                <td>
                  {#if inv.active && !inv.revokedAt && (inv.role === "member" || inv.role === "alumni" || permissions.canInviteAdvisor)}
                    <button
                      type="button"
                      class="btn btn-danger btn-sm"
                      disabled={revokingInviteId === inv.id}
                      onclick={() => handleRevokeInvite(inv.id)}
                    >
                      {revokingInviteId === inv.id ? "処理中..." : "無効化"}
                    </button>
                  {:else}
                    <span class="field-hint">—</span>
                  {/if}
                </td>
              </tr>
            {/each}
          {/if}
        </tbody>
      </table>
    </div>

  <!-- ===================================================================== -->
  <!-- TAB 3: CATEGORY GRANTS MANAGER (advisor only) -->
  <!-- ===================================================================== -->
  {:else if activeTab === "grants" && permissions.canManageGrants}
    <div class="panel">
      <div class="panel-head">
        <h3>幹部向け PII カテゴリ一時権限付与（最小権限委譲）</h3>
        <p class="panel-sub">
          合宿・大会引率・名簿作成など必要な期間だけ、特定の幹部（officer）へ非公開カテゴリの閲覧・編集権限を付与します。すべての付与・剥奪は監査ログに記録されます。
        </p>
      </div>

      {#if grantsError}
        <div class="alert alert-danger" role="alert">{grantsError}</div>
      {/if}
      {#if grantSuccess}
        <div class="alert alert-ok" role="status">{grantSuccess}</div>
      {/if}

      {#if officerMembers.length === 0}
        <div class="alert alert-warn">
          現在、現役の幹部（officer）アカウントがありません。先に招待リンクから幹部ロールの部員を登録してください。
        </div>
      {/if}

      <form class="grant-form" onsubmit={handleCreateGrant}>
        <div class="grant-grid">
          <div class="field">
            <label for="grant-user">対象幹部 (officer)</label>
            <select id="grant-user" class="select" bind:value={grantUserId}>
              <option value="">幹部を選択してください</option>
              {#each officerMembers as off (off.id)}
                <option value={off.id}>
                  {off.handle} ({off.team ?? "班未設定"})
                </option>
              {/each}
            </select>
          </div>

          <div class="field">
            <label for="grant-cat">対象カテゴリ</label>
            <select id="grant-cat" class="select" bind:value={grantCategoryId}>
              {#each nonPublicCategories as cat (cat.id)}
                <option value={cat.id}>
                  {cat.label} ({cat.id} · {SENSITIVITY_LABELS[cat.sensitivity]})
                </option>
              {/each}
            </select>
          </div>

          <div class="field">
            <label for="grant-expiry">有効期限（任意）</label>
            <input
              id="grant-expiry"
              class="input"
              type="datetime-local"
              bind:value={grantExpiresLocal}
            />
            <div class="preset-row">
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                onclick={() => applyGrantExpiryPreset(24)}
              >
                24時間
              </button>
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                onclick={() => applyGrantExpiryPreset(168)}
              >
                7日間
              </button>
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                onclick={() => applyGrantExpiryPreset(720)}
              >
                30日間
              </button>
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                onclick={() => applyGrantExpiryPreset(null)}
              >
                無期限
              </button>
            </div>
          </div>

          <div class="field">
            <label for="grant-reason">付与理由（監査ログ記録）</label>
            <input
              id="grant-reason"
              class="input"
              type="text"
              bind:value={grantReason}
              placeholder="例: 文化祭遠征の緊急連絡網確認のため"
            />
          </div>
        </div>

        <div class="grant-bottom-row">
          <div class="checkbox-group">
            <label class="checkbox-label">
              <input type="checkbox" bind:checked={grantCanRead} />
              <span>閲覧許可 (canRead)</span>
            </label>
            <label class="checkbox-label">
              <input type="checkbox" bind:checked={grantCanWrite} />
              <span>編集許可 (canWrite)</span>
            </label>
          </div>

          <button
            type="submit"
            class="btn btn-primary"
            disabled={grantSubmitting || officerMembers.length === 0}
          >
            {grantSubmitting ? "付与中..." : "カテゴリ権限を付与"}
          </button>
        </div>
      </form>
    </div>

    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>対象者</th>
            <th>カテゴリ</th>
            <th>権限</th>
            <th>有効期限</th>
            <th>状態</th>
            <th>付与者</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          {#if grantsLoading && grants.length === 0}
            <tr>
              <td colspan="7" class="empty-cell">読み込み中...</td>
            </tr>
          {:else if grants.length === 0}
            <tr>
              <td colspan="7" class="empty-cell">
                現在付与されているカテゴリ権限はありません。
              </td>
            </tr>
          {:else}
            {#each grants as g (g.id)}
              <tr>
                <td>
                  <strong>{g.userHandle ?? g.userId.slice(0, 8)}</strong>
                  {#if g.userRole}
                    <span class={["badge", roleBadgeClass(g.userRole)]}>
                      {ROLE_LABELS[g.userRole]}
                    </span>
                  {/if}
                </td>
                <td>
                  {g.categoryLabel ?? g.categoryId}
                  <span class="mono field-hint">({g.categoryId})</span>
                </td>
                <td>
                  <div class="perm-badges">
                    {#if g.canRead}
                      <span class="badge badge-info">閲覧</span>
                    {/if}
                    {#if g.canWrite}
                      <span class="badge badge-warn">編集</span>
                    {/if}
                  </div>
                </td>
                <td class="mono">
                  {g.expiresAt ? formatDateTime(g.expiresAt) : "無期限"}
                </td>
                <td>
                  <span
                    class={["badge", g.active ? "badge-ok" : "badge-warn"]}
                  >
                    {g.active ? "有効" : "期限切れ"}
                  </span>
                </td>
                <td>{g.grantedByHandle ?? g.grantedBy.slice(0, 8)}</td>
                <td>
                  <button
                    type="button"
                    class="btn btn-danger btn-sm"
                    disabled={revokingGrantId === g.id}
                    onclick={() => handleRevokeGrant(g.id)}
                  >
                    {revokingGrantId === g.id ? "剥奪中..." : "剥奪"}
                  </button>
                </td>
              </tr>
            {/each}
          {/if}
        </tbody>
      </table>
    </div>
  {/if}
</section>

<!-- ======================================================================= -->
<!-- MEMBER DETAIL & CATEGORIZED PII MODAL (<dialog>) -->
<!-- ======================================================================= -->
<dialog
  bind:this={dialogEl}
  class="modal-dialog"
  aria-labelledby="member-modal-title"
  onclick={handleDialogClick}
  onclose={() => {
    selectedMemberId = null;
    editingCategoryId = null;
  }}
>
  <div class="modal-inner">
    <header class="modal-header">
      <div>
        <div class="modal-title-row">
          <h3 id="member-modal-title">
            {memberDetail?.member.handle ?? "部員詳細"}
          </h3>
          {#if memberDetail}
            <span class={["badge", roleBadgeClass(memberDetail.member.role)]}>
              {ROLE_LABELS[memberDetail.member.role]}
            </span>
            {#if memberDetail.isSelf}
              <span class="badge badge-accent">本人</span>
            {/if}
          {/if}
        </div>
        {#if memberDetail}
          <p class="modal-sub">
            {memberDetail.member.grade
              ? `${memberDetail.member.grade}年`
              : "学年未設定"}
            · {memberDetail.member.team ?? "班未設定"}
            {#if memberDetail.member.githubUsername}
              · @{memberDetail.member.githubUsername}
            {/if}
          </p>
        {/if}
      </div>
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        aria-label="モーダルを閉じる"
        onclick={closeMemberModal}
      >
        ✕ 閉じる
      </button>
    </header>

    <div class="modal-body">
      {#if detailLoading && !memberDetail}
        <div class="empty-panel">カテゴリ別情報を読み込んでいます...</div>
      {:else if detailError}
        <div class="alert alert-danger" role="alert">{detailError}</div>
      {:else if memberDetail}
        {#if !memberDetail.isSelf}
          <div class="alert alert-warn" role="note">
            <strong>監査ログ記録対象:</strong>
            他部員の非公開カテゴリの閲覧・編集は監査ログに記録されます
          </div>
        {/if}

        {#if detailNotice}
          <div class="alert alert-ok" role="status">{detailNotice}</div>
        {/if}

        <div class="cat-list">
          {#each memberDetail.categories as catData (catData.category.id)}
            <section class="cat-card">
              <div class="cat-head">
                <div class="cat-title-wrap">
                  <div class="cat-title-row">
                    <h4>{catData.category.label}</h4>
                    <span
                      class={[
                        "badge",
                        sensitivityBadgeClass(catData.category.sensitivity),
                      ]}
                    >
                      {SENSITIVITY_LABELS[catData.category.sensitivity]}
                    </span>
                    {#if catData.category.encryptAtRest}
                      <span class="badge badge-info">
                        AES-256-GCM 暗号化
                      </span>
                    {/if}
                    {#if catData.category.includeInDlpNameGuard}
                      <span class="badge">AI DLP 実名保護</span>
                    {/if}
                  </div>
                  {#if catData.category.description}
                    <p class="cat-desc">{catData.category.description}</p>
                  {/if}
                </div>

                {#if catData.accessible && catData.canWrite && editingCategoryId !== catData.category.id}
                  <button
                    type="button"
                    class="btn btn-sm"
                    onclick={() => startEditingCategory(catData)}
                  >
                    編集
                  </button>
                {/if}
              </div>

              {#if !catData.accessible}
                <div class="cat-locked">
                  このカテゴリを閲覧する権限がありません（顧問または権限委譲された幹部のみ閲覧可能です）。
                </div>
              {:else if editingCategoryId === catData.category.id}
                <form
                  class="cat-edit-form"
                  onsubmit={(e) => {
                    e.preventDefault();
                    void saveCategoryFields(catData);
                  }}
                >
                  {#if editError}
                    <div class="alert alert-danger" role="alert">{editError}</div>
                  {/if}

                  {#each editFields as row (row.uid)}
                    <div class="edit-field-row">
                      {#if row.custom}
                        <div class="custom-key-pair">
                          <input
                            class="input mono"
                            type="text"
                            bind:value={row.fieldKey}
                            placeholder="キー (例: allergy)"
                            aria-label="フィールドキー"
                          />
                          <input
                            class="input"
                            type="text"
                            bind:value={row.fieldLabel}
                            placeholder="項目名 (例: アレルギー)"
                            aria-label="項目名"
                          />
                        </div>
                      {:else}
                        <label class="edit-label" for={`pii-${row.uid}`}>
                          {row.fieldLabel}
                          <span class="mono key-tag">{row.fieldKey}</span>
                        </label>
                      {/if}

                      <div class="edit-val-row">
                        <input
                          id={`pii-${row.uid}`}
                          class="input"
                          type="text"
                          bind:value={row.value}
                          placeholder={row.placeholder ?? "値を入力"}
                        />
                        {#if row.custom}
                          <button
                            type="button"
                            class="btn btn-ghost btn-sm"
                            onclick={() => removeEditField(row.uid)}
                            aria-label="項目を削除"
                          >
                            削除
                          </button>
                        {/if}
                      </div>
                    </div>
                  {/each}

                  {#if !memberDetail.isSelf && catData.category.sensitivity !== "public"}
                    <div class="field">
                      <label for="edit-reason">
                        編集理由（任意・監査ログに記録）
                      </label>
                      <input
                        id="edit-reason"
                        class="input"
                        type="text"
                        bind:value={editReason}
                        placeholder="例: 年度更新に伴う連絡先修正"
                      />
                    </div>
                  {/if}

                  <div class="edit-actions">
                    <button
                      type="button"
                      class="btn btn-ghost btn-sm"
                      onclick={addCustomEditField}
                    >
                      + カスタム項目を追加
                    </button>
                    <div class="edit-actions-right">
                      <button
                        type="button"
                        class="btn btn-sm"
                        onclick={cancelEditingCategory}
                        disabled={editSaving}
                      >
                        キャンセル
                      </button>
                      <button
                        type="submit"
                        class="btn btn-primary btn-sm"
                        disabled={editSaving}
                      >
                        {editSaving
                          ? "保存中..."
                          : catData.category.encryptAtRest
                            ? "暗号化して保存"
                            : "保存"}
                      </button>
                    </div>
                  </div>
                </form>
              {:else if catData.fields.length === 0}
                <div class="cat-empty">登録されている項目はまだありません。</div>
              {:else}
                <dl class="pii-dl">
                  {#each catData.fields as field (field.fieldKey)}
                    <div class="pii-row">
                      <dt>{field.fieldLabel}</dt>
                      <dd>
                        <span class="pii-val">{field.value}</span>
                        <span class="pii-updated mono">
                          更新: {formatDateTime(field.updatedAt)}
                        </span>
                      </dd>
                    </div>
                  {/each}
                </dl>
              {/if}
            </section>
          {/each}
        </div>
      {/if}
    </div>
  </div>
</dialog>

<style>
  .directory-view {
    width: 100%;
    max-width: 1120px;
    margin: 0 auto;
    padding: 24px 20px 56px;
    display: flex;
    flex-direction: column;
    gap: 18px;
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

  .subtabs {
    display: flex;
    gap: 6px;
    border-bottom: 1px solid var(--border);
    padding-bottom: 10px;
    flex-wrap: wrap;
  }

  .subtab {
    border: 1px solid transparent;
    background: transparent;
    color: var(--text-muted);
    padding: 7px 14px;
    border-radius: var(--radius-sm);
    font-size: 0.86rem;
    font-weight: 600;
    cursor: pointer;
  }

  .subtab:hover {
    background: var(--bg-hover);
    color: var(--text);
  }

  .subtab.active {
    background: var(--accent-soft);
    color: var(--accent);
    border-color: color-mix(in srgb, var(--accent) 35%, transparent);
  }

  .search-bar {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    align-items: center;
  }

  .search-input-wrap {
    flex: 1 1 240px;
  }

  .filter-select {
    width: auto;
    min-width: 155px;
  }

  .empty-panel {
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 32px 20px;
    text-align: center;
    color: var(--text-muted);
    font-size: 0.9rem;
  }

  .member-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
    gap: 14px;
  }

  .member-card {
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .member-card-head {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .avatar {
    width: 40px;
    height: 40px;
    border-radius: 10px;
    background: var(--accent-soft);
    color: var(--accent);
    font-weight: 700;
    display: grid;
    place-items: center;
    flex-shrink: 0;
  }

  .member-id-block {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .member-name-row {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .member-name-row h3 {
    margin: 0;
    font-size: 1rem;
    word-break: break-word;
  }

  .member-badges {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
  }

  .member-meta {
    margin: 0;
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 8px;
    padding: 10px 0;
    border-top: 1px solid var(--border);
    border-bottom: 1px solid var(--border);
  }

  .member-meta dt {
    font-size: 0.72rem;
    color: var(--text-muted);
  }

  .member-meta dd {
    margin: 2px 0 0;
    font-size: 0.83rem;
    font-weight: 500;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .member-card-footer {
    display: flex;
    justify-content: flex-end;
  }

  .panel {
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 18px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .panel-head h3 {
    margin: 0 0 4px;
    font-size: 1.02rem;
  }

  .panel-sub {
    margin: 0;
    font-size: 0.84rem;
    color: var(--text-muted);
  }

  .inline-form {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
    gap: 12px;
    align-items: end;
  }

  .form-submit-cell {
    display: flex;
    align-items: flex-end;
  }

  .created-invite-box {
    border: 1px solid color-mix(in srgb, var(--ok) 55%, var(--border));
    background: var(--ok-soft);
    border-radius: var(--radius-sm);
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .created-invite-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    font-size: 0.86rem;
  }

  .copy-row {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }

  .copy-row .input {
    flex: 1 1 240px;
    font-size: 0.82rem;
  }

  .empty-cell {
    text-align: center;
    padding: 24px 12px;
    color: var(--text-muted);
  }

  .grant-form {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .grant-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 12px;
  }

  .preset-row {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-top: 2px;
  }

  .grant-bottom-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 12px;
    border-top: 1px solid var(--border);
    padding-top: 12px;
  }

  .checkbox-group {
    display: flex;
    gap: 16px;
    flex-wrap: wrap;
  }

  .checkbox-label {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 0.86rem;
    cursor: pointer;
  }

  .perm-badges {
    display: flex;
    gap: 4px;
  }

  /* Modal layout */
  .modal-inner {
    display: flex;
    flex-direction: column;
    max-height: calc(100dvh - 32px);
  }

  .modal-header {
    padding: 16px 20px;
    border-bottom: 1px solid var(--border);
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
    background: var(--bg-subtle);
  }

  .modal-title-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .modal-title-row h3 {
    margin: 0;
    font-size: 1.15rem;
  }

  .modal-sub {
    margin: 4px 0 0;
    font-size: 0.82rem;
    color: var(--text-muted);
  }

  .modal-body {
    padding: 18px 20px 24px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .cat-list {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .cat-card {
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg);
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .cat-head {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
  }

  .cat-title-row {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .cat-title-row h4 {
    margin: 0;
    font-size: 0.96rem;
  }

  .cat-desc {
    margin: 4px 0 0;
    font-size: 0.8rem;
    color: var(--text-muted);
  }

  .cat-locked,
  .cat-empty {
    font-size: 0.84rem;
    color: var(--text-muted);
    background: var(--bg-subtle);
    border: 1px dashed var(--border);
    border-radius: var(--radius-sm);
    padding: 10px 12px;
  }

  .pii-dl {
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .pii-row {
    display: grid;
    grid-template-columns: 160px 1fr;
    gap: 8px;
    padding: 8px 10px;
    border-radius: 6px;
    background: var(--bg-elevated);
    border: 1px solid var(--border);
  }

  .pii-row dt {
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--text-muted);
  }

  .pii-row dd {
    margin: 0;
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 10px;
    flex-wrap: wrap;
  }

  .pii-val {
    font-size: 0.88rem;
    word-break: break-word;
  }

  .pii-updated {
    font-size: 0.72rem;
    color: var(--text-muted);
  }

  .cat-edit-form {
    display: flex;
    flex-direction: column;
    gap: 10px;
    border-top: 1px solid var(--border);
    padding-top: 12px;
  }

  .edit-field-row {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }

  .edit-label {
    font-size: 0.82rem;
    font-weight: 600;
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .key-tag {
    font-size: 0.72rem;
    font-weight: 400;
    color: var(--text-muted);
  }

  .custom-key-pair {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }

  .edit-val-row {
    display: flex;
    gap: 8px;
  }

  .edit-actions {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    padding-top: 6px;
  }

  .edit-actions-right {
    display: flex;
    gap: 8px;
  }

  @media (max-width: 600px) {
    .pii-row {
      grid-template-columns: 1fr;
      gap: 4px;
    }

    .custom-key-pair {
      grid-template-columns: 1fr;
    }
  }
</style>
