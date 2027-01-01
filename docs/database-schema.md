# データベース・ストレージ設計書（Cloudflare D1 + KV + Durable Objects）

本ドキュメントは、BukatsuOS の永続・状態管理データ層である **Cloudflare D1（Drizzle ORM / SQLite + FTS5）**、**Cloudflare KV**、および **Cloudflare Durable Objects (SQLite)**（`src/do/*.ts`）の完全なスキーマ仕様を定義する。すべてのテーブル名・カラム名・インデックス名・制約は `src/db/schema.ts`、`drizzle/0000_init.sql`、`src/db/kv.ts`、および `src/do/*.ts` と 100% 一致する。

---

## 1. D1 スキーマ全体構成（ER 図）

BukatsuOS の D1 スキーマは全 **21 テーブル ＋ 1 FTS5 仮想テーブル** を以下の 5 ドメインに分離して管理する。

```mermaid
erDiagram
    users ||--o{ user_passkeys : has
    users ||--o{ oauth_accounts : links
    users ||--o{ invite_links : creates
    users ||--o{ member_pii_fields : owns
    pii_categories ||--o{ member_pii_fields : classifies
    users ||--o{ pii_category_grants : receives
    pii_categories ||--o{ pii_category_grants : scoped_to
    users ||--o{ audit_logs : acts
    users ||--o{ user_ai_keys : owns_byok

    github_repos ||--o{ github_items : contains
    github_repos ||--o{ github_commits : records
    club_events ||--o{ event_repo_links : aggregates
    github_repos ||--o{ event_repo_links : linked_to

    users ||--o{ workspaces : owns
    github_repos ||--o{ workspaces : optional_context
    workspaces ||--o{ workspace_members : includes
    users ||--o{ workspace_members : joins
    workspaces ||--o{ workspace_messages : stores
    workspaces ||--o{ outputs : produces
    workspaces ||--o{ gatekeeper_approvals : queues
    knowledge_docs ||--|| knowledge_docs_fts : indexed_by
```

### 構造的分離の原則
- **AI ツールが参照可能（読み取り専用または承認経由）**: `workspaces`, `workspace_members`, `workspace_messages`, `outputs`, `knowledge_docs`, `knowledge_docs_fts`, `gatekeeper_approvals`, `github_repos`, `github_items`, `github_commits`, `club_events`, `event_repo_links`
- **AI ツールから物理的に到達不能（Layer 1 隔離対象）**: `member_pii_fields`, `pii_categories`, `pii_category_grants`, `audit_logs`, `user_passkeys`, `oauth_accounts`, `invite_links`, `user_ai_keys`, `users.password_hash`

### 共通規約
- **主キー (`id`)**: UUID v4 またはランダム URL-safe ID（`crypto.randomUUID()` で生成、型は `TEXT`）。
- **タイムスタンプ**: すべて UTC ISO 8601 文字列（SQLite デフォルト: `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`）。
- **真偽値**: SQLite `INTEGER`（`0` / `1`）、Drizzle 側で `integer(..., { mode: "boolean" })` としてマッピング。
- **外部キー制約**: マイグレーション先頭で `PRAGMA foreign_keys = ON;` を有効化。

---

## 2. ドメイン 1: 認証・公開プロフィール

> [!IMPORTANT]
> `users` テーブルには **機密個人情報（本名・電話番号・住所・学籍番号・保護者連絡先等）を一切格納しない**。部員間で共有して問題ない公開プロフィールのみを保持する。

### 2.1 `users`（ユーザーアカウント・公開プロフィール）

| カラム名 (SQL) | Drizzle プロパティ | 型 / 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `id` | `id` | `TEXT PK NOT NULL` | ユーザー ID |
| `login_id` | `loginId` | `TEXT NOT NULL` | ローカル認証用ログイン ID（ユニーク） |
| `password_hash` | `passwordHash` | `TEXT` | PBKDF2-HMAC-SHA256 ハッシュ（OAuth/Passkey 専用時は NULL 可） |
| `handle` | `handle` | `TEXT NOT NULL` | 部内で表示するハンドルネーム（公開） |
| `role` | `role` | `TEXT NOT NULL DEFAULT 'member'` | `CHECK (role IN ('advisor', 'officer', 'member', 'alumni'))` |
| `grade` | `grade` | `INTEGER` | 学年（例: 1, 2, 3。顧問・OB は NULL 可） |
| `graduation_year` | `graduationYear` | `INTEGER` | 卒業予定／卒業年度（西暦） |
| `team` | `team` | `TEXT` | 所属班（例: `Web班`, `ゲーム班`） |
| `github_username` | `githubUsername` | `TEXT` | GitHub ユーザー名（公開） |
| `avatar_url` | `avatarUrl` | `TEXT` | アバター画像 URL（任意） |
| `status` | `status` | `TEXT NOT NULL DEFAULT 'active'` | `CHECK (status IN ('active', 'alumni', 'suspended'))` |
| `created_at` | `createdAt` | `TEXT NOT NULL DEFAULT nowIso` | 作成日時 |
| `updated_at` | `updatedAt` | `TEXT NOT NULL DEFAULT nowIso` | 更新日時 |

