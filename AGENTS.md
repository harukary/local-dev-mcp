# local-dev-mcp Agent Notes

- 返答は、上位のユーザー指示が別言語を指定しない限り日本語で行う。
- このrepoの主なruntime clientはChatGPTであり、WebだけでなくChatGPT Androidからの実利用も互換性対象として扱う。

## Documentation

- 実装・運用仕様を変更した場合は、その変更と同じ作業内でREADMEおよび該当する`docs/`を更新し、常に現在の仕様と一致させる。古い仕様を現行手順として残さない。過去の実測事実を残す必要がある場合は、観測日を明記した履歴・互換性資料として現在仕様と区別する。
- ChatGPT固有の未文書化挙動を実測した場合は、再現条件・観測日・現在の運用ルール・検証方法を`docs/`へ記録する。tool/runtime/action snapshot/conversation bindingのように複数層がある仕様は、どの層の事実かを明記する。

## ChatGPT transport

- ChatGPTとの正規接続経路はOpenAI Secure MCP Tunnelのみとする。Claude・Gemini向けは専用のCloudflare Access認証済みTunnelを任意の別経路として扱い、ChatGPT接続の置換や無認証のpublic MCP公開には使用しない。
- HTTP MCPはloopback bindとtransport認証を必須の安全境界とする。ChatGPTでは`X-Local-Dev-MCP-Tunnel-Token`が必須であり、任意で設定された`openai/subject` allowlistも守る。Claude・Gemini向け経路が有効な場合はCloudflare Access JWTの署名・発行元・audience・有効期限を検証し、共通の`cloudflare`認証プロファイルを使う。allowlist有効時はfail-closedに制限し、ChatGPT Scheduled Taskで`openai/subject`が欠落する実測経路だけ観測済みのexact metadata fingerprintに限定した互換例外を許可する。stdio transportはlocal MCP client向けに独立して維持する。
- tool schemaやTunnel起動方式を変更した場合はunit testだけで完了扱いにせず、ChatGPT WebまたはAndroidで実tool callを確認する。
- Business Workspaceの公開済みMCP Appでtool surfaceを変更した場合は、repo-local `chatgpt-mcp-update` Skillの手順に従い、runtime反映 → 既存Appのactionsをin-place Refresh → snapshot read-back → Branch/new chatでmodel-facing schemaを再bindする。tool変更だけを理由にAppを作り直さず、Plugin packageのVersion bumpをactions Refreshの代替にしない。Workspace固有の実測根拠は `docs/chatgpt-business-app-schema-refresh.md` を参照する。
- ChatGPT Webで実tool callを促す検証では、通常は自然文で対象app名やtool目的を指定する。`@...` mentionを必須手順として扱わず、mention UI自体を検証する場合だけ使う。

- Cloudflare認証クライアントのproject/worktreeは`context_id`に固定し、登録解除等で選択が失効したIDは再利用しない。Cloudflare認証クライアントとMuseでは追加承認が必要なShell操作を`APPROVAL_UNAVAILABLE`で拒否する。

## Browser操作

- 文字情報・要素参照には`browser.snapshot`や`browser.dom`を優先し、視覚確認が必要な場合だけscreenshotを使う。非一意なCSS selectorは最新snapshotの参照で解決し、中間判断が不要な既知の操作を`browser.batch`にまとめる。結果不明な操作は状態確認・`browser.recover`を行い、安易に再実行しない。
- Museは各作業の`browser.start`が返す`browser_context_id`をproject_id/working_dirとともに保持し、以降すべてのBrowser操作に渡す。別作業のhandleを流用しない。

## File and image transfer

- ユーザーへfileそのものを渡す場合は既定で`artifact.link`を使い、MCP `resource_link`だけをtool resultへ返す。file bytesを通常のtool historyへ埋め込まない。
- `artifact.read`はresource linkをclientが扱えない場合の互換fallbackに限定し、通常のsend/show/display/attachでは使わない。音声・動画の変換、ASR、尺・形式の検査は原本を置いたホスト内で行い、実際の試聴・視聴や受け渡しにだけ必要なbytesを取得する。既に取得した内容はSHA-256などで同一性を確認して再利用する（同じパスだけでは同一内容とは限らない）。Museでは`artifact.link`非公開のため、bytesが必要な場合のみ`artifact.read`と新規保存先を使う。
- ChatGPTの通常添付をlocalへ受信する場合は`artifact.receive` + `openai/fileParams`を使い、base64 chunk loopを追加しない。
- `.local-dev-mcp/artifacts/tmp/` は自動削除対象（Computer・Mobile画像24時間、既定の添付受信7日間）。継続利用するファイルだけ適切な永続パスへ移動・コピーし、一時パスをソース・ドキュメント・設定の参照先にしない。ユーザーへの`artifact.link`の既定deliveryは一時ファイルを永続コピーする。モデル確認用のresource materialization fallbackは`purpose=preview`を指定する。
- 画像のmodel inspectionはまず`image.read`のinline MCP ImageContentを使い、成功する通常ケースでは`artifact.link`、chat attachment、download、materializeを中間経路にしない。ただし`image.read`が`IMAGE_TOO_LARGE`、inline imageなしの`preview_unavailable`、またはclient側inline image transport不調になった場合は、`artifact.link`からのresource materializationをinspection fallbackとして許可する。別processでraw bytesを処理する場合もmaterialize等のfile化を使う。public image URLやcustom image viewerを再導入しない。
- `artifact.link` / `artifact.read` / `artifact.receive` の変更は、ChatGPT Androidを含む実file transferでresource resolutionまたはbyte size/SHA-256をread-backして確認する。

## 大容量成果物の保管

素材の受け渡し、完成buildの保管、backup・復元、容量解放では共通 `gdrive` Skillを読む。 `gdrive/` が未導入なら共通Skillのsetup手順でaccount・project対応を確認して導入する。既存成果物の保存先は `docs/gdrive-migration-20260920.md` を参照。完成buildは検査後にDriveへ保管し、同期確認と原本削除は共通toolを使う。build commandへの自動組み込み有無は既存scriptで確認する。
他project由来のartifactは、その所有projectのDrive保存先を使う。
