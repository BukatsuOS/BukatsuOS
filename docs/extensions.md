# ハイブリッド拡張アーキテクチャ仕様書（Extensions）

本ドキュメントは、BukatsuOS が「**完全無料・クレカ不要の Cloudflare Free 構成**」をデフォルトに保ちながら、部活の成長や要件に応じて有料サービス・外部無料枠サービス・学内独自ツールを安全に追加できるようにする **ハイブリッド拡張アーキテクチャ** の仕様を定義する。

すべての型定義とレジストリ仕様は `src/extensions/types.ts`、`src/extensions/registry.ts`、`src/extensions/runtime.ts`、および `extensions/` のアダプタ実装と 100% 一致する。

---

## 1. ハイブリッド拡張モデル（2 つの拡張経路）

BukatsuOS の拡張は以下の 2 層で構成される。

```mermaid
flowchart LR
    Config["bukatsu.config.ts\n(extensions.bundled / custom)"] --> Registry
    D1["D1 extension_settings\n(Admin UI Runtime Toggle)"] --> Registry
    Core["Core Bundled Adapters\n(OAuth / Discord / R2 / Supabase)"] --> Registry
    Custom["Custom Adapters\n(extensions/*.ts + Redeploy)"] --> Registry
    Registry["ExtensionRegistry\n(src/extensions/registry.ts)"] --> Gatekeeper["AI Gatekeeper & API Routes\n(DLP / Policy / RBAC 強制)"]
```

| 区分 | 切替・追加方法 | 主なユースケース | 再デプロイ |
| :--- | :--- | :--- | :---: |
| **同梱拡張（Bundled Extensions）** | `bukatsu.config.ts` の `extensions.bundled` および Explore / 管理画面（D1 `extension_settings`）でランタイム ON/OFF 切替 | GitHub / Google / Discord OAuth、Discord Webhook 通知（`notify-discord-webhook`）、Cloudflare R2、Supabase pgvector | 不要（ただし Wrangler Secret / Binding 未設定時は要設定） |
| **カスタム拡張（Custom Extensions）** | 部活の Fork リポジトリ内の `extensions/` ディレクトリに TypeScript アダプタを追加し、`ExtensionRegistry` へ登録して `wrangler deploy` | 学内 SSO、独自ローカル LLM、外部 MCP サーバー、部活固有の通知・ストレージ連携 | 必要 |

> [!IMPORTANT]
> **動的コード実行（Dynamic Workers / `eval`）を使わない理由と Durable Objects の前提**
> Cloudflare Workers Free 枠の制約およびセキュリティ上の理由から、管理画面からの任意コードアップロードやランタイム `eval`（Dynamic Workers）は行わない。一方、**SQLite ベース Durable Objects は Workers Free プラン（クレカ不要）に含まれる**ため、通知配信の永続リトライキュー（`NotificationQueueDO` + `alarm()`）はデフォルト構成のコア基盤として利用できる。同梱拡張は事前ビルド済みアダプタのフラグ切替、カスタム拡張は Git + TypeScript 型チェックを通した安全な再デプロイで提供する。

---

## 2. 6 つのコアアダプタインターフェース（`src/extensions/types.ts`）

すべての拡張は共通メタデータ `ExtensionMeta` を継承し、`ExtensionKind`（`"ai" | "auth" | "storage" | "search" | "notification" | "mcp"`）で識別される判別共用体 `BukatsuExtension` として扱われる。

### 2.1 共通メタデータ (`ExtensionMeta`)

```ts
export type ExtensionKind =
  | "ai"
  | "auth"
  | "storage"
  | "search"
  | "notification"
  | "mcp";

export interface ExtensionMeta {
  id: string;
  name: string;
  kind: ExtensionKind;
  version: string;
  description: string;
  /** Whether this adapter is bundled in core (toggleable in Admin UI) vs custom code */
  bundled?: boolean;
  /** Required Wrangler secrets (names only, never values) */
  requiredSecrets?: readonly string[];
  /** Optional paid Cloudflare / external services required */
  externalRequirements?: readonly string[];
}
```

