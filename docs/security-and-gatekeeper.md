# セキュリティ・個人情報保護・AI Gatekeeper 仕様書

本ドキュメントは、学校・大学のコンピュータ部／技術系サークルにおいて生徒・学生の個人情報を安全に保護しつつ AI を活用するための **4階層 RBAC**、**カテゴリ／タグ別個人情報管理**、**4層 AI 情報漏洩防御**、**Gatekeeper ツール承認ステートマシン**、および **監査ログ仕様** を定義する。

---

## 1. 脅威モデル（学校部活特有のセキュリティ要件）

BukatsuOS は以下のリスクを構造的に防ぐことを必須要件とする。

1. **AI プロンプト経由の個人情報漏洩**: 部員が誤って他の部員の本名・電話番号・学籍番号・住所を AI チャットに貼り付けて外部 LLM へ送信してしまう事故。
2. **部員間の非公開個人情報閲覧（横方向権限昇格）**: 一般部員が他の部員の本名・保護者連絡先・緊急連絡先を閲覧できてしまうリスク、および DLP エラーメッセージから他人の本名を推測できるオラクル攻撃。
3. **部内機密の外部 AI 学習利用**: 無料枠の外部 AI プロバイダ（入力データを学習利用する規約の API）へ部内ナレッジやプライベート GitHub リポジトリの情報が送信される事故。
4. **プロンプトインジェクション（直接・間接）による破壊的操作**: AI がユーザー入力や外部拡張（検索・MCP 等）から取得した不正な指示を受けて、承認なしにナレッジを書き換えたり外部ツールを実行したりするリスク。
5. **未認証セットアップ画面の乗っ取り**: デプロイ直後の公開 URL に第三者がアクセスして管理者アカウントを作成してしまう事故（`bukatsu.config.ts` + `npm run setup` CLI により根絶）。
6. **データベース漏洩時の平文 PII 露出**: D1 バックアップや SQL エクスポートから個人情報が平文で読み取られるリスク。
7. **拡張アダプタ経由の権限逸脱・インバウンド PII 混入**: 拡張アダプタがコアの `DB` / `KV` / `PII_MASTER_KEY` へアクセスしたり、外部検索・MCP 応答に混入した PII や悪意あるプロンプトが未検査のまま AI コンテキストへ流入したりするリスク。

---

## 2. 4階層 RBAC（Role-Based Access Control）マトリクス

すべてのユーザーアカウント（`users.role`）は以下 4 つのロールのいずれかに属する。

| ロールコード | 日本語呼称 | 想定対象 |
| :--- | :--- | :--- |
| `advisor` | 顧問（教員・管理責任者） | 顧問教員またはシステム最終責任者。全カテゴリ PII・監査ログ・システム設定の最終権限を持つ。 |
| `officer` | 幹部（部長・副部長・会計・班長） | 運営実務を担当する現役部員。顧問から明示的に権限委譲（Grant）された PII カテゴリのみ閲覧・編集可。 |
| `member` | 一般部員 | 現役部員。他部員については「公開プロフィール」のみ閲覧可。 |
| `alumni` | OB / OG | 卒業生。現役部の非公開個人情報には一切アクセス不可。ナレッジ閲覧・公開 Workspace 参加は設定により制限可能。 |

### 2.1 機能別アクセス権限マトリクス

