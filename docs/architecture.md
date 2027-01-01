# BukatsuOS アーキテクチャ設計書

本ドキュメントは、学校・大学のコンピュータ部／技術系サークル向けオープンソース基盤 **BukatsuOS** の全体アーキテクチャ、Cloudflare Workers Free 枠におけるリソース設計、UI/UX モデル（Workspaces & Outputs）、および単一 Worker 構成の詳細を定義する。

---

## 1. 設計思想と不変の原則

BukatsuOS は以下の 5 つの設計原則に基づいて構築される。

1. **Single-Tenant OSS Template（部活ごとの Fork & Self-Deploy）**
   - マルチテナント SaaS ではなく、各部活がリポジトリを Fork し、自部の Cloudflare アカウントへセルフデプロイして運用する単一テナント構成を採用する。
   - 初期セットアップは `bukatsu.config.ts` と `npm run setup` CLI で完結させ、**未認証のブラウザ初期設定画面は一切設けない**。
2. **Zero-Cost / No-Credit-Card Default（完全無料・クレカ不要スタート）**
   - デフォルト構成は **Cloudflare Workers Free + D1 + KV + Durable Objects (SQLite) + Workers AI** で完結する。
   - SQLite ベースの Durable Objects（`ClubStateDO` / `WorkspaceRoomDO` / `NotificationQueueDO`）はクレジットカード登録不要の Workers Free プランで利用可能（100,000 req/日、13,000 GB-s/日、5 GB ストレージ）。一方、Dynamic Workers、Vectorize、R2 はデフォルト要件に含めない。
3. **Hybrid Extension Architecture（ハイブリッド拡張アーキテクチャ）**
   - コアは抽象アダプタインターフェース（AI / Auth / Storage / Search / Notification / External MCP）に依存する。
   - 同梱拡張（Bundled Extensions）は管理画面（Admin UI）からランタイム切替でき、有料サービスや外部無料枠（R2、Supabase pgvector、OAuth、Discord 等）を使う独自拡張は `extensions/` に追加して再デプロイする。
4. **Security & Privacy by Architecture（4層 AI 情報漏洩防御）**
   - 部員の個人情報（PII）はカテゴリ別に暗号化・アクセス制御され、AI パイプラインから構造的・技術的に隔離される（詳細は [security-and-gatekeeper.md](./security-and-gatekeeper.md)）。
5. **GitHub-Native Dev Progress（二重管理の排除）**
   - 部活内の開発プロジェクトはすべて GitHub リポジトリを正（Single Source of Truth）とし、BukatsuOS 独自のカンバン／タスク管理は持たない。GitHub App + Webhook の読み取り専用同期により、文化祭・コンテスト等の部活全体マイルストーンへ進捗を集約する。

---

## 2. システム全体構成図

```mermaid
flowchart TB
    subgraph Client["Client (Browser / PWA)"]
        SPA["Svelte 5 + Vite SPA\n(Dark/Light Responsive UI)"]
    end

    subgraph CF["Cloudflare Workers Free (Single Worker)"]
        Assets["Workers Static Assets\n(dist/client)"]
        subgraph Worker["Hono API & Gatekeeper (src/index.ts)"]
            AuthMW["Auth & RBAC Middleware\n(Session / Passkey / OAuth Ext)"]
            Gatekeeper["4-Layer AI Gatekeeper\n1. Tool Isolation\n2. Server-side DLP\n3. Provider Policy Guard\n4. Tool Approval Queue"]
            API["REST API Routes\n(/api/workspaces, /api/outputs,\n/api/knowledge, /api/directory,\n/api/progress, /api/admin)"]
            Webhook["GitHub Webhook Handler\n(POST /api/webhooks/github)"]
            ExtReg["Extension Registry\n(AI / Auth / Storage / Search /\nNotification / External MCP)"]
        end
        D1[("Cloudflare D1\n(SQLite + FTS5 +\nAES-GCM Encrypted PII)")]
        KV[("Cloudflare KV\n(Session Cache Only:\nsession:<tokenHash>)")]
        DO[("Durable Objects (SQLite)\nClubStateDO / WorkspaceRoomDO /\nNotificationQueueDO")]
        WAI["Workers AI\n(Default Provider:\nNo Training)"]
    end

    subgraph External["External Services (Optional / Extensions)"]
        ExtAI["External AI Providers\n(OpenAI-compatible / Gemini / Groq /\nUser BYOK)"]
        GH["GitHub App\n(Read-only API & Webhooks)"]
        ExtSvc["Optional Extensions\n(Discord Webhook / OAuth / R2 /\nSupabase pgvector / External MCP)"]
    end

    SPA -->|"Static Files (/, /assets/*)"| Assets
    SPA -->|"JSON API & WS (/api/*)"| AuthMW
    AuthMW --> API
    AuthMW --> Gatekeeper
    API --> D1
    API -->|"Session Read/Write"| KV
    API -->|"Quota / RateLimit / WS Push / Retry"| DO
    API --> ExtReg
    Gatekeeper -->|"Layer 1-4 Check"| D1
    Gatekeeper -->|"Atomic Quota Check"| DO
    Gatekeeper -->|"Default / Internal Context"| WAI
    Gatekeeper -->|"Policy-Checked / BYOK"| ExtAI
    GH -->|"HMAC-SHA256 Signed Webhook"| Webhook
    Webhook -->|"Read-only Sync"| D1
    DO -.->|"Queued Delivery + Alarm Retry"| ExtSvc
    ExtReg -.->|"Optional Adapters"| ExtSvc
```

