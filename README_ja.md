# local-dev-mcp

[English](README.md) · [ライセンス](LICENSE) · [貢献方法](CONTRIBUTING_ja.md) · [セキュリティ](SECURITY.md)


`local-dev-mcp` は、信頼した開発用PCを ChatGPT などから安全に操作するための、OSSとして公開されたセルフホスト型MCPサーバーです。Claude・Gemini・Museからの接続も個別に設定できます。登録した project に対して、project / workspace / git / repository action / browser / computer / mobile / Todo / artifact / controlled shell の typed tool を提供します。

ChatGPTとの正規接続経路は **OpenAI Secure MCP Tunnel** です。HTTP MCPサーバーはloopbackのみで待ち受けます。Claude・Geminiは、Cloudflare Accessで認証を必須にした別のHTTPSエンドポイントから接続できます。

```mermaid
flowchart TD
    C[ChatGPT] --> O[OpenAI Secure MCP Tunnel]
    G[Claude / Gemini] --> A[Cloudflare Tunnel + Access JWT]
    M[Muse] --> T[Tailscale Serve + Bearer token]
    O --> H[ループバック MCP サーバー]
    A --> H
    T --> H
    H --> P[認証別ツール契約と作業コンテキスト]
    P --> S[共通ツール・プロジェクトポリシー・監査]
    S --> W[登録プロジェクト・ローカル端末]
```

| クライアント | 接続方法 | 作業対象の指定 | Shell承認 |
| --- | --- | --- | --- |
| ChatGPT | Secure MCP Tunnel | 会話単位、Scheduled Taskでは明示指定 | 対応 |
| Claude・Gemini | [Cloudflare Access](docs/claude-cloudflare-access.md) | `context_id` | 承認が必要な操作は拒否 |
| Muse | [Tailscale Serve](docs/muse-tailscale-mcp.md) | `project_id` | 承認が必要な操作は拒否 |
| ローカルMCPクライアント | stdio (`pnpm dev`) | ローカルコンテキスト | ローカル承認ツール |

## 主な用途

- source repository の調査・編集
- test / build / deploy / custom script の実行
- browser session、macOSのデスクトップ画面、mobile device の操作
- MCP inline image content による画像確認
- 開発ホストから ChatGPT への成果物受け渡し
- ChatGPT の通常添付を selected project へ受信
- conversation 単位の project 選択と audit 記録

## セキュリティモデル

主要な境界は project registry です。登録した project root だけを操作対象にします。

各 project では次を定義できます。

- host / sandbox root
- denied paths
- write policy
- approval mode
- network policy
- command timeout
- redaction profile

runtime の重要ルール:

- HTTP MCP は `127.0.0.1` のみに bind する
- HTTPリクエストの`Host`はloopbackのみを許可する。ただし、Muse用に設定した正確なtailnetの`Host:port`は`/mcp`に限り、専用Bearer認証を必須とする
- ChatGPTのHTTPリクエストでは`X-Local-Dev-MCP-Tunnel-Token`を必須とし、Claude・Geminiの接続経路ではユーザーのsubjectを含むCloudflare Access JWTを検証する
- ChatGPTのtool callとresource readでは、local allowlistが有効な場合に`openai/subject`との一致を必須とする
- local tunnel token は `tunnel-client` と `local-dev-mcp` の間だけで共有する
- Tunnel runtime API key と local tunnel token を launchd plist に埋め込まない
- `shell.run` は fallback escape hatch とし、可能な限り typed tool を優先する
- repository は `.local-dev/actions.json` と `repo.action.list/read/write` で closed-world なlocal actionをopt-inでき、このsurfaceでは任意shell文字列を受け取らない
- denied-path check を file read/write、artifact transfer、project-scoped operation に適用する。ただし **computer.* はデスクトップ全体が対象**で、project rootでアクセスを制限するものではない。確認済みの作業コンテキスト、pid/window_idの明示、操作時のwrite_policy=allowを必須とする
- artifact本体や一時 file download URL を通常のaudit logへ保存しない

