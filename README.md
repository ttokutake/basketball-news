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

変更前に `pnpm check`（整形・lint、未使用ファイルの検出、型チェック）、`pnpm test`（単体・結合テスト）を実行できます。他の検査、Chromiumでの確認、CIの内訳は[設計](docs/design.md#検証と運用)を参照してください。

利用者から見た動作は [仕様](docs/spec.md)、配信元・キャッシュ・テストとデプロイの詳細は [設計](docs/design.md) を参照してください。

## 本番 Workers Builds の設定管理

[宣言](infra/workers-builds/workers-builds.json) の `expected` に本番トリガーの8項目と、非本番ブランチのビルドを停止する `previews_enabled: false` を記録します。プレビューURLの公開設定は別に管理します。`null` の場合は比較・適用・ドリフト報告を停止します。PR の CI は `node --test infra/workers-builds/check-workers-builds.test.mjs` で宣言とモック API を確認します。

Workers Builds の宣言と検査コードは `infra/workers-builds/`、Access は `infra/access/` に置きます。`wrangler.jsonc` はルートに残します。

1. GitHub の Settings → Environments で `cloudflare-read` と `cloudflare-production` を用意します。両方とも Deployment branches and tags は Selected、Branch は main のみにします。Cloudflare の同じ対象アカウントに限定したユーザー所有トークンを、読み取り用と書き込み用に1本ずつ使います。
   - リポジトリの Variable に `CLOUDFLARE_ACCOUNT_ID` を1つ登録します。`cloudflare-read` の Variable に `CLOUDFLARE_WORKER_TAG`（本番の tag）、Secret に `CLOUDFLARE_READ_TOKEN`（Workers Metadata Read、Workers Builds Configuration Read、Access: Apps Read、Access: Policies Read）を登録します。
   - `cloudflare-production` の Secret に `CLOUDFLARE_WRITE_TOKEN`（Workers Builds Configuration Edit、Workers Metadata Read、Access: Apps と Access: Policies を個別に設定し、それぞれ Edit と照合に必要な Read）を登録します。アカウントIDとWorker tagは書き込み環境に重複登録しません。Workers Builds のデプロイ用トークンは別扱いです。
2. 保護 main の plan と PR の drift は、専用の読み取りトークンで [Workers 一覧](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/list/) を GET し、basketball-news と完全一致する一意の tag を先にマスクします。Variables は自動マスクされないため、生の登録値を直接ステップに渡しません。登録値との一致を必須とし、一致した正規形だけで [トリガー一覧](https://developers.cloudflare.com/api/resources/workers_builds/subresources/triggers/methods/list/) と [Worker別のビルド設定](https://developers.cloudflare.com/workers/ci-cd/builds/api-reference/#update-build-settings) を GET します。初回登録は9項目すべてが本番と一致した場合だけ成功し、設定を書き換えません。未登録・不一致では停止します。通常照合の終了コードは一致 0、差分 1、判定不能 2 です。

GitHub Actions は PR で本番・main・PR の宣言を比較します。保護された `main` に宣言変更が入ると、必要な差分だけ反映して読み戻します。PR のコードは認証情報を持つジョブで実行しません。[Access運用](infra/access/README.md)も参照してください。
