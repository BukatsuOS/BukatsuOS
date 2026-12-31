# セットアップ・デプロイ・年度更新＆引き継ぎガイド

本ドキュメントは、各学校・大学のコンピュータ部が BukatsuOS を Fork してから **クレジットカード不要の Cloudflare Workers Free 枠** へ安全にセルフデプロイする手順（`bukatsu.config.ts` + `npm run setup` CLI）、および毎年の **年度更新（進級・卒業処理）・顧問／幹部引き継ぎチェックリスト** を定義する。

---

## 1. セットアップの基本方針（未認証 Web セットアップの排除）

一般的なセルフホスト OSS では初回アクセス時にブラウザ上で管理者アカウントを作成するセットアップ画面が提供されることがあるが、デプロイ直後の公開 URL を第三者に先取りされるリスク（Setup Hijacking）がある。

BukatsuOS ではこれを構造的に排除するため、**未認証のブラウザセットアップ画面（`/api/setup` 等）を一切持たず**、以下の 2 ステップで安全に初期化する。

1. `bukatsu.config.ts` で部活のポリシー（部活名・PII カテゴリ・AI クォータ・GitHub Org・有効拡張）をコード管理する。
2. ローカル端末から `npm run setup` CLI を実行し、暗号化マスター鍵（Wrangler Secret）の登録と初期顧問アカウントの D1 シードを行う。

---

## 2. `bukatsu.config.ts` 設定スキーマ仕様

`bukatsu.config.ts` は `src/config/types.ts` の `defineBukatsuConfig()` で型チェックされ、`npm run setup` 実行時に Zod スキーマで厳格に検証される。**API キーやマスター鍵などのシークレットは絶対に記述しないこと。**

### 2.1 セクション別リファレンス

| セクション | 主なプロパティ | 説明 |
| :--- | :--- | :--- |
| **`club`** | `name`, `shortName`, `locale` (`"ja" \| "en"`), `academicYearStartMonth` (`1..12`, 日本の学校は `4`), `defaultTheme` (`"dark" \| "light" \| "system"`) | 部活名・UI 既定言語・年度開始月・既定テーマ |
| **`auth`** | `inviteOnly` (既定 `true`), `allowLocalPassword` (`true`), `allowPasskeys` (`true`), `sessionTtlSeconds` (最小 `300`, 既定 `604800` = 7日), `enabledOAuthProviders` (`string[]`) | 認証方式とセッション TTL。学校運用では `inviteOnly: true` を強く推奨 |
| **`piiCategories`** | `PiiCategoryConfig[]` (`id`, `label`, `description`, `sensitivity`, `encryptAtRest`, `allowedRoles`, `includeInDlpNameGuard`) | 学校ごとにカスタマイズ可能な個人情報カテゴリ定義（`id` は `^[a-z0-9_]+$`） |
| **`ai`** | `defaultProviderId` (既定 `"workers-ai"`), `fallbackOrder`, `allowPersonalByok` (`true`), `quotas.dailyRequestsPerUser` (`40`), `quotas.dailyRequestsClubTotal` (`400`), `providers` (`AiProviderConfig[]`) | マルチ AI プロバイダ・日次クォータ・フォールバック順。内部利用のため `defaultProviderId` は `dataPolicy: "no_training"` を推奨 |
| **`github`** | `org`, `syncRepos` (`string[]`), `defaultBranch` (`"main"`), `readOnly` (リテラル `true` 固定), `defaultEvents` (`{ slug, title, dueDate? }[]`) | 読み取り専用 GitHub 同期設定と初期イベント定義 |
| **`extensions`** | `bundled` (`Record<string, boolean>`), `custom` (`string[]`) | 同梱拡張の初期 ON/OFF と `extensions/` 配下のカスタム拡張リスト |

### 2.2 標準 `bukatsu.config.ts` 例（抜粋）

