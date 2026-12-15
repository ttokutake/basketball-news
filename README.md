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
2. レビュー後に保護された既定ブランチ main に取り込んでから、Actions → Workers Builds initial read → Run workflow で main を選びます。実行 SHA を確認します。専用の読み取り環境で GET のみ行います。
   - 初回のみ `CLOUDFLARE_WORKER_TAG` は空のままにできます。[公式の取得手順](https://developers.cloudflare.com/workers/ci-cd/builds/api-reference/#get-your-worker-tag) に従い、同じ読み取りトークンで [Workers 一覧](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/list/) を取得し、id が `basketball-news` と完全一致する1件の tag をプロセス内でのみ使います。取得した tag は出力・保存・自動登録しません。
   - tag が設定済みなら検索を省き、従来通りトリガー一覧だけを取得します。形式が不正な場合は検索で補いません。GitHub の Variables はログでマスクされないため、初回は tag を空のままにすることを推奨します。通常の比較・適用には引き続き tag が必要です。
   - `GET verified: one target, 8 field types; values not compared` は [トリガー一覧](https://developers.cloudflare.com/api/resources/workers_builds/subresources/triggers/methods/list/) が1件で、Worker tag、GitHub 接続先と8項目の型を確認できた場合だけです。初回は表示名 trigger_name を識別子に使いません。ページ指定のない両 API で result_info の省略を許容し、返された場合は全件取得を確認します。通常の比較・適用の条件は変わりません。
   - スキップと `STOP: input` は通信前の停止です。通信時は workers（一覧）か builds（トリガー）に続き、HTTP 401・403・other、timeout、network、incomplete（応答不備）、target（対象不一致・曖昧）のいずれかを表示します。API 応答や設定値は出力・保存しません。
3. 認可済みの非公開の管理画面で本番トリガーを確認します。Worker tag と trigger_name、GitHub 接続先、対象が一意であることを照合します。branch_includes、branch_excludes、path_includes、path_excludes（文字列配列）、root_directory、build_command、deploy_command（文字列）、build_caching_enabled（真偽値）だけを確認し、機密情報が含まれる場合は登録を止めます。ID・トークン・生レスポンスは共有しません。
4. この8項目を expected オブジェクトに転記し、上記2変数と読み取りトークン（ローカル名 `CLOUDFLARE_API_TOKEN`）で `node scripts/check-workers-builds.mjs` を実行します。一致 0、差分 1、判定不能 2。初回は一致を確認してから別 PR で登録します。初回登録で PATCH は行いません。

登録後は同一リポジトリの PR の CI 完了後、main のコードだけで本番と main を比較し、PR に `Workers Builds / production drift` を報告します。保護された main に宣言変更が入ると再照合し、変更前と一致する差分だけを自動適用して GET で検証します。手動実行は GET 専用で、verify_credential は書き込み用トークンの読み取り確認です。通常のビルドとは独立し、同じ push への反映順序は保証されません。プレビュー、Access、ログ、環境変数は管理対象外です。
