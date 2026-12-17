# Cloudflare Access の管理

[access.json](access.json) に、既存のバスケニュース Worker の Access 設定を宣言します。アプリと再利用ポリシーのログイン期限は時間単位です。Worker、パス、Googleの要件、優先順位、リダイレクト設定は安全条件として維持し、許可メールは下記の別名で管理できます。Googleのセレクタは既存の連携を識別するもので、OAuthの秘密情報ではありません。

- PR：保護された main のコードで、本番・main・PR の宣言を比較します。PRで未変更なら本番とmainが一致する必要があります。PRで変更した項目は、本番が変更前か変更後の値なら通過します。第三の値は失敗です。
- main：宣言の変更だけを反映し、APIで読み戻します。Accessの変更はアプリ期限、ポリシー期限、許可メールのいずれか1項目ずつ反映します。初回導入と同じ値への反映は書き込みません。戻したい場合は前の値を宣言してPRをマージします。定期照合・手動試験は使いません。

## 許可メールの変更

本人 (`owner`) は常に許可し、既存の Google 要件は変更しません。追加するときだけ、Repository Secret `ACCESS_ALLOWED_EMAILS_JSON` に別名とメールの組を JSON 配列で登録します。例は `[["guest","Guest@example.test"]]` です。旧来の本人だけの宣言も `owner` 1件として解釈します。

追加は最大7件です。`owner` は予約済みです。別名の重複、同じメールの重複（大文字・小文字違いを含む）は拒否します。照合と送信には登録どおりの表記を使います。変更前後がともに本人だけなら追加登録は参照しません。削除や復元では変更前後の全員の登録が必要です。

コードでは `admission` を `google-email-allowlist` にし、`email_aliases` に `owner` を含む別名を辞書順で指定します。実メールはGitにコミットしません。許可リストは期限変更と別のPRにし、削除や復元も宣言を変えて行います。同じ別名のSecretを上書きすると照合できなくなるため、メールを変更するときは新しい別名を使い、反映を確認するまで古い別名もSecretに残します。ドメイン一括許可、Google以外のログイン、全員許可はサポートしません。

## GitHub の登録値

共有トークンの登録先は[ルート README](../../README.md)を参照してください。照合する本人メールは `ACCESS_OWNER_EMAIL` という Repository Secret 1個に登録します。照合と反映は同じ値を使い、ログには表示しません。アカウントIDは `CLOUDFLARE_ACCOUNT_ID` Repository Variable を共用します。旧の `ACCESS_EXPECTED_JSON` は移行後の定常処理では使いません。

切り替え後に残す設定用 Environment は `cloudflare-read` と `cloudflare-production` の2つです。旧 `cloudflare-builds-read`、`cloudflare-builds-production`、`cloudflare-access-read`、`cloudflare-access-production` は、新しいワークフローの照合成功後に削除できます。Cloudflareのデプロイ用トークンは別物なので変更しません。

## Google OAuth を作成・再設定するとき

1. Google Cloud の Google Auth Platform で Audience と、必要なら自分のテストユーザーを設定します。
2. Cloudflare Zero Trust の Google ログイン方式の設定画面にあるコールバック URL を確認し、Google 側で Web アプリの OAuth クライアントを作成して、そのURLを承認済みリダイレクトURIとして登録します。
3. クライアントIDとシークレットを Cloudflare の Google ログイン方式に登録します。本人専用の Allow ポリシーで Google を条件に指定します。クライアントシークレットは Git に入れません。
4. 連携先の作り直しで識別子が変わったら、管理対象外の移行として、新しい連携を確認してからGitのセレクタを更新します。通常の期限変更PRではセレクタを変更できません。対象アカウントIDと新しいGoogle IdPのUUIDから、`reconcile.mjs` の `googleSelector` で算出します。シークレットは使いません。AccessアプリやGoogle OAuthクライアント自体の新規作成は手動です。
