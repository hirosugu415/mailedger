// node scripts/test-parser.cjs
const P = require('../parser.js');
const assert = require('assert');
let n = 0;
function t(name, fn) { fn(); n++; console.log('ok', name); }

const htmlNew = `<html><head><style>p{}</style></head><body>
<table><tr><td>ヒロ 様</td></tr></table>
<p>いつも三井住友カードをご利用いただきありがとうございます。<br>三井住友カードＶＩＳＡ（ＮＬ）についてカードの利用内容をお知らせします。</p>
<div>ご利用内容</div>
<table><tr><td><div>ご利用日時：2026/12/10 12:12</div>
<div><a href="https://example.com">APPLE.COM/BILL</a>（買物）</div></td>
<td>210.00&nbsp;JPY</td></tr></table>
<p>本メールはカードご利用の承認照会に基づく通知であり…</p></body></html>`;

t('新形式 HTML', () => {
  const r = P.parse(htmlNew, 'ご利用のお知らせ【三井住友カード】');
  assert.deepStrictEqual(
    [r.ok, r.usedAt, r.merchant, r.txType, r.amount, r.amountRaw, r.isCancel],
    [true, '2026-12-10 12:12', 'APPLE.COM/BILL', '買物', 210, '210.00 JPY', false]);
});

t('新形式 外貨', () => {
  const r = P.parse(htmlNew.replace('210.00&nbsp;JPY', '12.34 USD'), '');
  assert.strictEqual(r.amount, null);
  assert.strictEqual(r.currency, 'USD');
  assert.strictEqual(r.amountRaw, '12.34 USD');
  assert.strictEqual(r.ok, false);
});

t('新形式 取消', () => {
  const r = P.parse(htmlNew.replace('（買物）', '（取消）'), '');
  assert.strictEqual(r.amount, -210);
  assert.strictEqual(r.isCancel, true);
});

t('旧形式 テキスト', () => {
  const r = P.parse(`ヒロ様\n◇利用日：2024/03/05 08:01\n◇利用先：セブン－イレブン\n◇利用取引：買物\n◇利用金額：1,234円\n`, '');
  assert.deepStrictEqual([r.ok, r.usedAt, r.merchant, r.txType, r.amount], [true, '2024-03-05 08:01', 'セブン-イレブン', '買物', 1234]);
});

t('金額が読めない', () => {
  const r = P.parse('ご利用日時：2026/12/10 12:12\nFOO\n???', '');
  assert.strictEqual(r.amount, null);
  assert.strictEqual(r.ok, false);
});

t('classify / toRow', () => {
  const row = P.toRow('abc', new Date('2026-12-10T03:14:00Z'), htmlNew, '', P.DEFAULT_CATEGORIES, 'web');
  assert.deepStrictEqual(row, ['abc', '2026-12-10 12:14:00', '2026-12-10 12:12', 'APPLE.COM/BILL', '買物', 210, '210.00 JPY', 'サブスク・アプリ', 'web']);
});
console.log(`${n} tests passed`);