- **インデックス**: `users_login_id_uidx` (`UNIQUE (login_id)`), `users_role_status_idx` (`(role, status)`)

### 2.2 `user_passkeys`（WebAuthn Passkey 認証器）

| カラム名 (SQL) | Drizzle プロパティ | 型 / 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `id` | `id` | `TEXT PK NOT NULL` | WebAuthn Credential ID |
| `user_id` | `userId` | `TEXT NOT NULL FK -> users.id (CASCADE)` | 所有ユーザー |
| `public_key` | `publicKey` | `TEXT NOT NULL` | COSE / Base64URL エンコード済み公開鍵 |
| `counter` | `counter` | `INTEGER NOT NULL DEFAULT 0` | リプレイ検知用署名カウンタ |
| `transports` | `transports` | `TEXT` | JSON 配列（`internal`, `hybrid`, `usb` 等） |
| `device_label` | `deviceLabel` | `TEXT` | デバイス識別名（例: `学校のWindows PC`） |
| `created_at` | `createdAt` | `TEXT NOT NULL DEFAULT nowIso` | 登録日時 |
| `last_used_at` | `lastUsedAt` | `TEXT` | 最終利用日時 |

- **インデックス**: `user_passkeys_user_idx` (`(user_id)`)

### 2.3 `oauth_accounts`（外部 OAuth 拡張紐づけ）

| カラム名 (SQL) | Drizzle プロパティ | 型 / 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `id` | `id` | `TEXT PK NOT NULL` | レコード ID |
| `user_id` | `userId` | `TEXT NOT NULL FK -> users.id (CASCADE)` | 紐づく BukatsuOS ユーザー |
| `provider` | `provider` | `TEXT NOT NULL` | 拡張プロバイダ ID（`github`, `google`, `discord` 等） |
| `provider_account_id` | `providerAccountId` | `TEXT NOT NULL` | 外部プロバイダ側の一意なユーザー ID |
| `created_at` | `createdAt` | `TEXT NOT NULL DEFAULT nowIso` | 連携日時 |

- **インデックス**: `oauth_accounts_provider_account_uidx` (`UNIQUE (provider, provider_account_id)`), `oauth_accounts_user_idx` (`(user_id)`)

### 2.4 `invite_links`（招待リンク）

| カラム名 (SQL) | Drizzle プロパティ | 型 / 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `id` | `id` | `TEXT PK NOT NULL` | 招待 ID |
| `token_hash` | `tokenHash` | `TEXT NOT NULL` | 招待トークンの SHA-256 ハッシュ（平文は保存しない） |
| `role` | `role` | `TEXT NOT NULL DEFAULT 'member'` | 登録時に付与する初期ロール (`advisor \| officer \| member \| alumni`) |
| `max_uses` | `maxUses` | `INTEGER NOT NULL DEFAULT 1` | 最大利用回数 |
| `used_count` | `usedCount` | `INTEGER NOT NULL DEFAULT 0` | 使用済み回数 |
| `expires_at` | `expiresAt` | `TEXT NOT NULL` | 有効期限（UTC ISO） |
| `created_by` | `createdBy` | `TEXT NOT NULL FK -> users.id` | 発行者（顧問／幹部） |
| `revoked_at` | `revokedAt` | `TEXT` | 無効化日時（NULL なら有効） |
| `created_at` | `createdAt` | `TEXT NOT NULL DEFAULT nowIso` | 作成日時 |

- **インデックス**: `invite_links_token_hash_uidx` (`UNIQUE (token_hash)`)

---

## 3. ドメイン 2: カテゴリ別個人情報ストア・監査ログ

### 3.1 `pii_categories`（個人情報カテゴリ定義）

`bukatsu.config.ts` の `piiCategories` から `npm run setup` でシード・同期される。

| カラム名 (SQL) | Drizzle プロパティ | 型 / 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `id` | `id` | `TEXT PK NOT NULL` | カテゴリ ID（例: `public_profile`, `identity`, `contact`, `emergency_contact`） |
| `label` | `label` | `TEXT NOT NULL` | 表示名（例: `本人確認・学籍`） |
| `description` | `description` | `TEXT` | 説明文 |
| `sensitivity` | `sensitivity` | `TEXT NOT NULL` | `CHECK (sensitivity IN ('public', 'restricted', 'confidential'))` |
| `encrypt_at_rest` | `encryptAtRest` | `INTEGER NOT NULL DEFAULT 1` | D1 保存時に AES-256-GCM 暗号化を必須とするか |
| `allowed_roles` | `allowedRoles` | `TEXT NOT NULL` | デフォルト閲覧許可ロールの JSON 配列（例: `["advisor"]`） |
| `include_in_dlp_name_guard` | `includeInDlpNameGuard` | `INTEGER NOT NULL DEFAULT 0` | Layer 2 DLP サーバーサイド実名照合の対象にするか |
| `created_at` | `createdAt` | `TEXT NOT NULL DEFAULT nowIso` | 作成日時 |
| `updated_at` | `updatedAt` | `TEXT NOT NULL DEFAULT nowIso` | 更新日時 |