stdio transportはローカルMCPクライアント向けです。Claude・GeminiはCloudflare AccessのJWT認証経路と作業コンテキスト用のツール仕様を共有します。MuseにはTailscale Serve経由の専用Bearer認証を設定でき、各ツール呼び出しで`project_id`を指定します。いずれもChatGPTの認証とは独立しています。設定は[Claude・GeminiとCloudflare Accessの接続](docs/claude-cloudflare-access.md)、[MuseとTailscaleの接続](docs/muse-tailscale-mcp.md)を参照してください。

## Shellの承認

ChatGPTでは書き込みやコマンド実行の前に確認画面が表示される場合があります。承認前に対象プロジェクト、作業ディレクトリ、引数を確認してください。Shellの承認要求は作成時のプロジェクトと作業ディレクトリに紐づき、実行時に対象と現在のポリシーを再検証します。

Claude・Gemini・Museは、ホストのプロジェクトポリシーで追加承認なしに許可された操作を実行できます。承認が必要なShell操作は`APPROVAL_UNAVAILABLE`として拒否され、承認要求も作成しません。クライアントの確認画面だけでは独立した人間の承認を証明できないためです。ChatGPTでもプロジェクトポリシーとShellのリスクポリシーを適用します。

## 機能

主要tool family:

- `project.*` — project選択・確認・reload
- `workspace.*` — boundedなlist/read/search/patch
- `git.*` — status/diff/history/commit inspection
- `repo.action.*`（任意）— `.local-dev/actions.json` でrepositoryが宣言するlocal read/write action。Credentialed Readのホスト承認状態は`repo.action.list`の`host_pinned`で確認し、非ゼロ終了とtimeoutは別のエラーコードで分類する。詳細は [`docs/repo-actions.md`](docs/repo-actions.md)
- `shell.*` — shell実行、approval、background job、cancel
- `browser.*`（任意）— Chrome DevTools Protocol browser automation
- `computer.*`（任意）— Cua DriverによるmacOSウィンドウ操作（ブラウザのプロファイルとは独立、未使用セッションの更新時には再観測が必要、[セットアップ・操作](docs/computer-automation_ja.md)）
- `mobile.*`（任意）— iPhone実機は単独`roamrunctl`、iOS Simulatorはsimctl/agent-device、AndroidはADBで確認・操作（[セットアップと操作](docs/mobile-automation.md)）
- `todo.*` — shared Todo Service操作
- `skills.*` — project/user/system Skillsの読み取り
- `image.read` — public URLやcustom viewerを使わないinline画像確認
- `artifact.link` — file本体をtool historyへ埋め込まず、local fileへのMCP resource linkを返す
- `artifact.read` — local fileをtool resultへ直接埋め込む互換fallback
- `artifact.receive` — ChatGPT通常添付を1回のMCP callで受信
- `tool.schema` / `tool.usage` — ツール定義と利用状況の確認。`tool.usage({recent_days:7})`では認証プロファイル別の実行数・応答サイズ・ツール一覧取得量・応答圧縮前後のサイズも確認できます。
- `feedback.report` / `feedback.list` / `feedback.update` — 認証済みクライアント間で共有できるローカルの課題・改善管理。未選択プロジェクトでも利用でき、解決・再発を追跡できます。詳細は[フィードバックガイド](docs/feedback_ja.md)（[English](docs/feedback.md)）

## 効率的な Tool 利用と Diagnostics

broadなshell commandよりtyped toolを優先します。