---

## 3. 単一 Worker 構成（Hono + Svelte 5 Static Assets）

BukatsuOS はフロントエンドとバックエンドを **単一の Cloudflare Worker** としてビルド・デプロイする。これにより CORS の複雑化を防ぎ、セッション Cookie（`HttpOnly`, `Secure`, `SameSite=Lax`）を同一オリジンで安全に扱える。

### 3.1 リクエストルーティング

`wrangler.jsonc` の `assets` 設定により、API ルートのみを優先的に Worker へ渡し、それ以外のフロントエンドルートは Workers Static Assets が SPA として配信する。

```jsonc
{
  "assets": {
    "directory": "./dist/client",
    "binding": "ASSETS",
    "not_found_handling": "single-page-application",
    "run_worker_first": ["/api/*"]
  }
}
```

- `/api/*`: 常に Hono Worker（`src/index.ts`）が処理する。
- `/`, `/workspaces/*`, `/progress`, `/directory`, `/knowledge`, `/outputs/*`, `/explore`, `/assets/*`: Workers Static Assets が直接配信する（Worker の 10ms CPU 枠および 100k req/day 枠を消費しない）。

### 3.2 ディレクトリ構成

```text
BukatsuOS/
├── bukatsu.config.ts       # 部活ごとの設定（部活名・PIIカテゴリ・AIクォータ・有効拡張等）
├── wrangler.jsonc          # Cloudflare Workers / D1 / KV / AI / Static Assets / Observability 設定
├── drizzle.config.ts       # Drizzle Kit マイグレーション設定
├── drizzle/                # D1 用 SQL マイグレーション（FTS5 仮想テーブル含む）
├── src/                    # バックエンド（Cloudflare Worker / Hono）
│   ├── index.ts            # Hono エントリポイント & ルーティング
│   ├── db/                 # Drizzle スキーマ・クエリヘルパー
│   ├── gatekeeper/         # 4層 AI 漏洩防御（crypto, dlp, policy, tools）
│   ├── extensions/         # コア拡張アダプタ型定義 & レジストリ
│   └── routes/             # 機能別 API ルーター
├── web/                    # フロントエンド（Svelte 5 + Vite SPA）
│   └── src/                # Cloudflare OS 風 UI シェル & 各種ビュー
├── extensions/             # 部活独自のカスタム拡張配置ディレクトリ
├── scripts/                # CLI ツール（setup.ts 等）
├── tests/                  # Vitest ユニット／統合テスト
└── docs/                   # 技術仕様書（本ディレクトリ）
```

### 3.3 Cloudflare Workers 実行ベストプラクティス

Cloudflare Workers ランタイムの特性に合わせ、以下を実装規約として強制する。

