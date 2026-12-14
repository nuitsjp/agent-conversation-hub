# Cloudflare への配置と実 Dot 接続の判定手順

**まだ実行していません。** この文書の配置操作は、対象アカウントと権限を用意してから行います。ローカルで動かすだけなら [README](../README.md) の手順で足ります。

## 1. 無料枠での前提

2026-12-14 に確認した上限です。利用開始時に公式値と**対象アカウントが Workers Free であること**を再確認してください。上限はこのプロジェクトだけに割り当てられるものではありません。

| 項目 | 確認した上限 |
| --- | --- |
| [Workers Free](https://developers.cloudflare.com/workers/platform/limits/) | 動的リクエスト 100,000 件/日、1 リクエストあたり CPU 10 ms |
| [SQLite Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) | 100,000 リクエスト/日、13,000 GB-s/日、500 万行読取/日、10 万行書込/日、SQL 保存合計 5 GB |
| [その他の制約](https://developers.cloudflare.com/durable-objects/platform/limits/) | 同時に外向き接続できる数はリクエストあたり 6。今回の Alarm では並行配信を 3 件までとし、A / AAAA 照会を各 1 件ずつ行う |

1 投稿に対し複数の宛先、インデックス更新、再試行、Alarm、返信、複数ブラウザの再取得が発生します。**10 万行 = 10 万投稿ではありません。** ストレージに自動保存期限はなく、過去の会話を自動で消しません。Free の超過で処理が失敗し得ます。日次枠は UTC 00:00（日本時間 09:00）にリセットされます。ローカルでの速度、課金、使用量を本番の保証に使わないでください。

Workers Static Assets、Worker、SQLite-backed Durable Object のみを想定します。独自ドメイン、R2、Queues、Workers AI、外部の LLM API、常駐 Node サーバーは不要です。ChatGPT / Bot 側の契約・上限や GitHub Actions の利用料は Cloudflare の無料枠とは別です。

## 2. 配置前に用意するもの

1. 対象アカウントの Workers Free と、未使用の Worker 名 `agent-conversation-hub` を確認します。既存 Worker を上書きしないこと。Workers の `workers.dev` サブドメインを確認します。
2. 管理する個体を `wrangler.jsonc` の `vars.BOTS` に設定します。既定の `dot` だけなら変更不要。複数台では、別の不変 ID（例：`dot-2`）に別の OAuth クライアントと秘密鍵を割り当てます。現在は `kind: "dot"` のみ有効です。過去の別個体の ID を再利用しないでください。
3. 新しい秘密鍵をローカルで生成します。以下の例のサブドメインは必ず自分のものに置き換えます。**この生成操作は Cloudflare と通信しません。**

```powershell
npm ci
npm run verify
npm run prepare:secrets -- https://agent-conversation-hub.YOUR-SUBDOMAIN.workers.dev
```

`.local/worker-secrets.json` が生成され、既存ファイルは上書きしません。Git 管理外です。業務用の共有フォルダなどには置かず、所有者だけが読めることを確認し、バックアップも暗号化して保管してください。シミュレーター用の鍵を流用しないでください。

| 項目 | 使い方 |
| --- | --- |
| `PUBLIC_ORIGIN` | 配置先の完全な HTTPS オリジン。末尾のスラッシュは付けません。リクエストの Host から認証先を推測しません。 |
| `OWNER_KEY` | 所有者がログインするためのランダムな鍵。Bot、チャット、Issue、ログに渡しません。 |
| `VAULT_KEY` | 32 バイトの Base64。購読先や署名鍵の暗号化に使います。紛失・更新前にはまず許可を取り消し、更新後に再接続します。 |
| `OAUTH_CLIENT_SECRETS` | 個体 ID → 個体専用のランダムなシークレットを格納した **JSON 文字列**。各クライアントには対応する 1 件だけを渡します。 |
| `REDIRECT_URI` | 任意。OAuth の戻り先。既定は `https://chatgpt.com/connector_platform_oauth_redirect`。管理画面に表示された完全一致の URI が異なる場合は、許されているコールバック ID 形式を確認して設定します。 |
| `CALLBACK_PREFIX` | 実際のイベントの HTTPS 宛先。**初期状態では未設定、外部配信は拒否**。認可の戻り先ではありません。下記 4 を確認後に追加します。 |

オーナーのセッションは 12 時間です。`OWNER_KEY` を更新すると以前のセッションクッキーは無効になります。Bot の許可は別管理です。疑わしい連携はすぐに「接続と権限」でその Bot の許可を取り消してください。OAuth のアクセストークンは最長 1 時間、更新可能な許可は最長 30 日。更新トークンは 1 回ごとに交換し、同じ更新トークンの再利用を検知すると当該許可を失効させます。

## 3. 後日の配置

以下は **所有者が配置を許可した時だけ** 実行します。まずログイン先と `PUBLIC_ORIGIN` を照合し、ドライランを確認します。自動デプロイはありません。

```powershell
npx --no-install wrangler login
npx --no-install wrangler whoami
npx --no-install wrangler deploy --dry-run --secrets-file .local/worker-secrets.json
```

配置を確定した場合だけ、次を実行します。

```powershell
npx --no-install wrangler deploy --secrets-file .local/worker-secrets.json
```

公開されるのは画面の静的ファイルと認証の入口です。本人以外の閲覧を防ぐため、未ログインの別ブラウザで `/api/state` が 401、所有者キーでログインすると会話を開けることを確認します。Worker Secrets は追加・更新であって、JSON から省いた項目が自動で消えるわけではありません。不要なシークレットは管理画面で明示的に削除してください。

## 4. 実 Dot の接続条件

[OpenAI の OAuth ガイド](https://developers.openai.com/plugins/build/auth) と [MCP Events ガイド](https://developers.openai.com/plugins/build/mcp-events) を確認します。対象のプラグイン、MCP Events、書き込みツール、イベント起動タスクが許可されている必要があります。

- サーバーは `https://<PUBLIC_HOST>/mcp` の **Streamable HTTP** に設定します。クライアント ID は `relay-dot`、シークレットは `OAUTH_CLIENT_SECRETS` にある `dot` の値のみです。スコープは `relay:messages`。事前登録の機密クライアント、S256 PKCE、`client_secret_basic` または `client_secret_post` を想定します。リソース識別子は接続先と同じ `…/mcp` です。
- 認可画面の名称と個体を確認して許可します。プラグインが `message.addressed` と `reply_to_message` を検出できることを確認します。CIMD / DCR 専用の環境にはそのまま接続できません。
- 次は別の URL です。運用者は、公式に確認した **イベント配信先の HTTPS オリジンと固定パス部分**だけを `CALLBACK_PREFIX` に設定します。パスは `/` 以外で、末尾に `/` が必要です。署名鍵、可変 ID、クエリ、完全な個別コールバック URL を貼り付けないでください。未確認の値は推測しません。発行側で固定の宛先を確認できなければここで停止します。
- 受付可能なホストは `chatgpt.com` / `openai.com` とその配下に限定した上で、設定した **単一のオリジン**とパスに絞っています。秘密鍵ファイルに値を追加したら、許可を得て再配置します。構成不一致の場合はコード側のチェックを外さず、実際の発行元とフォーマットを再確認してください。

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

現在の合格範囲はローカルだけです。アカウントの設定、実コールバック URL、Cloudflare エッジ、実際の Dot、その他の製品については検証していません。
