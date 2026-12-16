# 設定と公開構成

Rebird Bridgeをホストする際のネットワーク構成, 環境変数, ブラウザの制限, 保存されるデータの詳細を説明します。

## ネットワーク構成と公開範囲

Bridgeは公開用と内部用の2つのHTTP listenerで動作します。
管理UI(Web)は内部APIサーバとだけ通信します。
Webを停止している間もBridgeの同期処理は継続されます。

| サーバ                | 既定の待ち受けアドレス                                                               | 役割                                                                                | 公開設定                                                         |
| --------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| 公開ActivityPubサーバ | `127.0.0.1:8080`                                                                     | WebFinger, Actor, Inbox, Followers, Noteの配信とTwitterプロフィールへのリダイレクト | リバースプロキシ経由で`REBIRD_PUBLIC_ORIGIN`として外部に公開する |
| 内部APIサーバ         | `127.0.0.1:8081`                                                                     | 管理UI(BFF)向けの`/api/*`と認証(`/api/auth/*`)                                      | 外部に公開しない                                                 |
| 管理UI(Web)           | `127.0.0.1`(ポートは開発時`REBIRD_WEB_ORIGIN`のポートまたは3000, 本番は`NITRO_PORT`) | 利用者が操作するWeb画面とBFF                                                        | 外部に公開しない                                                 |

公開listenerには`/api/*`のrouteが存在しないため、公開URLへ`/api/*`でアクセスしてもHTTPステータス404が応答されます。

管理UIは`REBIRD_WEB_ORIGIN`と同じオリジンで開く必要があります。
WebAuthnの仕様上、Passkeysの使用にはHTTPSまたは`localhost`のオリジンが求められるため、`127.0.0.1`のIPアドレスではPasskeysを使用できません。
環境変数`NITRO_HOST`を指定せずにWebを本番起動(`pnpm start`)した場合、待ち受けアドレスは`127.0.0.1`に設定されます。

## 環境変数

### Bridge

Bridgeでは次の環境変数を設定できます。

| 変数                                   | 既定値                      | 説明                                                                  |
| -------------------------------------- | --------------------------- | --------------------------------------------------------------------- |
| `REBIRD_PUBLIC_ORIGIN`                 | (必須)                      | 公開ActivityPubサーバの外部オリジン(例: `https://bridge.example.com`) |
| `REBIRD_WEB_ORIGIN`                    | `http://localhost:3000`     | 管理UIのオリジン(PasskeysのRP IDとオリジンの検証に使用)               |
| `REBIRD_AUTH_SECRET`                   | (必須)                      | セッション署名に使用する文字列(32文字以上)                            |
| `REBIRD_PUBLIC_HOSTNAME`               | `127.0.0.1`                 | 公開ActivityPubサーバの待ち受けアドレス                               |
| `REBIRD_PUBLIC_PORT`                   | `8080`                      | 公開ActivityPubサーバの待ち受けポート                                 |
| `REBIRD_INTERNAL_HOSTNAME`             | `127.0.0.1`                 | 内部APIサーバの待ち受けアドレス                                       |
| `REBIRD_INTERNAL_PORT`                 | `8081`                      | 内部APIサーバの待ち受けポート                                         |
| `REBIRD_INTERNAL_ALLOWED_HOSTS`        | `localhost,127.0.0.1,[::1]` | 内部APIサーバが受け付けるHost名(カンマ区切り)                         |
| `REBIRD_DATA_DIR`                      | `./data`                    | データファイルの保存先ディレクトリ                                    |
| `REBIRD_TWITTER_POLL_INTERVAL_SECONDS` | `60`                        | Twitterの投稿を取得する間隔(秒, 60〜86400)                            |
| `REBIRD_TWITTER_BROWSER_HEADLESS`      | `true`                      | Twitter用ブラウザをheadlessで起動するか(`true`または`false`)          |
| `REBIRD_TWITTER_BROWSER_IDLE_SECONDS`  | `900`                       | 使用されないブラウザを終了するまでの時間(秒, 60〜86400)               |

### Web

管理UI(Web)では次の環境変数を設定できます。

| 変数                       | 既定値                          | 説明                                        |
| -------------------------- | ------------------------------- | ------------------------------------------- |
| `NUXT_BRIDGE_INTERNAL_URL` | `http://127.0.0.1:8081`         | Bridgeの内部APIサーバのURL                  |
| `NUXT_ALLOWED_HOSTS`       | `localhost,127.0.0.1,[::1]`     | 管理UI(BFF)が受け付けるHost名(カンマ区切り) |
| `NITRO_HOST`               | `127.0.0.1`(`pnpm start`の場合) | 本番起動時の待ち受けアドレス                |
| `NITRO_PORT`               | Nitroの既定値                   | 待ち受けポート                              |
| `REBIRD_WEB_ORIGIN`        | (未指定時のポートは3000)        | 開発サーバの待ち受けポートの決定に使用      |

## ブラウザの動作と通信制限

Twitterの認証済みセッションを使う処理ではBridgeがTwitterアカウントごとの永続ブラウザプロファイル(`REBIRD_DATA_DIR/twitter-profiles/<ID>`)を使ってPlaywright(Chromium)を起動します。
既定ではheadlessで起動します。
headless起動時も画面ありの場合と同じChromiumを使い, User-AgentとUser-Agent Client Hintsを画面ありで起動した場合と同じ値に設定します。
`REBIRD_TWITTER_BROWSER_HEADLESS=false`を指定すると画面ありで起動し, 画面のある環境が必要になります。
一定時間(既定900秒)使用されないブラウザは終了されます。
ブラウザの通信は次の宛先に限定されるため、GoogleやAppleなど外部アカウントでのSSOログインは使用できません。

- `x.com`, `twitter.com`, `twimg.com`, `arkoselabs.com`, `prelude.dev`とそれらのサブドメインへのHTTPS(ポート指定なし)
- `data:`と`blob:`

公開アカウントのプロフィール確認と投稿取得ではfxtwitter(`api.fxtwitter.com`)へ, 編集履歴の確認ではTwitterの埋め込み用API(`cdn.syndication.twimg.com`)へ、ブラウザを使わずにBridgeのプロセスからHTTPSでアクセスします。
Fediverseの添付ファイルはBridgeのプロセスが取得し, 内部ネットワークのアドレスへの取得はリダイレクト先を含めて拒否されます。

## 保存されるデータとアクセス権

`REBIRD_DATA_DIR`には次のファイルとディレクトリが保存されます。

- `bridge.sqlite`: 利用者, セッション, Passkeys, リカバリフレーズのハッシュ, 紐付けたアカウント, 購読, Actorの署名鍵, 配送した投稿, Twitterへの操作記録
- `fedify.sqlite`: ActivityPubの配送キューとKVデータ
- `twitter-profiles/`: Twitterアカウントごとのブラウザプロファイル(ログインCookieを含む)

Bridgeのプロセスのumaskは`077`に設定されるため、作成されるファイルは実行ユーザーだけが読み書きできます。
認証コードとリカバリフレーズはハッシュ化されて保存されます。
TwitterのログインCookieはブラウザプロファイル内だけに保存されてDBやログには記録されません。
署名鍵はActorごとに初回要求時に生成されて`bridge.sqlite`へ保存されます。