- **最新の `compatibility_date` + `nodejs_compat`**: `wrangler.jsonc` に最新の `compatibility_date` と `compatibility_flags: ["nodejs_compat"]` を設定し、定期更新する。
- **Observability の有効化**: `observability.enabled: true`、`observability.logs.enabled: true`、`observability.traces.enabled: true` を設定し、ログはすべて構造化 JSON（`console.log(JSON.stringify({...}))`）で出力する（平文 PII は絶対に出力しない）。
- **型生成の一元化**: `Env` 型を手書きせず、`npm run cf-typegen`（`wrangler types`）で自動生成したバインディング型を使用する。
- **シークレット管理**: `PII_MASTER_KEY`、`SESSION_SECRET`、`GITHUB_WEBHOOK_SECRET`、`GITHUB_APP_PRIVATE_KEY`、外部 AI API キー等はすべて `wrangler secret put` で管理し、リポジトリや `wrangler.jsonc` の `vars` に平文記載しない。
- **グローバル可変状態の禁止**: Isolate がリクエスト間で再利用されるため、モジュールスコープにリクエスト依存の可変状態（認証ユーザーや復号済み PII 等）を保持しない。
- **ストリーミングと `ctx.waitUntil()`**: AI 応答の SSE ストリーミングや大きめのレスポンスはメモリ（128 MB 上限）にバッファリングせずストリーム転送する。監査ログの補助処理や Webhook 後の同期など、レスポンス返却後に実行可能な処理は `ctx.waitUntil(...)` に紐づける（`ctx` を分割代入しない）。
- **Web Crypto API の徹底**: ID 生成・トークン生成は `crypto.randomUUID()` / `crypto.getRandomValues()` を使用し、`Math.random()` を禁止する。秘密値の比較は SHA-256 ダイジェスト化後の `crypto.subtle.timingSafeEqual()` を使用する。

---

## 4. Cloudflare Workers Free 枠リソースバジェット設計

部活の日常運用（部員数 10〜100 名規模を想定）が無料枠内に安定して収まるよう、各リソースの上限と設計上の配慮を定義する。

| リソース | Free 枠上限 | BukatsuOS の設計上限・運用方針 |
| :--- | :--- | :--- |
| **Worker リクエスト数** | 100,000 req / 日 | 静的アセットは Static Assets 直接配信でカウント外。共有ワークスペースは `WorkspaceRoomDO` による WebSocket Hibernation プッシュ同期を優先し、非対応環境のみ 20 秒間隔ポーリング（タブ非表示時は停止）へ自動フォールバックすることで、部員 50 名同時利用でも 1 日数千〜1 万 req 程度に抑制。 |
| **Worker CPU 時間** | **10 ms / リクエスト** | ネットワーク I/O（D1・KV・DO RPC・Workers AI・外部 LLM・GitHub API 待機）は CPU 時間に算入されない。同期処理を軽量化するため、パスワードハッシュ（PBKDF2）・AES-GCM 暗号化はネイティブ Web Crypto API を使用し、DLP 実名照合は正規化済みリストに対する軽量走査（1〜2ms 以内）に抑える。 |
| **Worker メモリ** | 128 MB / Isolate | AI 応答は SSE ストリーミング転送し、リクエストボディサイズに上限（例: 256 KB）を設定。Zod 等のバリデータを利用する場合は軽量版（Zod 4.5+ 相当または軽量バリデーション）を採用。 |
| **Worker バンドルサイズ** | **3 MB（圧縮後）** | 目標値は **1 MB 未満（圧縮後）**。Hono + Drizzle SQLite コア + Web Crypto のみで構成し、巨大な Node.js ライブラリや重い暗号／PDF ライブラリを Worker 側にバンドルしない。CI で圧縮サイズを自動計測する。 |
| **D1 ストレージ / クエリ** | 5 GB ストレージ<br>5M rows read / 日<br>100k rows write / 日 | テキスト中心（Markdown ナレッジ、チャット履歴、GitHub メタデータ、暗号化 PII）のため数年運用でも数十 MB 程度。FTS5 仮想テーブルにより外部ベクトル DB なしで高速全文検索を実現。 |
| **KV ストレージ / 操作** | 1 GB ストレージ<br>100k reads / 日<br>**1,000 writes / 日** | **最重要制約（書き込み 1,000 回/日）**。1,000 writes/日上限を圧迫しないよう、**KV は読み取り中心のログインセッションキャッシュ（`session:<tokenHash>`）専用**に限定する。AI クォータ・レート制限・短命トークンはすべて `ClubStateDO`（DO SQLite）へ移行し、KV 書き込みはログイン時・ログアウト時のセッション作成／破棄のみとする。 |
| **Durable Objects (SQLite)** | **100,000 req / 日**<br>（HTTP / RPC / 着信 WS / alarm 合算）<br>**13,000 GB-s / 日**<br>**5 GB ストレージ** | Workers Free プラン（クレカ不要）で利用可能。BukatsuOS では 3 クラスを運用:<br>1. `ClubStateDO`: AI 日次クォータ（`ai-quota`）・認証レート制限・短命ワンタイムトークン（WebAuthn チャレンジ / OAuth state）。<br>2. `WorkspaceRoomDO`: 共有 Workspace ごとの WebSocket Hibernation ルーム（クライアント→サーバー投稿は REST POST に保ち、WS はサーバー→クライアントのプッシュ専用にすることで着信 WS クォータ消費を最小化）。<br>3. `NotificationQueueDO`: 外部通知の冪等配信・指数バックオフ／`Retry-After` リトライ（`alarm()` バッチ）。 |
| **Workers AI** | **10,000 neurons / 日** | 高効率モデル（デフォルト設定: `@cf/meta/llama-3.3-70b-instruct-fp8-fast`、利用規模に応じて 8B 等へ変更可能）を採用。部員単位の日次リクエスト上限（`ai.quotas.dailyRequestsPerUser`）＋部活全体上限（`ai.quotas.dailyRequestsClubTotal`）＋枯渇時の外部プロバイダ自動フォールバック＋個人 BYOK で柔軟に吸収する。 |