| リソース / 操作 | `advisor` (顧問) | `officer` (幹部) | `member` (一般部員) | `alumni` (OB) |
| :--- | :---: | :---: | :---: | :---: |
| **公開プロフィール閲覧**（ハンドル・学年・班・GitHub ID） | 可 | 可 | 可 | 可（設定で制限可） |
| **本人の個人情報閲覧・編集**（自己申告可能カテゴリ） | 可 | 可 | 可（自分のみ） | 可（自分のみ） |
| **他部員の機密 PII カテゴリ閲覧・編集** | 可（全カテゴリ） | **条件付き可**<br>（`pii_category_grants` 付与カテゴリのみ） | **不可** | **不可** |
| **PII カテゴリ閲覧権限の委譲（Grant / Revoke）** | 可 | **不可** | **不可** | **不可** |
| **監査ログ（`audit_logs`）の閲覧** | 可 | 自操作・付与範囲のみ（設定可） | **不可** | **不可** |
| **招待リンク発行・ロール変更・年度進級処理** | 可 | 招待リンク発行のみ可（`member` 以下） | **不可** | **不可** |
| **Personal Workspace 作成・利用** | 可 | 可 | 可 | 制限付き可（設定） |
| **Shared Workspace 作成・参加** | 可 | 可 | 参加可（作成は設定） | 招待時のみ |
| **部内ナレッジ閲覧 / ドラフト提案** | 閲覧・直接編集可 | 閲覧・承認・編集可 | 閲覧・提案可 | 公開範囲のみ閲覧可 |
| **Outputs 閲覧・保存** | 可 | 可 | 可（可視性範囲内） | `club` 公開分のみ |
| **AI チャット（部活共有クォータ / 個人 BYOK）** | 可 | 可 | 可 | 設定により無効化可 |
| **Gatekeeper 書き込みツール承認** | 可 | 可（`propose_knowledge_draft` 等） | 自分の `propose_output` のみ | **不可** |
| **GitHub 進捗閲覧 / 手動再同期・イベント定義** | 閲覧・管理可 | 閲覧・イベント管理可 | 閲覧のみ | 閲覧のみ（設定可） |
| **同梱拡張の有効化・切替（Admin UI）** | 可 | 閲覧のみ | **不可** | **不可** |

---

## 3. カテゴリ／タグ別個人情報管理スキーマ

学校や部活ごとの運用ルール（例: 高校では保護者連絡先・アレルギー情報が必須、大学サークルでは学生証番号と緊急連絡先のみ等）に対応するため、個人情報項目は **`bukatsu.config.ts` で定義されたカテゴリ／タグ単位** で管理し、初期シード時に D1 の `pii_categories` テーブルへ同期する。

### 3.1 デフォルト PII カテゴリ定義（`bukatsu.config.ts`）

`PiiSensitivity` は `"public" | "restricted" | "confidential"` の 3 段階で定義される。

| カテゴリ ID (`id`) | 機密区分 (`sensitivity`) | 暗号化 (`encryptAtRest`) | デフォルト閲覧権限 (`allowedRoles`) | DLP 実名照合 (`includeInDlpNameGuard`) | 主なフィールド例 | 監査ログ |
| :--- | :--- | :---: | :--- | :---: | :--- | :---: |
| `public_profile` | `public` | `false` | `advisor`, `officer`, `member`, `alumni` | `false` | ハンドル名、学年、所属班、GitHub ID、自己紹介 | 不要（公開情報） |
| `identity` | `confidential` | **`true` (AES-GCM)** | `advisor`（幹部は個別 Grant で付与可） | **`true`** | 本名（漢字）、ふりがな、学籍番号／クラス番号 | **全 Read / Write 必須** |
| `contact` | `restricted` | **`true` (AES-GCM)** | `advisor`, `officer` | `false` | 個人メールアドレス、電話番号、住所 | **全 Read / Write 必須** |
| `emergency_contact` | `confidential` | **`true` (AES-GCM)** | **`advisor` のみ**（必要時のみ期限付き委譲） | **`true`** | 保護者氏名・緊急電話番号、合宿／遠征時の配慮事項 | **全 Read / Write 必須** |

### 3.2 カテゴリ別権限委譲（`pii_category_grants`）と最小権限

- 幹部（`officer`）であっても、デフォルト設定では `identity` および `emergency_contact` にアクセスできない（`contact` を含む各カテゴリの `allowedRoles` は学校方針に応じて `bukatsu.config.ts` で変更可能）。
- 顧問（`advisor`）が合宿・大会引率・名簿作成等の目的に応じて、対象幹部に対し「特定カテゴリ（`category_id`）」＋「読み取り／書き込み権限（`can_read`, `can_write`）」＋「有効期限（`expires_at`）」を指定して権限を付与する（付与理由は `audit_logs.metadata_json` に記録）。
- API ハンドラは `member_pii_fields` を読み書きする前に、毎回「ロール確認（`allowedRoles`） → `pii_category_grants` の有効期限確認 → 監査ログ記録」の順で検証する。

