# RFC 0001: アーキテクチャ v2

- ステータス: Draft
- 作成日: 2027-01-02
- 関連: [RFC 0002 データ取り扱いモデル](0002-data-handling.md)

## 概要

BukatsuOS のアーキテクチャを作り直します。主な変更は次の5つです。

- アカウントをログイン手段から切り離す
- 機密情報を専用の Worker に隔離する
- 状態を Durable Objects に細かく分割して持つ
- 機能をモジュールとして追加できるようにする
- Worker の分割はセキュリティ境界に限定する

現行の v0.x とは互換性がありません。

## 動機

v0.x は、機能の外側（UI・README・テーブル定義）を先に広く作ったため、次の問題を抱えています。

- **README と実装の乖離**：3本柱のひとつである GitHub 進捗トラッカー、パスキー、OAuth 拡張などが、説明はあるのに実装されていない
- **運用に必要な機能の欠落**：パスワードの変更やリセット、ロール変更、卒業処理などの API がなく、DB を直接編集するしかない
- **個人情報保護の構造的な弱さ**：保護の仕組みは多いものの、どれも同じ Worker・同じ権限の中にあり、コードの約束に頼っている。DLP の判定方法にも設計上の問題がある
- **Workers Free の制約との相性**：パスワードハッシュの CPU 時間、毎リクエストの全件復号、単一インスタンスの DO への集中
- **拡張しにくい**：巨大な単一ファイル、フロントとサーバーの型の二重管理、配線されていない拡張コード

部分的な修正を重ねるより、小さく確実なコアから作り直すほうが早くて安全だと判断しました。

## ゴール

- クレジットカード不要（Cloudflare Workers Free ＋ D1 ＋ SQLite バックエンドの Durable Objects だけで完結する）
- GitHub Organization がなくても、GitHub アカウントがなくても運用できる
- 機密情報を**保持できる**。ただし、その情報に届く場所を物理的に限定する
- ナレッジ・進捗・AI などの機能を、モジュールの追加で実現できる

## 非ゴール

- ランタイムで第三者のプラグインを読み込む拡張マーケット
- 複数の学校が1つのデプロイを共有するマルチテナント（引き続き1校1デプロイ）
- v0.x のデータの自動移行（必要であれば、別途スクリプトを用意する）

## 設計

### 1. 全体構成

```mermaid
flowchart LR
  B["ブラウザ<br/>Svelte SPA"]
  subgraph core["core Worker（唯一の公開エンドポイント）"]
    R["Hono ルーター<br/>認証・権限チェック"]
    M["モジュール群<br/>progress / knowledge / members ..."]
    U[("UserDO<br/>ユーザーごと")]
    RL[("RateLimitDO<br/>キーごと")]
    RM[("RoomDO<br/>文書・チャンネルごと")]
    C[("ClubDO<br/>部ごと")]
    D1[("D1: core<br/>users / identities / 監査ログ / 索引 / FTS5")]
  end
  subgraph vault["vault Worker（公開 URL なし）"]
    V["VaultEntrypoint (RPC)"]
    MV[("MemberVaultDO<br/>部員1人1つ")]
    VD1[("D1: vault<br/>ブラインド索引")]
  end
  subgraph ai["ai Worker（公開 URL なし）"]
    A["AiEntrypoint (RPC)"]
  end
  GH["GitHub"]
  LLM["LLM API"]

  B -->|HTTPS / WS| R
  R --> M
  R --> U
  R --> RL
  M --> RM
  M --> C
  M --> D1
  R -->|Service Binding| V
  V --> MV
  V --> VD1
  R -->|Service Binding| A
  A --> LLM
  A -.->|ツール呼び出し（PII 権限なし）| R
  R -->|OAuth| GH
  M -.->|進捗取得| GH
```

| Worker | 役割 | 持つもの | 持たないもの |
|---|---|---|---|
| core | 認証、ロール、監査ログ、UI の配信、通常のモジュール | core の D1、UserDO などの DO、vault と ai への Service Binding | マスター鍵 |
| vault | 機密情報の保管と復号 | MemberVaultDO、vault の D1、マスター鍵 | 公開 URL |
| ai | LLM の呼び出し、ツールの実行 | AI の API キー | vault へのバインディング、公開 URL |

**全モジュールを Worker にしない理由**：デプロイと設定がモジュールの数だけ増え、部活が自分で運用するには重すぎるためです。また、モジュールをまたぐ処理が同じ D1 トランザクションに収まらなくなります。Worker を分けて意味があるのは、持っていい秘密とバインディングが違う場所、つまり vault と ai だけです。

