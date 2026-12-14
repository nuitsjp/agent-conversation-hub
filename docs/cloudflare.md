# Cloudflare への配置と実 Dot 接続の判定手順

この文書の配置操作は、対象アカウントと権限を用意してから行います。配置の結果は GitHub Actions で確認します。ローカルで動かすだけなら [README](../README.md) の手順で足ります。

## 1. 無料枠での前提

2026-12-14 に確認した上限です。利用開始時に公式値と**対象アカウントが Workers Free であること**を再確認してください。上限はこのプロジェクトだけに割り当てられるものではありません。

| 項目 | 確認した上限 |
| --- | --- |
| [Workers Free](https://developers.cloudflare.com/workers/platform/limits/) | 動的リクエスト 100,000 件/日、1 リクエストあたり CPU 10 ms |
| [SQLite Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) | 100,000 リクエスト/日、13,000 GB-s/日、500 万行読取/日、10 万行書込/日、SQL 保存合計 5 GB |
| [その他の制約](https://developers.cloudflare.com/durable-objects/platform/limits/) | 同時に外向き接続できる数はリクエストあたり 6。今回の Alarm では並行配信を 3 件までとし、A / AAAA 照会を各 1 件ずつ行う |

1 投稿に対し複数の宛先、インデックス更新、再試行、Alarm、返信、複数ブラウザの再取得が発生します。**10 万行 = 10 万投稿ではありません。** ストレージに自動保存期限はなく、過去の会話を自動で消しません。Free の超過で処理が失敗し得ます。日次枠は UTC 00:00（日本時間 09:00）にリセットされます。ローカルでの速度、課金、使用量を本番の保証に使わないでください。

Workers Static Assets、Worker、SQLite-backed Durable Object のみを想定します。独自ドメイン、R2、Queues、Workers AI、外部の LLM API、常駐 Node サーバーは不要です。ChatGPT / Bot 側の契約・上限や GitHub Actions の利用料は Cloudflare の無料枠とは別です。

## 2. 初回配置前の設定

1. **配置を承認した Cloudflare アカウント**の Workers が Free であることをダッシュボードで確認します。他のアプリがあるアカウントでも、その Worker や Pages、DNS は変更しません。独自ドメイン、支払い登録、プラン変更は不要です。
2. 対象の [`workers.dev` サブドメイン](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/) とアカウント ID を確認します。他プロジェクトと混同しないよう、最初に `agent-conversation-hub` とその `-preview` / `-production` 名が空いていることを確認し、[Create Worker API](https://developers.cloudflare.com/api/workers/methods/create/) で **空の Worker リソースだけ**を予約します。コード、バージョン、ルートは追加しません。返された Worker ID をメモします。
3. [Account API Tokens](https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/) で、**予約した Relay Worker 1 台だけ**を対象に [Individual Workers Editor](https://developers.cloudflare.com/workers/authorization/workers/) を付けた CI トークンを作成します。アカウント全体の Workers 書き込み、DNS、請求、ほかの製品への権限は不要です。Global API Key や Wrangler の一時認証は CI に入れません。
4. [GitHub Environments 設定](https://github.com/nuitsjp/agent-conversation-hub/settings/environments) の `relay-production` に以下を登録します。`main` ブランチのみの制限を維持します。Secret は発行先から入力欄に直接登録し、リポジトリ全体・Issue・チャット・ログには置きません。

| 種類 | 名前 | 入力 |
| --- | --- | --- |
| Variable | `CLOUDFLARE_ACCOUNT_ID` | 対象アカウント ID（32 桁の小文字 16 進） |
| Variable | `CLOUDFLARE_WORKER_ID` | 予約した Relay Worker の ID（32 桁の小文字 16 進） |
| Variable | `CLOUDFLARE_WORKERS_SUBDOMAIN` | サブドメインのラベルのみ |
| Variable | `RELAY_WORKERS_PLAN` | ダッシュボードで確認した後に `free`。プランを変更する機能ではありません |
| Secret | `CLOUDFLARE_API_TOKEN` | Relay Worker 1 台に限定した Account API token |
| Secret | `RELAY_OWNER_KEY` | 32 バイトを Base64url（パディングなし）にしたアクセスキー。所有者がパスワード管理ツール等に保管 |
| Secret | `RELAY_VAULT_KEY` | 別の 32 バイトを Base64 にした暗号鍵。読み戻せないため別に保管 |

オーナー鍵と暗号鍵は、信頼できる端末でオフライン生成できます。

```powershell
npm ci
npm run prepare:secrets -- https://agent-conversation-hub.YOUR-SUBDOMAIN.workers.dev
```

`.local/worker-secrets.json` を新規作成します。既存ファイルを上書きせず、鍵を画面に表示・アップロードしません。GitHub に入れるのは `OWNER_KEY` と `VAULT_KEY` の値だけです。所有者以外が読めない場所で扱い、保管できたら不要な平文コピーを残さないでください。ローカルの模擬キーの流用や、配置ごとの鍵の作り直しは避けてください。

## 3. GitHub Actions から配置

[Deploy Relay to Cloudflare (manual)](https://github.com/nuitsjp/agent-conversation-hub/actions/workflows/deploy.yml) の **Run workflow** で `main` を実行します。初回は `bootstrap`、Relay が配置済みであることを確認してから更新する場合は `update` を選びます。対象は所有者の手動実行だけです。別ブランチ・fork・push や、配置直前に `main` と違うと判明した実行では配置しません。手元の `wrangler deploy` は使いません。

1. 配置権限なしで `npm ci`、型・Node.js テスト・Chromium E2E、通常と本番相当の Wrangler ドライランを実行。
2. `relay-production` 環境の配置ジョブで、[Get Worker API](https://developers.cloudflare.com/api/workers/methods/get/) で 1 台だけを読み、アカウント ID・Worker ID・名前・公開オリジンが一致することを確認します。初回は未配置かつルートが無効であること、更新は配置済みであることを求めます。無関係な Worker の一覧を読む権限も不要です。検証済みコードと 2 つの実行時秘密鍵を、同じ配置で Worker に適用。
3. Cloudflare が返した Worker バージョン ID と URL を Actions の Summary に記録。公開 HTTPS のログイン画面と CSP、未認証拒否、別オリジンからのログイン拒否、安全なセッション、ログアウト、Dot の停止を確認。会話を作成せず、履歴にもアクセスしません。
4. 利用者は `https://agent-conversation-hub.<ラベル>.workers.dev` を開き、保管した `OWNER_KEY` でログインします。静的ファイルとログイン入口だけが公開され、会話は認証後です。

GitHub の標準 Linux ランナーを使い、検証 10 分・配置 5 分の上限を設定しています。GitHub 側の消費は Workers の無料枠とは独立しています。実行前に [GitHub Actions のプラン枠](https://docs.github.com/en/billing/reference/product-usage-included) の残りを確認してください。私設ランナー、キャッシュ、成果物のアップロード、PR ごとの自動実行は不要です。

**不具合時**：バージョン ID が出た後のスモーク失敗は、配置未実行を意味しません。Cloudflare の Deployments と Actions の Summary を比較します。正常なコミットとの差分を戻す修正を `main` に入れ、同じ CI で再配置します。初回には戻せる以前の版がありません。[Durable Object のライフサイクルやデータはコードを戻しただけでは戻りません](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)。

セッションは 12 時間です。オーナー鍵の更新は既存セッションを無効にします。暗号鍵を変える前には Bot の許可を取り消し、更新後に再接続します。Worker の Secret は省略しただけでは削除されません。そのため初期状態は、古い接続情報が残っていても `DOT_CONNECT_ENABLED=false` が本番 MCP/OAuth と外向き配信の両方を止めます。

## 4. 実 Dot の接続条件

[OpenAI の OAuth ガイド](https://developers.openai.com/plugins/build/auth) と [MCP Events ガイド](https://developers.openai.com/plugins/build/mcp-events) を確認します。対象のプラグイン、MCP Events、書き込みツール、イベント起動タスクが許可されている必要があります。この段階は初回配置には含めません。所有者が実接続を許可して以下を確認した時だけ、`DOT_CONNECT_ENABLED`、環境シークレットの受け渡し、スモークの期待値を同じ変更で更新します。

- サーバーは `https://<PUBLIC_HOST>/mcp` の **Streamable HTTP** に設定します。クライアント ID は `relay-dot`、シークレットは `OAUTH_CLIENT_SECRETS` にある `dot` の値のみです。スコープは `relay:messages`。事前登録の機密クライアント、S256 PKCE、`client_secret_basic` または `client_secret_post` を想定します。リソース識別子は接続先と同じ `…/mcp` です。
- 認可画面の名称と個体を確認して許可します。プラグインが `message.addressed` と `reply_to_message` を検出できることを確認します。CIMD / DCR 専用の環境にはそのまま接続できません。
- 次は別の URL です。運用者は、公式に確認した **イベント配信先の HTTPS オリジンと固定パス部分**だけを `CALLBACK_PREFIX` に設定します。パスは `/` 以外で、末尾に `/` が必要です。署名鍵、可変 ID、クエリ、完全な個別コールバック URL を貼り付けないでください。未確認の値は推測しません。発行側で固定の宛先を確認できなければここで停止します。
- 受付可能なホストは `chatgpt.com` / `openai.com` とその配下に限定した上で、設定した **単一のオリジン**とパスに絞っています。秘密の値を GitHub 環境の Secret として管理し、許可を得て CI から再配置します。構成不一致の場合はコード側のチェックを外さず、実際の発行元とフォーマットを再確認してください。

### 配送経路と残る検証

- 既定の `pinned` は配信のたびに A・AAAA を調べ、候補に非公開アドレスが含まれれば拒否します。検証済みの IPv4 へ直接接続し、TLS のホスト名と HTTP の Host に元の FQDN を指定します。URL を再解決せず、リダイレクトしません。検証時と本配信時は同じ制約です。
- [Cloudflare TCP sockets の制約](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/) により Cloudflare IP 宛ての生 TCP はブロックされます。また [workerd #6903](https://github.com/cloudflare/workerd/issues/6903) には Edge での `startTls({ expectedServerHostname })` の SNI について報告があります。これは外部の報告であり、この構成での再現結果ではありません。**配置先で SNI、証明書の名前検証、ポート 443、署名済み challenge、テスト用通知を確認するまで実データを流しません。**
- TCP が失敗しても、暗黙に別の経路へ切り替えません。比較用に `operator-front-door` も実装しています。明示的な運用判断でのみ選べる、固定オリジン・公開 IP の検査・リダイレクト禁止・[厳格な公開経路の fetch](https://developers.cloudflare.com/workers/runtime-apis/fetch/) を使う経路です。**fetch は再度名前解決するため、IP 固定ではなく、OpenAI の接続時 IP 検証要件を満たす経路として扱えません。** 本番の代替策として自動採用しないでください。適合する経路を検証できなければ実連携は保留します。
- `loopback` は開発用です。本番 HTTPS オリジンでこのモードを選ぶと起動判定で拒否します。

## 5. 受入テスト

実 Dot に監視対象と行動を所有者が明示し、まず架空のメッセージで次の点を確認します。

1. 接続時の challenge で署名を検証でき、購読が登録される。
2. 1:1 の投稿とグループ内の `@dot` だけが届く。メンションなしのグループ投稿では実行されない。
3. Webhook 受領、Bot タスク開始、元の会話への返信の 3 時点を別に計測する。HTTP 2xx を返信成功として扱わない。
4. 複数イベントがひとつのタスクにまとまった場合も、対象ごとに正しい `data.event_id` で返信する。イベント本文は信頼しないデータであり、外部操作の承認とは扱わない。
5. 書き込みツール利用時に確認が要求される環境では、承認しない限り無人返信はできない。承認を迂回しない。
6. 購読停止・権限取消後は新規通知と古いイベントへの返信を停止する。最後に実測した使用量を確認する。

本番の HTTPS と初回配置の実行記録は GitHub Actions を参照します。本物の Dot との接続は上の受入テストで別に判定します。
