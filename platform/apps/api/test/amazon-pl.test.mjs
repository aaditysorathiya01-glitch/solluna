// Amazon order-wise P&L: All Orders .txt + Transaction .csv → the shared lines (synthetic data only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const a = require('../dist/apps/api/src/reports/amazon-orders-pl.js');
const f = require('../dist/apps/api/src/reports/flipkart-orders-pl.js');

const H = 'amazon-order-id\tmerchant-order-id\tpurchase-date\tlast-updated-date\torder-status\tfulfillment-channel\tsku\tquantity';
const orders = [H,
  '111-1\t\t2026-10-05T10:00:00+00:00\t\tShipped - Delivered to Buyer\tMerchant\tA - 1\t2',
  '111-2\t\t2026-10-31T18:29:30+00:00\t\tShipped - Picked Up\tMerchant\tB - 1\t1', // 23:59 IST, still October
  '111-3\t\t2026-10-31T18:31:00+00:00\t\tShipped - Delivered to Buyer\tMerchant\tB - 1\t1', // November in IST
  '111-4\t\t2026-10-10T10:00:00+00:00\t\tCancelled\tMerchant\tA - 1\t0',
  '111-5\t\t2026-10-12T10:00:00+00:00\t\tShipped - Delivered to Buyer\tMerchant\tA - 1\t1',
].join('\n');
const head = '"date/time","settlement id","type","order id","Sku","description","quantity","marketplace","account type","fulfillment","order city","order state","order postal","product sales","shipping credits","gift wrap credits","promotional rebates","Total sales tax liable(GST before adjusting TCS)","TCS-CGST","TCS-SGST","TCS-IGST","TDS (Section 194-O)","selling fees","fba fees","other transaction fees","other","total","Transaction Status","Transaction Release Date"';
const row = (type, oid, sku, sales, tax, igst, sell, oth, other, total) => `"6 Oct 2026 4:23:54 pm UTC","1","${type}","${oid}","${sku}","x","1","amazon.in","x","Merchant","","","","${sales}","0","0","0","${tax}","0","0","${igst}","0","${sell}","0","${oth}","${other}","${total}","Released",""`;
const csv = ['"Includes Amazon Marketplace"', '"All amounts in INR"', head,
  row('Order', '111-1', 'A - 1', '200', '36', '-1', '-4.72', '0', '0', '230.28'),
  row('Shipping Services', '111-1', '', '0', '0', '0', '0', '-88.50', '0', '-88.50'),
  row('Order', '111-2', 'B - 1', '100', '18', '-0.5', '-4.72', '0', '0', '112.78'),
  row('Service Fee', '111-4', '', '0', '0', '0', '0', '-28.32', '0', '-28.32'),
  row('Order', '111-5', 'A - 1', '100', '18', '-0.5', '-4.72', '0', '0', '112.78'),
  row('Refund', '111-5', 'A - 1', '-100', '-18', '0.5', '2', '0', '0', '-115.5'),
  row('Transfer', '', '', '0', '0', '0', '0', '0', '-1,280.52', '-1,280.52'),
  row('Adjustment', '', '', '0', '0', '0', '0', '0', '140.89', '140.89'),
].join('\n');

test('Amazon files map to order lines whose components add up to Amazon\'s total', () => {
  const tx = a.parseAmazonTransactions(csv);
  assert.deepEqual(tx.unassigned.map((u) => u.type), ['Adjustment'], 'payouts are not costs; adjustments without an order are reported');
  const s = a.amazonToFlipkartShape(a.parseAmazonOrders(orders), tx);
  const lines = f.buildLines(f.storeLines(s.orders, s.settle, '2026-10'), f.suggestItem, () => null);
  assert.equal(lines.length, 4, 'the IST November order is left out');
  const by = Object.fromEntries(lines.map((l) => [l.orderId, l]));
  assert.equal(by['111-1'].sale, 236); // product sales + GST, like Flipkart's Sale Amount
  assert.equal(Math.round(by['111-1'].bank * 100) / 100, 141.78); // 230.28 − 88.50 shipping fee of the order
  assert.equal(by['111-2'].status, 'DELIVERED', 'settled "Shipped - Picked Up" is a kept order');
  assert.equal(by['111-4'].bucket, 'Cancelled');
  assert.equal(by['111-4'].bank, -28.32);
  assert.equal(by['111-5'].status, 'RETURNED');
  assert.equal(by['111-5'].bucket, 'Returned');
  assert.equal(Math.round(by['111-5'].bank * 100) / 100, -2.72);
  const total = lines.reduce((x, l) => x + l.bank, 0);
  assert.equal(Math.round(total * 100) / 100, Math.round((230.28 - 88.5 + 112.78 - 28.32 + 112.78 - 115.5) * 100) / 100);
});

test('file name gives the dates asked', () => {
  assert.deepEqual(a.rangeFromName('2026Oct1-2026Nov20CustomUnifiedTransaction.csv'), { from: '2026-10-01', to: '2026-11-20' });
});

test('a credit without an order ID that exactly reverses one order charge goes back to that order', () => {
  const tx = a.parseAmazonTransactions(csv.replace(row('Service Fee', '111-4', '', '0', '0', '0', '0', '-28.32', '0', '-28.32'), row('Service Fee', '111-4', '', '0', '0', '0', '0', '-140.89', '0', '-140.89')));
  const s = a.amazonToFlipkartShape(a.parseAmazonOrders(orders), tx);
  assert.equal(tx.unassigned.length, 0, 'the matched credit is no longer unassigned');
  const lines = f.buildLines(f.storeLines(s.orders, s.settle, '2026-10'), f.suggestItem, () => null);
  const by = Object.fromEntries(lines.map((l) => [l.orderId, l]));
  assert.equal(Math.round(by['111-4'].bank * 100) / 100, 0, 'cancellation charge and its reversal cancel out');
});

test('an unmatched credit stays reported', () => {
  const tx = a.parseAmazonTransactions(csv);
  a.amazonToFlipkartShape(a.parseAmazonOrders(orders), tx);
  assert.deepEqual(tx.unassigned.map((u) => u.total), [140.89]);
});
