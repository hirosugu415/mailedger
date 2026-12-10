/**
 * mailedger 共通パーサ
 *
 * ブラウザ（GitHub Pages）と Google Apps Script の両方で同じファイルを使う。
 * - ブラウザ: <script src="parser.js"> でグローバル MailedgerParser を定義
 * - GAS     : このファイルを gas/Parser.js にコピーしてプロジェクトに追加
 *             （node scripts/sync-parser.mjs でコピーできる）
 * - Node    : require / import でテストに使用
 *
 * ここを直したら必ず sync-parser を実行して GAS 側にも反映すること。
 */
var MailedgerParser = (function () {
  'use strict';

  var HEADER = [
    'messageId', '受信日時', '利用日', '利用先', '利用取引',
    '金額', '金額の元文字列', 'カテゴリ', '取り込み元'
  ];

  // 列番号（0始まり）
  var COL = {
    messageId: 0, receivedAt: 1, usedAt: 2, merchant: 3, txType: 4,
    amount: 5, amountRaw: 6, category: 7, source: 8
  };

  var CANCEL_RE = /取消|取り消し|返品|返金|払戻|払い戻し|キャンセル/;

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  /** HTML メール本文をテキストに変換する（DOM 非依存。GAS でも動く） */
  function htmlToText(html) {
    var s = String(html);
    s = s.replace(/<!--[\s\S]*?-->/g, '');
    s = s.replace(/<(head|style|script|title)[^>]*>[\s\S]*?<\/\1>/gi, '');
    s = s.replace(/<br\s*\/?>/gi, '\n');
    s = s.replace(/<\/(p|div|tr|li|h[1-6]|table|tbody|thead|section|header|footer)>/gi, '\n');
    s = s.replace(/<(p|div|tr|li|h[1-6]|table)(\s[^>]*)?>/gi, '\n');
    s = s.replace(/<\/t[dh]>/gi, '\n');
    s = s.replace(/<[^>]+>/g, '');
    s = decodeEntities(s);
    return s;
  }

  function decodeEntities(s) {
    var named = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", yen: '¥', ensp: ' ', emsp: ' ', thinsp: ' ' };
    return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, function (m, e) {
      if (e.charAt(0) === '#') {
        var code = e.charAt(1).toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return isNaN(code) ? m : String.fromCharCode(code);
      }
      var v = named[e.toLowerCase()];
      return v === undefined ? m : v;
    });
  }

  /** 本文（HTML でもプレーンでも可）を、パースしやすい行配列に正規化 */
  function toLines(body) {
    var s = String(body || '');
    if (/<\/?(html|body|div|table|td|p|br|span|a)\b/i.test(s)) s = htmlToText(s);
    if (s.normalize) s = s.normalize('NFKC'); // 全角英数・記号を半角に
    return s.split(/\r?\n/)
      .map(function (l) { return l.replace(/[\s 　]+/g, ' ').trim(); })
      .filter(function (l) { return l.length > 0; });
  }

  /** 金額文字列 → { amount: number|null, currency: string|null } */
  function parseAmount(raw) {
    var s = String(raw || '');
    if (s.normalize) s = s.normalize('NFKC');
    s = s.replace(/[−‐－ー]/g, '-');
    var m = s.match(/(-?)\s*[¥\\]?\s*(\d[\d,]*(?:\.\d+)?)\s*(円|JPY|[A-Z]{3})?/);
    if (!m) return { amount: null, currency: null };
    var currency = m[3] === '円' || !m[3] ? 'JPY' : m[3];
    if (!m[3] && !/[¥\\]/.test(s)) currency = null; // 単位なしは不明扱い
    var num = parseFloat(m[2].replace(/,/g, ''));
    if (isNaN(num)) return { amount: null, currency: currency };
    if (m[1] === '-') num = -num;
    if (currency !== 'JPY') return { amount: null, currency: currency }; // 外貨は円額未確定
    return { amount: Math.round(num), currency: 'JPY' };
  }

  var DATE_RE = /(?:ご)?利用日(?:時)?\s*:\s*(\d{4})\s*[\/年.-]\s*(\d{1,2})\s*[\/月.-]\s*(\d{1,2})\s*日?(?:\s*(\d{1,2}):(\d{2}))?/;
  var AMOUNT_LINE_RE = /^[-−]?\s*[¥\\]?\s*\d[\d,]*(?:\.\d+)?\s*(円|JPY|[A-Z]{3})$/;

  /**
   * メール本文をパースする。
   * @param {string} body    本文（HTML 可）
   * @param {string} subject 件名（取消判定の補助）
   * @return {{ok:boolean, usedAt:string, merchant:string, txType:string,
   *           amount:(number|null), amountRaw:string, currency:(string|null), isCancel:boolean}}
   */
  function parse(body, subject) {
    var lines = toLines(body);
    var r = { ok: false, usedAt: '', merchant: '', txType: '', amount: null, amountRaw: '', currency: null, isCancel: false };

    var dateIdx = -1;
    for (var i = 0; i < lines.length; i++) {
      var dm = lines[i].match(DATE_RE);
      if (dm) {
        r.usedAt = dm[1] + '-' + pad2(+dm[2]) + '-' + pad2(+dm[3]) + (dm[4] ? ' ' + pad2(+dm[4]) + ':' + dm[5] : '');
        dateIdx = i;
        break;
      }
    }

    var text = lines.join('\n');
    var mMerchant = text.match(/利用先\s*:\s*(.+)/);
    if (mMerchant) {
      // 旧形式（ラベル付き）: ◇利用先：XXX / ◇利用取引：買物 / ◇利用金額：1,234円
      r.merchant = mMerchant[1].trim();
      var mTx = text.match(/利用取引\s*:\s*(.+)/);
      if (mTx) r.txType = mTx[1].trim();
      var mAmt = text.match(/利用金額\s*:\s*(.+)/);
      if (mAmt) r.amountRaw = mAmt[1].trim();
    } else if (dateIdx >= 0) {
      // 新形式: 「ご利用日時：…」の後に 利用先(取引) と 金額行が続く
      var block = [];
      for (var j = dateIdx + 1; j < lines.length && j <= dateIdx + 6; j++) {
        if (AMOUNT_LINE_RE.test(lines[j])) { r.amountRaw = lines[j]; break; }
        block.push(lines[j]);
      }
      var joined = block.join(' ').trim();
      var mt = joined.match(/^(.*?)\s*\(([^()]*)\)\s*$/);
      if (mt) { r.merchant = mt[1].trim(); r.txType = mt[2].trim(); }
      else r.merchant = joined;
    }

    if (r.amountRaw) {
      var a = parseAmount(r.amountRaw);
      r.amount = a.amount;
      r.currency = a.currency;
    }

    r.isCancel = CANCEL_RE.test(r.txType) || CANCEL_RE.test(String(subject || ''));
    if (r.isCancel && typeof r.amount === 'number' && r.amount > 0) r.amount = -r.amount;

    r.ok = !!(r.usedAt && r.merchant && typeof r.amount === 'number');
    return r;
  }

  /** 利用先にキーワードが含まれていればカテゴリを返す（大文字小文字・全半角を無視） */
  function classify(merchant, rules) {
    var m = norm(merchant);
    if (!m) return '';
    for (var i = 0; i < (rules || []).length; i++) {
      var kw = norm(rules[i][0]);
      if (kw && m.indexOf(kw) >= 0) return String(rules[i][1] || '');
    }
    return '';
  }

  function norm(s) {
    s = String(s || '');
    if (s.normalize) s = s.normalize('NFKC');
    return s.toUpperCase().trim();
  }

  /** Date → 'yyyy-MM-dd HH:mm:ss'（日本時間） */
  function formatJst(date) {
    var d = new Date(date.getTime() + 9 * 3600 * 1000);
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()) + ' ' +
      pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds());
  }

  /** スプレッドシートに書く1行を作る */
  function toRow(messageId, receivedAt, body, subject, rules, source) {
    var p = parse(body, subject);
    return [
      messageId,
      formatJst(receivedAt),
      p.usedAt,
      p.merchant,
      p.txType,
      typeof p.amount === 'number' ? p.amount : '',
      p.amountRaw,
      classify(p.merchant, rules),
      source
    ];
  }

  var DEFAULT_CATEGORIES = [
    ['APPLE.COM', 'サブスク・アプリ'],
    ['GOOGLE', 'サブスク・アプリ'],
    ['NETFLIX', 'サブスク・アプリ'],
    ['SPOTIFY', 'サブスク・アプリ'],
    ['AMAZON', '通販'],
    ['楽天', '通販'],
    ['セブン', 'コンビニ'],
    ['ローソン', 'コンビニ'],
    ['ファミリーマート', 'コンビニ'],
    ['スターバックス', 'カフェ・外食'],
    ['マクドナルド', 'カフェ・外食'],
    ['JR', '交通'],
    ['モバイルSUICA', '交通'],
    ['ENEOS', '車・ガソリン'],
    ['電力', '光熱費'],
    ['東京ガス', '光熱費']
  ];

  return {
    HEADER: HEADER,
    COL: COL,
    DEFAULT_CATEGORIES: DEFAULT_CATEGORIES,
    htmlToText: htmlToText,
    toLines: toLines,
    parseAmount: parseAmount,
    parse: parse,
    classify: classify,
    formatJst: formatJst,
    toRow: toRow
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = MailedgerParser;
