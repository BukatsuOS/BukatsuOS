# GitHub 連携・開発進捗集約仕様書

本ドキュメントは、BukatsuOS における開発進捗管理（**Progress アプリ**）のための GitHub App 連携、Webhook 検証、D1 同期モデル、および部活全体マイルストーン／イベント進捗集約ルールを定義する。

---

## 1. 設計方針

- **Single Source of Truth（二重管理の排除）**: 部活のすべての開発プロジェクト（Web サイト、ゲーム、ロボット制御、競技プログラミングツール等）は GitHub リポジトリで管理する。BukatsuOS 側に独自のカンバンボードやタスク作成機能は持たせない。
- **Strict Read-Only（厳格な読み取り専用）**: BukatsuOS の GitHub App および AI ツールは、GitHub リポジトリに対する書き込み権限（Issue 作成、PR マージ、コメント投稿、コード変更等）を**一切持たない**。
- **Club-Wide Event Aggregation（部活イベント単位の横断集約）**: 複数班・複数リポジトリに分散した Issue / PR / Commit の進捗を、「文化祭 2026」「全国高専プロコン」「夏合宿成果発表会」などの部活全体イベント（マイルストーン）へ横断的に集約し、全体の進捗バーと停滞リスクを可視化する。
- **プライバシー・データポリシー連動**: プライベートリポジトリ（`is_private = 1`）から同期されたメタデータは AI Gatekeeper により自動的に `internal_club` 機密区分として扱われ、学習利用の可能性がある外部 AI プロバイダへの送信がブロックされる。

---

## 2. GitHub App 最小権限設計（Read-Only）

各部活は自部の GitHub Organization（または代表アカウント）に専用の GitHub App を作成し、対象リポジトリへインストールする。付与する権限は最小限の読み取り専用のみとする。

### 2.1 Repository Permissions

| 権限項目 | 設定値 | 用途 |
| :--- | :--- | :--- |
| **Metadata** | `Read-only` (必須) | リポジトリ一覧・公開/非公開フラグ・デフォルトブランチ取得 |
| **Issues** | `Read-only` | Issue の作成・更新・クローズ状態、ラベル、マイルストーン同期 |
| **Pull requests** | `Read-only` | PR のオープン・マージ・クローズ状態、ドラフト状態、レビュー状況同期 |
| **Contents** | `Read-only` | コミット履歴（集計用メタデータ）および必要に応じた README 参照 |
| その他すべて（Administration, Actions, Checks, Workflows 等） | `No access` | 不要な権限を付与しない |

### 2.2 Organization Permissions

- すべて `No access`（Organization メンバーの非公開個人情報や課金情報へアクセスしない）。

### 2.3 Subscribe to Events（Webhook 購読イベント）

- `issues`: Issue の作成・編集・クローズ・再オープン・ラベル変更・マイルストーン変更
- `pull_request`: PR の作成・編集・クローズ・マージ・ドラフト解除・ラベル変更
- `push`: デフォルトブランチ等へのコミット数・最新活動日時の記録
- `repository`: リポジトリ名変更・公開設定変更・アーカイブ検知
- `milestone`: リポジトリ内マイルストーンの作成・編集・クローズ・期限変更

---

## 3. Webhook セキュリティと署名検証

エンドポイント: `POST /api/webhooks/github`（認証ミドルウェアの対象外だが、HMAC-SHA256 署名検証を必須とする）

### 3.1 処理シーケンス

```mermaid
sequenceDiagram
    participant GH as GitHub
    participant W as Worker (/api/webhooks/github)
    participant KV as Cloudflare KV
    participant D1 as Cloudflare D1

    GH->>W: POST Webhook (X-Hub-Signature-256, X-GitHub-Delivery, X-GitHub-Event)
    W->>W: Read raw body bytes (size limit <= 1MB)
    W->>W: Compute HMAC-SHA256 with GITHUB_WEBHOOK_SECRET
    W->>W: Constant-time verify via crypto.subtle.timingSafeEqual
    alt Invalid Signature
        W-->>GH: 401 Unauthorized (structured JSON log)
    else Valid Signature
        W->>KV: Check dedup key `ratelimit:webhook_delivery:<deliveryId>:1`
        alt Already Processed
            W-->>GH: 200 OK (duplicate ignored)
        else New Delivery
            W->>KV: Put `ratelimit:webhook_delivery:<deliveryId>:1` (TTL: 86400s)
            W->>W: ctx.waitUntil(syncWebhookPayloadToD1(payload, env))
            W-->>GH: 202 Accepted
            Note over W,D1: Async background upsert into D1 (stays within 10ms CPU)
        end
    end
```

