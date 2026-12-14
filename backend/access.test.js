// Access-control tests against the real server.js over HTTP.
// The server runs from a temp copy (so uploads/ and the DB never touch the project),
// with better-sqlite3 swapped for Node's built-in node:sqlite — no native build needed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const jwt = require('jsonwebtoken');

const SECRET = 'test-only-secret';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const SHIM = `
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
class Database {
  constructor(file) { this.db = new DatabaseSync(file); this.depth = 0; this.db.exec('PRAGMA busy_timeout = 5000'); }
  pragma(s) { this.db.exec('PRAGMA ' + s); }
  exec(s) { this.db.exec(s); return this; }
  prepare(s) { const st = this.db.prepare(s); return { run: (...a) => st.run(...a), get: (...a) => st.get(...a), all: (...a) => st.all(...a) }; }
  transaction(fn) {
    return (...args) => {
      const sp = 'sp' + this.depth++;
      this.db.exec('SAVEPOINT ' + sp);
      try { const out = fn(...args); this.db.exec('RELEASE ' + sp); return out; }
      catch (e) { this.db.exec('ROLLBACK TO ' + sp + '; RELEASE ' + sp); throw e; }
      finally { this.depth--; }
    };
  }
}
const load = Module._load;
Module._load = function (request, ...rest) { return request === 'better-sqlite3' ? Database : load.call(this, request, ...rest); };
`;

let dir, proc, base, db, output = '';

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

async function startServer() {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot || '', TEMP: os.tmpdir(), TMPDIR: os.tmpdir(),
    PORT: String(port), JWT_SECRET: SECRET, DB_PATH: path.join(dir, 'test.db'),
    GOOGLE_CLIENT_ID: 'test-client', GOOGLE_CLIENT_SECRET: 'test-client-secret',
  };
  proc = spawn(process.execPath, ['-r', path.join(dir, 'shim.js'), path.join(dir, 'backend', 'server.js')], { env });
  proc.stdout.on('data', (d) => { output += d; });
  proc.stderr.on('data', (d) => { output += d; });
  for (let i = 0; i < 100; i++) {
    if (proc.exitCode !== null) break;
    try { if ((await fetch(`${base}/api/health`)).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server did not start:\n${output}`);
}
const stopServer = () => new Promise((resolve) => { if (proc.exitCode !== null) return resolve(); proc.once('exit', resolve); proc.kill(); });

const uploads = () => path.join(dir, 'backend', 'uploads');
const NOW = new Date().toISOString();

function addUser(id, farmRoles, extra = {}) {
  const farms = Object.keys(farmRoles);
  db.prepare('INSERT INTO users (id, email, password_hash, full_name, farm_ids, current_farm_id, field_worker) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, `${id}@example.test`, 'x', id, JSON.stringify(farms), farms[0] || null, extra.field_worker ? 1 : 0);
  for (const [farm, role] of Object.entries(farmRoles)) {
    db.prepare('INSERT INTO farm_members (id, farm_id, user_id, role) VALUES (?, ?, ?, ?)').run(`m_${farm}_${id}`, farm, id, role);
  }
}
function addRow(id, type, farmId, data = {}) {
  db.prepare('INSERT INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, type, farmId, JSON.stringify(data), NOW, NOW);
}
const count = (sql, ...args) => db.prepare(sql).get(...args).n;

const tokenFor = (id) => jwt.sign({ id, tv: 0 }, SECRET, { expiresIn: '1h' });
function call(user, method, url, { body, headers = {} } = {}) {
  return fetch(base + url, {
    method,
    headers: { ...(user ? { Authorization: `Bearer ${tokenFor(user)}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
}
const status = async (...args) => (await call(...args)).status;

test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-access-'));
  fs.mkdirSync(path.join(dir, 'backend', 'uploads'), { recursive: true });
  for (const f of fs.readdirSync(__dirname)) {
    if (f.endsWith('.js') && !f.endsWith('.test.js') && !f.startsWith('test_')) fs.copyFileSync(path.join(__dirname, f), path.join(dir, 'backend', f));
  }
  fs.symlinkSync(path.join(__dirname, 'node_modules'), path.join(dir, 'backend', 'node_modules'), 'junction');
  fs.writeFileSync(path.join(dir, 'shim.js'), SHIM);

  // First start creates the schema; then seed, add files that predate ownership records, restart.
  await startServer();
  db = new DatabaseSync(path.join(dir, 'test.db'));
  db.exec('PRAGMA busy_timeout = 5000');

  for (const f of ['farmA', 'farmB']) addRow(f, 'farms', null, { name: f });
  addUser('owner', { farmA: 'owner' });
  addUser('manager', { farmA: 'manager' });
  addUser('worker', { farmA: 'worker' });
  addUser('viewer', { farmA: 'viewer' });
  addUser('field', { farmA: 'worker' }, { field_worker: true });
  addUser('outsider', { farmB: 'owner' });

  addRow('emp1', 'employees', 'farmA', { full_name: 'Employee One' });
  addRow('inv1', 'invoices', 'farmA', { total: 10, file_name: 'legacy-invoice.png', supplier_name: 'S' });
  addRow('exp1', 'expenses', 'farmA', { total: 5 });
  addRow('lease1', 'leases', 'farmA', { title: 'L', status: 'active' });
  addRow('seed1', 'seedings', 'farmA', { status: 'active' });
  addRow('emp2', 'employees', 'farmA', { photo_url: 'https://old.example.test/uploads/legacy-photo.png' });
  fs.writeFileSync(path.join(uploads(), 'legacy-invoice.png'), PNG);
  fs.writeFileSync(path.join(uploads(), 'legacy-photo.png'), PNG);
  fs.writeFileSync(path.join(uploads(), 'legacy-orphan.png'), PNG);
  db.prepare("DELETE FROM system_settings WHERE key = 'uploads_registry_backfilled'").run();

  await stopServer();
  await startServer();
});

