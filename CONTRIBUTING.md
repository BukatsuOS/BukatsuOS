# コントリビューションガイド (Contributing to BukatsuOS)

BukatsuOS へのコントリビューションを心から歓迎します！
中高生・高専生・大学生の「初めての OSS コントリビューション」から、顧問の先生による運用フィードバック、現役エンジニアのセキュリティ・アーキテクチャ改善まで、あらゆる形の参加を歓迎しています。

参加にあたっては [行動規範 (CODE_OF_CONDUCT.md)](CODE_OF_CONDUCT.md) に同意いただいたものとみなします。

---

## 参加方法 (Ways to Contribute)

- 🐛 **バグ報告**: [Bug Report](.github/ISSUE_TEMPLATE/bug_report.yml) から再現手順を共有する
- ✨ **機能提案・学校現場の声**: [Feature Request](.github/ISSUE_TEMPLATE/feature_request.yml) で部活運用上の課題を共有する
- 🔌 **拡張アダプタ開発**: [Extension Proposal](.github/ISSUE_TEMPLATE/extension_proposal.yml) で新しい AI / 認証 / ストレージ / 通知 / 外部 MCP アダプタを提案・実装する
- 📝 **ドキュメント改善**: 誤字脱字の修正、学校向け手順の補足、図解の追加
- 🌱 **Good First Issue**: `good first issue` ラベルの付いた小さなタスクから始める

---

## ローカル開発環境のセットアップ (Local Development)

### 前提条件 (Prerequisites)

- **Node.js**: `v22.x`（LTS 推奨）
- **パッケージマネージャ**: `npm`（Windows の学校 PC でも追加ツール不要で動くよう標準の `npm` を採用しています）
- **Git**: 2.x 以上

### 手順

```bash
# 1. https://github.com/nirshiyzaowa/BukatsuOS をフォークして、自分のフォーク先をクローン
git clone https://github.com/<your-username>/BukatsuOS.git
cd BukatsuOS

# 2. 依存パッケージをインストール
npm install

# 3. 設定ファイルの確認（必要に応じて編集）
#    bukatsu.config.ts

# 4. 初期セットアップ（設定検証・ローカル用シークレット出力。シード SQL 生成は `-- --write-seed`）
npm run setup
# 初期シード SQL (.wrangler/seed-initial.sql) を生成する場合:
# npm run setup -- --write-seed

# 5. Worker 型定義生成・型チェック・Lint・テスト・ビルドを実行
npm run cf-typegen
npm run typecheck
npm run lint
npm run test
npm run build

# 6. 開発サーバー起動
npm run dev
```

> [!WARNING]
> `.dev.vars`, `.env`, `.wrangler/seed-initial.sql`, ローカル SQLite ファイルは `.gitignore` で除外されています。テスト時も **実在の生徒・顧問の個人情報や本番用 API キーを絶対にコミットしないでください**。

---

## ブランチ命名規則 (Branch Naming)

作業は必ず最新の `main` ブランチから切り出してください。

| 種別 | 形式 | 例 |
| :--- | :--- | :--- |
| 新機能 | `feat/<short-topic>` | `feat/passkey-login` |
| バグ修正 | `fix/<short-topic>` | `fix/dlp-phone-regex` |
| 拡張機能 | `ext/<adapter-name>` | `ext/discord-webhook` |
| ドキュメント | `docs/<short-topic>` | `docs/handover-checklist` |
| セキュリティ | `sec/<short-topic>` | `sec/audit-log-integrity` |
| 保守・CI・テスト | `chore/<short-topic>` / `test/<short-topic>` | `test/gatekeeper-policy` |

---

## コミットメッセージ規約 (Conventional Commits)

