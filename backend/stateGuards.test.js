// בדיקות לגזירת תשלומים בתעודת שקילה (payments → paid_amount / balance_due / payment_status).
//   node --test backend/stateGuards.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeStateGuards } = require('./stateGuards');

const g = makeStateGuards({ procurement: null, NOW: () => '2026-11-29T10:00:00.000Z' });
const opts = { isAdmin: false, via: 'rest', by: 'tester' };

test('תעודה חדשה ללא תשלומים — לא שולם, יתרה = סה"כ', () => {
  const d = g.onCreate('weighing_certificates', { total_amount: 1000 }, opts);
  assert.deepEqual([d.paid_amount, d.balance_due, d.payment_status], [0, 1000, 'unpaid']);
  assert.deepEqual(d.payments, []);
});

test('תשלום חלקי ואז השלמה', () => {
  const existing = { id: 'c1', total_amount: 1000, payments: [] };
  let d = g.onUpdate('weighing_certificates', existing, { ...existing, payments: [{ id: 'p1', amount: '400.5', date: '2026-11-29' }] }, opts);
  assert.equal(d.payment_status, 'partial');
  assert.equal(d.paid_amount, 400.5);
  assert.equal(d.balance_due, 599.5);
  d = g.onUpdate('weighing_certificates', d, { ...d, payments: [...d.payments, { id: 'p2', amount: 599.5 }] }, opts);
  assert.deepEqual([d.paid_amount, d.balance_due, d.payment_status], [1000, 0, 'paid']);
});

test('שינוי סכום התעודה מעדכן את היתרה; תשלומי אפס מסוננים', () => {
  const existing = { id: 'c1', total_amount: 1000, payments: [{ id: 'p1', amount: 1000 }, { id: 'p0', amount: 0 }] };
  const d = g.onUpdate('weighing_certificates', existing, { ...existing, total_amount: 1250 }, opts);
  assert.equal(d.payments.length, 1);
  assert.deepEqual([d.balance_due, d.payment_status], [250, 'partial']);
});

test('תשלום עודף — יתרה שלילית, סטטוס שולם', () => {
  const d = g.onCreate('weighing_certificates', { total_amount: 100, payments: [{ id: 'p', amount: 120 }] }, opts);
  assert.deepEqual([d.balance_due, d.payment_status], [-20, 'paid']);
});
