# mailedger

三井住友カード（Vpass）の利用通知メールを Gmail から読み取り、Google スプレッドシートに記録して GitHub Pages で見る家計簿。

```
GitHub Pages (index.html / app.js) ──Gmail API / Sheets API──┐
                                                              ├─> スプレッドシート（transactions / categories / meta）
Google Apps Script (gas/) ──15分おき newer_than:3d ───────────┘
```

| ファイル | 役割 |
|---|---|
| `parser.js` | メール本文のパース・カテゴリ自動分類（**Pages と GAS で共通**） |
| `app.js` / `index.html` / `style.css` | 画面（GitHub Pages） |
| `config.js` | OAuth クライアント ID・検索条件 |
| `gas/Code.js` | GAS の定期取り込み・全件取り込み |
| `gas/Parser.js` | `parser.js` のコピー（`node scripts/sync-parser.mjs` で生成） |

## セットアップ

### 1. Google Cloud（OAuth クライアント）
1. Google Cloud Console でプロジェクトを作成し、**Gmail API / Google Sheets API / Google Drive API** を有効化
2. OAuth 同意画面：User Type「外部」、公開ステータスは「テスト」のまま、テストユーザーに自分を追加
   - スコープ：`gmail.readonly`、`drive.file`
3. 認証情報 → OAuth クライアント ID →「ウェブアプリケーション」
   - 承認済みの JavaScript 生成元：`https://<ユーザー名>.github.io`（ローカル確認用に `http://localhost:8000` も）
   - リダイレクト URI は不要（トークンフローのため）。クライアントシークレットも使わない
4. 発行されたクライアント ID を `config.js` の `clientId` に設定

> テスト状態の OAuth アプリでは、許可（リフレッシュ）が 7 日で失効します。アクセストークン自体も 1 時間で切れるので、切れたらボタン操作時にもう一度ログインを求められます。

### 2. GitHub Pages
リポジトリに push し、Settings → Pages で公開。ローカル確認は `python -m http.server 8000`。

初回ログイン時に、アプリがスプレッドシート「mailedger 家計簿」を作成します（`drive.file` スコープではアプリが作ったファイルしか触れないため、既存のスプシは使えません）。別の端末でログインしても同じスプシが自動で見つかります。

### 3. Google Apps Script
1. https://script.google.com で新規プロジェクト作成
2. `gas/Code.js`・`gas/Parser.js` の中身をそれぞれ同名のファイルとして貼り付け、`appsscript.json` も反映（エディタの設定で「appsscript.json を表示」をオン）
3. プロジェクトの設定 → スクリプトプロパティに `SPREADSHEET_ID` を追加（画面の ⋯ → 設定に表示される ID）
4. `setup` を一度実行 → 権限を許可 → 15 分トリガーが登録される

`clasp` を使う場合は `gas/` を rootDir にして `clasp push` すればよい。

## 使い方
- **取り込み** ボタン：新しいメールだけを取り込む（新しい順に検索し、取り込み済みだけのページが来たら止まる）
- **⋯ → 過去メールを全件取り込み**：初回用。50 件ずつ追記するので、途中で閉じても再実行で続きから
- GAS 側で全件取り込みしたい場合は `importAll` を実行（4.5 分ごとに区切り、自動で続きを予約。最初からやり直すときは `resetImportAll`）
- カテゴリのボタンをタップで手動修正。「ルールに追加」で categories シートにキーワードを足し、同じ利用先の未分類にも適用
- 「要確認のみ」で、金額不明・外貨・パース失敗の明細を一覧

## データ仕様
**transactions**：messageId / 受信日時 / 利用日 / 利用先 / 利用取引 / 金額 / 金額の元文字列 / カテゴリ / 取り込み元(web|gas)
- 日時は `yyyy-MM-dd HH:mm(:ss)` の文字列（日本時間）
- 取消・返品・返金（利用取引または件名に含まれる）は金額をマイナスに
- 外貨（例 `12.34 USD`）は円額が確定しないので金額を空欄にし、元文字列だけ残す
- パースできなかったメールも空欄の行として残す（再取得しないため、画面で要確認として表示）

**categories**：キーワード / カテゴリ。利用先にキーワードが含まれれば（大文字小文字・全角半角無視）上から順に最初に一致したカテゴリを付与。

**meta**：B1:C1 がロック（所有者 / 期限ミリ秒）。

### 重複防止
- GAS 同士：`LockService`
- GAS とブラウザ：meta シートのロック（書いて 1.5 秒後に読み直して確認）。ブラウザはロック内で ID 列を読み直してから追記
- 念のため、GAS は毎回ロック内で同じ messageId の重複行を削除

## パーサ
`parser.js` を変更したら：
```
node scripts/test-parser.cjs   # テスト
node scripts/sync-parser.mjs   # gas/Parser.js に反映 → GAS に貼り直す
```
対応形式：
- 新形式（HTML）：`ご利用日時：2026/12/10 12:12` → `APPLE.COM/BILL（買物）` → `210.00 JPY`
- 旧形式（テキスト）：`◇利用日：` `◇利用先：` `◇利用取引：` `◇利用金額：`