- ChatGPTの対話での`project.select`はproject/worktreeを変更するときだけ使う。同一選択の繰り返しはAGENTS.md本文を再返却するため避け、Scheduled Taskでは各project-scoped toolに`project_id`を明示する
- Claude・Gemini向けのCloudflare認証経路では、最初に`project.select`で作業コンテキストを作成し、以後のproject-scoped toolに返却された`context_id`を渡す。詳細は[作業コンテキストの仕様](docs/claude-work-context-design.md)を参照
- `project.select`は共通とプロジェクトのAGENTS.mdを合成して返します。ChatGPTでは`structuredContent`、Cloudflare認証経路では`context_id`とともに通常のテキストで本文を受け取ります。Cloudflare向けはツール説明も簡潔にし、ファイル読み込み、Git差分、Shell出力・ジョブ状態、パッチ、ブラウザ観測などの対象結果を一重のテキストで返します。ツールの機能、入力制約、認証・権限制御は維持します。
- ChatGPT・Cloudflare経由の`workspace.patch`は、成功した全置換と実際の差分が入力と完全一致するunified diffに限り、パス・SHA-256・増減行数を返す。`include_diff: true`で通常の差分を返し、部分置換・dry run・競合・部分失敗・調整や切断のある差分は詳細を維持する。ChatGPTは構造化データとShellのJSON形式を維持し、同期完了・非同期開始・タイムアウト時に同一のcommand重複のみ省く。`git.inspect`はChatGPTでは既存の構造化ファイル一覧、Cloudflareでは列名付きのファイル行を返す。`git.diff`は権限制御を維持してディレクトリ指定も扱う。Museの応答契約は変更しない。
- active project確認はfilesystem探索ではなく`project.inspect`
- 大規模なshell scanではなくboundedな`workspace.read` / `workspace.list` / `workspace.search`を使い、独立した複数読込は`workspace.batch`にまとめる。Batchの出力予算は全体で既定256 KiB・最大1 MiB、各読込で既定32 KiB・最大128 KiB（部分失敗の集計と`workspace.patch`の競合処理は[`docs/workspace-operations.md`](docs/workspace-operations.md)）
- 一般的なGit確認はtyped `git.*`
- 既知のlocal operationは`repo.action.list`でcatalogを確認し、`repo.action.read` / `repo.action.write`を使う
- build/test/deploy/install/未対応またはad-hoc操作では`shell.run`
- 約30秒を超えそうな処理は`shell.run(async=true)`で開始し、完了確認は`shell.status(wait_ms=30000, output=none)`、出力取得はcursorを再利用する。`output=tail`で待機時間を指定しcursorを省略した場合、現在のtailから新しい出力または終了状態への変化を待つ。キャンセル・タイムアウト時も、子プロセスの出力が閉じて最終診断を取得できるまでは実行中として扱う。
- ChatGPTの対話ターンは既定40分の連続実行制限を持ち、`LOCAL_DEV_MCP_CHATGPT_TURN_LIMIT_MINUTES`で変更できます（0で無制限）。Claude・Gemini・Muse・Scheduled Tasksは対象外です。制限到達後の次のtool callは`turn_paused`を返し、実行中のバックグラウンドジョブは継続します。詳細は[ChatGPTのターン制限](docs/chatgpt-interactive-turn-lease.md)を参照
- server/tool変更後にChatGPT側schemaが古い場合は`tool.schema`とPlugin Refreshを使う
- 再現性のあるMCPの不具合・継続的な使いにくさは`feedback.report`で報告し、週次レビューで`feedback.list`と`tool.usage`を併用する。生のログや機密情報は報告しない

報告例: `feedback.report`に`{"kind":"bug","title":"短い症状","description":"機密情報を含まない再現条件"}`を渡します。報告は各実行ホストに保存され、GitHub Issueやメンテナーへ自動送信されません。状態更新・重複集約・週次レビューの指示例は[フィードバックガイド](docs/feedback_ja.md)を参照してください。

## ブラウザ操作

ブラウザ操作には固定バージョンのagent-browserとlocal-dev専用のChrome Profileを使用します。Nexusには依存しません。`browser.start`で匿名セッションまたはホストが許可した名前付きProfileを起動し、文字情報と最新の要素参照には`browser.snapshot`や`browser.dom`を使い、`browser.click`、`browser.type`で操作します。中間判断が不要な既知の連続操作は`browser.batch`にまとめ、視覚検査が必要な場合だけ`browser.screenshot`を使います。Museは`browser.start`が返す`browser_context_id`をproject/worktreeとともに保持し、後続の全Browser操作へ渡します。非一意のselectorは最新snapshotの参照を使い、結果不明な操作は状態確認・recoverを優先します。

