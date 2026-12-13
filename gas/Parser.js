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

  var SYMBOL_CURRENCY = { 'US$': 'USD', '$': 'USD', '¥': 'JPY', '€': 'EUR', '£': 'GBP' };

  /** 金額文字列 → { amount: 円額|null, currency: 通貨|null, value: 元の数値|null } */
  function parseAmount(raw) {
    var s = String(raw || '');
    if (s.normalize) s = s.normalize('NFKC');
    s = s.replace(/[−‐－ー]/g, '-');
    var m = s.match(/(-?)\s*(US\$|\$|¥|\\|€|£)?\s*(-?)\s*(\d[\d,]*(?:\.\d+)?)\s*(円|JPY|[A-Z]{3})?/);
    if (!m) return { amount: null, currency: null };
    var sym = m[2] === '\\' ? '¥' : m[2];
    var currency = m[5] ? (m[5] === '円' ? 'JPY' : m[5]) : (sym ? SYMBOL_CURRENCY[sym] : null); // 単位なしは不明扱い
    var num = parseFloat(m[4].replace(/,/g, ''));
    if (isNaN(num)) return { amount: null, currency: currency, value: null };
    if (m[1] === '-' || m[3] === '-') num = -num;
    if (currency !== 'JPY') return { amount: null, currency: currency, value: num }; // 外貨は円額未確定
    return { amount: Math.round(num), currency: 'JPY', value: num };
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
    if (ANTHROPIC_SUBJECT_RE.test(String(subject || ''))) return parseReceipt(lines, subject);
    if (lines.some(function (l) { return JCB_LABEL_RE.test(l); })) return parseJcb(lines, subject);
    var r ={ ok: false, usedAt: '', merchant: '', txType: '', amount: null, amountRaw: '', currency: null, isCancel: false };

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

  // ---------------- JCB（JCBカード／ショッピングご利用のお知らせ） ----------------
  // 【ご利用日時(日本時間)】 2026/12/12 20:17
  // 【ご利用金額】 6,578円
  // 【ご利用先】 ダイニーキヤツシユレス
  // ラベルと値が別の行（HTML の別セル）になっていても読めるようにする。

  var JCB_SUBJECT_RE = /ショッピングご利用のお知らせ/;
  var JCB_LABEL_RE = /^【ご利用先】/;

  function jcbValue(lines, labelRe) {
    for (var i = 0; i < lines.length; i++) {
      var m = lines[i].match(labelRe);
      if (!m) continue;
      var v = lines[i].slice(m[0].length).replace(/^\s*[:：]?\s*/, '').trim();
      return v || String(lines[i + 1] || '').trim();
    }
    return '';
  }

  function parseJcb(lines, subject) {
    var r = { ok: false, usedAt: '', merchant: '', txType: '買物', amount: null, amountRaw: '', currency: null, isCancel: false };
    var d = jcbValue(lines, /^【ご利用日時(?:\([^)]*\))?】/)
      .match(/(\d{4})\s*[\/年.-]\s*(\d{1,2})\s*[\/月.-]\s*(\d{1,2})\s*日?(?:\s*(\d{1,2}):(\d{2}))?/);
    if (d) r.usedAt = d[1] + '-' + pad2(+d[2]) + '-' + pad2(+d[3]) + (d[4] ? ' ' + pad2(+d[4]) + ':' + d[5] : '');
    r.merchant = jcbValue(lines, /^【ご利用先】/);
    r.amountRaw = jcbValue(lines, /^【ご利用金額】/);
    if (r.amountRaw) {
      var a = parseAmount(r.amountRaw);
      r.amount = a.amount;
      r.currency = a.currency;
    }
    r.isCancel = CANCEL_RE.test(String(subject || ''));
    if (r.isCancel) r.txType = '取消';
    if (r.isCancel && typeof r.amount === 'number' && r.amount > 0) r.amount = -r.amount;
    r.ok = !!(r.usedAt && r.merchant && typeof r.amount === 'number');
    return r;
  }

  // ---------------- Anthropic の領収書メール（Your receipt from Anthropic） ----------------

  var ANTHROPIC_SUBJECT_RE = /receipt from Anthropic/i;
  var MONEY_RE = /-?\s*(?:US\$|\$|¥|€|£)\s*-?\d[\d,]*(?:\.\d+)?|-?\d[\d,]*(?:\.\d+)?\s*(?:JPY|USD|EUR|GBP|円)/;
  var MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

  /** 'December 1, 2026' / '1 Dec 2026' / '2026年12月1日' / '2026-12-01' → 'yyyy-MM-dd' */
  function parseAnyDate(s) {
    var m = s.match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/i);
    if (m) return m[3] + '-' + pad2(MONTHS[m[1].toLowerCase()]) + '-' + pad2(+m[2]);
    m = s.match(/\b(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?,?\s+(\d{4})/i);
    if (m) return m[3] + '-' + pad2(MONTHS[m[2].toLowerCase()]) + '-' + pad2(+m[1]);
    m = s.match(/(\d{4})\s*[年\/-]\s*(\d{1,2})\s*[月\/-]\s*(\d{1,2})/);
    if (m) return m[1] + '-' + pad2(+m[2]) + '-' + pad2(+m[3]);
    return '';
  }

  function parseReceipt(lines, subject) {
    var r = { ok: false, kind: 'receipt', usedAt: '', merchant: 'Anthropic', txType: '買物', amount: null, amountRaw: '',
      currency: null, isCancel: /refund|返金/i.test(String(subject || '')), defaultCategory: 'サブスク・アプリ' };
    var i;

    // 支払日：「Date paid」などのラベルの行か次の行。なければ本文中の最初の日付
    for (i = 0; i < lines.length && !r.usedAt; i++) {
      if (/date paid|paid on|^paid\b|支払日|お支払い日/i.test(lines[i])) r.usedAt = parseAnyDate(lines[i]) || parseAnyDate(lines[i + 1] || '');
    }
    for (i = 0; i < lines.length && !r.usedAt; i++) r.usedAt = parseAnyDate(lines[i]);

    // 金額：Amount paid → 支払額 → Total → 合計 → 本文中の最初の金額 の順に探す
    var labels = [/^amount paid\b/i, /^(お)?支払(い)?(金)?額/, /^total\b/i, /^合計/];
    for (var k = 0; k < labels.length && !r.amountRaw; k++) {
      for (i = 0; i < lines.length; i++) {
        if (!labels[k].test(lines[i])) continue;
        var mm = lines[i].replace(labels[k], '').match(MONEY_RE) || (lines[i + 1] || '').match(MONEY_RE);
        if (mm) { r.amountRaw = mm[0].replace(/\s+/g, ' ').trim(); break; }
      }
    }
    for (i = 0; i < lines.length && !r.amountRaw; i++) {
      var m2 = lines[i].match(MONEY_RE);
      if (m2) r.amountRaw = m2[0].trim();
    }

    // プラン名（例：Claude Pro）を利用先に添える
    for (i = 0; i < lines.length; i++) {
      var plan = lines[i].match(/\bClaude\s+(?:Pro|Max|Team|Enterprise)\b(?:\s*\(?\d+x\)?)?/i);
      if (plan) { r.merchant = 'Anthropic ' + plan[0].trim(); break; }
    }

    if (r.amountRaw) {
      var a = parseAmount(r.amountRaw);
      r.amount = a.amount;
      r.currency = a.currency;
    }
    if (r.isCancel && typeof r.amount === 'number' && r.amount > 0) r.amount = -r.amount;
    r.ok = !!(r.usedAt && typeof r.amount === 'number');
    return r;
  }

  /** 取り込み対象のメールか（GAS でスレッド内の別メールを除くのに使う） */
  function isTarget(from, subject) {
    var subj = String(subject || '');
    if (subj.normalize) subj = subj.normalize('NFKC');
    return /vpass\.ne\.jp|jcb\.co\.jp/i.test(String(from || '')) ||
      ANTHROPIC_SUBJECT_RE.test(subj) || JCB_SUBJECT_RE.test(subj);
  }

  /**
   * Gmail の検索条件（Pages と GAS で共通）
   * JCB は iCloud などから転送されて差出人が変わることがあるので、件名だけで探す。
   */
  var DEFAULT_QUERY = '(from:vpass.ne.jp subject:ご利用のお知らせ) OR subject:"Your receipt from Anthropic"' +
    ' OR subject:"ショッピングご利用のお知らせ"';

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
    var received = formatJst(receivedAt);
    if (!p.usedAt && p.kind === 'receipt') p.usedAt = received.slice(0, 10);
    return [
      messageId,
      received,
      p.usedAt,
      p.merchant,
      p.txType,
      typeof p.amount === 'number' ? p.amount : '',
      p.amountRaw,
      classify(p.merchant, rules) || p.defaultCategory || '',
      source
    ];
  }

  var DEFAULT_CATEGORIES = [
    ['APPLE.COM', 'サブスク・アプリ'],
    ['ANTHROPIC', 'サブスク・アプリ'],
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
    toRow: toRow,
    isTarget: isTarget,
    DEFAULT_QUERY: DEFAULT_QUERY
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = MailedgerParser;
