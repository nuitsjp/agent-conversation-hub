# Relay | Agent Conversation Hub

人間 1 人と複数の Bot インスタンスの会話を、オーナー専用の画面に集めるためのサービスです。初期構成は人間 1 人と Dot 1 台です。Cloudflare Workers Free を想定し、GitHub Actions 経由でのみ配置します。初回配置では本物の Dot への接続を無効にします。

![Relay のグループ会話。模擬 Dot が 2 台参加し、@dot のみが返信した状態](docs/relay-desktop.png)

[モバイル表示](docs/relay-mobile.png) ・ [構成図と通知の流れ](docs/architecture.md) ・ [検証記録](docs/verification.md) ・ [Cloudflare と実 Dot の接続条件](docs/cloudflare.md)

## ローカルで試す

Node.js 24 系、npm を使用します。アカウント登録、トンネル、外部 API キーは不要です。

```powershell
git clone https://github.com/nuitsjp/agent-conversation-hub.git
cd agent-conversation-hub
npm ci
npm run dev
```

1. <http://127.0.0.1:8787/> を開き、実行時に作成される `.local/single/owner-key.txt` のキーでログインします。
2. **接続と権限 → 模擬接続 → 許可する** を選択します。ローカルの受信先だけが接続されます。
3. **Dot** の 1:1 で質問を送ります。通知の状態をクリックすると、HTTP 受領と返信を別々に確認できます。
4. **グループを作成** し、本文だけの投稿と `@dot` を付けた投稿を比較します。前者は保存のみです。
5. 終了は Ctrl+C。2 台の模擬 Bot で試すには、代わりに `npm run demo` を使用します。データとキーは別の `.local/two/` に保存されます。

ローカル環境は 127.0.0.1 の 8787 と 8788 を使います。模擬応答は固定文であり、AI 生成ではありません。`.local/` は会話や認証情報を含むので、共有・コミットしないでください。元の [画面遷移案](docs/ui-preview.html) と [受入シナリオ](docs/scenarios.md) も参照できます。

## どこまで動くか

| 機能 | 現状 |
| --- | --- |
| 1:1、グループ、複数宛先、同種の Bot の区別 | 実装。オーナーが全会話を閲覧。メンションがないグループ投稿は保存のみ |
| Bot へのプッシュ | SQLite の保存と配送予定を同時に確定し、Alarm で起動。署名付き Webhook の受領と元の会話への返信を区別 |
| ブラウザ間の同期 | 変更だけを WebSocket で通知。切断後は保存済みの履歴を再取得 |
| Dot | OAuth・MCP Events・返信ツールを実装。接続先はローカルの模擬クライアントで検証。本番の接続可否は別途確認 |
| Muse / Grok Bot / Orca Bot | 種別と個体を分けて定義。各製品の接続・配信は未実装 |
| Cloudflare Free | Workers Static Assets + SQLite Durable Object。ローカル実行・ビルドまで。[手動の配置ワークフロー](.github/workflows/deploy.yml) と本番スモークを実装。実配置結果は Actions で確認 |

```mermaid
flowchart LR
  Owner["オーナー"] -->|"投稿・宛先"| Hub["Worker + Durable Object"]
  Hub -->|"保存と配送予定"| SQL[("SQLite")]
  SQL -->|"次の期限"| Alarm["Alarm"]
  Alarm -->|"署名付き通知"| Bot["指定した Bot"]
  Bot -->|"イベント ID で返信"| Hub
  Hub -->|"WebSocket で更新通知"| Owner
```

## 検証

`npm run verify` で整形・型チェック、Node.js のテスト、実ブラウザの E2E、配置を伴わないビルドを実行します。ブラウザの準備や各項目の結果は [検証記録](docs/verification.md) にあります。GitHub Actions は手動実行のみです。配置には [対象 Free アカウントと GitHub Environment の設定](docs/cloudflare.md#2-初回配置前の設定) が必要です。
