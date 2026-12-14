# Access の非公開照合（試験用）

本番構成は未確認です。Terraform 1.14.3 と Cloudflare Provider 5.30.0 を固定し、既存の[アプリ](https://github.com/cloudflare/terraform-provider-cloudflare/blob/v5.30.0/docs/resources/zero_trust_access_application.md)と[再利用可能ポリシー](https://github.com/cloudflare/terraform-provider-cloudflare/blob/v5.30.0/docs/resources/zero_trust_access_policy.md)の import を plan 内だけで試します。state への取り込み、apply、自動同期、CI 実行は行いません。Workers Builds の設定とは独立です。

## 前提

非公開の管理画面で basketball-news 専用のアカウント配下の self_hosted アプリ、対象 Worker 1件の All traffic、例外なし、許可 IdP が既存 Google 1件、ポリシーは他で使用されていない再利用可能な Allow 1件でメール完全一致1人、Require・Exclude なし、その他は既定拒否であることを確認します。共有、アプリ内専用ルール、追加の拒否条件、他の認証方式、対象不明などはここで停止し、現状に合わせてコードを再検討します。設定をテンプレートに合わせないでください。共有状況と IdP 種別はこの plan だけでは検証できません。

## 読み取り専用の実行

信頼できる非公開の Linux 端末で Node 26、Terraform を使います。対象アカウントだけに限定した短期の Access: Apps and Policies Read を環境変数 `CLOUDFLARE_API_TOKEN` に安全に注入します。[アプリ GET](https://developers.cloudflare.com/api/zero-trust/access/applications/methods/get/) と [ポリシー GET](https://developers.cloudflare.com/api/zero-trust/access/policies/methods/get/) だけが目的です。書き込み権限や OAuth secret は不要です。

リポジトリ外の暗号化領域に所有者のみ読める JSON オブジェクトを用意します。キーは次のとおりです。

- 文字列で account_id、application_id、policy_id、google_idp_id（既存 Access IdP UUID）、app_name、policy_name、worker_id（destination の値）、email、session_duration
- 真偽値で auto_redirect（auto_redirect_to_identity の現状値）、整数で precedence
- 上記前提を確認できた場合のみ confirmed_dedicated_worker_and_policy を true

`node infra/access/audit.mjs < /private/path/input.json` を実行します。子プロセスには必要な環境だけを渡し、import ID を含み得る出力はメモリ内で判定します。2 import、追加・変更・削除・アクションが全てゼロ、診断なしだけが成功です。失敗時は対象と設定を非公開で再確認します。plan は保存せず、専用一時ディレクトリは終了時に削除します。強制終了時の残留に備え /tmp も非公開の揮発領域を使います。生出力・入力・state は共有禁止です。

## オフライン検証と Google

`node --test infra/access/audit.test.mjs` で判定を検証します。Terraform 側のテストは秘密情報のない空の一時ディレクトリに lock ファイルと両 example をコピーし、末尾の .example を外して init -lockfile=readonly、validate、test を実行します。初回は Provider ダウンロードが必要です。テストは架空のリソースで plan のみを実行します。

Google Auth Platform の [Branding・Audience・Data Access](https://developers.google.com/workspace/guides/configure-oauth-consent) と [Clients のウェブアプリ](https://developers.google.com/identity/protocols/oauth2/web-server) はコンソールで現状を確認します。承認済みリダイレクト URI は [Cloudflare の Google 連携手順](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/google/) のチームドメインと /cdn-cgi/access/callback に完全一致するか確認します。IdP やクライアントの作成・更新、secret の表示や取り込みは行いません。
