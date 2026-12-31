# ロードマップ (Roadmap)

BukatsuOS は「学校パソコン部がクレジットカード不要・完全無料で即座にフォーク＆自前運用できる AI ワークスペース」を段階的に実現していきます。各マイルストーンは OSS コントリビュータ（特に学生・初回コントリビュータ）が参加しやすい Issue 単位に分割して進めます。

> [!NOTE]
> マイルストーンの構成や優先度はコミュニティの要望や学校現場からのフィードバックに応じて柔軟に見直されます。提案は [Feature Request](.github/ISSUE_TEMPLATE/feature_request.yml) または [Extension Proposal](.github/ISSUE_TEMPLATE/extension_proposal.yml) からお気軽にどうぞ。

---

## Phase 0 / v0.1 — 基盤スキャフォールド & コアセキュリティ (MVP Foundation)

**ゴール**: Cloudflare Workers Free（D1 + KV + Workers AI + Static Assets）上で動く最小構成と、個人情報保護の土台（Gatekeeper / 暗号化 / DLP）を確立する。

- [x] プロジェクト憲章・技術仕様書（`docs/`）の策定
- [x] Hono 単一 Worker + Svelte 5 (Vite SPA / Workers Static Assets) スキャフォールド
- [x] Drizzle ORM + D1 スキーマ（FTS5 仮想テーブル含む）と初期マイグレーション
- [x] Gatekeeper 4 層防御コアモジュール（AES-GCM 暗号化、サーバーサイド DLP、プロバイダデータポリシー制御、ツール許可リスト・承認キュー）
- [x] ハイブリッド拡張インターフェース（`AI` / `Auth` / `Storage` / `Search` / `Notification` / `ExternalMcp`）とレジストリ
- [x] `bukatsu.config.ts` 型付き設定 & `npm run setup` CLI 基盤
- [x] GitHub OSS コミュニティ基盤（CI、Issue/PR テンプレート、Security/CoC 整備）

**関連予定 Issue 例**:
- `good first issue`: ドキュメントの誤字・用語統一、サンプル `bukatsu.config.ts` の部活タイプ別テンプレート追加
- `security`: DLP パターンテストケースの拡充（日本の電話番号・住所・学籍番号バリエーション）

---

## Phase 1 / v0.2 — 認証・4 段階 RBAC・名簿 (Directory & Auth)

**ゴール**: 未認証 Web セットアップなしで安全に部員を招待でき、顧問・幹部・一般部員・OB ごとに個人情報を安全に管理できる状態。

- [ ] ローカル認証（招待リンク + ID/パスワード、Web Crypto ベース安全なハッシュ）
- [ ] KV セッション管理 & レート制限
- [ ] 4 段階 RBAC ミドルウェア（`advisor` / `officer` / `member` / `alumni`）
- [ ] カテゴリ・タグ別 PII 管理 API（フィールド単位 AES-GCM 暗号化・復号 + 閲覧/編集の監査ログ自動記録）
- [ ] Directory UI（一般部員には公開プロフィールのみ表示、顧問・認可幹部のみ機密カテゴリ閲覧可能）
- [ ] WebAuthn Passkey ログイン対応

**コミュニティ歓迎テーマ**:
- `good first issue`: 監査ログ閲覧画面のフィルタリング UI
- `enhancement`: 進級・卒業一括処理（年度更新ウィザード CLI）

---

## Phase 2 / v0.3 — AI ワークスペース・ナレッジ検索・Outputs

**ゴール**: Cloudflare OS 風の直感的な UI で、個人・チーム双方の AI 活用と部内ナレッジ共有を安全に回せる状態。

- [ ] Cloudflare OS 風レスポンシブ UI（サイドバー、中央プロンプトバー、ライト/ダークテーマ）
- [ ] 永続 Workspaces（個人ワークスペース / チーム・プロジェクト共有ワークスペース、軽量ポーリング同期）
- [ ] マルチ AI プロバイダ実行基盤（Workers AI デフォルト + OpenAI 互換 / Gemini / Groq）
  - [ ] 部内共有クォータ（ユーザー別日次上限 + 自動フォールバック）
  - [ ] 個人 BYOK（共有ワークスペース内でも送信者スコープ厳守）
- [ ] サーバーサイド送信前 DLP & プロバイダデータポリシー検査のエンドツーエンド統合
- [ ] 部内ナレッジ（Markdown 管理 + D1 FTS5 全文検索 + AI クエリ拡張）
- [ ] Outputs（成果物の独立保存・部内共有リンク）と Gatekeeper 書き込み承認フロー UI