test.after(async () => {
  if (proc) await stopServer();
  db?.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test('1. bookkeeper settings: only owner/manager may change them', async () => {
  const body = { recipient_email: 'books@example.test' };
  for (const who of ['viewer', 'worker']) assert.equal(await status(who, 'PUT', '/api/settings/bookkeeper', { body }), 403, who);
  for (const who of ['owner', 'manager']) assert.equal(await status(who, 'PUT', '/api/settings/bookkeeper', { body }), 200, who);
});

test('2. Gmail: connect/sync need write access; removing an ignore rule needs owner/manager', async () => {
  assert.equal(await status('viewer', 'GET', '/api/gmail/connect'), 403);
  assert.equal(await status('viewer', 'POST', '/api/gmail/sync', { body: {} }), 403);
  assert.equal(await status('viewer', 'PUT', '/api/gmail/settings', { body: { auto_sync: true } }), 403);
  assert.equal(await status('worker', 'GET', '/api/gmail/connect'), 200);
  assert.equal(await status('worker', 'POST', '/api/gmail/sync', { body: {} }), 404); // allowed, no connection

  addRow('rule1', 'gmail_ignore_rules', 'farmA', { filename: 'x.pdf' });
  for (const who of ['viewer', 'worker']) assert.equal(await status(who, 'DELETE', '/api/gmail/ignore-rules/rule1'), 403, who);
  assert.equal(count("SELECT COUNT(*) n FROM entities WHERE id = 'rule1'"), 1);
  assert.equal(await status('manager', 'DELETE', '/api/gmail/ignore-rules/rule1'), 200);
});

test('3. thumbnails: only members of the file\'s farm, never publicly cached', async () => {
  const url = '/api/files/thumb/legacy-invoice.png';
  assert.equal(await status('outsider', 'GET', url), 403);
  const ok = await call('owner', 'GET', url);
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('cache-control'), /^private/);
  assert.equal(await status('outsider', 'GET', url), 403); // still denied once cached on disk
});

test('4. files: served by ownership record only; old files are recorded once', async () => {
  for (const name of ['legacy-invoice.png', 'legacy-photo.png']) {
    assert.equal(await status('owner', 'GET', `/uploads/${name}`), 200, name);
    assert.equal(await status('outsider', 'GET', `/uploads/${name}`), 403, name);
  }
  assert.equal(await status('outsider', 'GET', '/uploads/legacy-orphan.png'), 403);
  assert.equal(await status('owner', 'GET', '/uploads/legacy-orphan.png'), 403);
  fs.writeFileSync(path.join(uploads(), 'unrecorded.png'), PNG);
  assert.equal(await status('owner', 'GET', '/uploads/unrecorded.png'), 403);

  // Naming someone else's file in your own record does not grant access to it
  addRow('planted', 'invoices', 'farmB', { file_name: 'legacy-invoice.png', file_url: '/uploads/legacy-invoice.png' });
  assert.equal(await status('outsider', 'GET', '/uploads/legacy-invoice.png'), 403);
  assert.equal(await status('outsider', 'POST', '/api/invoices/planted/reextract', { body: {} }), 403);

  const form = new FormData();
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'new.png');
  const up = await fetch(`${base}/api/upload`, { method: 'POST', headers: { Authorization: `Bearer ${tokenFor('worker')}` }, body: form });
  const { filename } = await up.json();
  assert.equal(await status('owner', 'GET', `/uploads/${filename}`), 200);
  assert.equal(await status('outsider', 'GET', `/uploads/${filename}`), 403);
});