### 2.2 `AIProviderAdapter` (`kind: "ai"`)

Workers AI 以外の LLM（OpenAI 互換 API、Gemini、Groq、学内ローカル LLM 等）を追加する。`dataPolicy`（`"no_training" | "may_train"`）の宣言を必須とし、Layer 3 Provider Data-Policy Gating と連動する。

```ts
export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
}

export interface AiCompletionRequest {
  model: string;
  messages: readonly ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  /** Personal BYOK key (already verified for strict sender ownership) */
  byokApiKey?: string;
}

export interface AiCompletionResponse {
  content: string;
  model: string;
  tokensUsed?: number;
}

export interface AIProviderAdapter extends ExtensionMeta {
  kind: "ai";
  dataPolicy: AiDataPolicy;
  complete(
    req: AiCompletionRequest,
    env: Record<string, unknown>,
  ): Promise<AiCompletionResponse>;
}
```

### 2.3 `AuthProviderAdapter` (`kind: "auth"`)

デフォルトのローカル認証（招待リンク + ID/パスワード + Passkey）に加えて、Google / GitHub / Discord OAuth や学内 OIDC 連携を追加する。認証成功後は `oauth_accounts` テーブルを介して招待済みアカウントへ紐づける（`auth.inviteOnly: true` の原則を維持）。

```ts
export interface OAuthUserIdentity {
  provider: string;
  providerAccountId: string;
  suggestedHandle: string;
  avatarUrl?: string;
}

export interface AuthProviderAdapter extends ExtensionMeta {
  kind: "auth";
  getAuthorizationUrl(params: {
    state: string;
    redirectUri: string;
    env: Record<string, unknown>;
  }): Promise<string>;
  exchangeCode(params: {
    code: string;
    redirectUri: string;
    env: Record<string, unknown>;
  }): Promise<OAuthUserIdentity>;
}
```

### 2.4 `StorageAdapter` (`kind: "storage"`)

画像・スライド・添付ファイル等のバイナリ保存を拡張する（デフォルトではテキスト中心の D1 運用で R2 不要。大容量ファイルが必要になった部活のみ R2 や外部ストレージを追加）。Workers の 128 MB メモリ制限を守るため `ReadableStream<Uint8Array>` ストリーミングに対応する。

```ts
export interface StorageObject {
  key: string;
  contentType: string;
  body: ReadableStream<Uint8Array> | ArrayBuffer;
  sizeBytes?: number;
}

export interface StorageAdapter extends ExtensionMeta {
  kind: "storage";
  put(
    object: StorageObject,
    env: Record<string, unknown>,
  ): Promise<{ key: string }>;
  get(
    key: string,
    env: Record<string, unknown>,
  ): Promise<StorageObject | null>;
  delete(key: string, env: Record<string, unknown>): Promise<void>;
}
```

### 2.5 `SearchAdapter` (`kind: "search"`)

デフォルトの D1 FTS5（`knowledge_docs_fts`）を補完または置き換え、セマンティック検索（Supabase pgvector、Cloudflare Vectorize 等）を導入する。**PII テーブルは絶対にインデックス・検索してはならず**、`maxSensitivity === "public"` 指定時は `internal_club` ドキュメントを除外する契約を持つ。

```ts
export interface SearchHit {
  docId: string;
  slug: string;
  title: string;
  snippet: string;
  score: number;
  sensitivity: ContextSensitivity;
}

export interface SearchAdapter extends ExtensionMeta {
  kind: "search";
  /**
   * Searches club knowledge ONLY (never PII tables).
   * Must filter out `internal_club` hits when `maxSensitivity === "public"`.
   */
  searchKnowledge(params: {
    query: string;
    limit: number;
    maxSensitivity: ContextSensitivity;
    env: Record<string, unknown>;
  }): Promise<SearchHit[]>;
}
```