> [!IMPORTANT]
> **KV 書き込み上限（1,000 writes/day）への配慮**
> Workers Free 枠で最も枯渇しやすいのは KV の日次書き込み回数である。チャットメッセージ、ワークスペース更新、監査ログ、GitHub 同期データは **D1（100,000 rows written/day）** に書き込み、AI クォータ・認証レート制限・WebAuthn チャレンジ／OAuth state は **Durable Objects SQLite（`ClubStateDO`）** で管理する。KV の用途は「ログイン時のセッションキャッシュ（`session:<tokenHash>`）の作成／破棄」に厳格限定する。

---

## 5. UI・情報設計（Cloudflare OS インスパイア）

UI は Cloudflare OS に着想を得たミニマルなダーク／ライトテーマ対応のレスポンシブ SPA（Svelte 5）とする。**動的な Gadget コード生成・サンドボックス実行機能は意図的に採用しない**（セキュリティ・バンドルサイズ・保守性の観点から、安定した組み込みアプリと構造化 Outputs に集中する）。

### 5.1 ナビゲーション構造

```text
+--------------------+------------------------------------------------------+
| BukatsuOS          |  [Theme Toggle] [Role Badge] [User Menu]             |
| (Club Name)        +------------------------------------------------------+
|                    |                                                      |
| > Home             |          何に取り組みますか？                          |
| > Workspaces       |   +----------------------------------------------+   |
|   - Personal       |   | プロンプト入力 / ナレッジ検索 / 進捗確認...    |   |
|   - Shared (Team)  |   +----------------------------------------------+   |
| > Apps             |   [AI Provider: Workers AI v] [Context: Internal v]  |
|   - Progress       |                                                      |
|   - Directory      |   [Recent Workspaces]  [Active Club Milestones]      |
|   - Knowledge      |   [Pinned Outputs]     [Pending Approvals (if any)]  |
| > Outputs          |                                                      |
| > Explore          |                                                      |
+--------------------+------------------------------------------------------+
```

| セクション | 役割 |
| :--- | :--- |
| **Home** | 中央プロンプトバー（「何に取り組みますか？」）、最近の Workspace、進行中の部活イベント進捗、承認待ち Gatekeeper 提案のサマリーを表示。 |
| **Workspaces** | タスク単位で永続化される AI 対話・作業空間。`Personal`（個人用）と `Shared`（チーム／プロジェクト共有）を切り替え可能。 |
| **Apps > Progress** | GitHub リポジトリから自動集約された文化祭・コンテスト等のマイルストーン進捗ビュー（読み取り専用）。 |
| **Apps > Directory** | 部員名簿アプリ。一般部員には公開プロフィールのみ表示し、顧問・権限付与された幹部のみカテゴリ別個人情報（復号＋監査ログ記録）を閲覧・編集可能。 |
| **Apps > Knowledge** | D1 Markdown + FTS5 による部内ナレッジベース（環境構築手順、引き継ぎ資料、部則、ノウハウ記事）。AI 検索クエリ拡張に対応。 |
| **Outputs** | Workspace や手動作成から生まれた成果物（議事録、企画書、チェックリスト、技術メモ）を独立して閲覧・共有するライブラリ。 |
| **Explore** | 有効化されている機能・拡張（Extensions）、利用可能な AI プロバイダ・残クォータ、部内テンプレートの一覧。顧問／幹部には管理設定（Admin）への導線を表示。 |

---

## 6. Workspace・Outputs・AI クォータモデル