### 3.2 `member_pii_fields`（部員個人情報フィールド）

| カラム名 (SQL) | Drizzle プロパティ | 型 / 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `id` | `id` | `TEXT PK NOT NULL` | フィールドレコード ID |
| `user_id` | `userId` | `TEXT NOT NULL FK -> users.id (CASCADE)` | 対象部員 |
| `category_id` | `categoryId` | `TEXT NOT NULL FK -> pii_categories.id` | 所属カテゴリ ID |
| `field_key` | `fieldKey` | `TEXT NOT NULL` | 項目キー（例: `real_name`, `student_id`, `phone`, `guardian_phone`） |
| `field_label` | `fieldLabel` | `TEXT NOT NULL` | 項目表示名（例: `本名`, `学籍番号`） |
| `ciphertext` | `ciphertext` | `TEXT NOT NULL` | AES-256-GCM 暗号化ペイロード（規約はセクション 7 参照） |
| `key_version` | `keyVersion` | `INTEGER NOT NULL DEFAULT 1` | 暗号化に使用したマスター鍵バージョン |
| `updated_by` | `updatedBy` | `TEXT NOT NULL FK -> users.id` | 最終更新者 |
| `created_at` | `createdAt` | `TEXT NOT NULL DEFAULT nowIso` | 作成日時 |
| `updated_at` | `updatedAt` | `TEXT NOT NULL DEFAULT nowIso` | 更新日時 |

- **インデックス**: `member_pii_fields_user_cat_key_uidx` (`UNIQUE (user_id, category_id, field_key)`), `member_pii_fields_category_idx` (`(category_id)`)

### 3.3 `pii_category_grants`（幹部向けカテゴリ単位の権限委譲）

| カラム名 (SQL) | Drizzle プロパティ | 型 / 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `id` | `id` | `TEXT PK NOT NULL` | 権限付与 ID |
| `user_id` | `userId` | `TEXT NOT NULL FK -> users.id (CASCADE)` | 権限を付与された幹部ユーザー |
| `category_id` | `categoryId` | `TEXT NOT NULL FK -> pii_categories.id (CASCADE)` | 対象 PII カテゴリ |
| `can_read` | `canRead` | `INTEGER NOT NULL DEFAULT 1` | 閲覧許可フラグ |
| `can_write` | `canWrite` | `INTEGER NOT NULL DEFAULT 0` | 編集許可フラグ |
| `granted_by` | `grantedBy` | `TEXT NOT NULL FK -> users.id` | 付与した顧問ユーザー |
| `expires_at` | `expiresAt` | `TEXT` | 失効日時（NULL は無期限、原則として年度末／イベント終了日時を設定） |
| `created_at` | `createdAt` | `TEXT NOT NULL DEFAULT nowIso` | 作成日時 |

- **インデックス**: `pii_category_grants_user_cat_uidx` (`UNIQUE (user_id, category_id)`)

### 3.4 `audit_logs`（監査ログ）

| カラム名 (SQL) | Drizzle プロパティ | 型 / 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `id` | `id` | `TEXT PK NOT NULL` | ログ ID |
| `actor_id` | `actorId` | `TEXT FK -> users.id (SET NULL)` | 実行ユーザー ID |
| `action` | `action` | `TEXT NOT NULL` | アクション名（`pii.read`, `pii.write`, `ai.dlp_blocked` 等） |
| `target_type` | `targetType` | `TEXT NOT NULL` | 対象種別（`member_pii`, `workspace`, `gatekeeper_approval` 等） |
| `target_id` | `targetId` | `TEXT` | 対象リソース ID |
| `category_id` | `categoryId` | `TEXT` | 関連 PII カテゴリ ID（該当する場合） |
| `metadata_json` | `metadataJson` | `TEXT` | 構造化メタデータ JSON（**平文 PII や一致した実名は絶対禁止**） |
| `ip_hash` | `ipHash` | `TEXT` | クライアント IP のハッシュ値 |
| `created_at` | `createdAt` | `TEXT NOT NULL DEFAULT nowIso` | 記録日時 |

- **インデックス**: `audit_logs_actor_created_idx` (`(actor_id, created_at)`), `audit_logs_action_created_idx` (`(action, created_at)`)

---

## 4. ドメイン 3: GitHub 読み取り専用同期・イベント進捗

### 4.1 `github_repos`（同期対象リポジトリ）

