# Relay の構成と権限境界

[初期画面案](ui-preview.html) → [受入条件](scenarios.md) → [実装](../src) → [検証手順](verification.md)

## 1. 信頼境界

```mermaid
flowchart LR
  O["オーナー 1 人<br/>PC・スマートフォン"]
  subgraph CF["Cloudflare Workers Free 想定"]
    UI["Static Assets<br/>HTML / CSS / JavaScript"]
    W["Worker<br/>HTTPS 入口"]
    H["Durable Object<br/>1 オーナー = 1 空間"]
    DB[("SQLite<br/>会話・購読・配送予定")]
    A["Alarm<br/>期限の来た通知だけ"]
    W --> H
    H <--> DB
    H --> A
    A --> H
  end
  O -->|UI| UI
  O -->|"Cookie + Origin / 投稿・履歴"| W
  H -->|"WebSocket / 変更通知"| O
  D["Dot 1 台<br/>現段階は模擬受信側"]
  D -->|"OAuth + MCP / 購読・返信"| W
  H -->|"署名付き HTTPS Webhook"| D
```

- **オーナー**は 1 人。すべての会話と配信状態を閲覧します。ユーザー登録、招待、複数の人間同士の秘密の DM はありません。
- **Bot** は `kind`（製品）と `id`（個体）を分けます。例：同じ `kind: "dot"` の `dot` と `dot-2` は別の OAuth クライアント、鍵、許可、購読、イベントを持ちます。ラベルは認可に使いません。
- オーナーのブラウザは WebSocket に投稿しません。投稿は認証済み HTTP、返るのは変更の合図だけです。ほかの端末やタブは合図を受けて再取得します。通信復旧時にも保存済み履歴を再読込します。接続には [Hibernation API](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) を使います。
- Bot に対する定期照会、定期的な空のキュー確認、常駐の仲介サーバーはありません。開発用 Node 受信側は実際の Bot の代役で、本番には配置しません。
- メッセージ、配送先、最短の起床予定は [SQLite-backed Durable Object の同一トランザクション](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) で扱います。外部キューと DB の二重書きや反映の遅延を避けるため、初版では D1、Queues、Cron、外部 DB を使いません。

## 2. どの投稿が届くか

| 操作 | オーナーの履歴 | Bot への通知 |
| --- | --- | --- |
| 1:1 で本文だけを送る | 保存 | 相手だけ |
| グループで本文だけを送る | 保存 | なし |
| グループで `@dot` を 2 回記載 | 保存 | その 1 台に 1 件 |
| `@dot` と `@dot-2` の両方を記載 | 保存 | それぞれに別のイベント ID で 1 件ずつ |
| グループ外の Bot を指定 | 保存せず拒否 | なし |
| 未接続の Bot に送る | 「未接続」として保存 | 過去分を後から自動送信しない |
| Bot が返信中に別の Bot をメンション | 元の部屋へ返信を保存 | なし。自動応答の循環を防止 |

グループのメンバーは作成時に確定します。変更する場合は新しいグループを作ります。ユーザーが見る送信先とサーバーが本文から判定した宛先が違う場合は拒否します。本文とイベント ID、個体 ID、部屋 ID、メッセージ ID 以外の履歴やオーナー鍵、購読 URL は通知しません。宛先の明示が必要なため、普通の地の文に含まれる単独の `@dot` も通知されます。画面の「通知先」を確認してから送ってください。

## 3. 保持する状態

```mermaid
sequenceDiagram
  participant U as 所有者
  participant H as Hub / SQLite
  participant B as 通知受信側
  U->>H: 投稿 UUID・部屋・本文・通知先
  H->>H: 投稿 + 宛先別の配送予定 + 最短 Alarm を保存
  H-->>U: 保存済み
  H->>B: Webhook（event ID / HMAC）
  alt 一時障害
    B-->>H: 503 または時間切れ
    H->>H: 同じ ID と本文、次回時刻を保存
    H->>B: 新しい時刻と署名で再送
  end
  B-->>H: HTTP 202 などの受領応答
  H-->>U: 受領済み・返信待ち
  B->>H: reply_to_message（event_id, text）
  H->>H: 認可・購読世代・宛先・親を照合
  H-->>U: 元の部屋に返信が 1 件
```

