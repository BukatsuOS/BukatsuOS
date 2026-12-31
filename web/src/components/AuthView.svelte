<script lang="ts">
  import {
    formatApiError,
    formatDateTime,
    login,
    previewInvite,
    registerWithInvite,
    ROLE_LABELS,
    type AuthUser,
    type HealthPayload,
    type InvitePreviewResponse,
  } from "../lib/api";

  interface Props {
    health: HealthPayload | null;
    initialInviteToken: string | null;
    theme: "dark" | "light";
    onToggleTheme: () => void;
    onAuthenticated: (user: AuthUser) => void;
    onClearInvite: () => void;
  }

  let {
    health,
    initialInviteToken,
    theme,
    onToggleTheme,
    onAuthenticated,
    onClearInvite,
  }: Props = $props();

  let inviteToken = $state<string | null>(null);
  let inviteLoading = $state(false);
  let invitePreview = $state<InvitePreviewResponse | null>(null);
  let invitePreviewError = $state<string | null>(null);

  // Login form state
  let loginId = $state("");
  let loginPassword = $state("");
  let showLoginPassword = $state(false);
  let loginSubmitting = $state(false);
  let loginError = $state<string | null>(null);

  // Invite registration form state
  let regLoginId = $state("");
  let regPassword = $state("");
  let regPasswordConfirm = $state("");
  let showRegPassword = $state(false);
  let regHandle = $state("");
  let regGrade = $state("");
  let regTeam = $state("");
  let regGithub = $state("");
  let regSubmitting = $state(false);
  let regError = $state<string | null>(null);

  const INVITE_REASON_LABELS: Record<
    NonNullable<InvitePreviewResponse["reason"]>,
    string
  > = {
    not_found: "この招待リンクは存在しないか、URLが正しくありません。",
    revoked: "この招待リンクは管理者によって無効化されています。",
    expired: "この招待リンクは有効期限が切れています。",
    exhausted: "この招待リンクは利用回数上限に達しています。",
  };

  $effect(() => {
    inviteToken = initialInviteToken;
  });

  $effect(() => {
    const token = inviteToken;
    if (!token) {
      invitePreview = null;
      invitePreviewError = null;
      inviteLoading = false;
      return;
    }

    let cancelled = false;
    inviteLoading = true;
    invitePreviewError = null;

    void previewInvite(token)
      .then((res) => {
        if (!cancelled) {
          invitePreview = res;
        }
      })
      .catch((err) => {
        if (!cancelled) {
          invitePreview = null;
          invitePreviewError = formatApiError(
            err,
            "招待リンクの確認に失敗しました。",
          );
        }
      })
      .finally(() => {
        if (!cancelled) {
          inviteLoading = false;
        }
      });

    return () => {
      cancelled = true;
    };
  });

  const passwordTooShort = $derived(
    regPassword.length > 0 && regPassword.length < 10,
  );
  const passwordMismatch = $derived(
    regPasswordConfirm.length > 0 && regPassword !== regPasswordConfirm,
  );

  function switchToLogin() {
    inviteToken = null;
    regError = null;
    onClearInvite();
  }

  async function handleLogin(event: SubmitEvent) {
    event.preventDefault();
    if (loginSubmitting) return;

    const trimmedId = loginId.trim();
    if (!trimmedId || !loginPassword) {
      loginError = "ログインIDとパスワードを入力してください。";
      return;
    }

    loginSubmitting = true;
    loginError = null;
    try {
      const res = await login({
        loginId: trimmedId,
        password: loginPassword,
      });
      onAuthenticated(res.user);
    } catch (err) {
      loginError = formatApiError(err, "ログインに失敗しました。");
    } finally {
      loginSubmitting = false;
    }
  }

  async function handleRegister(event: SubmitEvent) {
    event.preventDefault();
    if (regSubmitting || !inviteToken) return;

    const trimmedLoginId = regLoginId.trim();
    const trimmedHandle = regHandle.trim();
    if (!trimmedLoginId || !trimmedHandle) {
      regError = "ログインIDとハンドルネームは必須です。";
      return;
    }
    if (regPassword.length < 10) {
      regError = "パスワードは10文字以上で入力してください。";
      return;
    }
    if (regPassword !== regPasswordConfirm) {
      regError = "確認用パスワードが一致しません。";
      return;
    }

    let parsedGrade: number | null = null;
    if (regGrade.trim() !== "") {
      const n = Number(regGrade.trim());
      if (!Number.isInteger(n) || n < 1 || n > 6) {
        regError = "学年は1〜6の整数で入力してください。";
        return;
      }
      parsedGrade = n;
    }

    const cleanedGithub = regGithub.trim().replace(/^@+/, "");

    regSubmitting = true;
    regError = null;
    try {
      const res = await registerWithInvite({
        inviteToken,
        loginId: trimmedLoginId,
        password: regPassword,
        handle: trimmedHandle,
        grade: parsedGrade,
        team: regTeam.trim() || null,
        githubUsername: cleanedGithub || null,
      });
      onClearInvite();
      onAuthenticated(res.user);
    } catch (err) {
      regError = formatApiError(err, "アカウント登録に失敗しました。");
    } finally {
      regSubmitting = false;
    }
  }
