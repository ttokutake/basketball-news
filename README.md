# バスケニュース

スマホのブラウザでNBAとBリーグの新着をまとめて読み、RSSで配信された本文や抜粋をアプリ内で開けます。

## ローカル起動

`.node-version` と `package.json` で指定した Node.js と pnpm を使います。

```sh
pnpm install --frozen-lockfile
pnpm dev
```

開発サーバーは公開RSSを読み込みます。CloudflareアカウントやAPIトークンは不要です。架空の記事で試すときは環境変数 `BASKETBALL_DEMO=1` を指定します。

利用者から見た動作は [仕様](docs/spec.md)、配信元・キャッシュ・テストとデプロイの詳細は [設計](docs/design.md) を参照してください。

## 本番 Workers Builds の設定管理

[宣言](workers-builds.json) の `expected: null` は未設定です。通常の比較・適用・ドリフト報告は停止し、次の初回読み取りだけを手動で実行できます。PR の CI は `node --test scripts/check-workers-builds.test.mjs` で宣言とモック API を確認します。

1. GitHub の Settings → Environments で次の2環境を作り、どちらも Deployment branches and tags を Selected、Branch は main のみにします。Cloudflare の対象アカウントだけに限定した期限付き専用トークンを別々に使います。
   - `cloudflare-builds-read` の Variables に `CLOUDFLARE_ACCOUNT_ID` と `CLOUDFLARE_WORKER_TAG`（basketball-news 本番の tag）、Secrets に `CLOUDFLARE_BUILDS_READ_TOKEN`（[Workers Metadata Read-Only](https://developers.cloudflare.com/api/resources/workers_builds/subresources/triggers/methods/list/)）。
   - `cloudflare-builds-production` の Secrets に `CLOUDFLARE_BUILDS_WRITE_TOKEN`（[Workers CI Write](https://developers.cloudflare.com/api/resources/workers_builds/subresources/triggers/methods/update/)）。ログ閲覧用トークンは流用しません。
2. レビュー後に保護された既定ブランチ main に取り込んでから、Actions → Workers Builds initial read → Run workflow で main を選びます。実行 SHA を確認します。専用の読み取り環境で指定アカウントと Worker tag に対して GET だけを1回行います。
   - `GET verified: one target, 8 field types; values not compared` は、一覧が1ページ・1件で、対象タグと同じ trigger_name、トリガー UUID、GitHub 接続先と8項目の型を確認できた場合だけです。アカウントと Worker の指定は登録した2変数を信頼します。実値やコマンドの安全性、基準値との一致は確認しません。
   - スキップや `STOP: initial read not run` は実測なしです。`STOP: initial read unverified` は権限不足や応答不備、複数件、ページ情報不足、対象違いなどで判定できません。権限を広げず、管理画面と仕様を確認します。API 応答や設定値を出力・保存しません。
3. 認可済みの非公開の管理画面で本番トリガーを確認します。Worker tag と trigger_name、GitHub 接続先、対象が一意であることを照合します。branch_includes、branch_excludes、path_includes、path_excludes（文字列配列）、root_directory、build_command、deploy_command（文字列）、build_caching_enabled（真偽値）だけを確認し、機密情報が含まれる場合は登録を止めます。ID・トークン・生レスポンスは共有しません。
4. この8項目を expected オブジェクトに転記し、上記2変数と読み取りトークン（ローカル名 `CLOUDFLARE_API_TOKEN`）で `node scripts/check-workers-builds.mjs` を実行します。一致 0、差分 1、判定不能 2。初回は一致を確認してから別 PR で登録します。初回登録で PATCH は行いません。

登録後は同一リポジトリの PR の CI 完了後、main のコードだけで本番と main を比較し、PR に `Workers Builds / production drift` を報告します。保護された main に宣言変更が入ると再照合し、変更前と一致する差分だけを自動適用して GET で検証します。手動実行は GET 専用で、verify_credential は書き込み用トークンの読み取り確認です。通常のビルドとは独立し、同じ push への反映順序は保証されません。プレビュー、Access、ログ、環境変数は管理対象外です。
