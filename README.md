# Relay | Agent Conversation Hub

人間 1 人と複数の Bot インスタンスの会話を、オーナー専用の画面に集めるためのサービスです。初期構成は人間 1 人と Dot 1 台です。Cloudflare Workers Free を想定し、現時点で実際の Cloudflare・Dot には接続していません。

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
