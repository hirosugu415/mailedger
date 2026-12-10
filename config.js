// mailedger 設定
// Google Cloud Console で作成した「ウェブアプリケーション」の OAuth クライアント ID を入れる。
// （クライアント ID は公開されても問題ない値。クライアントシークレットは使わない）
window.MAILEDGER_CONFIG = {
  clientId: '892695616451-f9nf1kjn9m1va26o9jpbh2h4n8e6p7v4.apps.googleusercontent.com',
  query: 'from:vpass.ne.jp subject:ご利用のお知らせ',
  spreadsheetName: 'mailedger 家計簿'
};