### 2.6 `NotificationAdapter` (`kind: "notification"`) とコア配信リトライ基盤

Gatekeeper の承認依頼、GitHub マイルストーン更新、部内お知らせを Discord / Slack / メール等へ通知する。**`NotificationPayload` には生の PII を絶対に含めない**（送信前に `src/notifications/dispatcher.ts` が Fail-Closed DLP チェックを実行し、アダプタ側でも二重検査する）。

```ts
export interface NotificationPayload {
  event:
    | "gatekeeper.approval_requested"
    | "github.milestone_update"
    | "club.announcement";
  title: string;
  body: string;
  url?: string;
  /** Must NEVER include raw PII */
  metadata?: Record<string, string | number | boolean>;
}

export interface NotificationAdapter extends ExtensionMeta {
  kind: "notification";
  send(
    payload: NotificationPayload,
    env: Record<string, unknown>,
  ): Promise<void>;
}
```

- **インターフェース非破壊 + DO 共通リトライ (`NotificationQueueDO`)**: `NotificationAdapter` の `send(payload, env)` 契約は変更せず、リトライ・冪等性管理・失敗履歴はコアの `src/notifications/dispatcher.ts` と `NotificationQueueDO`（`src/do/notification-queue.ts`、DO SQLite + `alarm()`）が共通で担うため、すべての通知アダプタが自動的にリトライ恩恵を受けられる。

### 2.7 `ExternalMcpAdapter` (`kind: "mcp"`)

外部の MCP（Model Context Protocol）サーバーを AI ツール群へ接続する。外部 MCP ツールも Layer 2 DLP（送信前検査）および Layer 3 データポリシー判定を継承し、副作用のあるツールは `requiresApproval: true` として Gatekeeper 承認フローを通す。

```ts
export interface ExternalMcpToolDef {
  name: string;
  description: string;
  requiresApproval: boolean;
}

export interface ExternalMcpAdapter extends ExtensionMeta {
  kind: "mcp";
  /** External MCP adapters inherit Layer 2 DLP & Layer 3 provider-policy checks */
  listTools(env: Record<string, unknown>): Promise<ExternalMcpToolDef[]>;
  callTool(
    toolName: string,
    args: Record<string, unknown>,
    env: Record<string, unknown>,
  ): Promise<unknown>;
}
```

---

## 3. `ExtensionRegistry` とランタイム有効化制御

`src/extensions/registry.ts` の `ExtensionRegistry` は、Isolate 起動時に登録される**不変（Immutable）な拡張カタログ**を保持する。

- **グローバル可変状態の禁止**: 拡張の有効／無効状態（ON/OFF）はレジストリ内部に書き換えて保持せず、リクエストごとに `bukatsu.config.ts` の `extensions.bundled` および D1 `extension_settings` テーブルから読み取って `registry.listByKind(kind, enabledFlags)` へ渡す。
- **主なメソッド**:
  - `register(extension)` / `createExtensionRegistry(initial)`（重複 ID は起動時に例外で検知）
  - `get(id)` / `listAll()` / `listByKind(kind, enabledFlags?)`
  - 型安全な種別アクセサ: `getAiProvider(id)`, `getAuthProvider(id)`, `getStorage(id)`, `getSearch(id)`, `getNotification(id)`, `getMcp(id)`
- **有効化優先順位**:
  1. D1 `extension_settings` に該当 `extension_id` のレコードがある場合はその `enabled` を採用（顧問が Admin UI で切替可能）。
  2. D1 に未設定の場合は `bukatsu.config.ts` の `extensions.bundled[id]` をデフォルト値として採用。
  3. 必要な Wrangler Secret（`requiredSecrets`）やバインディングが未設定の場合は、起動クラッシュさせず安全にエラーを返却して管理画面へ不足シークレット名を表示する。

---

