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
   - 書き込みは別途承認まで未設定のままにします。将来は `cloudflare-builds-production` の Secrets に同一対象を独立に確認した `CLOUDFLARE_WORKER_TAG` と `CLOUDFLARE_BUILDS_WRITE_TOKEN`（[Workers CI Write](https://developers.cloudflare.com/api/resources/workers_builds/subresources/triggers/methods/update/)）。ログ閲覧用トークンは流用しません。
2. 保護 main の plan と PR の drift は、専用の読み取りトークンで [Workers 一覧](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/list/) を GET し、basketball-news と完全一致する一意の tag を先にマスクします。Variables は自動マスクされないため、生の登録値を直接ステップに渡しません。登録値との一致を必須とし、一致した正規形だけで [トリガー一覧](https://developers.cloudflare.com/api/resources/workers_builds/subresources/triggers/methods/list/) を GET します。未登録・不一致では停止します。旧読み取り Secret による補完はありません。基準値登録後は初回専用の手順を実行しません。
3. [本人端末での非公開確認と登録準備](docs/private-builds-read.md) に従います。本番の8項目だけを公開可否の確認後、別 PR で宣言に登録します。初回登録で PATCH は行いません。通常照合の結果は一致 0、差分 1、判定不能 2 です。

登録後は同一リポジトリの PR の CI 完了後、main のコードだけで本番と main を比較し、PR に `Workers Builds / production drift` を報告します。保護された main に宣言変更が入ると再照合し、変更前と一致する差分だけを自動適用して GET で検証します。手動実行は GET 専用で、verify_credential は書き込み用トークンの読み取り確認です。通常のビルドとは独立し、同じ push への反映順序は保証されません。プレビュー、Access、ログ、環境変数は管理対象外です。