---

## 4. 4層 AI 情報漏洩防御（4-Layer AI Protection）

BukatsuOS は「プロンプトで気をつける」といった運用頼みの対策を排し、**コード・ミドルウェア・暗号化の 4 層防御**で AI 経由の個人情報・機密情報漏洩を防ぐ。

```mermaid
flowchart TD
    UserReq["User Prompt / Attachment / Context"] --> L2
    subgraph GK["Worker AI Gatekeeper (src/gatekeeper/)"]
        L1["Layer 1: Structural Isolation\nAIツールは PII テーブルへ到達不能\n(Allowlist 5ツールのみ)"]
        L2["Layer 2: Server-Side Pre-Send DLP\n(src/gatekeeper/dlp.ts)\n正規表現 + サーバー内実名照合\n(非漏洩エラー返却)"]
        L3["Layer 3: Provider Data-Policy Gating\n(src/gatekeeper/policy.ts)\ninternal_club コンテキスト時は\nmay_train プロバイダを完全遮断"]
        L4["Layer 4: D1 Field-Level AES-GCM\n(src/gatekeeper/crypto.ts)\nPII_MASTER_KEY によるフィールド暗号化\n(ユニーク96bit IV)"]
    end

    L2 -->|"PII 検知 -> 422 DLP_BLOCKED\n(誰の実名かは絶対に返さない)"| Blocked["Blocked Response\n(Generic Message Only)"]
    L2 -->|"Clean"| L3
    L3 -->|"Policy Violation -> PROVIDER_POLICY_VIOLATION"| PolicyErr["Switch to no_training Provider\n(Workers AI 等)"]
    L3 -->|"Allowed"| LLM["AI Provider\n(Workers AI / Verified External / BYOK)"]
    LLM -.->|"Tool Call"| L1
    L4 -.->|"DLP 実名照合時のみサーバー内一時復号"| L2
```

### 4.1 Layer 1: 構造的分離（Structural Isolation）

- AI エージェントおよびナレッジ検索エンジン（`src/gatekeeper/tools.ts`）には、`member_pii_fields`、`pii_categories`、`pii_category_grants`、`audit_logs`、`user_passkeys`、`oauth_accounts`、`user_ai_keys` に対するクエリ関数そのものを渡さない。
- AI が呼び出せるツールは厳格な Allowlist の **5 ツールのみ**:
  1. `search_knowledge`（Read-Only: `knowledge_docs` + `knowledge_docs_fts`）
  2. `get_github_progress`（Read-Only: `github_repos`, `github_items`, `github_commits`, `club_events`）
  3. `read_output`（Read-Only: 呼び出し元ユーザーに閲覧権限のある `outputs`）
  4. `propose_output`（Write 提案: Gatekeeper 承認キューへ登録）
  5. `propose_knowledge_draft`（Write 提案: Gatekeeper 承認キューへ登録）
- ツール引数・戻り値はスキーマ検証され、GitHub 書き込みや PII 取得の経路は物理的に存在しない。

### 4.2 Layer 2: 送信前サーバーサイド DLP（Pre-Send DLP Middleware）

`src/gatekeeper/dlp.ts` が、Workers AI およびすべての外部 AI プロバイダ（個人 BYOK 含む）へリクエストを送信する直前に、ユーザー入力プロンプト・添付テキスト・システムへ注入する直近コンテキストを検査する。

#### 検査項目（`DlpRuleCode`）
1. **パターンベース検知（正規表現）**:
   - `jp_phone`: 日本の携帯番号（`070/080/090`）・IP 電話（`050`）・固定電話番号（ハイフンあり／なし）
   - `email`: メールアドレス（RFC 準拠パターン）
   - `jp_postal_or_address`: 日本の郵便番号（`〒?NNN-NNNN`）および都道府県＋市区町村＋番地パターン
   - `student_id`: 学籍番号・生徒番号（ラベル付き形式および `26S0123` 等。学校固有の正規表現を `extraStudentIdPatterns` で追加可能）