| カラム名 (SQL) | Drizzle プロパティ | 型 / 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `id` | `id` | `TEXT PK NOT NULL` | 内部リポジトリ ID |
| `github_repo_id` | `githubRepoId` | `INTEGER NOT NULL` | GitHub 側の数値リポジトリ ID |
| `owner` | `owner` | `TEXT NOT NULL` | Org / オーナー名 |
| `name` | `name` | `TEXT NOT NULL` | リポジトリ名 |
| `full_name` | `fullName` | `TEXT NOT NULL` | `owner/name` |
| `description` | `description` | `TEXT` | リポジトリ説明 |
| `is_private` | `isPrivate` | `INTEGER NOT NULL DEFAULT 0` | プライベートリポジトリフラグ（`true` なら AI は `internal_club` 扱い） |
| `default_branch` | `defaultBranch` | `TEXT NOT NULL DEFAULT 'main'` | デフォルトブランチ名 |
| `html_url` | `htmlUrl` | `TEXT NOT NULL` | GitHub URL |
| `open_issues_count` | `openIssuesCount` | `INTEGER NOT NULL DEFAULT 0` | オープン Issue 数キャッシュ |
| `open_prs_count` | `openPrsCount` | `INTEGER NOT NULL DEFAULT 0` | オープン PR 数キャッシュ |
| `last_pushed_at` | `lastPushedAt` | `TEXT` | 最終 Push 日時 |
| `synced_at` | `syncedAt` | `TEXT NOT NULL DEFAULT nowIso` | 最終同期日時 |
| `created_at` | `createdAt` | `TEXT NOT NULL DEFAULT nowIso` | 作成日時 |

- **インデックス**: `github_repos_github_id_uidx` (`UNIQUE (github_repo_id)`), `github_repos_full_name_uidx` (`UNIQUE (full_name)`)

### 4.2 `github_items`（Issue / Pull Request）

| カラム名 (SQL) | Drizzle プロパティ | 型 / 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `id` | `id` | `TEXT PK NOT NULL` | 内部アイテム ID |
| `repo_id` | `repoId` | `TEXT NOT NULL FK -> github_repos.id (CASCADE)` | 所属リポジトリ |
| `github_item_id` | `githubItemId` | `INTEGER NOT NULL` | GitHub 側の数値 ID |
| `item_type` | `itemType` | `TEXT NOT NULL` | `CHECK (item_type IN ('issue', 'pull_request'))` |
| `number` | `number` | `INTEGER NOT NULL` | Issue / PR 番号 |
| `title` | `title` | `TEXT NOT NULL` | タイトル |
| `state` | `state` | `TEXT NOT NULL` | `CHECK (state IN ('open', 'closed', 'merged'))` |
| `author_login` | `authorLogin` | `TEXT` | 作成者の GitHub ログイン名 |
| `assignee_logins_json` | `assigneeLoginsJson` | `TEXT NOT NULL DEFAULT '[]'` | 担当者の GitHub ログイン名配列 JSON |
| `labels_json` | `labelsJson` | `TEXT NOT NULL DEFAULT '[]'` | ラベル名配列 JSON |
| `html_url` | `htmlUrl` | `TEXT NOT NULL` | GitHub URL |
| `github_updated_at` | `githubUpdatedAt` | `TEXT NOT NULL` | GitHub 上の更新日時（順序逆転防止に利用） |
| `closed_at` | `closedAt` | `TEXT` | クローズ／マージ日時 |
| `synced_at` | `syncedAt` | `TEXT NOT NULL DEFAULT nowIso` | 最終同期日時 |

- **インデックス**: `github_items_repo_type_num_uidx` (`UNIQUE (repo_id, item_type, number)`), `github_items_repo_state_idx` (`(repo_id, state)`)

### 4.3 `github_commits`（コミット活動履歴）

| カラム名 (SQL) | Drizzle プロパティ | 型 / 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `id` | `id` | `TEXT PK NOT NULL` | 内部 ID |
| `repo_id` | `repoId` | `TEXT NOT NULL FK -> github_repos.id (CASCADE)` | 所属リポジトリ |
| `sha` | `sha` | `TEXT NOT NULL` | コミット SHA |
| `message_headline` | `messageHeadline` | `TEXT NOT NULL` | コミットメッセージ 1 行目 |
| `author_login` | `authorLogin` | `TEXT` | GitHub ログイン名（コミット内メールアドレスは保存しない） |
| `committed_at` | `committedAt` | `TEXT NOT NULL` | コミット日時 |
| `html_url` | `htmlUrl` | `TEXT NOT NULL` | コミット URL |

- **インデックス**: `github_commits_repo_sha_uidx` (`UNIQUE (repo_id, sha)`), `github_commits_repo_time_idx` (`(repo_id, committed_at)`)

### 4.4 `club_events`（部活全体マイルストーン／イベント）

| カラム名 (SQL) | Drizzle プロパティ | 型 / 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `id` | `id` | `TEXT PK NOT NULL` | イベント ID |
| `slug` | `slug` | `TEXT NOT NULL` | URL スラッグ（例: `school-festival-2026`） |
| `title` | `title` | `TEXT NOT NULL` | イベント名（例: `文化祭展示 2026`） |
| `description` | `description` | `TEXT` | 説明 |
| `due_date` | `dueDate` | `TEXT` | 目標期限日（`YYYY-MM-DD`） |
| `status` | `status` | `TEXT NOT NULL DEFAULT 'active'` | `CHECK (status IN ('planning', 'active', 'completed', 'archived'))` |
| `created_by` | `createdBy` | `TEXT NOT NULL FK -> users.id` | 作成者 |
| `created_at` | `createdAt` | `TEXT NOT NULL DEFAULT nowIso` | 作成日時 |
| `updated_at` | `updatedAt` | `TEXT NOT NULL DEFAULT nowIso` | 更新日時 |