ただし、モジュールの公開インターフェースは `WorkerEntrypoint` の RPC と同じ形にしておきます。こうしておけば、後から別 Worker に切り出せます。

### 2. アカウントとログイン

アカウントの実体は `users` テーブルです。GitHub・Google・パスキーは、差し替え可能なログイン手段にすぎません。

```mermaid
erDiagram
  clubs ||--o{ users : has
  users ||--o{ auth_identities : "ログイン手段"
  users ||--o{ linked_accounts : "連携（非ログイン）"
  users ||--o{ enrollment_codes : "招待・リセット"
  users ||--o{ audit_log : actor

  users {
    text id PK "ULID"
    text club_id FK
    text handle "表示名（本名ではない）"
    text role "advisor | officer | member"
    text status "active | suspended | alumni"
    int session_epoch "上げると全セッション失効"
  }
  auth_identities {
    text id PK
    text user_id FK
    text provider "passkey | github | google"
    text subject "GitHub 数値 ID など"
    blob public_key
  }
  linked_accounts {
    text user_id FK
    text service "github など"
    text external_id
    text token_ref "トークン本体は vault"
  }
  enrollment_codes {
    text code_hash PK
    text kind "invite | reset"
    int expires_at
    int used_at
  }
  audit_log {
    int id PK
    text actor_id
    text action
    text purpose
    text prev_hash "ハッシュ連鎖で改ざん検知"
  }
```

| 部の状況 | ログイン手段 |
|---|---|
| GitHub なし（標準） | 顧問が発行した招待コードで、端末のパスキーを登録する |
| GitHub あり | GitHub OAuth（数値 ID で識別し、Organization は不要） |
| 学校が Google Workspace を使っている | Google OAuth（ドメインで制限） |

- パスワードは持ちません。
- 1人が複数のログイン手段を持てます。
- 復旧は、顧問がリセットコードを発行して行います。発行すると `session_epoch` が上がって全セッションが失効し、パスキーを再登録します。
- 最初の顧問は、初回デプロイ時に出力される bootstrap コードで登録します。
- ロールと状態の変更は、その人の全セッションを失効させ、監査ログに残します。
- 年度更新（学年の繰り上げ、卒業生を alumni にする）は、管理画面から1回の操作で行えます。

```ts
export interface AuthProvider {
  id: "passkey" | "github" | "google" | (string & {});
  begin(req: Request, ctx: AuthCtx): Promise<Response>;
  complete(req: Request, ctx: AuthCtx): Promise<{ provider: string; subject: string; profile?: { handle?: string } }>;
}
```

ログイン手段も `defineAuthProvider` で登録するモジュールとして扱います。Organization の Team からロールを同期する機能も、後からモジュールとして追加できます。

### 3. Durable Objects

原則として、グローバルな単一インスタンスは作りません。「1人」「1文書」「1部」に閉じた状態は DO に、横断して検索するものだけを D1 に置きます。

| DO | ID の決め方 | 主な責務 |
|---|---|---|
| UserDO | `idFromName(userId)` | セッション一覧と一括失効、AI クォータ（JST 基準で、失敗時は返却）、通知用 WebSocket |
| RateLimitDO | `idFromName("login:ip:" + hash)` など | IP 単位とアカウント単位のレート制限 |
| RoomDO | `idFromName("doc:" + id)` | 共同編集とチャット（WebSocket Hibernation） |
| ClubDO | `idFromName(clubId)` | 年度更新などの直列化したい処理、Alarm による定期ジョブ |
| MemberVaultDO | `idFromName(userId)`（vault 側） | 部員1人分の暗号化済み機密情報と閲覧ログ |

リクエストのたびに DO を呼ぶことは避けます。セッション Cookie は `userId.epoch.exp` に署名したもので、短時間はエッジで検証し、失効を確認するときだけ UserDO に問い合わせます。

### 4. 機密情報（vault）

- 暗号化はエンベロープ方式にします。レコードごとのデータ鍵を、vault だけが持つマスター鍵で包みます。
- 検索と照合には HMAC ブラインド索引を使います。毎回全件を復号することはしません。
- 閲覧時は、既定ではマスク表示にします。復号するには権限と目的の入力が必要で、監査ログに残ります。パスキーによる再認証も任意で求められます。
- どのデータを誰が扱えるかは、[RFC 0002](0002-data-handling.md) のタグで決めます。