</script>

<div class="auth-page">
  <header class="auth-topbar">
    <div class="auth-brand">
      <div class="brand-mark" aria-hidden="true">B</div>
      <div>
        <div class="brand-title">BukatsuOS</div>
        <div class="brand-sub">
          {invitePreview?.clubShortName ??
            health?.club.shortName ??
            "School Club OS"}
        </div>
      </div>
    </div>
    <button type="button" class="btn btn-sm" onclick={onToggleTheme}>
      {theme === "dark" ? "Light Theme" : "Dark Theme"}
    </button>
  </header>

  <main class="auth-center">
    <section class="auth-card" aria-labelledby="auth-heading">
      {#if inviteToken}
        <div class="auth-header">
          <span class="badge badge-accent">招待リンク登録</span>
          <h1 id="auth-heading">部員アカウントを作成</h1>
          <p class="auth-desc">
            {invitePreview?.clubName ??
              health?.club.name ??
              "BukatsuOS Workspace"} への招待リンクから登録します。
          </p>
        </div>

        {#if inviteLoading}
          <div class="alert" role="status">招待リンクを検証しています...</div>
        {:else if invitePreviewError}
          <div class="alert alert-danger" role="alert">{invitePreviewError}</div>
          <div class="auth-actions-row">
            <button type="button" class="btn" onclick={switchToLogin}>
              ログイン画面へ戻る
            </button>
          </div>
        {:else if invitePreview && !invitePreview.valid}
          <div class="alert alert-danger" role="alert">
            <strong>招待リンクを利用できません</strong><br />
            {invitePreview.reason
              ? INVITE_REASON_LABELS[invitePreview.reason]
              : "招待リンクが無効です。顧問または幹部に再発行を依頼してください。"}
          </div>
          <div class="auth-actions-row">
            <button type="button" class="btn" onclick={switchToLogin}>
              ログイン画面へ戻る
            </button>
          </div>
        {:else if invitePreview && invitePreview.valid}
          <div class="invite-meta">
            <div>
              <span class="meta-label">割当ロール</span>
              <span class="badge badge-accent">
                {invitePreview.role
                  ? ROLE_LABELS[invitePreview.role]
                  : "部員"}
              </span>
            </div>
            <div>
              <span class="meta-label">有効期限</span>
              <span class="meta-val">
                {formatDateTime(invitePreview.expiresAt)}
              </span>
            </div>
          </div>

          <form class="auth-form" onsubmit={handleRegister} novalidate>
            {#if regError}
              <div class="alert alert-danger" role="alert">{regError}</div>
            {/if}

            <div class="field">
              <label for="reg-login-id">ログインID <span class="req">*</span></label>
              <input
                id="reg-login-id"
                class="input"
                type="text"
                bind:value={regLoginId}
                autocomplete="username"
                minlength="3"
                maxlength="40"
                required
                placeholder="例: taro-pc26"
              />
              <span class="field-hint">
                3〜40文字の半角英数字・ドット・ハイフン・アンダースコア（ログイン時に使用）
              </span>
            </div>

            <div class="field">
              <label for="reg-handle">
                ハンドルネーム（部内表示名） <span class="req">*</span>
              </label>
              <input
                id="reg-handle"
                class="input"
                type="text"
                bind:value={regHandle}
                autocomplete="nickname"
                required
                placeholder="例: たろう / Taro"
              />
              <span class="field-hint">
                公開プロフィールに表示されます（本名は登録後、暗号化カテゴリに入力できます）
              </span>
            </div>

            <div class="field">
              <label for="reg-password">
                パスワード（10文字以上） <span class="req">*</span>
              </label>
              <div class="password-row">
                <input
                  id="reg-password"
                  class="input"
                  type={showRegPassword ? "text" : "password"}
                  bind:value={regPassword}
                  autocomplete="new-password"
                  minlength="10"
                  required
                  placeholder="10文字以上の安全なパスワード"
                />
                <button
                  type="button"
                  class="btn btn-sm"
                  onclick={() => (showRegPassword = !showRegPassword)}
                  aria-label={showRegPassword
                    ? "パスワードを隠す"
                    : "パスワードを表示"}
                >
                  {showRegPassword ? "隠す" : "表示"}
                </button>
              </div>
              <span
                class={[
                  "field-hint",
                  passwordTooShort && "text-danger",
                ]}
              >
                現在 {regPassword.length} 文字（最低 10 文字必要）
              </span>
            </div>

            <div class="field">
              <label for="reg-password-confirm">
                パスワード（確認） <span class="req">*</span>
              </label>
              <input
                id="reg-password-confirm"
                class="input"
                type={showRegPassword ? "text" : "password"}
                bind:value={regPasswordConfirm}
                autocomplete="new-password"
                minlength="10"
                required
                placeholder="もう一度パスワードを入力"
              />
              {#if passwordMismatch}
                <span class="field-hint text-danger">
                  パスワードが一致していません
                </span>
              {/if}
            </div>

            <div class="optional-grid">
              <div class="field">
                <label for="reg-grade">学年（任意）</label>
                <input
                  id="reg-grade"
                  class="input"
                  type="number"
                  min="1"
                  max="6"
                  inputmode="numeric"
                  bind:value={regGrade}
                  placeholder="例: 2"
                />
              </div>

              <div class="field">
                <label for="reg-team">所属班（任意）</label>
                <input
                  id="reg-team"
                  class="input"
                  type="text"
                  bind:value={regTeam}
                  placeholder="例: Web班 / 競プロ班"
                />
              </div>
            </div>

            <div class="field">
              <label for="reg-github">GitHub ユーザー名（任意）</label>
              <input
                id="reg-github"
                class="input"
                type="text"
                bind:value={regGithub}
                placeholder="例: octocat"
              />
            </div>

            <button
              type="submit"
              class="btn btn-primary submit-btn"
              disabled={regSubmitting}
            >
              {regSubmitting ? "登録中..." : "招待を受け入れてアカウント作成"}
            </button>

            <div class="auth-switch">
              <span>すでにアカウントをお持ちですか？</span>
              <button
                type="button"
                class="link-btn"
                onclick={switchToLogin}
              >
                ログイン画面へ
              </button>
            </div>
          </form>
        {/if}
      {:else}
        <div class="auth-header">
          <span class="badge">Local Auth · Invite-Only</span>
          <h1 id="auth-heading">BukatsuOS にログイン</h1>
          <p class="auth-desc">
            {health?.club.name ?? "School Computer Club"} の部員・顧問アカウントでサインインしてください。
          </p>
        </div>

        <form class="auth-form" onsubmit={handleLogin} novalidate>
          {#if loginError}
            <div class="alert alert-danger" role="alert">{loginError}</div>
          {/if}

          <div class="field">
            <label for="login-id">ログインID</label>
            <input
              id="login-id"
              class="input"
              type="text"
              bind:value={loginId}
              autocomplete="username"
              required
              placeholder="ログインIDを入力"
            />
          </div>

          <div class="field">
            <label for="login-password">パスワード</label>
            <div class="password-row">
              <input
                id="login-password"
                class="input"
                type={showLoginPassword ? "text" : "password"}
                bind:value={loginPassword}
                autocomplete="current-password"
                required
                placeholder="パスワードを入力"
              />
              <button
                type="button"
                class="btn btn-sm"
                onclick={() => (showLoginPassword = !showLoginPassword)}
                aria-label={showLoginPassword
                  ? "パスワードを隠す"
                  : "パスワードを表示"}
              >
                {showLoginPassword ? "隠す" : "表示"}
              </button>
            </div>
          </div>

          <button
            type="submit"
            class="btn btn-primary submit-btn"
            disabled={loginSubmitting}
          >
            {loginSubmitting ? "ログイン中..." : "ログイン"}
          </button>
        </form>

        <div class="auth-footnote">
          新規登録は顧問または幹部が発行する招待リンク（<code class="mono">?invite=...</code>）からのみ受け付けています。
        </div>
      {/if}
    </section>
  </main>
</div>

<style>
  .auth-page {
    min-height: 100vh;
    display: flex;
    flex-direction: column;
    background: var(--bg);
  }

  .auth-topbar {
    height: 58px;
    padding: 0 20px;
    border-bottom: 1px solid var(--border);
    background: var(--bg-elevated);
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .auth-brand {
    display: flex;
    align-items: center;
    gap: 10px;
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
    line-height: 1.2;
  }

  .brand-sub {
    font-size: 0.74rem;
    color: var(--text-muted);
  }

  .auth-center {
    flex: 1;
    display: grid;
    place-items: center;
    padding: 28px 16px 48px;
  }

  .auth-card {
    width: 100%;
    max-width: 460px;
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 28px 24px;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }

  .auth-header h1 {
    margin: 10px 0 6px;
    font-size: 1.38rem;
    letter-spacing: -0.02em;
  }

  .auth-desc {
    margin: 0;
    font-size: 0.87rem;
    color: var(--text-muted);
  }

  .invite-meta {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
    padding: 12px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border);
    background: var(--bg-subtle);
  }

  .invite-meta > div {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
  }

  .meta-label {
    font-size: 0.74rem;
    color: var(--text-muted);
  }

  .meta-val {
    font-size: 0.82rem;
    font-weight: 600;
  }

  .auth-form {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .req {
    color: var(--danger);
  }

  .password-row {
    display: flex;
    gap: 8px;
    align-items: stretch;
  }

  .password-row .input {
    flex: 1;
  }

  .optional-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }

  .text-danger {
    color: var(--danger);
  }

  .submit-btn {
    width: 100%;
    padding: 10px 16px;
    margin-top: 4px;
  }

  .auth-actions-row {
    display: flex;
    justify-content: flex-end;
  }

  .auth-switch {
    display: flex;
    justify-content: center;
    align-items: center;
    gap: 8px;
    font-size: 0.83rem;
    color: var(--text-muted);
    padding-top: 4px;
  }

  .link-btn {
    border: 0;
    background: transparent;
    color: var(--accent);
    font-weight: 600;
    cursor: pointer;
    padding: 2px 4px;
  }

  .link-btn:hover {
    text-decoration: underline;
  }

  .auth-footnote {
    font-size: 0.78rem;
    color: var(--text-muted);
    border-top: 1px solid var(--border);
    padding-top: 14px;
    line-height: 1.5;
  }

  @media (max-width: 480px) {
    .auth-card {
      padding: 22px 18px;
    }

    .invite-meta,
    .optional-grid {
      grid-template-columns: 1fr;
    }
  }
</style>
