# 検証記録

2026-12-14、Windows 上で GitHub から [5a1eedf](https://github.com/nuitsjp/agent-conversation-hub/commit/5a1eedf909fa8375f32d2bd53983abebd43d1e0b) を別の空ディレクトリに clone して確認しました。アプリはローカルの workerd で動かし、外部の Bot や Cloudflare のアカウントには接続していません。

| 項目 | 結果 |
| --- | --- |
| Node.js / npm | 24.22.1 / 11.19.1 |
| `npm ci` | 成功。監査対象 88 パッケージ、既知の脆弱性報告 0。依存先の非推奨・インストールスクリプトの注意表示あり |
| `npm run verify` | 整形、TypeScript、Node.js のテスト 30 件、Edge の E2E 1 件、Wrangler のビルド確認すべて成功 |
| `npm run build` | `wrangler deploy --dry-run`。Worker 81.11 KiB / gzip 20.78 KiB。実際のアップロードなし |
| `npm run dev` | ブラウザからログイン、模擬 OAuth 同意、メッセージと返信。停止・再起動後に既存の履歴を保持したまま再度返信 |
| `npm run demo` | 別の保存領域で同種 2 台を表示。模擬接続と返信を確認 |
| [GitHub Actions](../.github/workflows/verify.yml) | 手動実行専用。課金枠を使わないよう未実行。ローカル結果を CI の成功とは扱わない |

## CI 配置追加の検証

2026-12-15（JST）、Windows の Node 24.22.1 と Edge で、型チェック、Node.js テスト 36 件、Edge E2E 1 件、通常・本番用の Wrangler ドライランに合格しました。通常ビルドは 81.58 KiB（gzip 20.88 KiB）。両ワークフローは actionlint 1.7.12 で検査しました。配置ジョブと同じ `npm ci --ignore-scripts --no-audit --no-fund` に続く本番ドライランも、独立した clone で確認しました。


```powershell
npm ci
npm run verify
npm run deploy:dry-run
```

[本番用の回帰テスト](../tests/production.test.mjs) は、誤ったブランチ・所有者・プラン・アカウントの拒否、初回配置と更新の対象チェック、Wrangler のバージョン記録、HTTPS オリジンでのログイン／ログアウトと MCP 停止を検査します。Cloudflare サブドメイン API は差し替え、HTTPS 用ルーティングはローカルの workerd で検査し、公開エッジへの接続はしません。ドライランでは短命なテスト専用鍵を使用します。GitHub ランナーと実エッジの結果は [Actions](https://github.com/nuitsjp/agent-conversation-hub/actions) を参照します。

### 主な観測結果

- **2 台の識別**：両方を接続し、メンションなしは通知 0 件、`@dot` だけならその 1 台、両方を指定すれば別々のイベント ID で 2 件。Bot の返信本文中のメンションでは新規通知なし。
- **再起動と重複**：模擬受信側が最初に 503 を返した後、workerd を破棄し、同じ SQLite データで再作成しました。新しい HTTP リクエストなしで再送を受信。イベント ID と本文は同じ、署名時刻と署名は更新。2 回の同一返信要求を同時に送っても、履歴に残った返信は 1 件でした。
- **権限**：別個体による返信、返信先の任意指定、失効済みの権限、オーナー API の Bot トークン利用を拒否しました。中断した購読への古い通知は、同じ URL を再登録しても返信に利用できません。
- **速さ**：30 件の Node テストの一つで、24 投稿をまとめて送信しました。クリーン clone での 1 回の観測では、イベント作成時刻からループバック受信側の署名検証後まで中央値 30 ms、p95 37 ms、最大 38 ms でした。外部ネットワーク、Cloudflare、本物の Dot の起動・生成・返信は含まず、SLA や本番の予測値ではありません。
- **画面**：実 Edge 159.0.4402.55 の 1360 × 820 と 390 × 844 で、7 画面の遷移案とアプリの表示を確認。OAuth 許可、1:1、グループ作成、メンション、別タブの WebSocket 反映、再読込、許可取消、全タブのログアウトを確認しました。狭い画面は Edge のビューポートであり、実スマートフォン試験ではありません。

### 再現

```powershell
npm ci
npm run verify
```

Windows では標準の Edge があれば自動的に利用します。別の互換ブラウザを使う場合は環境変数 `RELAY_BROWSER` に実行ファイルを指定します。Edge がない場合は事前に `npx --no-install playwright install chromium` を実行します。テスト用データは一時ディレクトリ、画面のスナップショットは Git 管理外の `test-results/` に作成されます。

| テスト | 確認対象 |
| --- | --- |
| [auth](../tests/auth.test.mjs) | OAuth メタデータ、PKCE、クライアント認証、更新・失効 |
| [owner](../tests/owner.test.mjs) | 人間の権限、宛先、ページング、投稿の冪等性 |
| [delivery](../tests/delivery.test.mjs) | 署名、鍵交換、再送・再起動、受領と返信、異なる個体からの操作拒否 |
| [transport](../tests/transport.test.mjs) | 公開アドレス判定、接続先 IP と TLS 名の受け渡し、HTTP 処理。DNS とソケットはテスト用の差し替え |
| [push](../tests/push.test.mjs) | 24 件の送信と MCP の利用手順 |
| [setup](../tests/setup.test.mjs) / [smoke](../tests/smoke.test.mjs) | 鍵の準備、1:1 の往復 |
| [browser](../tests/browser.e2e.mjs) | 画面、別タブ反映、失効、表示安全性 |

**未確認**：[実運用のゲート](cloudflare.md) にある公開 HTTPS、証明書・SNI、実プラグイン、実際の署名検証・Bot の実行、無料枠内での継続運用、ほかの Bot 製品。