セッションごとにタブを分離し、名前付きProfileでは許可されたセッション間だけでログイン状態を共有します。初期ログインは専用Chromeで手動実行します。ホストは1分ごとにタブを確認し、1時間操作のない所有タブを閉じます。生成元を確認できる別タブは所有セッションに登録し、起動時の不要なタブは所有タブの作成後に、その他の管理対象外のタブは検出から1時間後に閉じます。終了途中の処理もページ操作を再実行せず復旧します。最後の所有タブが期限切れになるとセッションを終了し、最後のセッション終了時には専用Chromeも停止します。明示的な`browser.stop`で保存されたURLは`browser.start`で復元できますが、期限切れのタブは復元しません。稼働中のProfileは登録済みChromeプロセスとデバッグポートの所有権を毎回検証します。[ブラウザ運用手順](docs/browser-runtime.md)を参照してください。

## Requirements

- Node.js 22以降
- Corepack経由または互換pnpm
- Gitとripgrep（`rg`。macOSでは`brew install ripgrep`）
- 付属launchd workflowを使う場合はmacOS
- ChatGPT接続にはOpenAI公式`Tunnel-client`
- browser/mobile用途では各platformの必要tool

## セットアップ

Node.js 22以降、pnpm、Git、ripgrep（macOSでは`brew install ripgrep`）を用意し、次のコマンドを実行します。

```bash
git clone https://github.com/harukary/local-dev-mcp.git
cd local-dev-mcp
pnpm install
pnpm run setup
pnpm run doctor
```

`pnpm run setup`では許可するプロジェクトと、**Mobile / Computer / Browser / Repository Actions** のON/OFFを指定できます。**初期値は全てON**です。OFFにしたツールは接続先のクライアントに公開されず、関連する外部CLIの導入も不要です。

```bash
pnpm run setup --yes --disable mobile,computer
pnpm run setup --yes --enable computer
```

設定はGit管理外の`.env`、プロジェクト登録は`config/projects.local.yaml`に保存します。既存の秘密情報やプロジェクト設定は上書きしません。切り替えはサーバー再起動後に反映されます。導入手順と接続方法は[セットアップガイド](docs/setup_ja.md)を参照してください。

利用するクライアントに応じて接続方法を選択します。

- ChatGPT：下記のOpenAI Secure MCP Tunnel
- Claude・Gemini：[Cloudflare AccessとManaged OAuth](docs/claude-cloudflare-access.md)。GeminiではGoogle指定の6種類のリダイレクトURIを許可したうえで、Developer Modeに認証付きMCP URLを登録します。OAuthクライアントは自動登録されます。
- Muse：[Tailscale Serveによるプライベート接続](docs/muse-tailscale-mcp.md)
- ローカルMCPクライアント：`pnpm dev`によるstdio接続

Shellの通常のファイル編集・移動・単一ファイル削除は`write_policy=allow`で自動実行でき、`confirm`では承認が必要、`deny`では拒否します。`approval_mode=policy`では再帰削除などの危険操作は引き続き承認対象です。`rm`の再帰削除判定では、ファイルパスに含まれる`-r`をオプションと見なしません。Host ShellはOSレベルでプロジェクト外へのアクセスを遮断しないため、`write_policy=allow`は信頼できるクライアントへのShell実行権限の委譲です。

`skills.list` / `skills.read` のCodex Skills参照先は `CODEX_HOME` で指定できます。未設定時は `~/.codex` を使います。Skillsの由来ファイルは `LOCAL_DEV_MCP_SKILL_ORIGINS_FILE` で指定でき、相対パスは `CODEX_HOME` を基準に解決します。未設定時は `.haru-context-origins.json` です。LaunchAgentを再生成する場合も、この2つの環境変数を指定するとserverのplistへ引き継がれます。

## OpenAI Secure MCP Tunnel

### 構成

```text
ChatGPT Web / Mobile
        │
        │ custom plugin
        ▼
OpenAI Secure MCP Tunnel
        │
        ▼
tunnel-client
        │  X-Local-Dev-MCP-Tunnel-Token
        ▼
127.0.0.1:3456/mcp
        │
        ▼
local-dev-mcp
```