```ts
import { defineBukatsuConfig } from "./src/config/types.js";

export default defineBukatsuConfig({
  club: {
    name: "〇〇高等学校 コンピュータ部",
    shortName: "PC部",
    locale: "ja",
    academicYearStartMonth: 4,
    defaultTheme: "dark",
  },
  auth: {
    inviteOnly: true,
    allowLocalPassword: true,
    allowPasskeys: true,
    sessionTtlSeconds: 60 * 60 * 24 * 7,
    enabledOAuthProviders: [],
  },
  piiCategories: [
    {
      id: "public_profile",
      label: "公開プロフィール",
      description: "ハンドルネーム・学年・班・GitHub IDなど部内で共有する基本情報",
      sensitivity: "public",
      encryptAtRest: false,
      allowedRoles: ["advisor", "officer", "member", "alumni"],
      includeInDlpNameGuard: false,
    },
    {
      id: "identity",
      label: "本人確認・学籍",
      description: "本名・ふりがな・学籍番号・クラス番号（AI送信禁止・暗号化保存）",
      sensitivity: "confidential",
      encryptAtRest: true,
      allowedRoles: ["advisor"],
      includeInDlpNameGuard: true,
    },
    // contact, emergency_contact ...
  ],
  ai: {
    defaultProviderId: "workers-ai",
    fallbackOrder: ["workers-ai"],
    allowPersonalByok: true,
    quotas: { dailyRequestsPerUser: 40, dailyRequestsClubTotal: 400 },
    providers: [
      {
        id: "workers-ai",
        label: "Cloudflare Workers AI (Free Default)",
        kind: "workers-ai",
        model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        dataPolicy: "no_training",
        enabled: true,
      },
    ],
  },
  github: {
    org: "your-school-pc-club",
    syncRepos: [],
    defaultBranch: "main",
    readOnly: true,
    defaultEvents: [
      { slug: "school-festival-2026", title: "文化祭展示 2026", dueDate: "2026-10-31" },
    ],
  },
  extensions: {
    bundled: {
      "auth-github-oauth": false,
      "auth-google-oauth": false,
      "auth-discord-oauth": false,
      "notify-discord-webhook": false,
      "storage-r2": false,
      "search-supabase-pgvector": false,
    },
    custom: [],
  },
});
```

---

## 3. `npm run setup` CLI ワークフロー（`scripts/setup.ts`）

`npm run setup`（内部コマンド: `tsx scripts/setup.ts`）は、以下の 3 モードで実行できる。

| コマンド | 動作内容 |
| :--- | :--- |
| `npm run setup -- --check` | `bukatsu.config.ts` の Zod バリデーション、デフォルト AI プロバイダの `dataPolicy` 確認、`drizzle/0000_init.sql` の存在確認のみ実施（CI やデプロイ前検証向け）。 |
| `npm run setup` | 上記検証に加え、Web Crypto API で安全な 256-bit `PII_MASTER_KEY` と `SESSION_SECRET` を一時生成し、`wrangler secret put` および D1 マイグレーション適用コマンドを標準出力へガイド表示。 |
| `npm run setup -- --write-seed` | 上記に加え、`.wrangler/seed-initial.sql`（パーミッション `0600`、`.gitignore` 対象）を出力する。初期 PII カテゴリ定義、PBKDF2 ハッシュ化された最初の顧問（`advisor`）アカウント、および `github.defaultEvents` のシード SQL を含む。 |

### 初期顧問アカウント用の環境変数（任意）

`--write-seed` 実行時、環境変数を指定しない場合は `login_id = "advisor"`、`handle = "顧問"`、ランダムなワンタイムパスワードが生成される。必要に応じて以下を指定できる。

- `BUKATSU_ADVISOR_ID`: 初期顧問の `login_id`
- `BUKATSU_ADVISOR_HANDLE`: 初期顧問の表示名
- `BUKATSU_ADVISOR_PASSWORD`: 初期パスワード（未指定時は 18 バイト乱数の Base64URL ワンタイムパスワードを自動生成）

> [!CAUTION]
> **`.wrangler/seed-initial.sql` は絶対に Git へコミットしないこと。**
> 適用完了後は端末から速やかに削除し、初回ログイン直後に初期顧問アカウントのパスワード変更および Passkey 登録を行うこと。