2. **サーバーサイド登録実名照合（`member_real_name` / In-Memory Real-Name Matcher）**:
   - D1 の `member_pii_fields` のうち `includeInDlpNameGuard: true` が設定されたカテゴリ（デフォルト: `identity` および `emergency_contact`）から登録済み部員・保護者の氏名をサーバー内メモリで復号し、`scanTextForPii(input, { registeredRealNames })` へ渡してリクエストスコープ内で照合する（**クライアントへは一切送信せず、Isolate のグローバル変数にも永続キャッシュしない**）。
   - NFKC 正規化・空白／記号除去・小文字化（`normalizeForNameMatch`）を適用し、2 文字未満のノイズを除外した上で検知漏れを防ぐ。
   - CPU 10ms 制限を守るため、部員数〜200 名規模で 1〜2ms 以内に完了する軽量走査を行う。

#### 非漏洩（Anti-Oracle）エラー仕様
> [!CAUTION]
> **実名オラクル攻撃の防止**
> DLP が部員の実名に一致してブロックした場合、一般部員や OB に対して **「〇〇さんの本名が検知されました」「実名リストと一致しました」といった詳細を絶対に返してはならない**。
> 攻撃者が任意の氏名を入力して「その氏名の人物がこの部活に在籍するか」を探索できてしまうためである。

- ブロック時の HTTP ステータスは `422 Unprocessable Entity`、エラーコードは統一して `DLP_BLOCKED` とし、クライアントへ返却するレスポンス（`toClientSafeDlpResult()` 経由）では `member_real_name` ルールコードや「氏名／実名」への言及を除去した汎用メッセージのみを返す:
  ```json
  {
    "error": {
      "code": "DLP_BLOCKED",
      "message": "個人情報が含まれている可能性があるため、AI への送信をブロックしました。氏名・連絡先・学籍番号等を取り除いて再送信してください。"
    }
  }
  ```
- 監査ログ（`audit_logs`）には `action = 'ai.dlp_blocked'` と検知カテゴリ種別（`pattern` / `registered_name`）のみ記録し、**入力された平文プロンプトや一致した実名そのものは監査ログにも記録しない**。

#### 外部通知・拡張ディスパッチ時の送信前 DLP 強制（Fail-Closed）
- AI プロンプトだけでなく、Discord Webhook 等の外部通知アダプタへ送信する直前（`src/notifications/dispatcher.ts` の `dispatchNotification`、および `POST /api/extensions/notifications/deliveries/:id/retry` の手動再送時）にも、必ず `runFailClosedDlpCheck`（D1 登録済み暗号化実名照合を含む）を実行する。
- さらに `extensions/notify-discord.ts` 単体でも `scanTextForPii` による二重検査を行い、PII 検知時や `PII_MASTER_KEY` 未設定時は外部 `fetch` を一切行わずにブロックして `ai.dlp_blocked` 監査ログを記録する（一致実名や Webhook URL／トークンはログにも残さない）。

### 4.3 Layer 3: プロバイダ別データポリシー制御（Provider Data-Policy Gating）

`src/gatekeeper/policy.ts` が、プロバイダの学習利用ポリシーとコンテキストの機密区分を照合する。

| プロバイダ属性 `dataPolicy` | 意味 | 代表例 |
| :--- | :--- | :--- |
| `no_training` | 入力・出力がモデル学習に利用されない（ゼロリテンションまたは学習オプトアウト契約／規約） | **Cloudflare Workers AI（デフォルト）**、有償 API（学習無効設定済み）、学内ローカル LLM |
| `may_train` | 無料枠等で入力データがプロバイダのモデル改善・学習に利用される可能性がある | 無料枠 Gemini API、無料枠外部互換 API 等 |

| コンテキスト機密区分 `contextSensitivity` | 該当データ | `no_training` | `may_train` |
| :--- | :--- | :---: | :---: |
| `public` | 一般的なプログラミング質問、公開 OSS ドキュメント、公開 GitHub リポジトリ情報のみ | **許可** | **許可**（Layer 2 DLP 通過後） |
| `internal_club` | 部内ナレッジ（`knowledge_docs`）、プライベート GitHub リポジトリ（`is_private = 1`）、共有 Workspace 内部議論、非公開 Output | **許可** | **厳格ブロック (`PROVIDER_POLICY_VIOLATION`)** |