**コミュニティ歓迎テーマ**:
- `good first issue`: Markdown プレビュー & コードハイライトのアクセシビリティ改善
- `enhancement`: 部内ナレッジのテンプレート集（文化祭引き継ぎ書、環境構築ガイド、機材一覧）

---

## Phase 3 / v0.4 — GitHub 開発進捗トラッカー (Dev Progress)

**ゴール**: すべての部内プロジェクト（GitHub リポジトリ）の進捗を、独自タスク管理ツールを増やすことなく自動で可視化する。

- [ ] GitHub App（最小読み取り専用権限）連携 & Webhook 署名検証（HMAC-SHA256）
- [ ] リポジトリ / Issue / PR / Commit の D1 同期エンジン
- [ ] マイルストーン・イベント（文化祭、コンテスト、発表会など）単位の横断進捗アグリゲータ
- [ ] Progress ダッシュボード UI（全体進捗バー、チーム別活動状況、停滞リポジトリの見える化）
- [ ] AI ツール `get_github_progress` の接続（完全読み取り専用）

**コミュニティ歓迎テーマ**:
- `good first issue`: イベント別進捗カードコンポーネント・グラフ表示
- `documentation`: 学校向け GitHub Organization & GitHub App 作成手順の図解ガイド

---

## Phase 4 / v0.5 — ハイブリッド拡張エコシステム (Extensions)

**ゴール**: 無料枠デフォルトを崩さずに、学校の規模やニーズに応じた公式・コミュニティ製アダプタを簡単に追加できる状態。

- [ ] Admin UI での組み込み拡張トグル（有効化 / 設定検証）
- [ ] 公式サンプル拡張の実装・テスト整備
  - [ ] Auth: GitHub OAuth / Google OAuth / Discord OAuth アダプタ
  - [ ] Notification: Discord Webhook / Slack 通知アダプタ
  - [ ] Storage: Cloudflare R2 / 外部 S3 互換ストレージアダプタ
  - [ ] Search: Supabase pgvector 等 外部ベクトル検索アダプタ
  - [ ] External MCP: 読み取り専用・Gatekeeper 承認付き外部 MCP 連携アダプタ
- [ ] 拡張開発ガイド & テストハーネス公開

**コミュニティ歓迎テーマ**:
- `extension`: 新規プロバイダ・通知先・外部ツール連携アダプタの提案と実装

---

## Phase 5 / v1.0 — 学校運用レディ & OSS 正式リリース

**ゴール**: 複数校でのパイロット運用とセキュリティレビューを経て、誰でも安心して導入・引き継ぎできる v1.0 を公開する。

- [ ] セキュリティ自己監査・ペネトレーションテストチェックリスト完遂（DLP / RBAC / 暗号化 / Webhook 検証）
- [ ] Cloudflare Workers Free 枠（3MB バンドル・10ms CPU・D1/KV/Workers AI 上限）の負荷・ベンチマーク検証
- [ ] 顧問・幹部交代のための引き継ぎ運用ツール & バックアップ/エクスポート CLI 完成
- [ ] 日本語・英語ドキュメントの整備、デモ環境 / ワンクリック Fork ガイド公開
- [ ] **v1.0.0 正式リリース**

---

## English Summary

- **v0.1 (Foundation)**: Hono + Svelte 5 + Drizzle D1/KV scaffold, 4-layer AI Gatekeeper core (AES-GCM, server-side DLP, policy gating, tool approval), extension interfaces, `bukatsu.config.ts` + `npm run setup`, OSS/CI setup.
- **v0.2 (Auth & Directory)**: Local invite auth + Passkeys, 4-tier RBAC (`advisor`/`officer`/`member`/`alumni`), encrypted categorized PII directory with audit logs.
- **v0.3 (AI Workspace & Knowledge)**: Persistent personal/shared Workspaces, multi-provider AI with shared quota/fallback & scoped BYOK, D1 FTS5 club knowledge search, shareable Outputs with Gatekeeper write approvals.
- **v0.4 (GitHub Dev Progress)**: Read-only GitHub App + Webhook sync, cross-repo Milestone/Event progress aggregator.
- **v0.5 (Extensions Ecosystem)**: Toggleable built-in extensions + community adapters (OAuth, Discord, R2, external vector search, External MCP).
- **v1.0 (Production OSS Release)**: Security audit, Cloudflare Workers Free tier benchmark validation, annual school handover tooling, and full documentation.
