# バスケニュース

スマホのブラウザでNBAとBリーグの新着をまとめて読み、RSSで配信された本文や抜粋をアプリ内で開けます。

## ローカル起動

`.node-version` と `package.json` で指定した Node.js と pnpm を使います。

```sh
pnpm install --frozen-lockfile
pnpm dev
```

開発サーバーが表示するローカルURLを開きます。通常の `pnpm dev` は公開RSSを読み込みます。CloudflareアカウントやAPIトークンは不要です。

外部RSSを使わずに画面を確かめるなら `pnpm dev:demo` を実行します。Windows PowerShellと他のシェルで同じコマンドを使えます。架空の記事だけを表示し、本番や既存のAccess設定は変更しません。

変更前に `pnpm check`（整形・lintと型チェック）、`pnpm test`（単体・結合テスト）を実行できます。他の検査、Chromiumでの確認、CIの内訳は[設計](docs/design.md#検証と運用)を参照してください。

利用者から見た動作は [仕様](docs/spec.md)、配信元・キャッシュ・テストとデプロイの詳細は [設計](docs/design.md) を参照してください。

## 本番 Workers Builds の設定管理

[宣言](workers-builds.json) の `expected` に本番の8項目を記録します。`null` の場合は比較・適用・ドリフト報告を停止します。PR の CI は `node --test scripts/check-workers-builds.test.mjs` で宣言とモック API を確認します。

1. GitHub の Settings → Environments で次の2環境を作り、どちらも Deployment branches and tags を Selected、Branch は main のみにします。Cloudflare の対象アカウントだけに限定した期限付き専用トークンを別々に使います。
   - `cloudflare-builds-read` の Variables に `CLOUDFLARE_ACCOUNT_ID` と `CLOUDFLARE_WORKER_TAG`（basketball-news 本番の tag）、Secrets に `CLOUDFLARE_BUILDS_READ_TOKEN`（[Workers Metadata Read-Only](https://developers.cloudflare.com/api/resources/workers_builds/subresources/triggers/methods/list/)）。
   - `cloudflare-builds-production` の Secrets には `CLOUDFLARE_BUILDS_WRITE_TOKEN`（[Workers CI Write](https://developers.cloudflare.com/api/resources/workers_builds/subresources/triggers/methods/update/)）だけを登録します。アカウント ID と Worker tag は書き込み環境に重複登録しません。保護された `main` の plan が読み取り環境の tag と API の結果の完全一致を確認して、後続ジョブに非機密の識別子として渡します。ログ閲覧用トークンは流用しません。
2. 保護 main の plan と PR の drift は、専用の読み取りトークンで [Workers 一覧](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/list/) を GET し、basketball-news と完全一致する一意の tag を先にマスクします。Variables は自動マスクされないため、生の登録値を直接ステップに渡しません。登録値との一致を必須とし、一致した正規形だけで [トリガー一覧](https://developers.cloudflare.com/api/resources/workers_builds/subresources/triggers/methods/list/) を GET します。未登録・不一致では停止します。通常照合の終了コードは一致 0、差分 1、判定不能 2 です。

登録後は同一リポジトリの PR の CI 完了後、main の検査コードで本番・main・PR の宣言 JSON を比較します。PR のコードは実行せず、PR にない変更だけを本番の差分として扱い、PR に `Workers Builds / production drift` を報告します。保護された main に宣言変更が入ると再照合し、変更前と一致する差分だけを自動適用して GET で検証します。手動実行は GET 専用で、verify_credential は書き込み用トークンの読み取り確認です。通常のビルドとは独立し、同じ push への反映順序は保証されません。プレビュー、Access、ログ、環境変数は管理対象外です。