```mermaid
sequenceDiagram
  actor A as 顧問
  participant C as core
  participant V as vault
  participant D as MemberVaultDO
  A->>C: 緊急連絡先を開く（マスク表示）
  C->>C: セッション検証・decide()
  A->>C: 目的を入力（任意で再認証）
  C->>V: reveal({ actor, userId, field, purpose })
  V->>D: データ鍵を開封して値を復号
  D->>D: access_log に記録
  V-->>C: 値
  C->>C: audit_log に追記
  C-->>A: no-store で表示
```

### 5. モジュール

機能はすべてモジュールとして、**ビルド時に**登録します。

```ts
export default defineModule({
  id: "progress",
  capabilities: ["members:read", "github:read"],
  permissions: {
    "progress.view": ["member", "officer", "advisor"],
    "progress.manage": ["officer", "advisor"],
  },
  routes: (r) => r.get("/summary", requires("progress.view"), (c) => c.json(summary(c.var.ctx))),
  migrations: import.meta.glob("./migrations/*.sql"), // テーブル名は mod_progress_*
  durableObjects: { RepoSyncDO },
  ui: { nav: { label: "進捗" }, view: () => import("./View.svelte") },
  aiTools: [getProgressTool],
  cron: { "0 * * * *": (ctx) => syncAll(ctx) },
  on: { "member.graduated": (ctx, e) => archive(ctx, e.userId) },
  expose: { getSummary }, // 他モジュール向け RPC
});
```

```mermaid
flowchart TB
  subgraph modules["modules/（ビルド時登録）"]
    P["progress"]
    K["knowledge"]
    AC["ai-chat"]
    MP["manual-progress"]
  end
  subgraph auth["auth providers"]
    PK["passkey ＋ 招待コード"]
    G["GitHub OAuth"]
    GO["Google OAuth"]
  end
  subgraph kernel["core"]
    REG["Registry"]
    CTX["ModuleContext<br/>宣言した capability だけ使える"]
    SVC["core services<br/>members / roles / audit / settings / events / vault client"]
  end
  P --> REG
  K --> REG
  AC --> REG
  MP --> REG
  PK --> REG
  G --> REG
  GO --> REG
  REG --> CTX --> SVC
```

- `modules/index.ts` に1行足すと、そのモジュールが有効になります。
- `ModuleContext` の型は `capabilities` から生成されるので、宣言していない能力は型の上でも実行時にも使えません。
- フロントとの型共有は Hono RPC で行い、手書きの API クライアントは廃止します。

### 6. 最初のモジュール

| モジュール | 内容 |
|---|---|
| members | 名簿（ハンドル、学年、班）と年度更新 |
| vault-ui | 機密フィールドの登録と閲覧 |
| progress | 部員が登録したリポジトリを Cron で集計する（GitHub 連携が必要） |
| manual-progress | GitHub を使わない部向けの、手入力の進捗 |
| knowledge | D1 と FTS5 による部内ナレッジ |
| ai-chat | 個人チャット。各モジュールの aiTools を使う |

## 移行計画

1. `main` は v0.x のまま凍結し、`v0.x-legacy` のタグを打つ
2. v2 は `next` ブランチで開発する
3. 実装順
   1. core：users と identities、パスキーと招待コード、UserDO、RateLimitDO、audit_log、`defineModule` と Registry
   2. vault Worker、MemberVaultDO、vault-ui
   3. members、GitHub OAuth、progress / manual-progress、knowledge
   4. ai Worker と ai-chat
4. v0.x から引き継ぐもの：データポリシー判定、AES-GCM の暗号化処理、FTS5 検索、AI プロバイダの抽象化、UI コンポーネント、既存のテストケース（テストベクターとして）

## 代替案

| 案 | 採用しない理由 |
|---|---|
| v0.x を部分的に修正し続ける | 認証・個人情報・拡張の3つとも構造の問題なので、修正が全体に波及する |
| Cloudflare Access（Zero Trust）で認証する | 無料枠でもクレジットカードの登録が必要 |
| GitHub Organization の Team でロールを管理する | 学校の方針で Organization を作れない部がある |
| 全モジュールを別 Worker にする | 運用負荷が大きく、トランザクションが分断される |
| 機密情報を一切持たない | 部活運営には緊急連絡先などが必要 |

## 未決定事項

- [ ] GitHub OAuth App と GitHub App のどちらを使うか（進捗の取得で非公開リポジトリをどう扱うか）
- [ ] パスキーによる再認証を、どのタグで必須にするか
- [ ] RoomDO の共同編集に CRDT（Yjs など）を使うか、単純な排他制御にするか
- [ ] v0.x のデータを移行するスクリプトを用意するか
- [ ] AI クォータの既定値と、共有クォータと BYOK の関係