- **インデックス**: `club_events_slug_uidx` (`UNIQUE (slug)`)

### 4.5 `event_repo_links`（イベントとリポジトリの紐づけ）

| カラム名 (SQL) | Drizzle プロパティ | 型 / 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `id` | `id` | `TEXT PK NOT NULL` | リンク ID |
| `event_id` | `eventId` | `TEXT NOT NULL FK -> club_events.id (CASCADE)` | 対象イベント |
| `repo_id` | `repoId` | `TEXT NOT NULL FK -> github_repos.id (CASCADE)` | 対象リポジトリ |
| `label_filter` | `labelFilter` | `TEXT` | 任意ラベルフィルタ（NULL ならリポジトリ全体を集計） |
| `weight` | `weight` | `INTEGER NOT NULL DEFAULT 1` | 重み付け係数 |
| `created_at` | `createdAt` | `TEXT NOT NULL DEFAULT nowIso` | 作成日時 |

- **インデックス**: `event_repo_links_event_repo_uidx` (`UNIQUE (event_id, repo_id)`)

---

## 5. ドメイン 4: AI Workspaces・Outputs・Knowledge（FTS5）・Gatekeeper・BYOK

### 5.1 `workspaces`

| カラム名 (SQL) | Drizzle プロパティ | 型 / 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `id` | `id` | `TEXT PK NOT NULL` | Workspace ID |
| `title` | `title` | `TEXT NOT NULL` | タイトル |
| `scope` | `scope` | `TEXT NOT NULL DEFAULT 'personal'` | `CHECK (scope IN ('personal', 'shared'))` |
| `context_sensitivity` | `contextSensitivity` | `TEXT NOT NULL DEFAULT 'internal_club'` | `CHECK (context_sensitivity IN ('public', 'internal_club'))` |
| `owner_id` | `ownerId` | `TEXT NOT NULL FK -> users.id` | 作成者 |
| `project_repo_id` | `projectRepoId` | `TEXT FK -> github_repos.id (SET NULL)` | 任意で関連付けるプロジェクトリポジトリ |
| `archived_at` | `archivedAt` | `TEXT` | アーカイブ日時 |
| `created_at` | `createdAt` | `TEXT NOT NULL DEFAULT nowIso` | 作成日時 |
| `updated_at` | `updatedAt` | `TEXT NOT NULL DEFAULT nowIso` | 更新日時 |

- **インデックス**: `workspaces_owner_idx` (`(owner_id)`)

### 5.2 `workspace_members`

| カラム名 (SQL) | Drizzle プロパティ | 型 / 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `workspace_id` | `workspaceId` | `TEXT NOT NULL FK -> workspaces.id (CASCADE)` | 複合主キー 1 |
| `user_id` | `userId` | `TEXT NOT NULL FK -> users.id (CASCADE)` | 複合主キー 2 |
| `member_role` | `memberRole` | `TEXT NOT NULL DEFAULT 'editor'` | `CHECK (member_role IN ('owner', 'editor', 'viewer'))` |
| `joined_at` | `joinedAt` | `TEXT NOT NULL DEFAULT nowIso` | 参加日時 |

- **主キー**: 複合主キー `(workspace_id, user_id)`

### 5.3 `workspace_messages`

| カラム名 (SQL) | Drizzle プロパティ | 型 / 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `id` | `id` | `TEXT PK NOT NULL` | メッセージ ID |
| `workspace_id` | `workspaceId` | `TEXT NOT NULL FK -> workspaces.id (CASCADE)` | 所属 Workspace |
| `sender_id` | `senderId` | `TEXT FK -> users.id (SET NULL)` | 送信者ユーザー ID |
| `role` | `role` | `TEXT NOT NULL` | `CHECK (role IN ('user', 'assistant', 'tool', 'system'))` |
| `content` | `content` | `TEXT NOT NULL` | メッセージ本文 |
| `provider_id` | `providerId` | `TEXT` | 使用した AI プロバイダ ID |
| `model_id` | `modelId` | `TEXT` | 使用したモデル ID |
| `used_byok` | `usedByok` | `INTEGER NOT NULL DEFAULT 0` | 送信者の個人 BYOK を使用したか |
| `tokens_used` | `tokensUsed` | `INTEGER` | 消費トークン数（取得可能な場合） |
| `created_at` | `createdAt` | `TEXT NOT NULL DEFAULT nowIso` | 送信日時 |

- **インデックス**: `workspace_messages_ws_created_idx` (`(workspace_id, created_at)`)

### 5.4 `outputs`（独立共有可能な成果物）

