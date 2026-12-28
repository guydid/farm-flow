// שליחת לקוחות ל-Maven: התוכנית הטהורה, והמסלולים מול Maven מדומה ו-SQLite בזיכרון.
//   node --test backend/mavenCustomers.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { planCustomersPush, buildCreateBody, resolveUpdate } = require('./mavenCustomers');

const M1 = { id: 'M1', name: 'שופרסל', identification: '510000000', email: 'a@example.com', emails: ['a@example.com', 'b@example.com'], cell_phone: '050-1112222', address: 'הרצל 10, תל אביב 6121001', city: 'תל אביב' };
const one = (l, r) => planCustomersPush([].concat(l), [].concat(r))[0];

test('new customer is created with an external id that prevents a second copy', () => {
  const l = { id: 'c1', name: ' חוות השרון ', phone: '03-1', email: '', address: 'חיפה' };
  assert.equal(one(l, M1).kind, 'create');
  assert.deepEqual(buildCreateBody(l), { name: 'חוות השרון', external_customer_id: 'c1', cell_phone: '03-1', address: 'חיפה' });
});

test('formatting differences are not conflicts', () => {
  const l = { id: 'c1', maven_id: 'M1', name: 'שופרסל', identification: '51-0000000', phone: '+972501112222', email: 'B@example.com', address: 'הרצל 10, תל אביב' };
  assert.equal(one(l, M1).kind, 'synced');
  // הפורמט שהמשיכה הקיימת שומרת: העיר מופיעה פעמיים
  assert.equal(one({ ...l, address: 'הרצל 10, תל אביב 6121001, תל אביב' }, M1).kind, 'synced');
});

test('empty Maven fields are filled; different ones wait for a decision', () => {
  const r = { ...M1, cell_phone: undefined };
  const i = one({ id: 'c1', name: 'שופרסל', phone: '052-9', address: 'יפו 3, חיפה' }, r);
  assert.equal(i.kind, 'update');
  assert.equal(i.link, true);
  assert.deepEqual(i.fills, [{ field: 'phone', value: '052-9' }]);
  assert.deepEqual(i.conflicts.map(c => c.field), ['address']);
  const filled = resolveUpdate(i, r, { fill: true });
  assert.deepEqual(filled.body, { id: 'M1', name: 'שופרסל', cell_phone: '052-9', email: 'a@example.com', emails: ['b@example.com'] });
  assert.deepEqual(filled.localPatch, { maven_id: 'M1' });
  const app = resolveUpdate(i, r, { choices: { address: 'app' } }).body;
  assert.equal(app.address, 'יפו 3');
  assert.equal(app.city, 'חיפה');
  assert.equal(app.cell_phone, undefined);
  const theirs = resolveUpdate(i, r, { choices: { address: 'maven' } });
  assert.equal(theirs.body, null);
  assert.equal(theirs.localPatch.address, 'הרצל 10, תל אביב 6121001');
  assert.deepEqual(resolveUpdate(i, r, {}), { body: null, localPatch: {} });
});

test('choosing the app email replaces the main one and keeps the others; landline stays a landline', () => {
  const r = { ...M1, cell_phone: undefined, phone_number: '03-5' };
  const i = one({ id: 'c1', maven_id: 'M1', name: 'שופרסל', email: 'new@example.com', phone: '03-6' }, r);
  const { body } = resolveUpdate(i, r, { choices: { email: 'app', phone: 'app' } });
  assert.equal(body.email, 'new@example.com');
  assert.deepEqual(body.emails, ['b@example.com']);
  assert.equal(body.phone_number, '03-6');
  assert.equal(body.cell_phone, undefined);
});

test('anything ambiguous is blocked and not sent', () => {
  const blocked = (l, r) => { const i = planCustomersPush([].concat(l), [].concat(r)).pop(); assert.equal(i.kind, 'blocked', JSON.stringify(i)); };
  blocked({ id: 'c', name: '' }, M1);
  blocked({ id: 'c', name: 'שופרסל', maven_id: 'GONE' }, M1);
  blocked({ id: 'c', name: 'שופרסל', identification: '999' }, M1);
  blocked({ id: 'c', name: 'אחר', email: 'b@example.com' }, M1);
  blocked({ id: 'c', name: 'שופרסל' }, [M1, { id: 'M2', name: 'שופרסל' }]);
  blocked([{ id: 'c', name: 'שופרסל בעמ', maven_id: 'M1' }, { id: 'd', name: 'שופרסל' }], M1);
  blocked([{ id: 'c', name: 'חדש' }, { id: 'd', name: ' חדש ' }], M1);
});