---

## 4. Cloudflare Workers Free へのデプロイ手順（クレカ不要）

### 前提条件
- **Node.js >= 22.0.0** / **npm**
- **Cloudflare アカウント**（無料プラン。Workers Free + D1 + KV + Workers AI はクレジットカード未登録で利用可能）

### ステップバイステップ手順

```mermaid
flowchart LR
    S1["1. Fork & npm install"] --> S2["2. bukatsu.config.ts 編集"]
    S2 --> S3["3. D1 / KV 作成 &\nwrangler.jsonc ID 更新"]
    S3 --> S4["4. npm run setup -- --write-seed\n& wrangler secret put"]
    S4 --> S5["5. D1 マイグレーション &\n初期シード SQL 適用"]
    S5 --> S6["6. npm run build &\nnpx wrangler deploy"]
```

#### Step 1: リポジトリの Fork と依存インストール
```bash
git clone https://github.com/<your-club>/BukatsuOS.git
cd BukatsuOS
npm install
npx wrangler login
```

#### Step 2: `bukatsu.config.ts` の編集と検証
部活名・PII カテゴリ・AI クォータ・GitHub Organization を編集し、検証する。
```bash
npm run setup -- --check
```

#### Step 3: D1 データベースと KV Namespace の作成
```bash
npx wrangler d1 create bukatsu-os-db
npx wrangler kv namespace create KV
```
出力された `database_id` と KV `id` を `wrangler.jsonc` のプレースホルダ（`00000000-...`）へ貼り付け、型定義を更新する。
```bash
npm run cf-typegen
```

#### Step 4: シークレットと初期シード SQL の生成・登録
```bash
npm run setup -- --write-seed
```
表示された値を Cloudflare Workers Secrets へ登録する（ローカル開発時は `.dev.vars` を使用し Git へコミットしない）。
```bash
npx wrangler secret put PII_MASTER_KEY
npx wrangler secret put SESSION_SECRET
```

GitHub 連携または外部 AI プロバイダを有効にする場合は追加登録する:
```bash
npx wrangler secret put GITHUB_WEBHOOK_SECRET
npx wrangler secret put GITHUB_APP_PRIVATE_KEY
# 任意（有効化した外部プロバイダのみ）
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put GROQ_API_KEY
```

#### Step 5: D1 マイグレーションと初期シードの適用
```bash
# 本番（リモート D1）への適用
npx wrangler d1 migrations apply bukatsu-os-db --remote
npx wrangler d1 execute bukatsu-os-db --remote --file=.wrangler/seed-initial.sql
```
適用完了後、ローカルの `.wrangler/seed-initial.sql` を削除する。

#### Step 6: テスト・ビルド・デプロイ
```bash
npm run typecheck
npm run lint
npm run test
npm run build
npx wrangler deploy
```
デプロイ後、`https://<your-worker>.workers.dev/api/health` が `{ "ok": true, ... }` を返すことを確認し、初期顧問アカウントでログインしてパスワード変更・Passkey 登録・部員用招待リンク発行を行う。

---

## 5. 年度更新チェックリスト（毎年 4 月の進級・卒業処理）

学校部活では毎年メンバーの進級・卒業・入部が発生する。`club.academicYearStartMonth`（通常 4 月）に合わせて、顧問と新幹部で以下を実施する。

- [ ] **1. 卒業生の OB (`alumni`) 移行**
  - 卒業年度の現役部員について、`users.role` を `alumni`、`users.status` を `alumni` に更新する（幹部だった卒業生も確実に `officer` -> `alumni` へ降格）。
  - 卒業生に付与されていた `pii_category_grants` をすべて即時削除（Revoke）する。
  - 学校方針に基づき、不要になった卒業生の機密 PII（`emergency_contact` の保護者連絡先・合宿用医療配慮メモ等）を削除または退避・破棄する。
- [ ] **2. 現役部員の学年進級 (`grade + 1`)**
  - 在籍部員の `users.grade` を一括進級し、退部・休部者の `users.status` を `suspended` にしてセッション（KV `session:*`）を失効させる。
