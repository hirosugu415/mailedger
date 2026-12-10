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
// Anthropic の領収書（Stripe 形式を想定）
const receipt = (amount) => `<html><body><table>
<tr><td>Receipt from Anthropic, PBC</td></tr>
<tr><td>${amount}</td></tr><tr><td>Paid December 1, 2026</td></tr>
<tr><td>Receipt number</td><td>2345-6789</td></tr>
<tr><td>Payment method</td><td>Visa - 1234</td></tr>
<tr><td>Dec 1 – Jan 1, 2027</td></tr>
<tr><td>Claude Pro</td><td>Qty 1</td><td>${amount}</td></tr>
<tr><td>Total</td><td>${amount}</td></tr>
<tr><td>Amount paid</td><td>${amount}</td></tr>
</table></body></html>`;
const RSUBJ = 'Your receipt from Anthropic, PBC #2345-6789';

t('Anthropic 領収書 円', () => {
  const r = P.parse(receipt('¥3,000'), RSUBJ);
  assert.deepStrictEqual([r.ok, r.usedAt, r.merchant, r.amount, r.amountRaw], [true, '2026-12-01', 'Anthropic Claude Pro', 3000, '¥3,000']);
});

t('Anthropic 領収書 ドル', () => {
  const r = P.parse(receipt('$20.00'), RSUBJ);
  assert.deepStrictEqual([r.ok, r.usedAt, r.amount, r.currency, r.amountRaw], [false, '2026-12-01', null, 'USD', '$20.00']);
});

t('Anthropic 領収書 toRow（カテゴリ既定・日付なしは受信日）', () => {
  const row = P.toRow('r1', new Date('2026-12-02T00:00:00Z'), '<p>Amount paid</p><p>¥3,000</p>', RSUBJ, [], 'gas');
  assert.deepStrictEqual([row[2], row[3], row[5], row[7]], ['2026-12-02', 'Anthropic', 3000, 'サブスク・アプリ']);
});

t('isTarget / parseAmount 記号', () => {
  assert.ok(P.isTarget('三井住友カード <statement@vpass.ne.jp>', 'ご利用のお知らせ'));
  assert.ok(P.isTarget('Anthropic <invoice@mail.anthropic.com>', RSUBJ));
  assert.ok(!P.isTarget('someone@example.com', 'hello'));
  assert.deepStrictEqual(P.parseAmount('-$5.00'), { amount: null, currency: 'USD', value: -5 });
  assert.deepStrictEqual(P.parseAmount('￥1,234'), { amount: 1234, currency: 'JPY', value: 1234 });
});

console.log(`${n} tests passed`);
