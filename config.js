// mailedger 設定
// Google Cloud Console で作成した「ウェブアプリケーション」の OAuth クライアント ID を入れる。
// （クライアント ID は公開されても問題ない値。クライアントシークレットは使わない）
window.MAILEDGER_CONFIG = {
  clientId: '892695616451-f9nf1kjn9m1va26o9jpbh2h4n8e6p7v4.apps.googleusercontent.com',
  // query: '…',  // Gmail の検索条件を変えたいときだけ設定（既定は parser.js の DEFAULT_QUERY）
  spreadsheetName: 'mailedger 家計簿'
};