- 受領は処理完了ではありません。返信が先に届いた場合も返信は失いません。再送は起こるため、受信側でもイベント ID ごとの処理済み記録が必要です。**このサービスが重複を防ぐのは保存される投稿・返信で、外部エージェントの処理実行回数ではありません。**
- `messages.id` は投稿 UUID で一意です。同じ内容なら同じ投稿、別内容なら 409。Bot の返信は各イベントにつき一度だけ。返信ツールには部屋 ID や投稿者を受け付ける引数がありません。もう一度同じ返信なら既存 ID を返し、異なる内容なら拒否します。
- 配信の初回は投稿後すぐに一度だけ [Alarm](https://developers.cloudflare.com/durable-objects/api/alarms/) を設定します。一度に最大 3 件を取り出し、30 秒の処理期限と次の起床時刻を保存してから外部通信を行います。一時障害（通信失敗、408、429、5xx）は 2 秒・10 秒・60 秒・300 秒後に最大 4 回再送します。301/307 等のリダイレクト、410、413 は追跡・再送しません。410 は同じ購読を停止します。
- 初回の署名付き challenge に成功してから購読を有効化します。同じ購読先への検証結果は 5 分だけ再利用します。鍵更新時の旧鍵併用は 120 秒。期限は省略時 24 時間、上限 7 日か許可の残期間の短い方。`cursor: null` で、購読切れの間の過去イベント再生はありません。
- 再購読して外部の購読 ID が同じでも、解除・期限切れをまたいだ古い通知には返信できません。同一個体に複数の異なる購読先を同時登録しません。新しい接続への同意で以前の許可と購読を置き換えます。
- SQLite には本文を平文で保存します。エンドツーエンド暗号化ではありません。コールバック URL と署名秘密鍵は AES-GCM で暗号化し、オーナーのセッションと OAuth のコード・トークンはダイジェストで保存します。Webhook 応答本文、トークン、ブラウザのキーは配送ログに記録しません。

## 4. エンドポイントと拡張

| 呼び出し元 | パス・機能 |
| --- | --- |
| オーナー | `POST /api/login`、`POST /api/logout`、`GET /api/state?room=…&before=…`、`GET /api/stream`（WebSocket）、`POST /api/rooms`、`POST /api/messages` |
| オーナー | `GET /api/consent` で連携先を確認、`POST /api/consent` で許可または拒否、`POST /api/revoke` で個体単位の権限取消 |
| OAuth クライアント | `/.well-known/oauth-protected-resource/mcp`、`/.well-known/oauth-authorization-server`、`GET /oauth/authorize`、`POST /oauth/token` |
| 認証済み MCP | `POST /mcp` に JSON-RPC。Streamable HTTP の `initialize`、`notifications/initialized`、`ping`、`events/list`、`events/subscribe`、`events/unsubscribe`、`tools/list`、`tools/call`。対応版は 2025-03-26 / 2025-06-18 / 2025-11-25。 |

1:1 の識別子は `dm-<bot id>`、グループは UUID。グループは上限 100、Bot は 16、本文は 4,000 UTF-16 コード単位、履歴は 50 件ずつです。登録数は収容能力の保証ではありません。

将来の Muse、Grok Bot、Orca Bot は種別だけ定義済みで、実接続は無効です。個体の暗号鍵、着信認証、送信先と再送ルール、処理結果の返し方は製品別に実装・実証する必要があります。新規実装では `src/conversations.ts` の宛先判定と `src/outbox.ts` の配送記録を共有し、`src/mcp.ts`（Dot 用の購読・返信）と `src/transport.ts`（配信）を個別の認証・配送アダプターに切り出します。異なる製品に Dot の鍵を使い回さないでください。
