# Workspace batch と patch

## Batch の利用統計

`workspace.batch` は複数の読み取り・検索・一覧取得を実行し、`results[]` に各項目の結果またはエラーを返す。部分失敗しても、成功した項目の結果は維持する。

出力予算はBatch全体でデフォルト256 KiB、`max_bytes`指定時は最大1 MiB。各項目の`workspace.read`はデフォルト32 KiB、指定時でも最大128 KiBとする。成功項目が残り予算を後続項目数で割った目安を超える場合、同じ読み取り・検索・一覧取得を最大2回だけ小さい上限で再実行する。省略が生じた場合も`truncated`や`next_start_line` / `next_start_column` / `next_offset`を維持する。極端に大きな単一項目など、残り予算に収まらない場合のみ`BATCH_OUTPUT_LIMIT`を返し、必要なbytesと残りbytesを示す。Secure TunnelのMCP応答上限9 MiBとは独立した制御である。必要な場合だけ明示的に`max_bytes`を増やす。

`tool.usage` では、外側の呼び出し数 `calls` と内部の結果を区別する。

- `batch_items_total`: Batch 内で処理した項目の総数
- `batch_items_failed`: 内部結果に `error` があった項目数。出力予算超過 (`BATCH_OUTPUT_LIMIT`) も含む
- `partial_failures`: 成功項目と失敗項目が混在した Batch 呼び出し回数
- `batch_item_error_codes`: 内部エラーコードごとの件数。パス・本文・リクエスト引数は記録せず、異常なコード値は `UNKNOWN_BATCH_ITEM_ERROR` にまとめる
- `failures`: 外側の失敗呼び出し数。Batch の全項目が失敗した場合は `BATCH_ALL_ITEMS_FAILED` として計測するが、既存の `workspace.batch` の結果形式は変えない

内部項目の件数とエラーコードの内訳は、それぞれ導入後の呼び出しから記録し、過去の集計値は補完しない。プロジェクト別・直近期間の比較には `tool.usage({ project_id: "...", prefix: "workspace.batch", recent_days: 7 })` を使用する。

`workspace.read` / `workspace.list` のファイルシステムエラーは、存在しないパス (`PATH_NOT_FOUND`)、パス途中の非ディレクトリ (`PATH_COMPONENT_NOT_DIRECTORY`)、OS権限不足 (`PATH_PERMISSION_DENIED`)、その他のI/O障害 (`READ_FAILED` / `LIST_FAILED` / `PATH_RESOLUTION_FAILED`) に区別する。既存のproject境界・denied path・symlinkの保護は変更しない。Batchも各項目の同じ分類を集計する。パスが不確実ならproject/worktreeを確認して親ディレクトリの一覧を取り、存在しないパスや権限不足を無条件に再試行しない。過去の汎用エラーからは原因を復元できないため、分類別の比較は新しい集計に限る。

## Patch の競合防止と再実行

`workspace.patch` の `old_text` は、対象ファイル内で一意に一致する正確なテキストを指定する。複数箇所に同じ文字列がある場合は長い固有の文脈を含め、全箇所の変更が必要な場合のみ `replace_all` を使う。

`expected_sha256` は呼び出し開始時の**元ファイル**のSHA-256と比較する。同じ呼び出しで同じファイルに連続する複数の編集を行う場合も、同じ元SHAを指定できる。

unified diffでは差分の文脈一致を維持しながら改行コード差異を許容する。文脈が変更されていた場合に内容を推測して適用することはない。

ChatGPTおよびCloudflare Access経由（Claude・Gemini）では、成功した全置換、または入力と実際のパス・hunk・行位置が完全一致するunified diffの応答を、変更パス・前後のSHA-256・`added_lines` / `removed_lines`・`diff_included: false`に圧縮する。混合編集、部分置換、dry run、調整されたunified diff、切断された差分、エラーは従来の詳細を維持する。`include_diff: true`を指定すると通常の差分応答を返す（既存の出力上限は維持）。ChatGPTは構造化された結果と標準のJSONテキストfallbackを維持し、Cloudflareはテキストのみを返す。Museのpatch契約は変更しない。省略された差分を確認するために同じ書き込みを再実行せず、必要なら`git.diff`や`workspace.read`を使う。

`PATCH_CONFLICT` では可能な限り `actual_sha256` と `recovery` を返す。`re_read_target` の場合は `workspace.read` で現在の内容を確認してから新しいpatchを作る。`use_unique_context` の場合は `old_text` を長くして一意にする。既存の競合保護や書き込み直前の再確認は無効化しない。