| カラム名 (SQL) | Drizzle プロパティ | 型 / 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `id` | `id` | `TEXT PK NOT NULL` | Output ID |
| `workspace_id` | `workspaceId` | `TEXT FK -> workspaces.id (SET NULL)` | 生成元 Workspace（独立作成時は NULL 可） |
| `title` | `title` | `TEXT NOT NULL` | タイトル |
| `content_md` | `contentMd` | `TEXT NOT NULL` | Markdown 本文 |
| `output_type` | `outputType` | `TEXT NOT NULL DEFAULT 'document'` | `CHECK (output_type IN ('document', 'summary', 'report', 'checklist'))` |
| `visibility` | `visibility` | `TEXT NOT NULL DEFAULT 'club'` | `CHECK (visibility IN ('private', 'workspace', 'club', 'public_link'))` |
| `share_slug` | `shareSlug` | `TEXT` | 共有用ランダムスラッグ（ユニーク） |
| `created_by` | `createdBy` | `TEXT NOT NULL FK -> users.id` | 作成者 |
| `created_at` | `createdAt` | `TEXT NOT NULL DEFAULT nowIso` | 作成日時 |
| `updated_at` | `updatedAt` | `TEXT NOT NULL DEFAULT nowIso` | 更新日時 |

- **インデックス**: `outputs_share_slug_uidx` (`UNIQUE (share_slug)`), `outputs_visibility_created_idx` (`(visibility, created_at)`)

### 5.5 `knowledge_docs` & `knowledge_docs_fts`（FTS5 全文検索）

| カラム名 (SQL) | Drizzle プロパティ | 型 / 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `id` | `id` | `TEXT PK NOT NULL` | ドキュメント ID |
| `slug` | `slug` | `TEXT NOT NULL` | スラッグ（ユニーク） |
| `title` | `title` | `TEXT NOT NULL` | タイトル |
| `body_md` | `bodyMd` | `TEXT NOT NULL` | Markdown 本文 |
| `tags_json` | `tagsJson` | `TEXT NOT NULL DEFAULT '[]'` | タグ配列 JSON |
| `sensitivity` | `sensitivity` | `TEXT NOT NULL DEFAULT 'internal_club'` | `CHECK (sensitivity IN ('public', 'internal_club'))` |
| `status` | `status` | `TEXT NOT NULL DEFAULT 'published'` | `CHECK (status IN ('draft', 'published', 'archived'))` |
| `author_id` | `authorId` | `TEXT NOT NULL FK -> users.id` | 初版作成者 |
| `updated_by` | `updatedBy` | `TEXT NOT NULL FK -> users.id` | 最終更新者 |
| `created_at` | `createdAt` | `TEXT NOT NULL DEFAULT nowIso` | 作成日時 |
| `updated_at` | `updatedAt` | `TEXT NOT NULL DEFAULT nowIso` | 更新日時 |

- **インデックス**: `knowledge_docs_slug_uidx` (`UNIQUE (slug)`), `knowledge_docs_status_sensitivity_idx` (`(status, sensitivity)`)
- **FTS5 仮想テーブルと同期トリガー（`drizzle/0000_init.sql`）**:
  - 仮想テーブル `knowledge_docs_fts` は `content='knowledge_docs'`, `content_rowid='rowid'`, `tokenize='unicode61'` で `title`, `body_md`, `tags_json` をインデックス化。
  - `knowledge_docs_ai`（AFTER INSERT）、`knowledge_docs_ad`（AFTER DELETE）、`knowledge_docs_au`（AFTER UPDATE）の 3 トリガーにより自動的に差分同期される。

### 5.6 `gatekeeper_approvals`（AI 書き込みツール承認キュー）

| カラム名 (SQL) | Drizzle プロパティ | 型 / 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `id` | `id` | `TEXT PK NOT NULL` | 承認リクエスト ID |
| `workspace_id` | `workspaceId` | `TEXT NOT NULL FK -> workspaces.id (CASCADE)` | 発生元 Workspace |
| `message_id` | `messageId` | `TEXT FK -> workspace_messages.id (SET NULL)` | 関連メッセージ |
| `requested_by` | `requestedBy` | `TEXT NOT NULL FK -> users.id` | リクエスト起票者 |
| `tool_name` | `toolName` | `TEXT NOT NULL` | `CHECK (tool_name IN ('propose_output', 'propose_knowledge_draft'))` |
| `payload_json` | `payloadJson` | `TEXT NOT NULL` | 提案された引数 JSON |
| `status` | `status` | `TEXT NOT NULL DEFAULT 'pending'` | `CHECK (status IN ('pending', 'approved', 'rejected', 'expired'))` |
| `reviewed_by` | `reviewedBy` | `TEXT FK -> users.id` | 承認／却下者 |
| `review_note` | `reviewNote` | `TEXT` | レビューコメント |
| `result_entity_id` | `resultEntityId` | `TEXT` | 承認後に作成された `outputs.id` または `knowledge_docs.id` |
| `created_at` | `createdAt` | `TEXT NOT NULL DEFAULT nowIso` | 起票日時 |
| `reviewed_at` | `reviewedAt` | `TEXT` | 承認／却下日時 |

