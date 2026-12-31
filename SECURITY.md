# セキュリティポリシー (Security Policy)

BukatsuOS は学校のパソコン部・コンピュータ部で **部員の個人情報（PII）と生成 AI を共存させる** ことを前提としたソフトウェアです。セキュリティとプライバシー保護を最優先事項として開発・運用しています。

---

## 脆弱性の報告方法 (Reporting a Vulnerability)

セキュリティ上の脆弱性、PII 漏洩につながるバグ、RBAC / Gatekeeper / DLP のバイパス手法を発見された場合は、**公開の GitHub Issue や Pull Request には絶対に投稿しないでください。**

### 報告手順

1. GitHub リポジトリの **Security** タブから **[Report a vulnerability (Private Vulnerability Reporting)](https://github.com/nirshiyzaowa/BukatsuOS/security/advisories/new)** を利用して非公開で報告してください。
2. 可能な範囲で以下の情報を含めてください：
   - 影響を受けるコンポーネント（例: `src/gatekeeper/dlp.ts`, `src/gatekeeper/crypto.ts`, RBAC ミドルウェア等）
   - 再現手順・最小限の PoC（実在の個人情報は含めずダミーデータを使用してください）
   - 想定される影響範囲（権限昇格、PII 漏洩、AI プロンプトインジェクション経由のデータ流出等）
   - 修正案があればその概要

### 対応目標

- **初回応答**: 報告受領から 72 時間以内（学生・ボランティアメンテナによる運用のため、定期考査・長期休暇期間は前後する場合があります）
- **トリアージと修正方針の共有**: 7 日以内
- **修正リリースと公開（Coordinated Disclosure）**: 修正版リリース後、影響を受ける学校・部活がアップデートできる猶予期間を設けたうえで Security Advisory を公開します。

---

## サポート対象バージョン (Supported Versions)

| バージョン | セキュリティサポート |
| :--- | :--- |
| `main` (開発中 / v0.x) | 対象（最新コミットに対して修正を提供） |
| 最新のマイナーリリース | 対象 |
| 上記以前のバージョン | 非対象（最新版へのアップデートをお願いします） |

---

## 学校における個人情報 (PII) 保護と 4 層 AI 漏洩防止の境界

BukatsuOS は、学校現場で個人情報を取り扱うための多層防御を設計に組み込んでいます。導入する各部活・顧問教員およびコントリビュータは、以下の **システムが担保する境界** と **運用者が担保する責任** を理解してください。

### システムが担保する 4 層防御 (4-Layer AI PII Leak Prevention)

1. **Layer 1: 構造的分離 (Structural Isolation)**
   - AI に渡すツール（Gatekeeper 許可リスト）からは、PII テーブルおよび機密カテゴリへのクエリ経路そのものを排除しています。
   - GitHub 連携ツールは **完全読み取り専用** であり、リポジトリへの書き込みや設定変更はできません。
   - 書き込み系ツール（Outputs 作成・ナレッジ下書き提案）は Gatekeeper によるユーザーの明示的承認なしには実行されません。
2. **Layer 2: サーバーサイド送信前 DLP (Pre-send DLP Middleware)**
   - AI プロバイダへ送信する前に、Workers 側で電話番号・メールアドレス・郵便番号/住所・学籍番号パターンを検査します。
   - さらに登録部員の本名リストとの照合をサーバー側メモリ内で行い、一致した場合は **どの部員の本名に一致したかを開示しない汎用エラーメッセージ** でブロックします（非権限者への本名推測攻撃を防止）。
3. **Layer 3: プロバイダデータポリシー制御 (Provider Data-Policy Gating)**
   - 学習利用の可能性がある外部無料 AI API（`may_train`）には、部内限定ナレッジ（`internal_club`）やプライベート GitHub データを送信しないよう強制ブロックします。
   - 部内コンテキストを伴う AI 処理は、Workers AI またはオプトアウト・ゼロリテンション保証のあるプロバイダ（`no_training`）に限定されます。
4. **Layer 4: D1 フィールド単位 AES-GCM 暗号化 & 監査ログ**
   - 機密カテゴリの PII フィールドは、Workers Secret に保存したマスター鍵を用いて Web Crypto API（AES-GCM、暗号化ごとに一意の IV）で暗号化したうえで D1 に保存します。
   - 機密カテゴリの閲覧・編集・エクスポートには 4 段階 RBAC（`advisor` / `officer` / `member` / `alumni`）の認可チェックと、改ざん検知を意識した監査ログ記録を必須としています。

### DLP とセキュリティの限界（運用上の重要な注意事項）

- **DLP は完全な銀の弾丸ではありません**: 表記ゆれ・当て字・ローマ字・画像内の文字・難読化された文字列などを 100% 検知できるわけではありません。部員に対して「AI チャットに他人の本名や連絡先を入力しない」という情報モラル教育を並行して行ってください。
- **BYOK (個人 API キー) の扱い**: 個人で登録した外部 API キーであっても、DLP 検査とデータポリシー境界をバイパスする設計にはなっていません。また共有ワークスペースでも他人の BYOK キーは利用・参照できません。
- **シークレット管理の責任**:
  - `npm run setup` で生成される AES-GCM マスター鍵や JWT/セッション署名鍵、GitHub App 秘密鍵は **必ず Cloudflare Workers Secrets (`wrangler secret put`) に保存** し、Git リポジトリや `.dev.vars` のコミットに含めないでください。
  - ローカル開発用シークレットおよび生成シードファイル（`.dev.vars`, `.env`, `.wrangler/seed-initial.sql`）は `.gitignore` で除外されていますが、コミット前に必ず `git status` / `git diff` を確認してください。
- **セットアップの安全性**: BukatsuOS は意図的に「未認証の Web セットアップ画面」を持ちません。初期設定は必ず `bukatsu.config.ts` と `npm run setup` CLI 経由で実施してください。
- **年度末の引き継ぎ・退職・卒業時の鍵と権限管理**: 顧問交代・幹部交代・部員卒業時には、`docs/setup-and-handover.md` のチェックリストに従い、ロール変更（`alumni` 化や権限剥奪）と必要に応じたシークレットローテーションを実施してください。

---

## English Summary

Please report any security vulnerabilities, PII leakage risks, or Gatekeeper/DLP bypasses privately via **GitHub Private Vulnerability Reporting** — never open a public issue. BukatsuOS enforces a 4-layer AI PII defense (structural tool isolation, server-side pre-send DLP without leaking real names, provider data-policy gating, and D1 field-level AES-GCM encryption with audit logs). Club advisors and maintainers remain responsible for secret hygiene (`wrangler secret put`), safe handover practices, and student privacy education, as regex/name-based DLP is defense-in-depth and not a 100% guarantee against obfuscated inputs.