public MCP hostname、reverse proxy、inbound firewall ruleは不要です。

### tunnel-client install

公式latest releaseをchecksum検証してinstallします。

```bash
pnpm tunnel:install
```

既定のbinary link:

```text
~/.local-dev-mcp/bin/tunnel-client
```

releaseを明示固定する場合だけ`LOCAL_DEV_MCP_TUNNEL_CLIENT_VERSION`を指定します。

### Private state

TunnelのstateはChatGPT側の利用コンテキストごとに分離します。Personal用とBusiness用のTunnel clientは同じloopback MCP serverへ向けつつ、OpenAI control planeのstateだけを分けます。

```text
~/.local-dev-mcp/openai-tunnel-personal/
├─ organization-id
└─ tunnel-id

~/.local-dev-mcp/openai-tunnel-business/
├─ organization-id
└─ tunnel-id

~/.openai-tunnels/personal/runtime-api-key
~/.openai-tunnels/business/runtime-api-key

~/.local-dev-mcp/openai-tunnel/mcp-token
~/.local-dev-mcp/allowed-openai-subject  # optional
```

- `organization-id`: そのTunnelを所有するOpenAI organization ID
- `tunnel-id`: OpenAI Platformで作成したTunnel ID
- `runtime-api-key`: Personal / Businessそれぞれのcontrol plane用runtime key
- `mcp-token`: Tunnel clientと`local-dev-mcp`のlocal hopだけで共有するsecret。Tunnelごとには複製しません
- `allowed-openai-subject`: 任意の追加防御です。存在する場合だけ単一の匿名化ChatGPT user subject allowlistを有効化します。別subjectはfail-closedで拒否し、anonymous requestも原則拒否します。例外は[`docs/chatgpt-scheduled-task-mcp-metadata.md`](docs/chatgpt-scheduled-task-mcp-metadata.md)に記録したChatGPT Scheduled Taskのexact metadata shapeだけです。subjectを設定しない場合は必須のTunnel tokenだけで動作します

state directoryは`0700`、中のfileは`0600`を推奨します。secretやuser identifierをGitやlogへ保存しません。

automationでは次のenvironment variableも利用できます。

- `LOCAL_DEV_MCP_OPENAI_TUNNEL_ID` / `_FILE`
- `LOCAL_DEV_MCP_OPENAI_TUNNEL_ORGANIZATION_ID` / `_FILE`
- `LOCAL_DEV_MCP_OPENAI_TUNNEL_API_KEY` / `_FILE`
- `LOCAL_DEV_MCP_OPENAI_TUNNEL_TOKEN` / `_FILE`
- `LOCAL_DEV_MCP_ALLOWED_OPENAI_SUBJECT` / `_FILE`（任意。どちらかを設定するとsubject制限を有効化し、既定file `~/.local-dev-mcp/allowed-openai-subject` も存在すれば自動検出します）
- `LOCAL_DEV_MCP_OPENAI_SUBJECT_POLICY`（任意override。`enforce`はsubject設定を必須化し、`tunnel_only`はsubject制限を無効化しつつhash監査を維持します）
- `LOCAL_DEV_MCP_OPENAI_TUNNEL_STATE_DIR`
- `LOCAL_DEV_MCP_TUNNEL_CLIENT_BIN`
- `LOCAL_DEV_MCP_OPENAI_TUNNEL_HEALTH_ADDR`
- `LOCAL_DEV_MCP_OPENAI_TUNNEL_STARTUP_WAIT`
- `LOCAL_DEV_MCP_OPENAI_TUNNEL_LOG_LEVEL`

`scripts/tunnel.sh`を直接実行する場合の既定はPersonal profileです。`scripts/install-launchd.sh`はPersonal用LaunchAgentを常に生成し、Business用は次の指定で追加します。

```bash
LOCAL_DEV_MCP_OPENAI_TUNNEL_BUSINESS_ENABLE=1 scripts/install-launchd.sh --install-only
```