// ── המסלולים ──
function harness({ test_mode = false, role = 'owner', customers, remote }) {
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  db.exec('CREATE TABLE entities (id TEXT PRIMARY KEY, entity_type TEXT, farm_id TEXT, data TEXT, created_at TEXT, updated_at TEXT)');
  const put = (id, type, data) => db.prepare("INSERT INTO entities VALUES (?, ?, 'f1', ?, '', '')").run(id, type, JSON.stringify(data));
  put('cfg', 'maven_config', { enabled: true, api_key_enc: 'k', test_mode });
  customers.forEach(({ id, ...d }) => put(id, 'customers', d));
  const calls = [], routes = {}, fail = {};
  let n = 0;
  const app = new Proxy({}, { get: (_, m) => (path, ...h) => { routes[`${m} ${path}`] = h[h.length - 1]; } });
  require('./maven').registerMavenRoutes(app, {
    db, disableMavenScheduler: true, NOW: () => new Date().toISOString(), uuidv4: () => `u${++n}`,
    encryptSecret: x => x, decryptSecret: x => x, authMiddleware: null, UPLOADS_DIR: '/nonexistent',
    getUser: () => ({ id: 'u', full_name: 'בודק', farm_ids: ['f1'], current_farm_id: 'f1' }), getFarmMember: () => ({ role }),
    httpsRequest: async (o, buf) => {
      const b = JSON.parse(buf);
      calls.push({ path: o.path, body: b });
      if (fail[b.name]) return { status: 200, body: JSON.stringify(fail[b.name]) };
      const body = o.path.endsWith('searchCustomers') ? { status_code: '0', pages: 1, customers: remote } : { status_code: '0', id: b.id || `NEW-${b.name}` };
      return { status: 200, body: JSON.stringify(body) };
    },
  });
  const post = (p, body = {}) => new Promise(resolve => {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(d) { resolve({ code: this.code, ...d }); } };
    routes[`post /api/integrations/maven/customers-push/${p}`]({ user: { id: 'u' }, query: {}, body }, res);
  });
  const get = (id) => JSON.parse(db.prepare('SELECT data FROM entities WHERE id = ?').get(id).data);
  const set = (id, d) => db.prepare('UPDATE entities SET data = ? WHERE id = ?').run(JSON.stringify(d), id);
  return { post, get, set, fail, writes: () => calls.filter(c => !c.path.endsWith('searchCustomers')) };
}
const two = [{ id: 'c1', name: 'חדש' }, { id: 'c2', name: 'שופרסל', phone: '052-9' }];

test('preview writes nothing; apply sends only what was picked and stores the Maven id', async () => {
  const h = harness({ customers: two, remote: [{ id: 'M1', name: 'שופרסל' }] });
  const p = await h.post('preview');
  assert.deepEqual(p.items.map(i => i.kind), ['create', 'update']);
  assert.equal(h.writes().length, 0);
  assert.equal(h.get('c1').maven_id, undefined);
  const a = await h.post('apply', { token: p.token, items: [{ id: 'c1' }] });
  assert.equal(a.results[0].action, 'created');
  assert.equal(h.get('c1').maven_id, 'NEW-חדש');
  assert.equal(h.get('c2').maven_id, undefined);
  assert.equal(h.writes()[0].body.test, 0);
  await h.post('apply', { token: p.token, items: [{ id: 'c1' }] }); // לחיצה כפולה
  assert.equal(h.writes().length, 1);
  await h.post('apply', { token: p.token, items: [{ id: 'c2', fill: true }] });
  assert.equal(h.writes()[1].path, '/api/customers/updateCustomer');
  assert.equal(h.get('c2').maven_id, 'M1');
  const last = h.get('cfg').last_sync.customers_push;
  assert.deepEqual([last.created, last.updated], [1, 1]);
});

test('test mode calls Maven with test=1 and changes nothing here', async () => {
  const h = harness({ test_mode: true, customers: two, remote: [{ id: 'M1', name: 'שופרסל' }] });
  const p = await h.post('preview');
  const a = await h.post('apply', { token: p.token, items: [{ id: 'c1' }, { id: 'c2', fill: true }] });
  assert.equal(a.test_mode, true);
  assert.equal(h.writes().length, 2);
  assert.ok(h.writes().every(c => c.body.test === 1));
  assert.equal(h.get('c1').maven_id, undefined);
  assert.equal(h.get('c2').maven_id, undefined);
});

test('one failure does not stop the rest; edited customers and stale previews are refused', async () => {
  const h = harness({ customers: [{ id: 'c0', name: 'נכשל' }, ...two], remote: [] });
  h.fail['נכשל'] = { status_code: '6', status_description: 'bad email' };
  const p = await h.post('preview');
  h.set('c2', { name: 'שונה' });
  const a = await h.post('apply', { token: p.token, items: [{ id: 'c0' }, { id: 'c1' }, { id: 'c2' }] });
  assert.equal(a.results[0].error, 'bad email');
  assert.equal(a.results[1].action, 'created');
  assert.match(a.results[2].error, /השתנה/);
  assert.equal((await h.post('apply', { token: 'old', items: [{ id: 'c1' }] })).code, 409);
});

test('an inactive subscription stops the batch; workers cannot push', async () => {
  const h = harness({ customers: two, remote: [] });
  h.fail['חדש'] = { status_code: '63', status_description: 'x' };
  const p = await h.post('preview');
  const a = await h.post('apply', { token: p.token, items: [{ id: 'c1' }, { id: 'c2' }] });
  assert.ok(a.stopped);
  assert.equal(h.writes().length, 1);
  assert.equal((await harness({ role: 'worker', customers: two, remote: [] }).post('preview')).code, 403);
});
