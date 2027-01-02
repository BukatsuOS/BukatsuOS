# BukatsuOS RFC

大きな設計変更は、実装の前に RFC（Request for Comments）として提案し、合意してから着手します。

## 流れ

1. `docs/rfcs/NNNN-title.md` を追加する PR を **Draft** で出す（ステータス: `Draft`）
2. 告知用の Discussion を立て、意見を集める。設計への具体的な指摘は PR の行コメントで行う
3. 意見を反映し、合意できたらステータスを `Accepted` にしてマージする
4. 実装は Milestone と Issue に分けて進める。RFC と違う判断をしたときは、RFC を更新する

## ステータス

| ステータス | 意味 |
|---|---|
| Draft | 議論中 |
| Accepted | 合意済み。これに沿って実装する |
| Implemented | 実装済み |
| Superseded | 後の RFC に置き換えられた |

## 一覧

| 番号 | タイトル | ステータス |
|---|---|---|
| [0001](0001-architecture-v2.md) | アーキテクチャ v2 | Draft |
| [0002](0002-data-handling.md) | データ取り扱いモデル（タグベースのアクセス制御） | Draft |
