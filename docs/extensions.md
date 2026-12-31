# ハイブリッド拡張アーキテクチャ仕様書（Extensions）

本ドキュメントは、BukatsuOS が「**完全無料・クレカ不要の Cloudflare Free 構成**」をデフォルトに保ちながら、部活の成長や要件に応じて有料サービス・外部無料枠サービス・学内独自ツールを安全に追加できるようにする **ハイブリッド拡張アーキテクチャ** の仕様を定義する。

すべての型定義とレジストリ仕様は `src/extensions/types.ts`、`src/extensions/registry.ts`、および `extensions/` のスターター実装と 100% 一致する。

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
| **同梱拡張（Bundled Extensions）** | `bukatsu.config.ts` の `extensions.bundled` および管理画面（Admin UI -> D1 `extension_settings`）でランタイム ON/OFF 切替 | GitHub / Google / Discord OAuth、Discord Webhook 通知、Cloudflare R2、Supabase pgvector | 不要（ただし Wrangler Secret / Binding 未設定時は要設定） |
| **カスタム拡張（Custom Extensions）** | 部活の Fork リポジトリ内の `extensions/` ディレクトリに TypeScript アダプタを追加し、`ExtensionRegistry` へ登録して `wrangler deploy` | 学内 SSO、独自ローカル LLM、外部 MCP サーバー、部活固有の通知・ストレージ連携 | 必要 |

> [!IMPORTANT]
> **動的コード実行（Dynamic Workers / `eval`）を使わない理由**
> Cloudflare Workers Free 枠の制約およびセキュリティ上の理由から、管理画面からの任意コードアップロードやランタイム `eval` は行わない。同梱拡張は事前ビルド済みアダプタのフラグ切替、カスタム拡張は Git + TypeScript 型チェックを通した安全な再デプロイで提供する。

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

### 2.6 `NotificationAdapter` (`kind: "notification"`)

Gatekeeper の承認依頼、GitHub マイルストーン更新、部内お知らせを Discord / Slack / メール等へ通知する。**`NotificationPayload` には生の PII を絶対に含めない**。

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

## 4. 同梱スターター拡張アダプタ例（`extensions/`）

リポジトリの `extensions/` には以下の 4 つのスターター実装が含まれている（いずれもデフォルトでは無効）。

| ファイル | 拡張 ID | 種別 | 必要シークレット / バインディング | 備考 |
| :--- | :--- | :--- | :--- | :--- |
| `extensions/storage-r2.ts` | `storage-r2` | `storage` | `wrangler.jsonc` に R2 バインディング `MEDIA_BUCKET` | R2 は Cloudflare 側で決済手段登録が必要なためデフォルト無効 |
| `extensions/search-supabase.ts` | `search-supabase-pgvector` | `search` | `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | 外部無料枠 Supabase プロジェクトの `search_club_knowledge` RPC を呼び出し |
| `extensions/auth-oauth.ts` | `auth-github-oauth`（および `createOAuthExtensionStub` で `google` / `discord` 生成可） | `auth` | `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` 等 | `auth.inviteOnly` と組み合わせて既存部員アカウントへ安全に紐づけ |
| `extensions/notify-discord.ts` | `notify-discord-webhook` | `notification` | `DISCORD_WEBHOOK_URL` | 進捗・承認通知を Discord Embed で送信（PII 送信厳禁） |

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