既定health portはPersonalが`127.0.0.1:3460`、Businessが`127.0.0.1:3462`です。

### 起動・診断

loopback HTTP MCP server:

```bash
pnpm server:http
```

server起動後にTunnel設定とMCP probeを確認:

```bash
pnpm tunnel:doctor
```

Tunnel client起動:

```bash
pnpm tunnel
```

既定:

- MCP server: `127.0.0.1:3456`
- tunnel-client health/readiness: `127.0.0.1:3460`

正常時はlocal MCP probeがreachableになり、Tunnel readinessが`ready`になります。

### launchd

plistだけ生成:

```bash
pnpm launchd:install
```

activate:

```bash
pnpm launchd:activate
```

activate処理は、管理対象のserver/Tunnelを再起動する前に`RunAtLoad`かつ`KeepAlive`なしのone-shot launchd jobへhandoffします。そのため`local-dev-mcp`自身から実行しても、自分を`bootout`した子processが復旧処理を続ける問題や、activation workerが反復実行される問題を避けられます。workerによる再起動中はMCP接続が一時的に切れる場合があります。診断logは`logs/launchd-activate.log`と`logs/launchd-activate-error.log`です。

既定job:

```text
io.local-dev-mcp.server
io.local-dev-mcp.openai-tunnel-personal
```

`LOCAL_DEV_MCP_OPENAI_TUNNEL_BUSINESS_ENABLE=1`を付けると`io.local-dev-mcp.openai-tunnel-business`も生成します。旧`io.local-dev-mcp.openai-tunnel`と`io.local-dev-mcp.openai-tunnel-personal-mini`は廃止し、`--activate`時に停止・削除します。

Business Tunnelだけを使うホストでは、起動時に`LOCAL_DEV_MCP_OPENAI_TUNNEL_PERSONAL_ENABLE=0`を指定します。既定ではPersonal Tunnelも起動します。

serverとTunnel clientは別processなので、Tunnel reconnectでMCP serverまで再起動しません。

## ChatGPT Developer Mode で Plugin を追加する

1. OpenAI PlatformでTunnelを作る
2. Platform UIで必要な場合は利用対象のChatGPT account/workspaceへ関連付ける
3. `local-dev-mcp` と `tunnel-client` を起動してreadinessを確認する
4. ChatGPT Developer Mode / Pluginsを開く
5. connection typeに **Tunnel** を選んでcustom pluginを作る
6. Tunnel IDを選択または入力する
7. Plugin側の追加authenticationは`None`にする。private local hopはTunnel tokenで保護する
8. tool schema変更後は対象scopeに応じてschemaを更新する。USER-scoped Pluginは通常のRefresh、Business Workspaceの公開済みAppはこのWorkspaceで実測した既存Appのactions Refreshを先に試し、Branch/new chatでread-backする。詳細は `docs/chatgpt-user-plugin-schema-refresh.md` と `docs/chatgpt-business-app-schema-refresh.md` を参照する

Business Workspaceについては、2026-09-20時点のOpenAI公式文書が「公開後の更新には再作成・再公開が必要」とする一方、このWorkspaceでは既存Appのactions Refreshが成功している。したがって作り直しを既定手順にせず、Refreshが利用不能・失敗した場合だけfallbackとする。

このrepositoryでは、Proのdeveloper-mode pluginを使いChatGPT WebとAndroid Mobileの両方でend-to-end確認済みです。

## 双方向ファイル転送

### 開発ホスト → ChatGPT

ユーザーへfileそのものを渡すときは、既定で`artifact.link`を使います。

```text
local file
  → artifact.link
  → MCP ResourceLink (`local-dev-artifact://...`)
  → Secure MCP Tunnel
  → 必要時だけclientが`resources/read`でoriginal fileを取得