- **自動フォールバック時の保護（`selectPolicyCompliantProvider`）**: Workers AI の日次上限超過時に外部プロバイダへフォールバックする場合でも、`requiresNoTrainingProvider` が `true`（`contextSensitivity === 'internal_club'`、または `includesInternalKnowledge` / `includesPrivateGithubData` が `true`）であれば `may_train` プロバイダは自動的にスキップされる。利用可能な `no_training` プロバイダがない場合は安全側（Fail-Closed）でエラーを返す。
- **個人 BYOK にも適用（`assertByokOwnership` + `evaluateProviderDataPolicy`）**: ユーザーが自分の BYOK を指定した場合も、リクエスト送信者とキー所有者が一致することを確認した上で、そのプロバイダ定義が `may_train` であれば `internal_club` コンテキストの送信を遮断する。

### 4.4 Layer 4: D1 フィールド単位 AES-GCM 暗号化と鍵管理フロー

`src/gatekeeper/crypto.ts` が、機密 PII フィールドおよびユーザーの個人 BYOK（`user_ai_keys`）を Web Crypto API（`crypto.subtle`）で暗号化する。

```mermaid
sequenceDiagram
    participant CLI as npm run setup (CLI)
    participant CF as Cloudflare Workers Secret
    participant W as Worker (src/gatekeeper/crypto.ts)
    participant D1 as Cloudflare D1

    CLI->>CLI: crypto.getRandomValues(32 bytes) -> Base64
    CLI-->>CF: wrangler secret put PII_MASTER_KEY
    Note over W: Write Path (Save PII / BYOK)
    W->>W: Import PII_MASTER_KEY as AES-GCM CryptoKey
    W->>W: Generate unique 96-bit IV via crypto.getRandomValues(12 bytes)
    W->>W: Encrypt plaintext with AAD (optional context binding)
    W->>D1: Store "v1:<iv_b64>:<ct_b64>"
    Note over W: Read Path (Authorized Advisor/Officer Only)
    W->>D1: Fetch "v1:<iv_b64>:<ct_b64>"
    W->>W: Parse version + IV + ciphertext, decrypt via AES-256-GCM
    W->>D1: Write mandatory audit_logs entry
```

#### 暗号化仕様
- **アルゴリズム**: `AES-GCM`（鍵長 256 bit、認証タグ長 128 bit）
- **マスター鍵**: Cloudflare Workers Secret `PII_MASTER_KEY`（`generateMasterKeyBase64()` が生成する 32 バイト乱数の Base64 文字列。`importAesGcmKey()` は標準 Base64 / Base64URL 双方を正規化して受理）。ソースコード・`wrangler.jsonc`・`bukatsu.config.ts` には一切記載しない。
- **IV（初期化ベクトル）**: 暗号化のたびに `crypto.getRandomValues(new Uint8Array(12))`（96 bit）で必ず一意に生成する。IV の再利用は厳禁。
- **保存ペイロード形式**: `v1:<iv_b64>:<ct_b64>`
  - `v1`: 鍵バージョン識別子（将来の鍵ローテーション時に `v2` へ移行可能）
  - `<iv_b64>`: 12 バイト IV の Base64 文字列
  - `<ct_b64>`: 暗号文＋16 バイト GCM 認証タグの Base64 文字列
- **AAD（追加認証データ）**: 改ざん・別ユーザーへの暗号文差し替え（Ciphertext Swapping）を防ぐため、必要に応じて `userId:categoryKey:fieldKey` を AAD として紐づける設計を推奨する。
- **鍵ローテーション**: 年度引き継ぎや鍵漏洩疑い時は、旧鍵（`PII_MASTER_KEY_PREV`）と新鍵（`PII_MASTER_KEY`）を用いて全暗号化レコードを `v2:` 形式で再暗号化するメンテナンス手順を実施する（[setup-and-handover.md](./setup-and-handover.md)）。

---

## 5. Gatekeeper ツール承認ステートマシン