履歴の見通しとリリースノート自動生成のため、[Conventional Commits](https://www.conventionalcommits.org/ja/) 形式を使用します。

```text
<type>(<optional-scope>): <簡潔な説明（日本語または英語）>
```

**主な type**:
- `feat`: 新機能・新しい拡張アダプタ
- `fix`: バグ修正
- `docs`: ドキュメントのみの変更
- `refactor`: 振る舞いを変えないコード整理
- `test`: テストの追加・修正
- `ci`: GitHub Actions 等の CI 設定変更
- `chore`: 依存更新、設定ファイル整備などの雑務

**例**:
- `feat(gatekeeper): 日本の学籍番号カスタム正規表現サポートを追加`
- `fix(dlp): 全角ハイフン付き電話番号の検知漏れを修正`
- `docs(setup): 年度末の顧問引き継ぎチェックリストを追記`

---

## Pull Request の流れ (PR Flow)

1. 大きな変更や新機能・拡張アダプタの追加は、実装前に Issue を作成して方針をすり合わせることをおすすめします。
2. 変更を小さく焦点を絞った PR にまとめます（1 PR = 1 トピック）。
3. ローカルで以下がすべて通ることを確認します：
   - `npm run typecheck`
   - `npm run lint`
   - `npm run test`
   - `npm run build`
4. PR テンプレート（`.github/PULL_REQUEST_TEMPLATE.md`）のチェックリスト、特に **Cloudflare Free 枠制約** と **個人情報・Gatekeeper 安全性** を確認して作成します。
5. CI（typecheck / test / build / バンドルサイズ検証）が緑になっていることを確認し、メンテナのレビューを受けます。

---

## 開発時に必ず守る設計原則 (Design Guardrails)

PR レビューでは以下の 4 点を重視します：

1. **Cloudflare 無料枠・クレカ不要デフォルトの維持**
   - コア機能は Workers Free（バンドル圧縮後 3MB 未満 / CPU 10ms 以内）+ D1 + KV + Workers AI + Workers Static Assets のみで動作する必要があります。
   - Dynamic Workers、Durable Objects、Vectorize、R2 等をコアの必須依存にしないでください（拡張アダプタとして提供します）。
2. **4 層 AI 個人情報漏洩防止の厳守**
   - AI ツールから PII テーブルへのアクセス経路を作らないこと。
   - DLP エラーで実在部員の本名や照合元をクライアントへ返さないこと。
   - `may_train` プロバイダへ `internal_club` コンテキストを渡さないこと。
   - 機密 PII フィールドは必ず AES-GCM（一意の IV）で暗号化し、閲覧・更新時に監査ログを残すこと。
3. **未認証 Web セットアップ画面を作らない**
   - 初期セットアップや管理者作成は `bukatsu.config.ts` と `npm run setup` CLI で安全に行う設計を守ってください。
4. **GitHub 連携は読み取り専用**
   - BukatsuOS の GitHub 連携は進捗可視化のための読み取り専用です。書き込み系ツールを追加しないでください。

---

## 拡張機能の提案・作り方 (Building Extensions)

BukatsuOS は **ハイブリッド拡張アーキテクチャ** を採用しています。

1. まず `docs/extensions.md` と `src/extensions/types.ts` で対象インターフェース（`AIProviderAdapter`, `AuthProviderAdapter`, `StorageAdapter`, `SearchAdapter`, `NotificationAdapter`, `ExternalMcpAdapter`）を確認します。
2. [Extension Proposal](.github/ISSUE_TEMPLATE/extension_proposal.yml) でユースケースとデータプライバシー方針を共有します。
3. `extensions/` 配下にアダプタを実装し、Web 標準 API（`fetch`, `crypto.subtle`）のみで Cloudflare Workers 上で動くようにします（Node.js 固有モジュールに依存しないこと）。
4. ユニットテストと利用設定例（`bukatsu.config.ts` スニペット）を添えて PR を提出してください。

---

## Good First Issue を探す方へ

初めての OSS コントリビューション大歓迎です！

- Issue 一覧で `good first issue` または `help wanted` ラベルが付いたものを探してください。
- 取り組みたい Issue が見つかったら、コメント欄に「こちらに取り組んでみたいです！」と一言書いていただけると重複作業を防げます。
- 途中で詰まったりテストの書き方がわからなくなったりしたら、Draft PR を出して気軽に質問してください。

---

## English Quick Guide

Welcome to BukatsuOS! We use **Node.js 22** and **npm** so contributors on school machines need zero extra package managers.

1. Fork & clone the repo, then run `npm install`.
2. Create a branch (`feat/...`, `fix/...`, `ext/...`, `docs/...`) from `main`.
3. Follow **Conventional Commits** (`feat(scope): ...`, `fix(scope): ...`).
4. Before opening a PR, run `npm run typecheck`, `npm run lint`, `npm run test`, and `npm run build`.
5. Respect core guardrails: **Cloudflare Workers Free default** (no mandatory DO/R2/Vectorize/Dynamic Workers, bundle well under 3MB), **4-layer AI PII protection**, **read-only GitHub sync**, and **no unauthenticated web setup**.
6. For new adapters (AI/Auth/Storage/Search/Notification/External MCP), see `docs/extensions.md` and open an **Extension Proposal** issue first.