```

`artifact.link`のtool resultにはmetadataとresource URIだけを返すため、大きなbase64 payloadを通常のtool-call履歴へ蓄積しません。original fileはclientが必要と判断した場合だけMCP `resources/read`で解決します。管理対象の一時ファイルの場合、既定の `purpose=delivery` では `.local-dev-mcp/artifacts/shared/` にコピーしてからリンクを発行します。モデル確認用の互換経路では `purpose=preview` を指定し、保存期限を維持します。

形式・尺の検査、音声・動画の変換、ASRは原本があるホスト内で行います。実際の試聴・視聴・受け渡しに必要なbytesのみ取得し、同一内容と確認できた取得済みファイルを再利用します。原本・メディア品質は維持します。

`artifact.read`はembedded resourceが明示的に必要な場合の互換fallbackとして残します。こちらはfileをbase64でtool resultへ直接埋め込むため、encoded MCP responseがSecure Tunnelのpayload上限を超えないようraw fileを1 callあたり6 MiBまでに制限します。`artifact.link`も後続の`resources/read`が同じTunnelを通るため、raw fileは同じ6 MiB上限です。

内容確認だけなら、textは`workspace.read`、画像はまず`image.read`を使います。通常ケースでは`artifact.link`やmaterializeを先回りして使わず、不要な転送と承認を避けます。inline imageなしの`preview_unavailable`やclient側のinline image transport不調では、sourceが6 MiBのmaterialization上限内の場合だけresource materializationへfallbackします。`image.read`が`IMAGE_TOO_LARGE`を返す場合は、大きなoriginalをSecure Tunnelへ送らず、localで小さいpreviewを生成して使います。

### ChatGPT → 開発ホスト

`artifact.receive` は次を宣言します。

```text
_meta["openai/fileParams"] = ["file"]
```

ChatGPTの通常添付はhost側で一時的に認可されたfile referenceへ変換されます。

```text
download_url
file_id
mime_type?
file_name?
```

`artifact.receive` は**同じ1回のMCP tool call内**でdownloadしてlocalへ保存します。base64 chunkを複数回送る必要はありません。

既定の保存仕様:

- `.local-dev-mcp/artifacts/tmp/uploads/` 配下に一時ファイルを作る（保存期間7日間）
- 継続して使うファイルはproject-relativeな`destination`を明示する
- 既存fileは上書きしない

受信側の保護:

- HTTPS sourceのみ
- source URLがloopback/local networkへ解決される場合は拒否
- redirect先も再検証
- project root / denied pathを適用
- destination parentのsymlink traversalを拒否
- stream中にSHA-256計算
- hard limit 512 MiB。`LOCAL_DEV_MCP_ARTIFACT_RECEIVE_MAX_BYTES`で縮小可能
- 一時download URLをaudit logへ保存しない

通常添付の受信はChatGPT WebとAndroid Mobileでend-to-end確認済みで、byte countとSHA-256が元fileと完全一致することを確認しています。

## Artifact Lifecycle

local-dev-mcpが生成するComputer・Mobileのスクリーンショット（24時間）と既定の添付受信ファイル（7日間）は、選択したprojectまたはworktreeのGit除外済み `.local-dev-mcp/artifacts/tmp/` 配下に保存します。Browserのモデル確認用画像は従来どおり読み取り後に削除します。サーバー起動時と1時間ごとに期限切れファイルを削除し、読み取りだけでは期限を延長しません。ファイルのメタデータには `temporary` と `expires_at` を返します。

継続利用するファイルは期限内に適切な永続パスへ移動またはコピーしてください。一時パスをソース・ドキュメント・設定の参照先にしないでください。管理領域外への明示的な保存と、ユーザーへの受け渡し用の `shared/` のコピーは自動削除されません。既存の `generated/` は自動移行・削除しません。詳細は [Artifact lifecycle](docs/artifact-lifecycle.md) を参照してください。

## Image Handling

`image.read` はproject内画像をmodelだけが確認する場合の第一経路です。user-facing attachmentやmaterialized fileへ変換せず、modelが確認できるMCP `ImageContent`とmetadataを直接返します。現状は元画像が8 MiBを超えるとpreview生成前に拒否します。8 MiB以下では、既定の`preview`時に元画像が512 KiB以下かつ既定900px以内ならそのままinlineで返し、それを超える対応PNG/JPEG/WebPはJPEG previewへ縮小します。明示的な`full` modeはencoded responseがSecure Tunnel上限を超えないようraw image 6 MiBまでです。preview生成不能時はmetadataだけでinline ImageContentがない場合があります。HTTP image cache、public URL、custom ChatGPT viewerは作りません。

mode:

- `preview`: 既定。対応画像が大きい場合は可能ならdownscale
- `full`: original imageをinlineで返す
- `metadata`: inline bytesなしでmetadataだけ返す

画像fileそのものをユーザーへ渡す場合は既定で`artifact.link`を使い、embedded resourceが必要な場合だけ`artifact.read`をfallbackとして使います。

## Project Registry

ChatGPTに操作を許可するrootだけを登録してください。

project entryでは少なくとも次を管理します。

- `project_id`
- display name
- host/sandbox root
- shell / timeout
- network/write/approval policy
- denied paths
- redaction profile

conversation単位の選択は`project.select`で保持します。global + project/worktreeのagent instructions全文は`structuredContent`だけに返し、text fallbackにはmetadataだけを返して会話履歴への二重投入を避けます。project-sensitiveな操作でcontextが不明なら`project.current`を確認します。

## 物理モバイル端末の自動操作

iOS 27以降のiPhone実機は、GUI不要の公式`roamrunctl`を使ってTailscale経由で遠隔操作します。導入は`brew tap mh-mobile/tap && brew install mh-mobile/tap/roamrunctl`。初回のみ同じWi-Fiで`roamrunctl pair control --to <iphone-tailnet-name> --as phone`を実行し、iPhoneのデベロッパモードで承認してください。`mobile.list_devices`に`roamrunctl:phone`が現れます。旧RoamRun GUIのペアリングとは別です。

`mobile.screenshot`で現在の画面を取得した後、`mobile.tap`・`swipe`・`type`を実行します。短命の画面取得IDはMCPサーバー側で管理し、古い画面への操作や失敗した操作の自動再送は行いません。iPhone実機の`mobile.snapshot`は文字情報のみで位置・要素参照がなく、`mobile.tap_element`は使用できません。Simulatorは従来のagent-device、AndroidはADBを維持します。Android実機は固定ID（`android:<serial>`）またはホストローカルのエイリアスで指定します。USB/LAN/Tailscaleの重複を排除し、登録済み端末は一覧取得時と操作前に必要な再接続を試みます。登録済みTailscale接続先の最終確認済みポートはホスト内に保存し、MCP再起動後も利用します。IP:portを固定IDとして使用しません。`pnpm run doctor`でCLIの導入と保存済みペアリングを確認できます。詳細は[モバイルのセットアップ・操作ガイド](docs/mobile-automation.md)を参照してください。

## Safety Notes

- private stateをregistered project root外へ置く
- local secret materialをGitへ入れない
- Tunnel state fileのpermissionを制限する
- registered projectごとのdenied-path ruleを維持する
- ChatGPT write confirmationの引数を確認する
- arbitrary shellよりtyped toolを優先する
- loopback HTTP MCP serverを別のpublic ingressへ公開しない

## Development

commit前の基本check:

```bash
pnpm run typecheck
pnpm run build
pnpm run test
python3 -m unittest discover -s integrations/muse -p 'test_*.py'
bash -n scripts/server.sh scripts/tunnel.sh scripts/install-launchd.sh scripts/install-openai-tunnel-client.sh
```

tool surfaceを変更したら`TOOL_SCHEMA_VERSION`を更新し、対象scopeのschema更新手順を実行します。Business Workspaceでは `docs/chatgpt-business-app-schema-refresh.md` の既存App Refresh手順を優先し、再作成はfallbackにします。

## ライセンスと貢献

ソースコードは、Git管理されているファイルに別途明記がある場合を除き、[Apache License 2.0](LICENSE)で提供します。貢献については[貢献ガイド](CONTRIBUTING_ja.md)、脆弱性の非公開報告については[セキュリティポリシー](SECURITY.md)を参照してください。