AI が副作用のある書き込み系ツール（`propose_output`、`propose_knowledge_draft`）を呼び出した場合、Worker は即時実行せず、`gatekeeper_approvals` テーブルに承認リクエストを起票する。

```mermaid
stateDiagram-v2
    [*] --> pending: AI proposes write tool\n(propose_output / propose_knowledge_draft)
    pending --> approved: Authorized user clicks Approve\n(RBAC & DLP re-check passed,\nexecutes D1 write & sets result_entity_id)
    pending --> rejected: User / Officer / Advisor clicks Reject
    pending --> expired: TTL elapsed (default 24h) without action
    approved --> [*]
    rejected --> [*]
    expired --> [*]
```

`gatekeeper_approvals.status` は `pending` / `approved` / `rejected` / `expired` の 4 状態を保持し、`approved` 遷移時に同一トランザクション／ハンドラ内で対象の D1 書き込み（`outputs` または `knowledge_docs`）を実行して `result_entity_id`・`reviewed_by`・`reviewed_at` および `audit_logs` を記録する。書き込みがバリデーション等で失敗した場合はエラーを返却し `pending` のままロールバックする。

### 承認権限ルール
| ツール名 | 承認可能ロール | 実行される書き込み先 |
| :--- | :--- | :--- |
| `propose_output` | リクエスト起票者本人、`officer`、`advisor` | `outputs` テーブルへ新規作成／更新（DLP 再検査後に保存） |
| `propose_knowledge_draft` | `officer`、`advisor`（一般部員はドラフト提案のみ、公開反映には幹部／顧問承認が必要） | `knowledge_docs` テーブルへドラフトまたは公開記事として保存（DLP 再検査必須） |

> [!NOTE]
> **実行時の DLP 再検査**
> 承認から実行までの間に内容が編集された場合や、AI が生成したテキストに意図せず個人情報パターンが混入した場合に備え、`approved` 遷移・D1 書き込み実行の直前にも Layer 2 DLP チェックを再実行する。

### 5.1 拡張分離（`ScopedExtensionEnv`）とインバウンド外部データ防御

外部サービスと連携する拡張（`extensions/`）に対しても、Gatekeeper と一体の多層防御を適用する。

- **最小権限 env 分離（`src/extensions/scoped-env.ts`）**: 拡張へは `createScopedExtensionEnv()` で生成した null プロトタイプ・凍結済み `ScopedExtensionEnv` のみを渡す。`requiredSecrets` / `requiredBindings` による許可リストと、`DB`, `KV`, `AI`, `ASSETS`, `PII_MASTER_KEY`, `SESSION_SECRET`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, `APP_ENV` 等を遮断するハード拒否リストを `ExtensionRegistry.register()` 時点で強制する。
- **インバウンド検証・DLP・来歴タグ付け（`src/extensions/inbound.ts`）**: 外部検索結果（`sanitizeExternalSearchHits`）および外部 MCP 応答（`sanitizeExternalMcpResult`）に対して、スキーマ・サイズ・深度・要素数制限、`maxSensitivity === "public"` 時の `internal_club` 除外、およびインバウンド DLP（正規表現 + `NameGuard` 実名照合による伏せ字化または非漏洩ブロック）を適用し、`sourceExtensionId` と `trust: "untrusted_external"` の来歴メタデータを付与する。
- **間接プロンプトインジェクション対策**:
  1. `formatUntrustedExternalContext()` が外部データを `<untrusted_external_data source="..." trust="untrusted_external">...</untrusted_external_data>` で明示的に囲み、内部の閉じ／開きタグをエスケープしてデリミタ脱出を防ぐ。
  2. `src/gatekeeper/tools.ts` の `evaluateToolApprovalRequirement()` / `requiresExternalToolApproval()` により、`untrusted_external` データを取り込んだセッション・リクエストでは、すべての書き込み／副作用ツールが自動実行不可となり、必ず Gatekeeper 人間承認を要求する。
- **中期アーキテクチャ方針**: コミュニティ配布拡張を受け入れる前に、拡張ごとの独立 Worker + Service Binding RPC + SQLite-backed Durable Objects（Workers Free 枠利用可）によるプロセス外分離へ移行する（詳細は [docs/extensions.md](./extensions.md)）。