- **インデックス**: `gatekeeper_approvals_ws_status_idx` (`(workspace_id, status)`)

### 5.7 `user_ai_keys`（個人 BYOK 暗号化ストア）

| カラム名 (SQL) | Drizzle プロパティ | 型 / 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `id` | `id` | `TEXT PK NOT NULL` | キーレコード ID |
| `user_id` | `userId` | `TEXT NOT NULL FK -> users.id (CASCADE)` | 所有ユーザー（リクエスト送信者本人のみ使用可） |
| `provider_id` | `providerId` | `TEXT NOT NULL` | 対象プロバイダ ID（例: `gemini-free`, `groq-free`, `openai-compat`） |
| `encrypted_api_key` | `encryptedApiKey` | `TEXT NOT NULL` | AES-256-GCM 暗号化済み API キー（`v1:<iv_b64>:<ct_b64>`） |
| `key_version` | `keyVersion` | `INTEGER NOT NULL DEFAULT 1` | マスター鍵バージョン |
| `label` | `label` | `TEXT` | ユーザー任意のメモ |
| `created_at` | `createdAt` | `TEXT NOT NULL DEFAULT nowIso` | 作成日時 |
| `updated_at` | `updatedAt` | `TEXT NOT NULL DEFAULT nowIso` | 更新日時 |

- **インデックス**: `user_ai_keys_user_provider_uidx` (`UNIQUE (user_id, provider_id)`)

---

## 6. ドメイン 5: ハイブリッド拡張ランタイム設定

### 6.1 `extension_settings`

| カラム名 (SQL) | Drizzle プロパティ | 型 / 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `extension_id` | `extensionId` | `TEXT PK NOT NULL` | 拡張 ID（例: `auth-github-oauth`, `notify-discord-webhook`） |
| `kind` | `kind` | `TEXT NOT NULL` | `CHECK (kind IN ('ai', 'auth', 'storage', 'search', 'notification', 'mcp'))` |
| `enabled` | `enabled` | `INTEGER NOT NULL DEFAULT 0` | 管理画面で有効化されているか |
| `config_json` | `configJson` | `TEXT NOT NULL DEFAULT '{}'` | **非シークレット設定のみ**（シークレットは Wrangler Secret 必須） |
| `updated_by` | `updatedBy` | `TEXT FK -> users.id (SET NULL)` | 更新した顧問ユーザー |
| `updated_at` | `updatedAt` | `TEXT NOT NULL DEFAULT nowIso` | 更新日時 |

---

## 7. 暗号化フィールド規約

`member_pii_fields.ciphertext` および `user_ai_keys.encrypted_api_key` は以下の単一フォーマットに統一する。

```text
v1:<iv_b64>:<ct_b64>
```

| 要素 | 仕様 |
| :--- | :--- |
| `v1` | 鍵バージョン（`key_version = 1` に対応）。鍵ローテーション時は `v2:` へインクリメント。 |
| `<iv_b64>` | 暗号化ごとに `crypto.getRandomValues(new Uint8Array(12))` で生成した 96-bit 一意 IV の Base64 文字列。 |
| `<ct_b64>` | `PII_MASTER_KEY`（32 バイト AES-256-GCM 鍵）で暗号化した暗号文＋128-bit GCM 認証タグの Base64 文字列。 |

---

## 8. Cloudflare KV キー名前空間（`src/db/kv.ts`）

KV Free 枠の書き込み制限（1,000 writes/day）を遵守するため、AI クォータ（`ai:quota:*`）、レート制限カウンタ（`rl:*` / `ratelimit:*`）、および短命トークン（`webauthn:challenge:*` / `oauth_state`）は **KV から完全に排除**し、`ClubStateDO` の SQLite へ移行した。KV は読み取り中心（Read-Heavy）のログインセッションキャッシュのみに厳格限定する。

| 用途 | キーパターン（`kvKeys`） | 格納値形式 | 推奨 TTL |
| :--- | :--- | :--- | :--- |
| **ログインセッションキャッシュ** | `session:<tokenHash>` | `SessionRecord` JSON (`{ userId, role, expiresAt }`) | `auth.sessionTtlSeconds`（デフォルト 7 日） |

> [!TIP]
> セッション検証時は `KV.get(kvKeys.session(tokenHash))` のみを行い、通常リクエストで `KV.put` を発生させない。これにより、KV 書き込みはログイン時・登録時（`createSession`）とログアウト時（`deleteSession`）のみに抑えられる。

---

## 9. Durable Objects SQLite スキーマ & 状態管理（`src/do/`）

SQLite ベース Durable Objects（`wrangler.jsonc` の `migrations` `tag: "v1"` / `new_sqlite_classes`）により、Workers Free 枠内で原子的カウンタ・単発消費トークン・通知リトライキュー・WebSocket Hibernation を提供する。

### 9.1 `ClubStateDO`（`src/do/club-state.ts`）