### 3.2 署名検証ルール（Web Crypto API）

1. ヘッダ `X-Hub-Signature-256` が `sha256=<64桁hex>` 形式であることを検証する。
2. リクエストの生ボディ（UTF-8 バイト列）に対し、Workers Secret `GITHUB_WEBHOOK_SECRET` を鍵として Web Crypto `HMAC-SHA256` を計算する。
3. 計算結果とヘッダ値を **そのまま文字列比較せず**、両方を固定長バイト配列に変換した上で `crypto.subtle.timingSafeEqual()` で定数時間比較する（タイミング攻撃防止）。
4. 検証失敗時は `401 Unauthorized` を返し、構造化ログへイベント名と配信 ID のみ記録する（ペイロード本文やシークレットは絶対にログ出力しない）。

### 3.3 重複排除と KV 書き込み節約

- `X-GitHub-Delivery` UUID をキーに重複受信を検知する（`src/db/kv.ts` の `kvKeys.rateLimit("webhook_delivery", deliveryId, "1")` を利用し、5 名前空間ポリシー内に収める）。
- KV の日次書き込み上限（Free 枠 1,000 writes/day）を保護するため、高頻度の `push` 等が見込まれる場合は **D1 の `github_items` / `github_commits` への冪等な UPSERT（`ON CONFLICT DO UPDATE`）** を主体とし、KV 重複排除はオプション（または Phase 3 以降で必要に応じて専用の配信管理テーブルを追加）としても安全に動作する設計とする。
- D1 への反映は `github_updated_at` 比較付きの冪等な UPSERT で行い、Webhook の到着順序が前後しても古い状態で新しい状態を上書きしないようにする。

---

## 4. D1 同期モデルと初回バックフィル

### 4.1 同期対象データ

D1 のストレージと CPU 時間を節約するため、GitHub の巨大なペイロードを丸ごと保存せず、進捗可視化と AI 参照に必要な最小メタデータのみを正規化して保存する（正確なテーブル・カラム定義は [database-schema.md](./database-schema.md) を参照）。

- **リポジトリ情報 (`github_repos`)**: `github_repo_id`, `owner`, `name`, `full_name`, `description`, `is_private`, `default_branch`, `html_url`, `open_issues_count`, `open_prs_count`, `last_pushed_at`, `synced_at`
- **Issue / PR 情報 (`github_items`)**: `github_item_id`, `repo_id`, `item_type` (`issue` | `pull_request`), `number`, `title`, `state` (`open` | `closed` | `merged`), `author_login`, `assignee_logins_json`, `labels_json`, `html_url`, `github_updated_at`, `closed_at`, `synced_at`（GitHub ID のみ。コミット内メールアドレス等の PII は保存しない）
- **コミット活動履歴 (`github_commits`)**: `repo_id`, `sha`, `message_headline`, `author_login`, `committed_at`, `html_url`（個人のメールアドレスは保存しない）

### 4.2 GitHub App 認証（初回同期・手動再同期）

Webhook は差分更新のみのため、初期導入時や Webhook 取りこぼし時の整合性回復用として **手動同期 API（顧問・幹部限定: `POST /api/progress/sync`）** および任意の Cron Trigger を提供する。

