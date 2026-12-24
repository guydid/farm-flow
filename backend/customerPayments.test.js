// בדיקות לתשלומי לקוחות: תשלום אחד ששויך לכמה תעודות שקילה, כולל סגירה חלקית וביטול.
//   node --test backend/customerPayments.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { makeCustomerPaymentsCore, OPENING } = require('./customerPayments');
const { makeStateGuards } = require('./stateGuards');

let Database;
try { Database = require('better-sqlite3'); new Database(':memory:').close(); }
catch { Database = require('node:sqlite').DatabaseSync; }

const FARM = 'farm-1', OTHER = 'farm-2';

function setup() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE entities (id TEXT NOT NULL, entity_type TEXT NOT NULL, farm_id TEXT, data TEXT NOT NULL DEFAULT '{}',
    created_at TEXT, updated_at TEXT, PRIMARY KEY (id, entity_type));`);
  const NOW = () => '2026-11-29T08:00:00.000Z';
  const put = (type, id, data, farmId = FARM) => db.prepare('INSERT INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, type, farmId, JSON.stringify(data), NOW(), NOW());
  put('customers', 'cus-1', { name: 'לקוח א' });
  put('customers', 'cus-2', { name: 'לקוח ב' });
  put('weighing_certificates', 'c1', { customer_id: 'cus-1', date: '2026-11-01', total_amount: 1000 });
  put('weighing_certificates', 'c2', { customer_id: 'cus-1', date: '2026-11-05', total_amount: 500, payments: [{ id: 'own', amount: 100 }] });
  put('weighing_certificates', 'c3', { customer_id: 'cus-2', date: '2026-11-06', total_amount: 300 });
  put('weighing_certificates', 'cx', { customer_id: 'cus-1', date: '2026-11-06', total_amount: 300 }, OTHER);
  const core = makeCustomerPaymentsCore({ db, uuidv4: () => crypto.randomUUID(), NOW });
  const cert = (id) => JSON.parse(db.prepare("SELECT data FROM entities WHERE entity_type = 'weighing_certificates' AND id = ?").get(id).data);
  return { db, core, cert };
}

test('תשלום אחד סוגר תעודה במלואה ואת השנייה חלקית', () => {
  const { core, cert } = setup();
  const p = core.createPayment(FARM, 'tester', { customer_id: 'cus-1', amount: 1200, date: '2026-11-29', method: 'check', reference: '123',
    allocations: [{ certificate_id: 'c1', amount: 1000 }, { certificate_id: 'c2', amount: 200 }] });
  assert.equal(p.allocated_amount, 1200);
  assert.equal(p.unallocated_amount, 0);
  const c1 = cert('c1'), c2 = cert('c2');
  assert.deepEqual([c1.paid_amount, c1.balance_due, c1.payment_status], [1000, 0, 'paid']);
  assert.deepEqual([c2.paid_amount, c2.balance_due, c2.payment_status], [300, 200, 'partial']);
  assert.equal(c2.payments.filter(x => x.customer_payment_id === p.id).length, 1);
  assert.equal(c2.payments.find(x => x.customer_payment_id === p.id).reference, '123');
});

test('ביטול תשלום מחזיר את היתרות ומשאיר תשלומים אחרים', () => {
  const { core, cert, db } = setup();
  const p = core.createPayment(FARM, 't', { customer_id: 'cus-1', amount: 1200, allocations: [{ certificate_id: 'c1', amount: 1000 }, { certificate_id: 'c2', amount: 200 }] });
  const r = core.deletePayment(FARM, 't', p.id);
  assert.equal(r.certificates_updated, 2);
  assert.deepEqual([cert('c1').balance_due, cert('c1').payment_status], [1000, 'unpaid']);
  assert.deepEqual(cert('c2').payments.map(x => x.id), ['own']);
  assert.equal(cert('c2').balance_due, 400);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM entities WHERE entity_type = 'customer_payments'").get().n, 0);
});

test('סכום שלא שויך נשמר כזכות', () => {
  const { core } = setup();
  const p = core.createPayment(FARM, 't', { customer_id: 'cus-1', amount: 1500, allocations: [{ certificate_id: 'c1', amount: 1000 }] });
  assert.equal(p.unallocated_amount, 500);
});

test('ולידציות: לקוח אחר, משק אחר, מעל היתרה, מעל סכום התשלום — ושום דבר לא נכתב', () => {
  const { core, cert } = setup();
  assert.throws(() => core.createPayment(FARM, 't', { customer_id: 'cus-1', amount: 300, allocations: [{ certificate_id: 'c3', amount: 300 }] }), /לקוח אחר/);
  assert.throws(() => core.createPayment(FARM, 't', { customer_id: 'cus-1', amount: 300, allocations: [{ certificate_id: 'cx', amount: 300 }] }), /לא נמצאה/);
  assert.throws(() => core.createPayment(FARM, 't', { customer_id: 'cus-1', amount: 900, allocations: [{ certificate_id: 'c2', amount: 450 }] }), /גבוה מהיתרה/);
  assert.throws(() => core.createPayment(FARM, 't', { customer_id: 'cus-1', amount: 500, allocations: [{ certificate_id: 'c1', amount: 600 }] }), /גבוה מסכום התשלום/);
  assert.throws(() => core.createPayment(FARM, 't', { customer_id: 'cus-1', amount: 0 }), /גדול מאפס/);
  assert.equal(cert('c1').payments, undefined);
});

test('stateGuards: שורות תשלום לקוח לא נמחקות בעריכה רגילה, ותעודה משויכת לא נמחקת', () => {
  const { core, cert } = setup();
  core.createPayment(FARM, 't', { customer_id: 'cus-1', amount: 300, allocations: [{ certificate_id: 'c2', amount: 300 }] });
  const g = makeStateGuards({ procurement: null, NOW: () => '2026-11-29T08:00:00.000Z' });
  const existing = { id: 'c2', ...cert('c2') };
  const d = g.onUpdate('weighing_certificates', existing, { ...existing, payments: [] }, { via: 'rest' });
  assert.equal(d.payments.length, 1);
  assert.ok(d.payments[0].customer_payment_id);
  assert.equal(d.balance_due, 200);
  assert.throws(() => g.onDelete('weighing_certificates', { farm_id: FARM }, existing, { via: 'rest' }), /תשלום לקוח/);
  assert.throws(() => g.onCreate('customer_payments', { amount: 1 }, { via: 'rest' }), /תשלום לקוח/);
  assert.throws(() => g.onCreate('customer_payments', { amount: 1 }, { via: 'mcp' }), /תשלום לקוח/);
});

test('שיוך מחדש של תשלום קיים: זכות משויכת לתעודה, שינוי סכום והסרה', () => {
  const { core, cert, db } = setup();
  const p = core.createPayment(FARM, 't', { customer_id: 'cus-1', amount: 1200 });
  assert.equal(p.unallocated_amount, 1200);
  // שיוך הזכות לשתי תעודות
  let r = core.setAllocations(FARM, 't', p.id, [{ certificate_id: 'c1', amount: 1000 }, { certificate_id: 'c2', amount: 200 }]);
  assert.deepEqual([r.allocated_amount, r.unallocated_amount], [1200, 0]);
  assert.equal(cert('c1').payment_status, 'paid');
  assert.equal(cert('c2').balance_due, 200);
  // שינוי: c2 עולה ל-400 (היתרה הזמינה לא סופרת את השורה הקיימת של התשלום הזה), c1 יורד ל-800
  r = core.setAllocations(FARM, 't', p.id, [{ certificate_id: 'c1', amount: 800 }, { certificate_id: 'c2', amount: 400 }]);
  assert.deepEqual([cert('c1').balance_due, cert('c2').balance_due, cert('c2').payment_status], [200, 0, 'paid']);
  assert.equal(cert('c2').payments.filter(x => x.customer_payment_id === p.id).length, 1);
  // הסרת c1
  r = core.setAllocations(FARM, 't', p.id, [{ certificate_id: 'c2', amount: 400 }]);
  assert.equal(r.unallocated_amount, 800);
  assert.equal(cert('c1').payment_status, 'unpaid');
  assert.equal((cert('c1').payments || []).length, 0);
  const rec = JSON.parse(db.prepare("SELECT data FROM entities WHERE entity_type = 'customer_payments' AND id = ?").get(p.id).data);
  assert.equal(rec.allocations.length, 1);
  assert.equal(rec.amount, 1200);
  // ולידציות
  assert.throws(() => core.setAllocations(FARM, 't', p.id, [{ certificate_id: 'c1', amount: 1000 }, { certificate_id: 'c2', amount: 400 }]), /גבוה מסכום התשלום/);
  assert.throws(() => core.setAllocations(FARM, 't', p.id, [{ certificate_id: 'c3', amount: 100 }]), /לקוח אחר/);
  assert.throws(() => core.setAllocations(FARM, 't', 'nope', []), /לא נמצא/);
  // ביטול אחרי שיוך מחדש מנקה הכל
  core.deletePayment(FARM, 't', p.id);
  assert.equal(cert('c2').balance_due, 400);
});

test('יתרת פתיחה: תשלום נסגר מול יתרת הפתיחה של הלקוח, עד גובה מה שנשאר', () => {
  const { core, cert, db } = setup();
  db.prepare("UPDATE entities SET data = ? WHERE entity_type = 'customers' AND id = 'cus-1'").run(JSON.stringify({ name: 'לקוח א', opening_balance: 700, opening_balance_date: '2026-01-01' }));
  const p1 = core.createPayment(FARM, 't', { customer_id: 'cus-1', amount: 1000, allocations: [{ certificate_id: OPENING, amount: 500 }, { certificate_id: 'c1', amount: 500 }] });
  assert.equal(p1.allocations.find(a => a.certificate_id === OPENING).certificate_number, 'יתרת פתיחה');
  assert.equal(cert('c1').balance_due, 500);
  // נשארו 200 ביתרת הפתיחה
  assert.throws(() => core.createPayment(FARM, 't', { customer_id: 'cus-1', amount: 300, allocations: [{ certificate_id: OPENING, amount: 300 }] }), /יתרת הפתיחה/);
  const p2 = core.createPayment(FARM, 't', { customer_id: 'cus-1', amount: 200, allocations: [{ certificate_id: OPENING, amount: 200 }] });
  // עריכת p1: היתרה הזמינה לא סופרת את p1 עצמו (500), אבל כן את p2 (200) → מקסימום 500
  assert.throws(() => core.setAllocations(FARM, 't', p1.id, [{ certificate_id: OPENING, amount: 600 }]), /יתרת הפתיחה/);
  const r = core.setAllocations(FARM, 't', p1.id, [{ certificate_id: OPENING, amount: 500 }]);
  assert.equal(r.unallocated_amount, 500);
  assert.equal((cert('c1').payments || []).length, 0);
  // ביטול לא נוגע בתעודות ולא נופל
  core.deletePayment(FARM, 't', p2.id);
  core.deletePayment(FARM, 't', p1.id);
  // לקוח בלי יתרת פתיחה
  assert.throws(() => core.createPayment(FARM, 't', { customer_id: 'cus-2', amount: 10, allocations: [{ certificate_id: OPENING, amount: 10 }] }), /יתרת הפתיחה/);
});

test('עריכת תשלום: השדות מתעדכנים גם בתעודות, ושינוי סכום נבדק מול השיוך', () => {
  const { core, cert } = setup();
  const p = core.createPayment(FARM, 't', { customer_id: 'cus-1', amount: 1000, date: '2026-05-01', method: 'cash', allocations: [{ certificate_id: 'c1', amount: 1000 }] });
  const r = core.updatePayment(FARM, 't', p.id, { amount: 1500, date: '2026-05-03', method: 'bank_transfer', reference: '77', notes: 'תוקן' });
  assert.deepEqual([r.amount, r.date, r.method, r.reference, r.allocated_amount, r.unallocated_amount], [1500, '2026-05-03', 'bank_transfer', '77', 1000, 500]);
  const row = cert('c1').payments.find(x => x.customer_payment_id === p.id);
  assert.deepEqual([row.amount, row.date, row.method, row.reference, row.notes], [1000, '2026-05-03', 'bank_transfer', '77', 'תוקן']);
  assert.equal(cert('c1').payments.length, 1);
  assert.throws(() => core.updatePayment(FARM, 't', p.id, { amount: 900 }), /גבוה מסכום התשלום/);
  assert.throws(() => core.updatePayment(FARM, 't', p.id, { amount: 0 }), /גדול מאפס/);
  core.updatePayment(FARM, 't', p.id, { amount: 900, allocations: [{ certificate_id: 'c1', amount: 900 }] });
  assert.equal(cert('c1').balance_due, 100);
});

const count = (db, type) => db.prepare('SELECT COUNT(*) n FROM entities WHERE entity_type = ?').get(type).n;

test('תשלום שבוטל עובר למבוטלים, ושחזור מחזיר אותו עם אותו מזהה ואותן יתרות', () => {
  const { core, cert, db } = setup();
  const p = core.createPayment(FARM, 't', { customer_id: 'cus-1', amount: 1300, date: '2026-11-20', method: 'check', reference: '77', allocations: [{ certificate_id: 'c1', amount: 1000 }, { certificate_id: 'c2', amount: 200 }] });
  core.deletePayment(FARM, 'mb', p.id);
  assert.deepEqual([count(db, 'customer_payments'), count(db, 'cancelled_customer_payments')], [0, 1]);
  assert.throws(() => core.restorePayment(OTHER, 't', p.id), /לא נמצא/);
  const r = core.restorePayment(FARM, 't', p.id);
  assert.equal(r.id, p.id);
  assert.deepEqual([r.dropped, r.unallocated_amount, r.reference, r.cancelled_at], [[], 100, '77', undefined]);
  assert.deepEqual([count(db, 'customer_payments'), count(db, 'cancelled_customer_payments')], [1, 0]);
  assert.deepEqual([cert('c1').payment_status, cert('c2').balance_due], ['paid', 200]);
  assert.equal(cert('c1').payments[0].customer_payment_id, p.id);
  core.deletePayment(FARM, 't', p.id); // אפשר לבטל ולשחזר שוב
  core.restorePayment(FARM, 't', p.id);
  assert.equal(cert('c1').payments.length, 1);
});

test('שחזור כשתעודה נמחקה או נסגרה בינתיים: ההפרש נשאר כזכות', () => {
  const { core, cert, db } = setup();
  const p = core.createPayment(FARM, 't', { customer_id: 'cus-1', amount: 1300, date: '2026-11-20', allocations: [{ certificate_id: 'c1', amount: 1000 }, { certificate_id: 'c2', amount: 300 }] });
  core.deletePayment(FARM, 't', p.id);
  db.prepare("DELETE FROM entities WHERE id = 'c1'").run();
  core.createPayment(FARM, 't', { customer_id: 'cus-1', amount: 250, date: '2026-11-21', allocations: [{ certificate_id: 'c2', amount: 250 }] });
  const r = core.restorePayment(FARM, 't', p.id);
  assert.deepEqual([r.allocated_amount, r.unallocated_amount], [150, 1150]);
  assert.deepEqual(r.dropped.map(d => [d.certificate_id, d.amount]), [['c1', 1000], ['c2', 150]]);
  assert.equal(cert('c2').balance_due, 0);
});

test('שחזור נעצר אם נרשם בינתיים תשלום זהה, אלא אם אישרו', () => {
  const { core, db } = setup();
  const body = { customer_id: 'cus-1', amount: 300, date: '2026-11-20', allocations: [{ certificate_id: 'c1', amount: 300 }] };
  const p = core.createPayment(FARM, 't', body);
  core.deletePayment(FARM, 't', p.id);
  core.createPayment(FARM, 't', body);
  assert.throws(() => core.restorePayment(FARM, 't', p.id), e => e.status === 409 && e.code === 'possible_duplicate');
  assert.equal(count(db, 'cancelled_customer_payments'), 1);
  core.restorePayment(FARM, 't', p.id, { force: true });
  assert.equal(count(db, 'customer_payments'), 2);
});

test('שחזור תשלום מול יתרת פתיחה, ורשימת המבוטלים חסומה לכתיבה ישירה', () => {
  const { core, db } = setup();
  db.prepare("UPDATE entities SET data = ? WHERE id = 'cus-1'").run(JSON.stringify({ name: 'לקוח א', opening_balance: 400 }));
  const p = core.createPayment(FARM, 't', { customer_id: 'cus-1', amount: 400, date: '2026-11-20', allocations: [{ certificate_id: OPENING, amount: 400 }] });
  core.deletePayment(FARM, 't', p.id);
  assert.deepEqual(core.restorePayment(FARM, 't', p.id).allocations.map(a => [a.certificate_id, a.amount]), [[OPENING, 400]]);
  const g = makeStateGuards({ procurement: null, NOW: () => '2026-11-29T08:00:00.000Z' });
  assert.throws(() => g.onDelete('cancelled_customer_payments', { farm_id: FARM }, {}, { via: 'rest' }), /תשלום לקוח/);
});

test('הסרת שיוך מתעודה אחת: התשלום נשאר, הסכום הופך לזכות, ואפשר לשייך מחדש', () => {
  const { core, cert, db } = setup();
  const p = core.createPayment(FARM, 't', { customer_id: 'cus-1', amount: 1200, date: '2026-11-20', allocations: [{ certificate_id: 'c1', amount: 1000 }, { certificate_id: 'c2', amount: 200 }] });
  // מחיר של תעודה אחרת ירד בינתיים — לא אמור לחסום
  db.prepare("UPDATE entities SET data = json_set(data, '$.total_amount', 150) WHERE id = 'c2'").run();
  const r = core.unlinkCertificate(FARM, 't', p.id, 'c1');
  assert.deepEqual([r.amount, r.allocated_amount, r.unallocated_amount], [1200, 200, 1000]);
  assert.deepEqual(r.allocations.map(a => a.certificate_id), ['c2']);
  assert.deepEqual([cert('c1').payments, cert('c1').balance_due, cert('c1').payment_status], [[], 1000, 'unpaid']);
  assert.deepEqual(cert('c2').payments.map(x => x.amount), [100, 200]);
  assert.equal(count(db, 'customer_payments'), 1);
  assert.throws(() => core.unlinkCertificate(FARM, 't', p.id, 'c1'), e => e.status === 404);
  assert.throws(() => core.unlinkCertificate(OTHER, 't', p.id, 'c2'), e => e.status === 404);
  core.unlinkCertificate(FARM, 't', p.id, 'c2');
  assert.deepEqual(cert('c2').payments.map(x => x.id), ['own']);
  core.setAllocations(FARM, 't', p.id, [{ certificate_id: 'c1', amount: 1000 }]);
  assert.equal(cert('c1').payment_status, 'paid');
});
