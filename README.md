# Rebird Bridge

![Node.js](https://img.shields.io/badge/node-%3E%3D26-58b5fc?style=flat-square&logo=nodedotjs&logoColor=white)
[![License](https://img.shields.io/badge/license-AGPL--3.0-58b5fc?style=flat-square)](./LICENSE)
[![Docs: Configuration](https://img.shields.io/badge/docs-configuration-58b5fc?style=flat-square&logo=readthedocs&logoColor=white)](./docs/configuration.md)
[![Docs: Sync](https://img.shields.io/badge/docs-sync-58b5fc?style=flat-square&logo=readthedocs&logoColor=white)](./docs/sync.md)

![ActivityPub](https://img.shields.io/badge/ActivityPub-F1007E?style=flat-square&logo=activitypub&logoColor=white)
![Fedify](https://img.shields.io/badge/Fedify-075985?style=flat-square)
![Hono](https://img.shields.io/badge/Hono-E36002?style=flat-square&logo=hono&logoColor=white)
![Nuxt](https://img.shields.io/badge/Nuxt-00DC82?style=flat-square&logo=nuxt&logoColor=white)
![SQLite](https://img.shields.io/badge/SQLite-003B57?style=flat-square&logo=sqlite&logoColor=white)
![Playwright](https://img.shields.io/badge/Playwright-2EAD33?style=flat-square)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)

TwitterアカウントとFediverse(ActivityPub)アカウントを中継する自己ホスト型のBridgeです。
1つのBridgeを複数の利用者で使用できます。

## できること

- 任意のTwitterアカウント(公開アカウントと鍵アカウント)を購読して投稿をProxy Actor経由でFediverseへ配信する(公開アカウントの投稿は公開で, 鍵アカウントの投稿はそのアカウントを閲覧できる購読者だけに配信される)
- Proxy Actorが配信した投稿に対するFediverseからの返信, 返信削除, いいね(Like, EmojiReact)をTwitterへ反映する
- 利用者のFediverseアカウントの公開投稿をTwitterへ転送する(利用者ごとに有効化する機能で, 既定では無効)
- Bridge経由でTwitterへ送信した投稿と返信に対するTwitter上の返信といいねを相手のProxy Actor経由でFediverseへ反映する
- Twitter上で削除された投稿と返信, 取り消されたいいねをFediverseへ反映する(確認の対象は投稿から48時間以内で, DeleteとUndoを送信する)
- メディア, 引用, リポスト, 投稿の編集をTwitterとFediverseの両方向で同期する

## 主な制限

- Fediverseから転送した通常投稿の削除はTwitterへ反映されない(返信の削除だけが反映される)
- GoogleやAppleなどのSSOによるTwitterログインには対応していない
- 1人の利用者が紐付けられるのはFediverseアカウントとTwitterアカウント各1つまでで, 同じアカウントを複数の利用者で共有することはできない
- Twitter上での投稿と返信の削除, いいねの取り消しは、投稿から48時間を過ぎると反映されず, 新しい投稿によって取得範囲から外れた投稿の削除も反映されない

## 必要環境

- Node.js 26以上
- pnpm 12
- Playwright用のChromium
- TemporalおよびPasskeysに対応したブラウザ(Chrome 144以上, Edge 144以上, Firefox 139以上, Safari 27.3以上)
- HTTPSまたは`localhost`でアクセスできる管理UIのURL(WebAuthnの仕様によりPasskeysの使用に必要となる。`127.0.0.1`などのIPアドレスでは使用できない)

## セットアップと起動

### 1. インストールとビルド

リポジトリのルートディレクトリで依存パッケージのインストールとビルドを実行します。
続けて、Playwright用のChromiumをインストールします。

```sh
pnpm install
pnpm build
pnpm --filter @rebird/bridge exec playwright install chromium
```

### 2. 環境変数の設定

`.env.example`を`.env`として複製して環境変数を設定します。

```sh
cp .env.example .env
```

少なくとも次の3項目を設定します。

- `REBIRD_PUBLIC_ORIGIN`: リバースプロキシ経由で外部に公開する公開ActivityPubサーバのオリジン(例: `https://bridge.example.com`)
- `REBIRD_WEB_ORIGIN`: 管理UIを開くオリジン(既定値は`http://localhost:3000`)
- `REBIRD_AUTH_SECRET`: セッション署名に使う32文字以上の文字列(`openssl rand -base64 48`などで生成)

### 3. 起動

開発時はリポジトリのルートディレクトリで`pnpm dev`を実行すると、Bridgeと管理UIが同時に起動します(`.env`は自動で読み込まれます)。
本番時は`apps/bridge`と`apps/web`のそれぞれで`pnpm start`を実行します。
本番の環境変数は各プロセスへ設定します。
Bridgeの起動時にDBマイグレーションは自動で適用されます。
リバースプロキシ経由で外部に公開する対象は公開ActivityPubサーバ(`127.0.0.1:8080`)に限定されます。
内部APIサーバ(`127.0.0.1:8081`)と管理UI(`Web`)は外部へ公開しません。

```sh
# 開発時
pnpm dev

# 本番時
cd apps/bridge && pnpm start
cd apps/web && pnpm start
```

## 使い方

1. 管理UIでアカウント名を入力してPasskeysを作成します(メールアドレスとパスワードは使いません)。
   作成直後に一度だけ表示されるリカバリフレーズを安全な場所へ保存します。
2. 管理UIでFediverseアカウントのハンドル(`@user@example.com`)を入力すると、システムActor(`@rebird.bridge@<公開ホスト>`)から8桁の認証コードがダイレクトメッセージで届きます。
   画面に認証コードを入力して認証を完了します(有効期限は15分です)。
3. Fediverseアカウントの認証後、管理UIでTwitterアカウントを連携します。
   管理UIの「ログイン画面」タブからx.comへログインするか, 「Cookie」タブで自分のブラウザから取得したCookie(`auth_token`, `ct0`, `twid`)を貼り付けて認証します。
4. 管理UIでTwitterアカウントのscreen nameを追加すると、Proxy Actor(`@<screen name>@<公開ホスト>`)が作成されます。
   紐付けたFediverseアカウントからProxy Actorをフォローすると承認されて投稿の配信が始まります。
   先に管理UIで購読を追加していなくても、認証済みのFediverseアカウントから直接Proxy Actorをフォローすれば承認されて購読一覧へ追加されます。
   なお、紐付けのないアカウントからのフォローは承認されません。
5. 管理UIのFediverseアカウント設定で「Fediverseの投稿をTwitterへ転送」を有効にすると、システムActorからフォローリクエストが届きます。
   フォローリクエストを承認すると、それ以降の公開投稿がTwitterへ転送されます。

### 解除とアカウント復旧

購読を解除するとProxy Actorへのフォローが解除され、新しい投稿は配信されなくなります。
Fediverseアカウントの紐付けを解除すると、システムActorとすべてのProxy Actorへのフォローが解除されます。
Passkeysを紛失した場合はサインイン画面の「リカバリフレーズでサインイン」からサインインします(使用したフレーズは無効になります)。
サインイン後、アカウント画面で新しいPasskeysの追加とリカバリフレーズの再発行を行います。

## 詳細ドキュメント

- [設定と公開構成](docs/configuration.md): すべての環境変数, ネットワーク構成, ブラウザ設定, 保存データの詳細
- [同期の仕様](docs/sync.md): 配信や転送の条件, エラーや再認証時の挙動の詳細

[![技術者倫理 遵守済み](https://img.shields.io/badge/%E6%8A%80%E8%A1%93%E8%80%85%E5%80%AB%E7%90%86-%E9%81%B5%E5%AE%88%E6%B8%88%E3%81%BF-0a0a0a?style=for-the-badge&labelColor=ffffff)](https://技術者倫理.com)