- [ ] **3. 新幹部（`officer`）の任命と最小権限 Grant**
  - 新年度の部長・副部長・会計・班長へ `role = 'officer'` を付与。
  - 必要な幹部のみに対し、有効期限付き（例: 翌年 3 月 31 日まで）で必要最小限の PII カテゴリ（例: `contact` のみ）を `pii_category_grants` で委譲する。
- [ ] **4. 昨年度の未使用招待リンク・イベントの整理**
  - 期限切れまたは不要な `invite_links` に `revoked_at` を設定する。
  - 昨年度の `club_events` を `completed` / `archived` へ変更し、新年度の文化祭・コンテストイベントを作成する。
- [ ] **5. 新入部員向け招待リンクの発行**
  - `role = 'member'`・利用上限人数・有効期限（例: 1〜2 週間）を設定した招待リンクを発行し、入部オリエンテーションで配布する。

---

## 6. 顧問異動・幹部交代 引き継ぎチェックリスト

顧問の異動や部長の交代時に「誰も Cloudflare や GitHub にログインできない」「マスター鍵を紛失した」という部活あるある事故を防ぐための手順である。

### 6.1 アカウント・インフラ権限の引き継ぎ
- [ ] **Cloudflare アカウント**: 部活共有の学校管理メールアドレスまたは顧問アカウントへの権限移譲（可能であれば Cloudflare アカウントの 2FA リカバリコードを学校の部活管理台帳で厳重保管）。
- [ ] **GitHub Organization**: 新顧問または新部長へ Organization Owner 権限を付与し、退任した卒業生の不要な Owner 権限を整理（GitHub App の管理権限も確認）。
- [ ] **BukatsuOS 顧問ロール**: 新顧問アカウントを作成・招待し、`role = 'advisor'` を付与。新顧問のログインと Passkey 登録・PII 復号閲覧ができることを確認してから、旧顧問アカウントを `alumni` または `suspended` に変更する。

### 6.2 暗号鍵・シークレットの点検とローテーション
- [ ] **D1 バックアップ取得**: 引き継ぎ作業前に `wrangler d1 export bukatsu-os-db --remote` で暗号化状態のバックアップを取得し、オフラインで安全に保管（`PII_MASTER_KEY` とは別経路で保管）。
- [ ] **シークレット棚卸し**: `SESSION_SECRET`、`GITHUB_WEBHOOK_SECRET`、外部 AI API キー（`GEMINI_API_KEY` / `GROQ_API_KEY` 等）、拡張シークレット（Discord Webhook 等）が最新か確認。
- [ ] **`PII_MASTER_KEY` ローテーション（漏洩疑い時・顧問交代時の推奨手順）**:
  1. 新しい 256-bit 鍵を生成し、旧鍵で `member_pii_fields` および `user_ai_keys` の全暗号文を復号→新鍵で再暗号化（`v2:<iv_b64>:<ct_b64>`、`key_version = 2` へ更新）。
  2. `npx wrangler secret put PII_MASTER_KEY` で新鍵を反映し、正常復号できることを確認後に旧鍵を破棄。
- [ ] **強制ログアウト（必要時）**: `SESSION_SECRET` 更新および KV の不要な `session:*` 削除により、退任者のセッションを完全に失効させる。

### 6.3 監査ログ・設定の健全性確認
- [ ] **監査ログ確認**: `audit_logs` を確認し、過去 1 年間に不審な `pii.read` / `pii.export` や繰り返される `ai.dlp_blocked` がないかレビューする。
- [ ] **Workers メンテナンス**: `wrangler.jsonc` の `compatibility_date` および依存パッケージ（`npm update` / Dependabot PR）を最新化し、`npm run typecheck && npm run test && npm run build` がグリーンであることを確認する。
- [ ] **ナレッジ引き継ぎ**: 部内 Knowledge アプリに「引き継ぎ手順書」「今年度の文化祭反省・ノウハウ」が公開（`status = 'published'`）されていることを確認する。
