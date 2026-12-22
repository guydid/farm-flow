// בדיקות לתשלומי חשבוניות ספקים ולניפוי מסמכים שאינם חשבונית.
//   node --test backend/supplierInvoices.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { makeSupplierInvoicesCore } = require('./supplierInvoices');
const { makeStateGuards } = require('./stateGuards');

let Database;
try { Database = require('better-sqlite3'); new Database(':memory:').close(); }
catch { Database = require('node:sqlite').DatabaseSync; }

const FARM = 'farm-1', OTHER = 'farm-2';
const NOW = () => '2026-12-20T08:00:00.000Z';
const opts = { isAdmin: false, via: 'rest', by: 'tester' };

function setup() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE entities (id TEXT NOT NULL, entity_type TEXT NOT NULL, farm_id TEXT, data TEXT NOT NULL DEFAULT '{}',
    created_at TEXT, updated_at TEXT, PRIMARY KEY (id, entity_type));`);
  const put = (type, id, data, farmId = FARM) => db.prepare('INSERT INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, type, farmId, JSON.stringify(data), NOW(), NOW());
  put('invoices', 'a', { total: 1000, date: '2026-11-03' });
  put('invoices', 'b', { total: 250.5, date: '2026-11-10' });
  put('invoices', 'credit', { total: -80, invoice_type: 'credit' });
  put('invoices', 'nototal', { total: null });
  put('invoices', 'x', { total: 70 }, OTHER);
  const get = (id, type = 'invoices') => { const r = db.prepare('SELECT data FROM entities WHERE entity_type = ? AND id = ?').get(type, id); return r && JSON.parse(r.data); };
  return { db, put, get, core: makeSupplierInvoicesCore({ db, uuidv4: () => crypto.randomUUID(), NOW }) };
}

test('תשלום חלקי, השלמה וביטול תשלום', () => {
  const { core, get } = setup();
  core.pay(FARM, 'דנה', { ids: ['a'], amount: 400, date: '2026-12-01', method: 'check', reference: '77' });
  assert.deepEqual([get('a').paid_amount, get('a').balance_due, get('a').payment_status], [400, 600, 'partial']);
  core.pay(FARM, 'דנה', { ids: ['a'] });
  assert.deepEqual([get('a').balance_due, get('a').payment_status, get('a').payments[1].amount], [0, 'paid', 600]);
  assert.equal(get('a').payments[0].reference, '77');
  core.removePayment(FARM, 'a', get('a').payments[0].id);
  assert.deepEqual([get('a').balance_due, get('a').payment_status], [400, 'partial']);
});

test('כמה חשבוניות: כל אחת נסגרת ביתרה שלה, מה שאין מה לשלם בו מדולג', () => {
  const { core, get } = setup();
  core.pay(FARM, '', { ids: ['a'] });
  const r = core.pay(FARM, '', { ids: ['a', 'b', 'credit', 'nototal', 'x'], use_invoice_date: true });
  assert.deepEqual(r.updated.map(u => u.id), ['b', 'credit']);
  assert.deepEqual(r.skipped.map(s => s.id), ['a', 'nototal', 'x']);
  assert.equal(get('b').payments[0].date, '2026-11-10');
  assert.deepEqual([get('credit').paid_amount, get('credit').payment_status], [80, 'paid']);
  assert.equal(get('x').payments, undefined);
});

test('סכום גבוה מהיתרה / אפס / סכום לכמה חשבוניות — נדחה בלי לכתוב', () => {
  const { core, get } = setup();
  assert.throws(() => core.pay(FARM, '', { ids: ['a'], amount: 1000.5 }), /גבוה מהיתרה/);
  assert.throws(() => core.pay(FARM, '', { ids: ['a'], amount: 0 }), /גדול מאפס/);
  assert.throws(() => core.pay(FARM, '', { ids: ['a', 'b'], amount: 5 }), /רק בחשבונית אחת/);
  assert.throws(() => core.pay(FARM, '', { ids: ['x'] }), /לא נמצאה/);
  assert.equal(get('a').payments, undefined);
});

test('ניפוי ושחזור: הרשומה נשמרת, הכלל שנלמד נמחק בשחזור, אי אפשר לשלם על מסמך שנופה', () => {
  const { core, get, put } = setup();
  put('gmail_ignore_rules', 'rule', { filename_pattern: '#.pdf' });
  core.exclude(FARM, 'דנה', 'a', { rule_id: 'rule' });
  assert.equal(get('a').not_invoice, true);
  assert.throws(() => core.pay(FARM, '', { ids: ['a'] }), /לא-חשבונית/);
  assert.throws(() => core.restore(OTHER, 'a'), /לא נמצאה/);
  core.restore(FARM, 'a');
  assert.equal('not_invoice' in get('a'), false);
  assert.equal(get('rule', 'gmail_ignore_rules'), undefined);
});

test('כתיבה גנרית לא נוגעת בתשלומים ובניפוי, ושינוי סכום מעדכן יתרה', () => {
  const g = makeStateGuards({ procurement: null, NOW });
  const existing = { id: 'a', total: 100, payments: [{ id: 'p', amount: 100 }], not_invoice: true };
  const d = g.onUpdate('invoices', existing, { ...existing, total: 150, payments: [], not_invoice: false, customer_id: 'c1' }, opts);
  assert.deepEqual([d.paid_amount, d.balance_due, d.payment_status, d.not_invoice, d.customer_id], [100, 50, 'partial', true, 'c1']);
  const c = g.onCreate('invoices', { total: 40, payments: [{ amount: 40 }], not_invoice: true }, opts);
  assert.deepEqual([c.payment_status, c.balance_due, 'not_invoice' in c], ['unpaid', 40, false]);
});