#### (1) `ai_daily_quotas`（AI 日次クォータ）
- **インスタンス**: `env.CLUB_STATE_DO.getByName("ai-quota")`（ユーザー上限と部活全体上限を単一の `transactionSync` 内で同時に検査・加算するため単一コーディネータを使用）
- **テーブル定義**:
  - `utc_date TEXT NOT NULL`（`YYYY-MM-DD`）
  - `scope_key TEXT NOT NULL`（`"club"` または `"user:<userId>"`）
  - `count INTEGER NOT NULL DEFAULT 0`
  - `PRIMARY KEY (utc_date, scope_key)`
- **クリーンアップ**: `alarm()` により UTC で 2 日以上前の日付行を自動削除（KV 読み書き 0 回）。

#### (2) `rate_limits`（固定ウィンドウ・レート制限カウンタ）
- **インスタンス**: `env.CLUB_STATE_DO.getByName("ratelimit:<scope>:<key>")`（`/api/auth/login` の `auth_login`、`/api/auth/register` の `auth_register`、`/api/auth/invites/:token/preview` の `invite_preview` 等でシャーディング）
- **テーブル定義**:
  - `bucket_key TEXT PRIMARY KEY`（`${scope}:${key}:${windowId}`）
  - `count INTEGER NOT NULL`
  - `expires_at_ms INTEGER NOT NULL`
  - インデックス: `idx_rate_limits_expires (expires_at_ms)`
- **クリーンアップ**: `checkRateLimit` 実行時および `alarm()` で期限切れ行を削除（KV 書き込み 0 回）。

#### (3) `ephemeral_tokens`（短命ワンタイムトークン: WebAuthn チャレンジ / OAuth state）
- **インスタンス**: `env.CLUB_STATE_DO.getByName("ephemeral-tokens")`
- **テーブル定義**:
  - `token_key TEXT PRIMARY KEY`（`${kind}:${tokenId}`）
  - `kind TEXT NOT NULL`（`'webauthn_challenge' | 'oauth_state'`）
  - `payload_json TEXT NOT NULL`
  - `expires_at_ms INTEGER NOT NULL`
  - インデックス: `idx_ephemeral_tokens_expires (expires_at_ms)`
- **単発消費保証**: `consumeEphemeralToken` は `transactionSync` 内で `DELETE FROM ephemeral_tokens WHERE token_key = ? RETURNING payload_json, expires_at_ms` を実行し、存在かつ `expires_at_ms > nowMs` の場合のみペイロードを返す（再利用不可）。期限切れの未使用トークンは `alarm()` で自動削除される。

### 9.2 `NotificationQueueDO`（`src/do/notification-queue.ts`）

- **インスタンス**: `env.NOTIFICATION_QUEUE_DO.getByName("default")`
- **テーブル定義 (`notification_deliveries`)**:
  - `id TEXT PRIMARY KEY`
  - `idempotency_key TEXT NOT NULL UNIQUE`（二重配信防止用の一意キー）
  - `adapter_id TEXT NOT NULL`（例: `"notify-discord-webhook"`）
  - `event TEXT NOT NULL`
  - `payload_json TEXT NOT NULL`（DLP 検査済みの非 PII ペイロード）
  - `status TEXT NOT NULL CHECK (status IN ('pending', 'retrying', 'delivered', 'failed'))`
  - `attempt_count INTEGER NOT NULL DEFAULT 0`
  - `max_attempts INTEGER NOT NULL DEFAULT 5`
  - `next_attempt_at_ms INTEGER`
  - `last_http_status INTEGER`
  - `last_error TEXT`（Webhook URL・シークレット等をマスク済み）
  - `created_at TEXT NOT NULL`
  - `updated_at TEXT NOT NULL`
  - インデックス: `idx_notification_deliveries_status_next (status, next_attempt_at_ms)`, `idx_notification_deliveries_created (created_at)`
- **耐障害・保持ポリシー**: `enqueue()` 時に外部 `fetch` 実行前へ初期リカバリリース（`status = 'retrying'`, `next_attempt_at_ms = now + 60s`）を永続化＋`alarm()` 設定。`alarm()` は 1 回あたり最大 10 件（`LIMIT 10`）の有界バッチ処理を行い、`delivered` / `failed` 履歴は直近 200 件・30 日以内で自動プルーニングする。

### 9.3 `WorkspaceRoomDO`（`src/do/workspace-room.ts`）

- **インスタンス**: `env.WORKSPACE_ROOM_DO.getByName(workspaceId)`（`scope === 'shared'` の共有 Workspace のみ）
- **状態管理モデル**: **ステートレスな WebSocket Hibernation 接続レジストリ**（D1 が全メッセージ・メンバー・承認状態の Source of Truth）。
- **アタッチメント / タグ**: `ctx.acceptWebSocket(server, [userId])` でユーザー単位タグを付与し、`server.serializeAttachment({ userId, handle })` に非機密メタデータのみを保持する。メンバー削除時は `disconnectUser(userId)`（`4003`）、Workspace 削除時は `closeAll()`（`4004`）で即時切断する。
