# バスケニュース

スマホで使えるRSS・Atomリーダーです。「記事一覧」で新着を読み、「フィード管理」で購読先を追加・削除できます。初期購読はNBAとBリーグの5配信です。

## ローカル起動

`.node-version` と `package.json` で指定した Node.js と pnpm を使います。

```sh
pnpm install --frozen-lockfile
pnpm dev
```

開発サーバーが表示するローカルURLを開きます。`pnpm dev` とビルド後の `pnpm preview` は公開RSSを読み込みます。CloudflareアカウントやAPIトークンは不要です。「フィード管理」で公開RSS・AtomのURLを1行ずつまとめて登録できます。サーバーが取得するのはおすすめの5配信だけです。ほかのフィードはブラウザから直接読み取れるものに限ります。

変更前に `pnpm check`（整形・lint、未使用ファイルの検出、型チェック）、`pnpm test`（単体・結合テスト）を実行できます。他の検査、Chromiumでの確認、CIの内訳は[設計](docs/design.md#検証と運用)を参照してください。

利用者から見た動作は [仕様](docs/spec.md)、配信元・キャッシュ・テストとデプロイの詳細は [設計](docs/design.md) を参照してください。

## 本番配信と Access

[GitHub Actions](.github/workflows/ci.yml) が保護された main から [Wrangler](wrangler.jsonc) で直接配信します。[Access の宣言と運用](infra/access/README.md) はアプリの配信と分けて管理します。

GitHub のリポジトリ変数 `CLOUDFLARE_ACCOUNT_ID` を共用し、以下の Environment はどちらも main のみに制限します。

| Environment             | Secret                    | 用途と必要な権限                                                                                                                                            |
| ----------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cloudflare-read`       | `CLOUDFLARE_READ_TOKEN`   | Access の照合。対象アカウントの Workers Metadata Read、Access: Apps Read、Access: Policies Read                                                             |
| `cloudflare-production` | `CLOUDFLARE_WRITE_TOKEN`  | Access の反映と読み戻し。上記の読み取り権限に加えて Access: Apps Edit、Access: Policies Edit                                                                |
| `cloudflare-production` | `CLOUDFLARE_DEPLOY_TOKEN` | 配信専用。[アカウント所有トークン](https://developers.cloudflare.com/workers/authorization/)で Individual Workers の `basketball-news` のみに Editor を付与 |
