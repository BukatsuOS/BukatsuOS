## 概要 (Summary)

<!-- この PR で何を変更したか、なぜ必要かを簡潔に記入してください -->

Closes #

## 変更の種類 (Type of Change)

- [ ] 🐛 バグ修正 (`fix`)
- [ ] ✨ 新機能 (`feat`)
- [ ] 🔌 拡張機能アダプタ追加・改善 (`feat(ext)`)
- [ ] 🔒 セキュリティ・Gatekeeper・DLP 改善 (`security` / `fix`)
- [ ] 📝 ドキュメント更新 (`docs`)
- [ ] ♻️ リファクタリング・テスト・CI (`refactor` / `test` / `ci` / `chore`)

## 変更内容の詳細 (Changes)

-
-

## テスト・動作確認 (Testing)

<!-- 実行したコマンド（`npm run typecheck`, `npm run lint`, `npm run test`, `npm run build` 等）や画面確認結果を記載してください -->

```text
# 実行ログや確認項目
```

## チェックリスト (Checklist)

### ☁️ Cloudflare Workers Free 枠・アーキテクチャ制約
- [ ] デフォルト構成で有料機能・クレカ必須機能（Dynamic Workers / Durable Objects / Vectorize / R2 等）への新たな必須依存を追加していない
- [ ] Worker バンドルサイズ（圧縮後 3MB 上限）および CPU 時間（10ms/リクエスト）を圧迫する重い依存を追加していない
- [ ] ブラウザからの未認証セットアップ画面・未認証管理エンドポイントを追加していない

### 🔒 個人情報 (PII)・Gatekeeper・セキュリティ安全性
- [ ] AI ツールやナレッジ検索から PII テーブル・機密カテゴリへのアクセス経路が一切ない（Layer 1: 構造的分離）
- [ ] サーバーサイド DLP エラーや API レスポンスに、他部員の本名や秘匿情報が露出しない（Layer 2）
- [ ] 学習利用ありの外部 AI プロバイダ（`may_train`）へ部内限定コンテキスト（`internal_club`）を送れない制限を壊していない（Layer 3）
- [ ] 機密 PII フィールドの AES-GCM 暗号化（一意の IV）・4 段階 RBAC・監査ログを遵守している（Layer 4）
- [ ] 書き込み系 AI ツールは Gatekeeper 承認必須であり、GitHub 連携は読み取り専用を維持している
- [ ] コミット・テストデータ・スクリーンショットに実在の個人情報やシークレットが含まれていない

### 📚 コード品質・ドキュメント
- [ ] `npm run typecheck` / `npm run lint` / `npm run test` / `npm run build` がすべて通過している
- [ ] 仕様・設定・スキーマ・拡張インターフェースの変更がある場合、関連ドキュメント（`docs/`, `README.md` 等）も合わせて更新している
- [ ] Conventional Commits 形式のタイトル・コミットメッセージを使用している