---

## 6. 認証セキュリティ

- **未認証セットアップ画面の禁止**: Web UI に初期管理者作成ルート（`/api/setup` 等）を設けない。初期顧問アカウントは `npm run setup` CLI から D1 へ安全にシードする。
- **招待リンク登録（Default Local Auth）**:
  - 顧問／幹部が発行したワンタイム（または使用回数・有効期限付き）招待トークンのみ新規登録可能。
  - 招待トークンは SHA-256 ハッシュのみ D1（`invite_links.token_hash`）に保存する。
- **パスワードハッシュ（`src/auth/password.ts`）**:
  - Workers Free の 10ms CPU 制限内で安全に動作する Web Crypto API ネイティブの `PBKDF2-HMAC-SHA256`（ランダム 16 バイトソルト、反復回数 100,000 回、保存形式 `pbkdf2_sha256$<iterations>$<salt_b64>$<derived_b64>`）を使用し、検証時は `timingSafeEqualStrings()` で定数時間比較する。
- **レート制限（`checkRateLimit` in `src/auth/session.ts`）**:
  - ログイン（`auth_login`）、新規登録（`auth_register`）、招待プレビュー（`invite_preview`）の固定ウィンドウ・レート制限カウンタは `ClubStateDO` の SQLite（`rate_limits` テーブル）で管理し、**KV への書き込みを行わない（0 KV writes）**。期限切れバケットは判定時および `alarm()` で自動削除される。
- **短命ワンタイムトークン（WebAuthn Passkey チャレンジ / OAuth `state`）**:
  - チャレンジおよび OAuth `state` は `ClubStateDO` の SQLite（`ephemeral_tokens` テーブル、`kind = 'webauthn_challenge' | 'oauth_state'`、デフォルト TTL 300 秒）で管理する（**0 KV writes**）。
  - 検証時は `consumeEphemeralToken` が `transactionSync` 内で `DELETE FROM ephemeral_tokens WHERE token_key = ? RETURNING ...` を実行し、**厳格な単発消費**（再利用や期限切れは `null` として拒否）を保証する。未使用のまま期限切れになったトークンは `alarm()` で自動削除される。Passkey の公開鍵・署名カウンタ（`counter`）は D1 の `user_passkeys` テーブルへ保存する。
- **セッション管理（KV キャッシュ）**:
  - ランダム 32 バイトのセッショントークンを発行し、SHA-256 ハッシュをキーとして KV（`session:<tokenHash>`）へ保存する（KV 書き込みはログイン・登録・ログアウト時のみの低頻度キャッシュ）。
  - Cookie 属性は `HttpOnly; Secure; SameSite=Lax; Path=/` を強制し、状態変更 API に対して Origin / CSRF 検証を行う（WebSocket 接続 `GET /api/workspaces/:id/ws` に対しても `Origin` 一致検証を強制し CSWSH を防止）。

---

## 7. 監査ログ仕様（`audit_logs`）

以下の操作はすべて `audit_logs` テーブルへ追記専用（Append-Only）で記録する。

### 必須記録イベント（`action`）
- **個人情報系**: `pii.read`, `pii.write`, `pii.delete`, `pii.export`, `pii.grant_created`, `pii.grant_revoked`
- **認証・権限系**: `auth.login`, `auth.login_failed`, `auth.logout`, `auth.passkey_registered`, `auth.invite_created`, `user.role_changed`, `user.grade_promoted`
- **AI・Gatekeeper 系**: `ai.dlp_blocked`, `ai.policy_blocked`, `gatekeeper.proposed`, `gatekeeper.approved`, `gatekeeper.rejected`, `gatekeeper.executed`
- **システム・拡張系**: `extension.toggled`, `extension.notification_retried`, `extension.notification_test`, `github.sync_triggered`

### 監査ログのプライバシー原則
- `metadata_json` には操作対象 ID・カテゴリキー・理由コード等のメタデータのみ記録する。
- **復号済みの個人情報（本名・電話番号・住所・学籍番号）、パスワード、API キー、DLP に引っかかった入力文字列そのものは、監査ログおよび Workers Logs へ絶対に記録しない**。
