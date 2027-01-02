# RFC 0002: データ取り扱いモデル（タグベースのアクセス制御）

- ステータス: Draft
- 作成日: 2027-01-02
- 関連: [RFC 0001 アーキテクチャ v2](0001-architecture-v2.md)

## 概要

各データ（フィールド・レコード）に複数のタグを付けます。ポリシーはデータではなく**タグの側**に書き、タグごとに次の4つを定義します。

- 誰が扱えるか（users）
- どのモジュールが扱えるか（modules）
- どの Worker に置けるか、どの Worker を通せるか（workers）
- どこへ出せるか（sinks）

判定は**付いている全タグの積集合**で行い、1つでも拒否すれば拒否です。

## 動機

v0.x では、個人情報の扱いが「カテゴリ」「RBAC」「DLP」「暗号化」に分かれていました。そのため、1つのデータについて「誰が、どこで、何に使えるか」を一か所で判断できませんでした。また、AI に渡してよいかどうかを最新の入力文字列から推測していたため、誤検知と見逃しの両方が起きていました。

タグでデータに意味を持たせておけば、この判断を**データ自身が運ぶ**ことができます。

## 設計

### 1. モデル

```mermaid
flowchart LR
  subgraph data["データ"]
    F["フィールド / レコード<br/>例: 緊急連絡先"]
    T1["sens:restricted"]
    T2["cat:contact"]
    T3["retain:grad+30d"]
    F --- T1
    F --- T2
    F --- T3
  end
  subgraph policy["タグごとのポリシー（tags.config.ts）"]
    PU["users"]
    PM["modules"]
    PW["workers"]
    PS["sinks"]
    PO["obligations"]
  end
  DEC{"decide()<br/>全タグの積集合<br/>deny 優先"}
  OUT["allow / allow_masked / deny<br/>＋ 義務"]
  T1 --> DEC
  T2 --> DEC
  T3 --> DEC
  policy --> DEC
  DEC --> OUT
```

### 2. タグの名前空間

| 名前空間 | 必須 | 意味 | 例 |
|---|---|---|---|
| `sens:` | 1つ必須 | 機密度（順序付き） | `public` < `internal` < `confidential` < `restricted` |
| `cat:` | 任意・複数 | データの種類 | `identity` `contact` `health` `evaluation` `credential` `activity` |
| `owner:` | 任意 | 所有関係 | `self`（本人と顧問だけ）、`system`（人は見られない） |
| `purpose:` | 任意 | 使ってよい目的 | `emergency` `activity` |
| `retain:` | 任意 | 保持期間 | `grad+30d` `1y` |
| `origin:` | 自動 | 出どころ | `member` `advisor` `ai` `external` |
| `mod:<id>:` | 任意 | モジュール独自のタグ | `mod:progress:private-repo` |

- **未知のタグは拒否**として扱います。タイプミスで制限が外れることを防ぐためです。
- モジュールは自分の名前空間のタグを追加できます。ただし、コアのタグを弱めることはできません。

### 3. タグの定義

```ts
export const tags = defineTags({
  "sens:public":       { users: anyone, workers: ["core", "ai", "vault"], sinks: ["http", "llm", "export"] },
  "sens:internal":     { users: activeMember, workers: ["core", "ai"], sinks: ["http", "llm"] },
  "sens:confidential": { users: roleAtLeast("officer"), modules: cap("data:confidential"),
                         workers: ["core"], sinks: ["http"], obligations: ["audit"] },
  "sens:restricted":   { users: or(self, role("advisor")), modules: cap("vault:reveal"),
                         workers: ["vault"], sinks: ["http"], obligations: ["audit", "purpose", "mask"] },

  "cat:health":        { users: or(self, role("advisor")), obligations: ["step_up"] },
  "cat:contact":       { sinks: ["http"] },           // LLM とエクスポートには出さない
  "cat:evaluation":    { users: role("advisor") },
  "cat:credential":    { users: none, sinks: [] },    // 人にもレスポンスにも出さない
  "owner:self":        { users: or(self, role("advisor")) },
  "retain:grad+30d":   { retention: afterGraduation({ days: 30 }) },
});
```

指定していない次元は、そのタグでは制限しません。

### 4. 判定ルール

```ts
type Principal =
  | { kind: "user"; user: User }
  | { kind: "module"; id: string; caps: Cap[] }
  | { kind: "worker"; name: "core" | "ai" | "vault" }
  | { kind: "sink"; name: "http" | "llm" | "export" | "log" };

type Action = "read" | "write" | "reveal" | "export" | "derive" | "delete";

function decide(p: Principal, action: Action, tags: TagSet, ctx: Ctx): Decision;
// Decision = { effect: "allow" | "allow_masked" | "deny"; obligations: Obligation[] }
```