### 6.1 永続タスク単位 Workspace（`WorkspaceRoomDO` WebSocket Hibernation プッシュ + ポーリングフォールバック）

Workspace は単発のチャットではなく、特定のタスクやプロジェクト（例:「文化祭展示ポスター企画」「Web 班フロントエンド質問部屋」）に紐づく永続コンテナである。

- **Personal Workspace (`scope = 'personal'`)**: 作成者本人のみが閲覧・投稿可能。
- **Shared Workspace (`scope = 'shared'`)**: 指定した部員／チーム（`workspace_members`）で会話履歴・参照コンテキスト・紐づく Outputs を共有する。
- **リアルタイム同期方式（`WorkspaceRoomDO` + WebSocket Hibernation API）**:
  - **D1 を唯一の Source of Truth として維持**: すべてのメッセージ・メンバー権限・Gatekeeper 承認状態は D1 に永続化される。共有 Workspace ごとに 1 つの `WorkspaceRoomDO` インスタンス（`env.WORKSPACE_ROOM_DO.getByName(workspaceId)`）を割り当てるが、DO 自体は接続中の WebSocket 登録のみを管理するため、DO が退避・再起動してもデータ損失は起きない。
  - **サーバー→クライアントのプッシュ専用 WebSocket（`GET /api/workspaces/:id/ws`）**:
    - 接続時に `requireAuth`（セッション Cookie 認証）、`Origin` ヘッダ検証（CSWSH 防止）、および `resolveWorkspaceMembership`（`personal` Workspace は `400`、非メンバー／不在は `404`）を強制したうえで、認証済みユーザー ID・ハンドルをサニタイズしたヘッダ経由で `WorkspaceRoomDO` へ渡す。
    - DO 側は WebSocket Hibernation API（`ctx.acceptWebSocket`, `webSocketMessage`, `webSocketClose`, `webSocketError`）で待機時のメモリ・GB-s 課金を抑える。
    - クライアントからのメッセージ送信・操作は引き続き既存の REST API（`POST /api/workspaces/:id/messages` 等）で行い、WebSocket はサーバーからのプッシュ通知（`message.created` / `approval.updated` / `members.updated`）専用とすることで DO の着信メッセージ枠を消費しない（`ping` 応答のみ許可）。メンバー除外時は `disconnectUser`（Close Code `4003`）、Workspace 削除時は `closeAll`（Close Code `4004`）で即時切断する。
  - **自動 20 秒ポーリングフォールバック**: フロントエンド（`web/src/components/WorkspacesView.svelte`）は共有 Workspace 表示時に WebSocket 接続を試み、未対応ブラウザ・接続失敗・異常切断・DO 利用不可時には自動的に `GET /api/workspaces/:id?since=...` による **20 秒間隔ポーリング（`SHARED_POLL_INTERVAL_MS = 20_000`、Page Visibility API で非アクティブ時は停止）** へ切り替える。

### 6.2 共有 Workspace における個人 BYOK の厳格分離

共有 Workspace 内であっても、個人が登録した AI API キー（BYOK: Bring Your Own Key）は以下のルールで厳格に分離される。

```mermaid
sequenceDiagram
    participant U as User A (in Shared Workspace)
    participant API as Worker Gatekeeper
    participant DB as D1 (Encrypted User Key)
    participant LLM as External LLM (User A's BYOK)

    U->>API: POST /api/workspaces/:id/chat (providerMode: "byok")
    API->>API: Verify Session == User A & Workspace Member
    API->>DB: Fetch User A's encrypted BYOK (WHERE user_id = Session.userId)
    API->>API: Decrypt BYOK in request-scoped memory only
    API->>API: Run 4-Layer Gatekeeper (DLP + Policy Check)
    API->>LLM: Call LLM with User A's BYOK (Stream)
    LLM-->>U: Stream Response (SSE)
    API->>DB: Save message metadata (key_source="byok", NEVER save API key)
```

- BYOK は `user_ai_keys` テーブルに AES-GCM 暗号化保存され、**リクエスト送信者本人のセッション ID に一致するレコードのみ**取得可能。
- 共有 Workspace の他メンバーが User A の BYOK を使って推論を実行することは一切できない。
- メッセージ履歴には使用したモデル名・プロバイダ種別のみ記録し、API キーや課金アカウント情報は他メンバーへ露出しない。

### 6.3 クラブ共有クォータと自動フォールバック