test('5. records: viewers do not get staff or money data', async () => {
  for (const [entity, id] of [['employees', 'emp1'], ['invoices', 'inv1'], ['expenses', 'exp1'], ['leases', 'lease1']]) {
    assert.deepEqual(await (await call('viewer', 'GET', `/api/${entity}`)).json(), [], `${entity} list`);
    assert.equal(await status('viewer', 'GET', `/api/${entity}/${id}`), 404, `${entity} by id`);
    assert.equal(await status('worker', 'GET', `/api/${entity}/${id}`), 200, `${entity} for worker`);
  }
  const batch = await (await call('viewer', 'POST', '/api/batch', { body: { requests: [{ entity: 'employees' }, { entity: 'invoices', id: 'inv1' }, { entity: 'seedings' }] } })).json();
  assert.deepEqual(batch.results[0].data, []);
  assert.equal(batch.results[1].ok, false);
  assert.equal(batch.results[2].data.length, 1);
  assert.equal(await status('viewer', 'GET', '/api/leases/summary'), 403);
  const feed = JSON.stringify(await (await call('viewer', 'GET', '/api/recent-updates?limit=50')).json());
  for (const hidden of ['employees', 'invoices', 'expenses', 'leases']) assert.ok(!feed.includes(`"entity":"${hidden}"`), hidden);
});

test('5. records: field workers only reach what their entry screen needs', async () => {
  for (const url of ['/api/farms/farmA', '/api/seedings', '/api/varieties', '/api/auth/me']) assert.equal(await status('field', 'GET', url), 200, url);
  assert.equal(await status('field', 'POST', '/api/harvests', { body: { seeding_id: 'seed1' } }), 201);
  for (const url of ['/api/employees', '/api/invoices/inv1', '/api/farm-members?farm_id=farmA', '/api/recent-updates', '/api/leases/summary']) assert.equal(await status('field', 'GET', url), 403, url);
  assert.equal(await status('field', 'PUT', '/api/seedings/seed1', { body: { status: 'done' } }), 403);
});

test('5. records: agent tokens follow the same rule', async () => {
  // A token made by a manager who was later moved to the viewer role
  addUser('demoted', { farmA: 'manager' });
  const made = await (await call('demoted', 'POST', '/api/mcp/tokens', { body: { name: 't', access: 'read' } })).json();
  db.prepare("UPDATE farm_members SET role = 'viewer' WHERE user_id = 'demoted'").run();
  const rpc = async (args) => {
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${made.token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_record', arguments: args } }) });
    return (await r.json()).result;
  };
  assert.equal((await rpc({ entity: 'seedings', id: 'seed1' })).isError, undefined);
  assert.equal((await rpc({ entity: 'invoices', id: 'inv1' })).isError, true);
});

test('6. deleting a farm removes its records and memberships', async () => {
  addRow('farmC', 'farms', null, { name: 'C' });
  addUser('ownerC', { farmC: 'owner' });
  addUser('workerC', { farmC: 'worker' });
  addRow('seedC', 'seedings', 'farmC', {});
  assert.equal(await status('ownerC', 'DELETE', '/api/farms/farmC'), 200);
  assert.equal(count("SELECT COUNT(*) n FROM entities WHERE farm_id = 'farmC' OR id = 'farmC'"), 0);
  assert.equal(count("SELECT COUNT(*) n FROM farm_members WHERE farm_id = 'farmC'"), 0);
  assert.equal(count("SELECT COUNT(*) n FROM entities WHERE id = 'seed1'"), 1);
});

test('7. file links: a session in the address is refused; a cookie works and logout clears it', async () => {
  const t = tokenFor('owner');
  for (const url of ['/uploads/legacy-invoice.png', '/api/files/thumb/legacy-invoice.png', '/api/integrations/maven/pdf?url=x']) {
    assert.equal(await status(null, 'GET', `${url}${url.includes('?') ? '&' : '?'}token=${t}`), 401, url);
  }
  const me = await call('owner', 'GET', '/api/auth/me');
  const setCookie = me.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  const Cookie = setCookie.split(';')[0];
  assert.equal(await status(null, 'GET', '/uploads/legacy-invoice.png', { headers: { Cookie } }), 200);
  assert.equal(await status(null, 'GET', '/api/files/thumb/legacy-invoice.png', { headers: { Cookie } }), 200);
  assert.equal(await status(null, 'PUT', '/api/settings/bookkeeper', { headers: { Cookie }, body: {} }), 401); // cookie is for files only

  const out = await call(null, 'POST', '/api/auth/logout');
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
});