## 4. 同梱拡張アダプタ（`extensions/`）と Discord Webhook 通知実装

リポジトリの `extensions/` には以下の 4 つの同梱アダプタが含まれている（いずれも `bukatsu.config.ts` の `extensions.bundled` ではデフォルト `false`）。

| ファイル | 拡張 ID | 種別 | 必要シークレット / バインディング | 備考 |
| :--- | :--- | :--- | :--- | :--- |
| `extensions/notify-discord.ts` | `notify-discord-webhook` | `notification` | `DISCORD_WEBHOOK_URL` | **本実装済み**。Discord Incoming Webhook へ非 PII の Embed 通知を送信（URL 厳格検証・DLP・`NotificationQueueDO` リトライ対応） |
| `extensions/storage-r2.ts` | `storage-r2` | `storage` | `wrangler.jsonc` に R2 バインディング `MEDIA_BUCKET` | R2 は Cloudflare 側で決済手段登録が必要なためデフォルト無効 |
| `extensions/search-supabase.ts` | `search-supabase-pgvector` | `search` | `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | 外部無料枠 Supabase プロジェクトの `search_club_knowledge` RPC を呼び出し |
| `extensions/auth-oauth.ts` | `auth-github-oauth`（および `createOAuthExtensionStub` で `google` / `discord` 生成可） | `auth` | `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` 等 | `auth.inviteOnly` と組み合わせて既存部員アカウントへ安全に紐づけ |

### 4.1 Discord Webhook 通知（`extensions/notify-discord.ts`）の仕様とセットアップ

1. **有効化とシークレット登録**:
   - `bukatsu.config.ts` の `extensions.bundled["notify-discord-webhook"]` を `true` に設定するか、デプロイ後に顧問（`advisor`）が Explore 画面（`PATCH /api/extensions/notify-discord-webhook`）から有効化する。
   - 送信先チャンネルの Incoming Webhook URL を Wrangler Secret として登録する（コードや `wrangler.jsonc` には記載しない）：
     ```bash
     npx wrangler secret put DISCORD_WEBHOOK_URL
     ```
2. **Webhook URL 厳格検証（`validateDiscordWebhookUrl`）と HTTP 安全性**:
   - `https:` スキームかつホスト名が `discord.com` / `discordapp.com` / `ptb.discord.com` / `canary.discord.com` のいずれかであり、パスが `/api/webhooks/<数字ID>/<トークン>` に一致する URL のみ許可する（認証情報・ポート番号・クエリ・フラグメント・非 HTTPS・任意 URL は即座に非リトライ失敗として拒否）。
   - Web 標準 `fetch` のみを使用し、`redirect: "manual"` および 10 秒タイムアウト（`AbortSignal.timeout(10_000)`）を強制する。
   - Embed は `allowed_mentions: { parse: [] }` を指定して `@everyone` 等を無効化し、タイトル（256 文字）・本文（4096 文字）・metadata フィールド（最大 10 件）の長さ上限を適用する。エラーメッセージや SQLite 保存文字列からは `redactDiscordWebhookUrl` により Webhook URL／トークンを `[REDACTED_DISCORD_WEBHOOK]` にマスクする。
3. **送信前 DLP ガード（Fail-Closed）**:
   - キュー投入前および手動再送前に `src/notifications/dispatcher.ts` / `src/routes/extensions.ts` が `runFailClosedDlpCheck`（D1 登録済み暗号化実名照合を含む）を実行し、ブロック時は `ai.dlp_blocked` 監査ログを記録して送信を中止する。
   - さらに `extensions/notify-discord.ts` 内でも `scanTextForPii` により `title` / `body` / `url` / `metadata` の全キー・値を再検査する二重防御を行う。
4. **DO + `alarm()` による冪等配信・リトライ・配信失敗管理（`NotificationQueueDO`）**:
   - **冪等性キー重複排除**: `notification_deliveries.idempotency_key` の `UNIQUE` 制約により同一通知（例: `gatekeeper.approval_requested:<approvalId>`）の二重送信を防止する。
   - **クラッシュセーフな初期リース**: 外部 `fetch` 実行前に DO SQLite へ `'retrying'` 状態と初期リカバリリース（+60 秒、`setAlarm`）を書き込んでから初回送信を試行する。
   - **リトライ戦略**: HTTP `429`（`Retry-After` ヘッダおよび Discord JSON `retry_after` を尊重、1 秒〜1 時間にクランプ）、`5xx`、ネットワーク障害は `attempt_count < max_attempts`（デフォルト 5 回）の間 `status = 'retrying'` として指数バックオフ（30 秒 × `2^(attempt-1)`、上限 30 分）で `ctx.storage.setAlarm()` に再スケジュールする（1 回の `alarm()` あたり最大 10 件の有界バッチ処理）。
   - **永続失敗（`failed` /「配信失敗」）と手動再送**: 非リトライ対象（`400`/`401`/`403`/`404`・`3xx` リダイレクト・DLP ブロック・URL 不正・シークレット未設定）または最大試行回数到達後は `status = 'failed'` として記録する。
5. **API と Explore UI での管理（`src/routes/extensions.ts` / `web/src/components/ExploreView.svelte`）**:
   - `GET /api/extensions`: 同梱拡張一覧、有効状態、不足シークレット名（値は返さない）、失敗通知件数（`failedDeliveryCount`）を返却。
   - `PATCH /api/extensions/:id`（`advisor` 専用）: 拡張の有効／無効を D1 `extension_settings` へ保存。
   - `GET /api/extensions/notifications/deliveries`（`advisor` / `officer`）: DO SQLite から配信履歴を取得し、Explore 画面で「**配信失敗**」（`failed`）ステータスやエラー概要を確認可能。
   - `POST /api/extensions/notifications/deliveries/:id/retry`（`advisor` 専用）: `failed` 状態のレコードのみ手動再送を許可（他状態や拡張無効時は `409`、再送前にも Fail-Closed DLP を再実行）。
   - `POST /api/extensions/notifications/test`（`advisor` 専用）: 非 PII のテスト通知を送信して疎通確認する。

---

## 5. カスタム拡張の作成・登録手順とセキュリティ規約

### 5.1 作成手順

1. `extensions/<my-adapter>.ts` を作成し、`src/extensions/types.ts` の該当インターフェース（例: `NotificationAdapter`）を実装して export する。
2. 必要なシークレット名を `requiredSecrets` に宣言し、`wrangler secret put <SECRET_NAME>` で登録する（非シークレット設定のみ `extension_settings.config_json` や `bukatsu.config.ts` に記述）。
3. `bukatsu.config.ts` の `extensions.custom` に識別子を追加し、アプリの `createExtensionRegistry([...])` へ登録する。
4. `npm run typecheck && npm run test && npm run build` で型エラーおよび圧縮バンドルサイズ（3 MB 上限、目標 1 MB 未満）を確認してから `wrangler deploy` する。

### 5.2 拡張が必ず遵守すべきセキュリティ規約

1. **PII テーブルへのアクセス禁止**: 拡張から `member_pii_fields`、`pii_categories`、`pii_category_grants`、`user_ai_keys` へ直接クエリしてはならない。
2. **Gatekeeper の迂回禁止**: AI・検索・MCP 拡張は必ず `src/gatekeeper/` の Layer 2 DLP と Layer 3 データポリシー検証の配下で実行する。
3. **シークレットのハードコード禁止**: API キー・Webhook URL・OAuth Client Secret は必ず `env`（Wrangler Secret）から取得する。
4. **Workers Free リソース制約の遵守**: 重い npm パッケージ（巨大 SDK や Node 依存ライブラリ）を避け、標準 `fetch` と Web Crypto API を用いてバンドルサイズと 10ms CPU 時間を圧迫しないようにする。