- Workers Secret `GITHUB_APP_PRIVATE_KEY`（PKCS#8 PEM、`src/types/env.ts` 定義済み）に加え、Phase 3 の GitHub App 同期実装時に `wrangler.jsonc` の `vars` または Secret として `GITHUB_APP_ID`・`GITHUB_APP_INSTALLATION_ID` を追加設定する予定。
- Web Crypto API（`RSASSA-PKCS1-v1_5` + `SHA-256`）で有効期限 10 分の GitHub App JWT を生成し、GitHub API から Installation Access Token（1 時間有効）を取得する。
- ページネーション取得時は Workers Free の 10ms CPU 制限に収まるよう、1 リクエストあたりの取得リポジトリ数を制限（例: リポジトリ単位で分割同期）し、レスポンス JSON の必要フィールドのみを抽出して D1 へバッチ UPSERT する。

---

## 5. 部活イベント／マイルストーン進捗集約ルール

BukatsuOS の核となる機能は、複数リポジトリにまたがる開発状況を **部活イベント（`club_events`）** 単位で横断集約することである。

### 5.1 イベントとリポジトリ／Issue の紐づけルール

1 つの部活イベント（`club_events`、例:「文化祭展示 2026」「高専プロコン 2026」）には、`event_repo_links` テーブルを介して対象リポジトリと任意のラベルフィルタ（`label_filter`）・重み（`weight`）を紐づける。

| マッピング方式 | 設定例（`event_repo_links`） | 挙動 |
| :--- | :--- | :--- |
| **リポジトリ全体マッピング** | `repo_id` 指定、`label_filter = NULL` | 対象リポジトリの全 Issue / PR をイベントに含める。 |
| **ラベルフィルタ** | `repo_id` 指定、`label_filter = "event:bunkasai-2026"` | 対象リポジトリ内で指定ラベル（`labels_json` に含まれる）が付与された Issue / PR のみを集計対象とする。 |
| **重み付きマルチリポジトリ集約** | 複数リポジトリに `weight`（デフォルト `1`）を設定 | 大規模メインプロジェクトと補助リポジトリのバランスを考慮して全体進捗バーを算出できる。 |

### 5.2 進捗率（Progress Bar）の計算仕様

イベント全体の進捗率およびリポジトリ別進捗率は以下のルールで算出する。

- **集計対象**: マッピング条件に一致する Issue および PR（`wontfix` / `duplicate` / `invalid` 等の除外ラベルは設定で除外可能）。
- **完了（Completed）の定義**:
  - Issue: `state === 'closed'`
  - PR: `state === 'merged'`（マージされずに `closed` された PR は分母から除外するか、別途「却下/取り下げ」として表示し、進捗率の誤上昇を防ぐ）
- **進捗率計算式**:
  $$\text{progress\_percent} = \begin{cases} 0 & (\text{total\_items} = 0) \\ \text{round}\left(\frac{\text{completed\_items}}{\text{total\_items}} \times 100\right) & (\text{total\_items} > 0) \end{cases}$$
- **リスク検知指標（Progress ダッシュボード表示用）**:
  - **停滞 PR（Stale PR）**: 7 日以上更新がないオープン PR 件数。
  - **期限接近アラート**: イベント締切（`club_events.due_date`）まで 14 日以内かつ進捗率 70% 未満のリポジトリをハイライト。
  - **活動パルス**: 直近 7 日間のコミット数・クローズ済みアイテム数の推移。

---

## 6. AI Gatekeeper との連携仕様

AI チャットから開発進捗を参照する際は、Gatekeeper の読み取り専用ツール `get_github_progress` のみを経由する。

- **許可される操作**:
  - イベント一覧と全体進捗率の取得
  - 指定イベントまたはリポジトリのオープン Issue / PR タイトル・ラベル・状態サマリーの取得
- **禁止される操作**:
  - Issue / PR の作成・編集・クローズ、コメント投稿、コード変更（一切の書き込みツールが存在しない）
  - コミット作成者のメールアドレスや部員の実名への紐づけ（GitHub handle のみ返却）
- **データポリシー判定**:
  - 取得結果に `is_private = 1` のリポジトリ由来のデータが含まれる場合、Gatekeeper は当該ターンのコンテキスト機密区分を `internal_club` へ昇格させ、Layer 3（Provider Data-Policy Gating）により学習利用の可能性がある外部 AI プロバイダへの送信を自動的に禁止する。