1. 部活共通のプロバイダ（デフォルト: `workers-ai`）には、部員単位の日次利用上限（`bukatsu.config.ts` の `ai.quotas.dailyRequestsPerUser`、デフォルト 40 回/日）および部活全体の上限（`ai.quotas.dailyRequestsClubTotal`、デフォルト 400 回/日）を設定する。
2. クォータの照会および消費（`src/ai/quota.ts` の `getAiQuotaStatus` / `consumeAiQuota`）は、KV への読み書きを一切行わず（**0 KV writes / 0 KV reads**）、`ClubStateDO` の共有コーディネータインスタンス（`env.CLUB_STATE_DO.getByName("ai-quota")`）上の SQLite（`ai_daily_quotas` テーブル）で実行される。UTC 日付（`YYYY-MM-DD`）をキーとしてユーザー単位（`user:<userId>`）と部活全体（`club`）のカウンタを単一の同期 SQLite トランザクション（`ctx.storage.transactionSync`）内で原子的に検査・加算するため、同時リクエストによる上限超過を防げる。2 日以上前の古い日付行は `alarm()` で自動削除される。
3. 優先プロバイダが日次上限（Workers AI 10,000 neurons/day 等）またはレート制限（429）に達した場合、設定されたフォールバックチェーンに従って次のプロバイダへ自動切替する。
4. **重要**: コンテキストが `internal_club`（部内ナレッジやプライベート GitHub リポジトリを含む）の場合、フォールバック候補から `dataPolicy: "may_train"` のプロバイダは自動除外される（Layer 3 ポリシー防御）。

### 6.4 独立共有可能な Outputs

AI との対話結果や、Gatekeeper の承認を経た AI ツール（`propose_output`）の生成物は、Workspace から切り離された独立エンティティ **Output** として保存できる。

- **形式 (`output_type`)**: `document`, `summary`, `report`, `checklist`（Markdown 本文 `content_md`）。
- **可視性 (`visibility`)**:
  - `private`: 作成者のみ
  - `workspace`: 紐づく Workspace メンバーのみ
  - `club`: 部員全員（デフォルト）
  - `public_link`: ランダムな `share_slug` による閲覧専用リンク（部内情報漏洩防止のため利用時は DLP 確認を推奨、既定値にはしない）

---

## 7. クラブナレッジ検索（D1 Markdown + FTS5 + AI クエリ拡張）

Vectorize（有料／クレカ要件リスク）を使わずに高精度な部内ナレッジ検索を実現するため、**D1 SQLite FTS5 + AI クエリ拡張**の 2 段階検索を採用する。

1. **インデックス構築**: `knowledge_docs` テーブルのタイトル・本文（Markdown）・タグをトリガー経由で `knowledge_docs_fts` 仮想テーブル（FTS5、`unicode61` トークナイザ + 必要に応じて N-gram / キーワードトークン）へ同期する。
2. **クエリ拡張（任意・軽量）**: ユーザーの自然言語クエリ（例:「文化祭のポスター印刷どこだっけ？」）から、Workers AI（またはルールベース正規化）で同義語・表記揺れキーワード（`文化祭 OR 学園祭`, `ポスター`, `印刷 OR 入稿`）を生成する。
3. **BM25 ランキング & スニペット抽出**: FTS5 の `bm25()` スコアと `snippet()` を用いて上位ドキュメントを取得し、AI 回答の根拠（引用リンク付き）として返却する。
4. **拡張パス**: 部内ドキュメントが数千件を超え、セマンティック検索が必要になった場合は、`SearchAdapter` 拡張（例: Supabase pgvector、Cloudflare Vectorize）へ差し替え可能（詳細は [extensions.md](./extensions.md)）。

---

## 8. 関連ドキュメント

- [security-and-gatekeeper.md](./security-and-gatekeeper.md): 4層 RBAC、カテゴリ別 PII 管理、4層 AI 漏洩防御、Gatekeeper ツール承認状態遷移、監査ログ
- [database-schema.md](./database-schema.md): Drizzle D1 テーブル定義、FTS5 仮想テーブル、暗号化フィールド規約、KV キー設計
- [extensions.md](./extensions.md): 6つのコアアダプタインターフェースと拡張開発・切替仕様
- [github-integration.md](./github-integration.md): GitHub App 読み取り専用権限、Webhook 検証、イベント／マイルストーン進捗集約
- [setup-and-handover.md](./setup-and-handover.md): `bukatsu.config.ts`、`npm run setup` CLI、デプロイ手順、年度更新・引き継ぎチェックリスト
