# BukatsuOS

> [!CAUTION]
> **BukatsuOS はまだ出来たての実験的プロジェクトです。安全性は保証できません。**
> 現時点では認証・個人情報保護・AI 漏洩防止まわりを中心に、既知の危険性が多数残っています。**実際の部員の個人情報を扱う本番運用には使わないでください。**
>
> - **アーキテクチャを大幅に見直します。** アカウント・認証、個人情報の保管方法、データの取り扱いルール、機能の拡張方式などを根本から作り直す予定です。
> - **今後、破壊的変更がいくつも入ります。** DB スキーマ・API・設定ファイル（`bukatsu.config.ts` など）に互換性のない変更が入り、既存のデータや設定は引き継げない可能性があります。
> - 以下の README には、まだ実装されていない機能や、今後置き換える予定の仕組みの説明も含まれています。
>
> *English: BukatsuOS is brand-new and experimental. Its security is **not** guaranteed and it has many known risks, so do not use it with real member data. The architecture is being redesigned, and several breaking changes (DB schema, API, config) are coming. Parts of this README describe features that are not implemented yet or will be replaced.*

**学校のパソコン部・コンピュータ部のための、完全無料・セルフホスト型 AI ワークスペース & 部活運営 OS**

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Cloudflare Workers Free](https://img.shields.io/badge/Cloudflare-Workers_Free_(No_CC)-F38020.svg?logo=cloudflare&logoColor=white)](#アーキテクチャ--技術スタック)
[![Node.js 22](https://img.shields.io/badge/Node.js-22+-339933.svg?logo=node.js&logoColor=white)](#クイックスタート-quickstart)
[![CI](https://github.com/nirshiyzaowa/BukatsuOS/actions/workflows/ci.yml/badge.svg)](https://github.com/nirshiyzaowa/BukatsuOS/actions/workflows/ci.yml)

> **English Summary**: BukatsuOS is a free, single-tenant, fork-and-self-deploy open-source AI workspace, GitHub-backed development progress tracker, and categorized member-directory manager built for school computer clubs. Inspired by Cloudflare OS, it runs out of the box on **Cloudflare Workers Free + D1 + KV + Durable Objects (SQLite) + Workers AI** (no credit card required — SQLite-backed Durable Objects are included in the Workers Free plan; zero mandatory Dynamic Workers, Vectorize, or R2), combining Hono + Svelte 5 + Drizzle ORM with a **4-layer AI PII leak prevention Gatekeeper** and a **Hybrid Extension Architecture**.

---

## BukatsuOS が解決すること

学校のパソコン部では、**「部員の個人情報の安全な管理」「複数チームの GitHub 開発進捗の把握」「生成 AI の安全な部内活用」** を、クレジットカードなし・予算ゼロ・毎年メンバーが入れ替わる環境で運用する必要があります。

BukatsuOS はリポジトリを **フォークして 1 校 1 テナントで自前デプロイ** できる OSS テンプレートとして、以下の **3 つの柱** を単一の軽量 Cloudflare Worker に統合しています。

### 1. 🤖 安全な AI ワークスペース支援
- **Cloudflare OS 風のミニマル UI**: 左サイドバー（Home / Workspaces / Progress / Directory / Knowledge / Outputs / Explore）＋ 中央プロンプトバー。
- **永続 Workspaces & Outputs**: 個人ワークスペースとチーム共有ワークスペース（`WorkspaceRoomDO` による WebSocket Hibernation リアルタイムプッシュ同期 ＋ 20 秒間隔ポーリング自動フォールバック）。AI と作ったドキュメントやまとめは独立した **Outputs** として保存・部内共有可能。
- **マルチ AI プロバイダ & クォータ管理**: デフォルトの **Workers AI** に加え、OpenAI 互換 / Gemini / Groq を設定可能。部内共有クォータ（ユーザー別日次上限＋自動フォールバック）と **個人 BYOK**（共有ワークスペース内でも送信者スコープ厳守）を両立。
- **部内ナレッジ検索**: D1 上の Markdown ナレッジを **D1 FTS5 全文検索 + AI クエリ拡張** で高速検索。
- **Gatekeeper 書き込み承認**: AI による Outputs 作成やナレッジ下書き提案などの書き込みツールは、ユーザーの明示的な承認なしに実行されません。

### 2. 📊 GitHub 開発進捗トラッカー
- **完全読み取り専用の GitHub 連携**: すべての部内プロジェクトは GitHub リポジトリで管理する前提とし、独自のタスク管理ツールを増やしません。
- **GitHub App + Webhook 同期**: 最小限の読み取り権限（Read-only）でリポジトリ・Issue・PR・Commit を D1 に同期。
- **イベント・マイルストーン横断集計**: 文化祭・コンテスト・発表会などの部活イベント単位で、複数リポジトリにまたがる進捗バーや活動状況を一目で把握できます。

### 3. 🔐 カテゴリ別個人情報管理 & 4 層 AI 漏洩防止
- **柔軟なカテゴリ・タグ設計**: 各学校に合わせて `bukatsu.config.ts` で個人情報カテゴリ（公開プロフィール、連絡先、緊急連絡先、学籍情報など）を定義可能。
- **4 段階 RBAC & 監査ログ**: `advisor`（顧問）/ `officer`（幹部）/ `member`（一般部員）/ `alumni`（OB）の 4 ロール制御。一般部員が見られるのは公開プロフィールのみで、機密カテゴリの閲覧・編集はすべて監査ログに記録されます。
- **4 層 AI 個人情報漏洩防止 (4-Layer Gatekeeper)**:
  1. **構造的分離**: AI ツール許可リストとナレッジ検索から PII テーブル・機密カテゴリへのアクセス経路を完全に排除。
  2. **サーバーサイド送信前 DLP**: 電話番号・メールアドレス・住所・学籍番号パターンに加え、登録部員の本名をサーバー側メモリで照合。一致時は **誰の本名に一致したかを明かさない汎用エラー** でブロック。
  3. **プロバイダデータポリシー制御**: 学習利用の可能性がある外部無料 API（`may_train`）へ部内限定ナレッジ（`internal_club`）やプライベート GitHub データを送信することを禁止。
  4. **D1 フィールド単位 AES-256-GCM 暗号化**: 機密 PII フィールドは Workers Secret のマスター鍵と書き込みごとの一意 IV（`v1:<iv>:<ciphertext>`）で暗号化保存。

---

## アーキテクチャ & 技術スタック

**デフォルト構成はクレジットカード不要の Cloudflare 無料枠だけで完結**します（SQLite ベース Durable Objects は Workers Free プランに含まれるため追加費用・クレカ登録なしで利用可能。Dynamic Workers / Vectorize / R2 はデフォルト不要）。

```mermaid
flowchart LR
  User["部員 / 幹部 / 顧問<br/>(Svelte 5 SPA)"] -->|HTTPS| Assets["Workers Static Assets<br/>(dist/client)"]
  User -->|"/api/* & WS"| Worker["Single Cloudflare Worker<br/>Hono API + AI Gatekeeper"]

  subgraph Gatekeeper["4-Layer AI Gatekeeper"]
    Iso["1. Tool Allowlist<br/>(No PII / Read-only GH)"]
    DLP["2. Server-side DLP<br/>(Regex + Real-name Check)"]
    Policy["3. Data-Policy Guard<br/>(no_training vs may_train)"]
    Crypto["4. AES-256-GCM + Audit"]
  end

  Worker --- Gatekeeper
  Worker --> D1[("Cloudflare D1<br/>Drizzle ORM + FTS5")]
  Worker --> KV[("Cloudflare KV<br/>Session Cache Only")]
  Worker --> DO[("Durable Objects (SQLite)<br/>ClubStateDO / WorkspaceRoomDO /<br/>NotificationQueueDO")]
  Worker --> WAI["Workers AI<br/>(Default Provider)"]
  DO -. "Optional Discord Notify" .-> Ext["extensions/<br/>Discord Webhook / OAuth / R2 / Supabase"]
  GH["GitHub App & Webhooks<br/>(Read-only)"] -->|HMAC Verified| Worker
```

| レイヤー | 採用技術 | 備考 |
| :--- | :--- | :--- |
| **Worker / API** | [Hono](https://hono.dev/) on Cloudflare Workers Free | 単一 Worker・圧縮後 3MB 未満 / CPU 10ms 以内を目標 |
| **フロントエンド** | [Svelte 5](https://svelte.dev/) + Vite SPA | Workers Static Assets (`dist/client`) で配信 |
| **データベース** | [Cloudflare D1](https://developers.cloudflare.com/d1/) + [Drizzle ORM](https://orm.drizzle.team/) | ナレッジ検索は D1 FTS5 仮想テーブルを使用 |
| **セッションキャッシュ** | [Cloudflare KV](https://developers.cloudflare.com/kv/) | ログインセッションキャッシュ専用（`session:<tokenHash>` のみ、1,000 writes/日制限対策） |
| **状態管理 / リアルタイム** | [Cloudflare Durable Objects (SQLite)](https://developers.cloudflare.com/durable-objects/) | Workers Free 枠（100k req/日, 13,000 GB-s/日, 5GB）。`ClubStateDO`（AI クォータ・レート制限・短命トークン）、`WorkspaceRoomDO`（共有 WS Hibernation）、`NotificationQueueDO`（通知リトライ） |
| **AI デフォルト** | [Workers AI](https://developers.cloudflare.com/workers-ai/) | クレカ不要枠（10,000 neurons/日）+ マルチプロバイダ・BYOK 対応 |
| **認証デフォルト** | 招待リンク + ID/パスワード（Web Crypto）+ Passkey | OAuth（Google / GitHub / Discord）は拡張アダプタで追加可能 |
| **拡張システム** | ハイブリッド拡張 (`src/extensions/` + `extensions/`) | Explore / Admin UI トグル・通知配信履歴/手動再送 + コードプラグイン（`notify-discord.ts` 等 6 種アダプタ） |

---

## クイックスタート (Quickstart)

BukatsuOS はセキュリティのため **未認証の Web セットアップ画面を持たず**、`bukatsu.config.ts` と `npm run setup` CLI で安全に初期構築します。

### 前提条件
- **Node.js 22+** / **npm**
- **Cloudflare アカウント**（無料プラン、クレジットカード登録不要）

### 1. フォーク & インストール

[`nirshiyzaowa/BukatsuOS`](https://github.com/nirshiyzaowa/BukatsuOS) をご自身の部活・学校アカウントへ **Fork** したうえで、フォーク先リポジトリをクローンします：

```bash
git clone https://github.com/<your-club>/BukatsuOS.git
cd BukatsuOS
npm install
```

### 2. 部活向け設定 (`bukatsu.config.ts`)

`bukatsu.config.ts` を編集し、部活名・個人情報カテゴリと閲覧権限・AI プロバイダと日次クォータ・GitHub Organization・有効化する組み込み拡張を設定します。

### 3. CLI セットアップ実行

```bash
# 設定検証および AES-256-GCM マスター鍵 / セッション署名鍵の生成手順を出力
npm run setup

# 初期 PII カテゴリと最初の顧問 (advisor) アカウント投入用 SQL (.wrangler/seed-initial.sql) も生成する場合
npm run setup -- --write-seed
```

`npm run setup` は `bukatsu.config.ts` を検証し、`PII_MASTER_KEY`・`SESSION_SECRET` の生成値を安全に出力します（検証のみ行う場合は `npm run setup -- --check`）。初期投入 SQL は `--write-seed` 指定時に gitignore 対象の `.wrangler/seed-initial.sql` へ出力されます。

### 4. ローカル開発 & 検証

```bash
npm run cf-typegen  # Cloudflare Worker 型定義 (worker-configuration.d.ts) を生成
npm run typecheck   # TypeScript + Svelte 型チェック
npm run lint        # 静的チェック (oxlint)
npm run test        # Vitest ユニットテスト（暗号化・DLP・ポリシー制御等）
npm run build       # Svelte SPA + Worker バンドルビルド
npm run dev         # ローカル開発サーバー起動
```

### 5. Cloudflare Workers Free へのデプロイ

1. D1 データベース（`bukatsu-os-db`）および KV Namespace（バインディング `KV`: `npx wrangler kv namespace create KV`）を作成し、`wrangler.jsonc` の ID を更新します（SQLite ベースの Durable Objects バインディングと `v1` マイグレーションは `wrangler.jsonc` に設定済みで、追加の決済登録なしでデプロイされます）。
2. D1 マイグレーションを適用します（`drizzle/0000_init.sql`）。
3. 必要なシークレットを Cloudflare Workers Secrets へ登録します（**Git には絶対にコミットしないこと**）：
   ```bash
   npx wrangler secret put PII_MASTER_KEY
   npx wrangler secret put SESSION_SECRET
   # GitHub 進捗同期を使う場合
   npx wrangler secret put GITHUB_WEBHOOK_SECRET
   npx wrangler secret put GITHUB_APP_PRIVATE_KEY
   # Discord Webhook 通知拡張 (notify-discord-webhook) を使う場合
   npx wrangler secret put DISCORD_WEBHOOK_URL
   ```
4. `npx wrangler deploy` でデプロイ完了です。

詳細な手順と年度末の顧問・幹部引き継ぎチェックリストは [`docs/setup-and-handover.md`](docs/setup-and-handover.md) を参照してください。

---

## ドキュメント一覧

| ドキュメント | 内容 |
| :--- | :--- |
| [`docs/architecture.md`](docs/architecture.md) | 全体アーキテクチャ、Workers Free リソース予算、Workspace / Outputs 設計 |
| [`docs/security-and-gatekeeper.md`](docs/security-and-gatekeeper.md) | 4 段階 RBAC、PII カテゴリ設計、4 層 AI 漏洩防止、Gatekeeper 承認フロー |
| [`docs/database-schema.md`](docs/database-schema.md) | D1 テーブル・FTS5 仮想テーブル・暗号化フィールド規約・KV 名前空間 |
| [`docs/extensions.md`](docs/extensions.md) | ハイブリッド拡張インターフェース（6 種アダプタ）と実装ガイド |
| [`docs/github-integration.md`](docs/github-integration.md) | GitHub App 最小権限、Webhook 署名検証、イベント進捗集計ルール |
| [`docs/setup-and-handover.md`](docs/setup-and-handover.md) | `bukatsu.config.ts`、`npm run setup`、デプロイ、年度更新・引き継ぎ手順 |

---

## セキュリティ (Security)

個人情報漏洩リスクや Gatekeeper / DLP / RBAC の脆弱性を発見した場合は、公開 Issue を立てずに [`SECURITY.md`](SECURITY.md) の手順に従って **GitHub Private Vulnerability Reporting** から非公開でご報告ください。

---

## コントリビューション & コミュニティ

BukatsuOS は学生・顧問・エンジニアによるオープンソースプロジェクトです。バグ報告、機能提案、拡張アダプタ開発、ドキュメント改善、初めての PR を歓迎します！

- 開発方針・マイルストーン: [`ROADMAP.md`](ROADMAP.md)
- コントリビューション手順: [`CONTRIBUTING.md`](CONTRIBUTING.md)
- 行動規範: [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)

---

## ライセンス (License)

BukatsuOS is licensed under the [Apache License 2.0](LICENSE).