1. `sens:` タグがなければ deny
2. 各タグのルールを評価し、1つでも deny なら deny
3. 義務（`audit` / `purpose` / `mask` / `step_up`）は全タグの和集合
4. `mask` が付いていて、アクションが `reveal` 以外なら `allow_masked`
5. 1回の処理は、ユーザー・実行中のモジュール・実行中の Worker・出口のシンクの**4つすべて**で allow が必要

### 5. 適用ポイント

```mermaid
flowchart TB
  B["① ビルド時<br/>スキーマのタグ × モジュールの capability × Worker のバインディングを検査"]
  W["② 書き込み<br/>Tagged&lt;T&gt; を受け取り、タグに従って D1 / DO / vault に振り分け"]
  Q["③ 読み出し<br/>リポジトリ層が decide() で行・列をフィルタ・マスク"]
  R["④ Worker 境界<br/>RPC 送出前に宛先 Worker の許可タグを照合"]
  S["⑤ シンク<br/>HTTP・LLM・エクスポート・ログの直前で最終チェック"]
  P["⑥ 伝播<br/>派生データは入力タグの和集合を継承"]
  B --> W --> Q --> R --> S
  Q -.-> P -.-> S
```

- 例えば `sens:restricted` の列が core の D1 スキーマにあれば、①のビルド時点で失敗させます。
- AI の出力や要約、検索のスニペットは、入力に付いていたタグをすべて引き継ぎます。

### 6. タグの保存

```ts
export const emergencyContact = vaultField("emergency_contact", {
  tags: ["sens:restricted", "cat:contact", "retain:grad+30d"],
});
export const handle = text("handle").$tags("sens:internal");
```

- 静的なタグはスキーマに書きます。
- レコードごとの動的なタグは、D1 では `resource_tags(resource_id, tag)` に、DO ではその行に持ちます。
- 判定を速くするため、タグ定義はビルド時にビットセットへコンパイルします。

### 7. タグの変更

- **上げる（制限を強める）**：作成者、または officer 以上ならできます。監査ログに残します。
- **下げる（declassify）**：そのタグの `users` を満たす人が、目的を入力して明示的に操作したときだけできます。モジュールや AI が自動で下げることはできません。
- **集計の例外**：登録済みの集計関数に限り、5件以上を集計した結果からはタグを外して `sens:internal` にできます。
- **保持期間**：ClubDO の Alarm が `retain:` を見て、削除または匿名化します。

### 8. 例

| データ | タグ | 見られる人 | 置ける Worker | LLM に出せるか |
|---|---|---|---|---|
| ハンドル名・学年・班 | sens:internal | 部員全員 | core, ai | ○ |
| 活動記録 | sens:internal, cat:activity | 部員全員 | core, ai | ○ |
| AI チャット履歴 | sens:internal, owner:self | 本人・顧問 | core, ai | ○ |
| 役職者向けナレッジ | sens:confidential | officer 以上 | core | × |
| 面談・評価メモ | sens:confidential, cat:evaluation | 顧問 | core | × |
| 本名 | sens:restricted, cat:identity | 本人・顧問 | vault | × |
| 緊急連絡先 | sens:restricted, cat:contact, retain:grad+30d | 本人・顧問（目的入力） | vault | × |
| アレルギー・持病 | sens:restricted, cat:health | 本人・顧問（再認証） | vault | × |
| GitHub トークン | sens:restricted, cat:credential, owner:system | なし | vault | × |

### 9. テスト

- `decide()` は純粋関数にして、表駆動のテストで網羅します。
- プロパティテストで次の2点を保証します。タグを足しても許可が増えないこと（単調性）。未知のタグは必ず deny になること。
- ビルド時チェックについては、失敗すべきケースもテストします。

## v0.x からの置き換え

| v0.x | v2 |
|---|---|
| `bukatsu.config.ts` のカテゴリとシード SQL の二重定義 | `tags.config.ts` だけに定義し、マイグレーションはそこから生成する |
| 入力文字列に対する DLP（本名の照合を含む） | ⑤シンクでのタグチェック、ブラインド索引、正規表現による警告 |
| プロバイダのデータポリシー判定 | `sinks: llm` の細分化（例：`llm:may_train`）として残す |

## 代替案

| 案 | 採用しない理由 |
|---|---|
| ロールだけの RBAC | モジュールや Worker、出口を区別できない |
| 汎用のポリシーエンジン（OPA や Cedar など） | Workers Free のサイズと CPU の制約に対して重い。ルールが少ないので自前で十分 |
| タグの和集合（どれか1つが許可すれば許可） | タグを足すと制限が緩むことがあり、危険 |

## 未決定事項

- [ ] 最初に用意する `cat:` タグの種類
- [ ] `sinks: llm` を、学習に使われる可能性の有無で分けるかどうか
- [ ] 集計の例外の閾値（5件で十分か）
- [ ] タグ定義の変更に必要なレビュー体制（CODEOWNERS）
