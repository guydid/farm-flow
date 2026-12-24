// Temporary: puts back customer payments that are in a backup and missing from the live database.
// Usage: node restore.js <live.db> <backup.db> <backend dir> <safety copy path> [--apply]
// Prints counts only: the job log is public.
const path = require('path'), crypto = require('crypto');
const [live, backup, backend, safety, flag] = process.argv.slice(2);
const apply = flag === '--apply';
const open = (f, readonly) => {
  if (process.env.BUILTIN_SQLITE) { const { DatabaseSync } = require('node:sqlite'); return new DatabaseSync(f, { readOnly: readonly }); }
  return new (require(path.join(backend, 'node_modules/better-sqlite3')))(f, { readonly, fileMustExist: true });
};
class Stop extends Error {}
const { derivePayments } = require(path.join(backend, 'stateGuards.js'));
const OPENING = '__opening__';
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const obj = r => JSON.parse(r.data);
const pays = c => (Array.isArray(c.payments) ? c.payments : []);
const all = (db, type) => new Map(db.prepare('SELECT * FROM entities WHERE entity_type = ?').all(type).map(r => [r.id, r]));
const hashes = db => new Map(db.prepare('SELECT entity_type, id, farm_id, data FROM entities').all().map(r => [`${r.entity_type}/${r.id}`, crypto.createHash('sha256').update(`${r.farm_id}|${r.data}`).digest('hex')]));

function main() {
  const L = open(live, !apply), B = open(backup, true);
  if (apply) { L.exec('PRAGMA busy_timeout = 5000'); L.prepare('VACUUM INTO ?').run(safety); L.exec('BEGIN IMMEDIATE'); }
  try {
    const bp = all(B, 'customer_payments'), lp = all(L, 'customer_payments');
    const bc = all(B, 'weighing_certificates'), lc = all(L, 'weighing_certificates'), cust = all(L, 'customers');
    const missing = [...bp.values()].filter(r => !lp.has(r.id));
    const farms = new Set(missing.map(r => r.farm_id));
    console.log('payments in backup:', bp.size, '| live now:', lp.size, '| missing:', missing.length, '| farms affected:', farms.size);
    if (farms.size > 1) throw new Stop('more than one farm affected');
    const farm = [...farms][0];
    const newer = [...lp.values()].filter(r => !bp.has(r.id) && r.farm_id === farm).map(obj);
    console.log('payments recorded since the backup:', newer.length);
    const skipped = { possible_duplicate: 0, customer_missing: 0, certificate_deleted: 0, certificate_changed: 0, amount_no_longer_fits: 0 };
    const before = hashes(L), touched = new Set(), inserted = new Set(), work = new Map(), openingUsed = new Map();
    for (const r of lp.values()) { const p = obj(r); for (const a of p.allocations || []) if (a.certificate_id === OPENING) openingUsed.set(p.customer_id, r2((openingUsed.get(p.customer_id) || 0) + r2(a.amount))); }
    const good = [];
    for (const row of missing) {
      const p = obj(row), customer = cust.get(p.customer_id);
      if (!customer || customer.farm_id !== farm) { skipped.customer_missing++; continue; }
      if (newer.some(n => n.customer_id === p.customer_id && r2(n.amount) === r2(p.amount))) { skipped.possible_duplicate++; continue; }
      let bad = null; const next = new Map(); let opening = 0;
      for (const a of p.allocations || []) {
        if (a.certificate_id === OPENING) { opening = r2(opening + r2(a.amount)); continue; }
        const lr = lc.get(a.certificate_id), br = bc.get(a.certificate_id);
        if (!lr) { bad = 'certificate_deleted'; break; }
        const cert = work.get(lr.id) || obj(lr);
        const rows = br ? pays(obj(br)).filter(x => x && x.customer_payment_id === row.id) : [];
        if (cert.customer_id !== p.customer_id || lr.farm_id !== farm || rows.length !== 1 || r2(rows[0].amount) !== r2(a.amount) || pays(cert).some(x => x && x.customer_payment_id === row.id)) { bad = 'certificate_changed'; break; }
        if (r2(a.amount) > r2(derivePayments({ ...cert, payments: pays(cert) }).balance_due) + 0.009) { bad = 'amount_no_longer_fits'; break; }
        next.set(lr.id, derivePayments({ ...cert, payments: [...pays(cert), rows[0]] }));
      }
      if (!bad && opening && r2((openingUsed.get(p.customer_id) || 0) + opening) > r2(obj(customer).opening_balance) + 0.009) bad = 'amount_no_longer_fits';
      if (bad) { skipped[bad]++; continue; }
      if (opening) openingUsed.set(p.customer_id, r2((openingUsed.get(p.customer_id) || 0) + opening));
      next.forEach((v, k) => work.set(k, v)); good.push(row);
    }
    console.log('can be restored:', good.length, '| certificates to update:', work.size, '| not restored:', JSON.stringify(skipped));
    // Reported only, never written
    const gone = [...bc.values()].filter(r => !lc.has(r.id) && (!farm || r.farm_id === farm));
    console.log('certificates deleted since the backup:', gone.length, '| of them with any payment:', gone.filter(r => pays(obj(r)).length).length);
    let direct = 0;
    for (const r of bc.values()) { const l = lc.get(r.id); if (!l || (farm && r.farm_id !== farm)) continue; const have = new Set(pays(obj(l)).map(x => x?.id)); direct += pays(obj(r)).filter(x => x && !x.customer_payment_id && !have.has(x.id)).length; }
    console.log('payments typed on an existing certificate and now missing:', direct);
    const same = [...work].filter(([id, v]) => { const b = obj(bc.get(id)); return ['paid_amount', 'balance_due', 'payment_status'].every(k => b[k] === v[k]); }).length;
    console.log('certificates whose paid/balance/status will equal the backup:', same, 'of', work.size);
    if (!apply) return console.log('DRY RUN, nothing written');

    const now = new Date().toISOString();
    for (const r of good) { L.prepare('INSERT INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(r.id, 'customer_payments', r.farm_id, r.data, r.created_at, now); inserted.add(`customer_payments/${r.id}`); }
    for (const [id, v] of work) { L.prepare("UPDATE entities SET data = ?, updated_at = ? WHERE entity_type = 'weighing_certificates' AND id = ?").run(JSON.stringify(v), now, id); touched.add(`weighing_certificates/${id}`); }
    const after = hashes(L);
    for (const [k, h] of before) if (!touched.has(k) && after.get(k) !== h) throw new Stop('an unrelated record would change');
    if (after.size !== before.size + inserted.size) throw new Stop('unexpected record count');
    const np = all(L, 'customer_payments'), nc = all(L, 'weighing_certificates');
    for (const r of good) {
      if (np.get(r.id)?.data !== r.data) throw new Stop('payment does not match the backup');
      for (const a of obj(r).allocations || []) if (a.certificate_id !== OPENING && pays(obj(nc.get(a.certificate_id))).filter(x => x?.customer_payment_id === r.id && r2(x.amount) === r2(a.amount)).length !== 1) throw new Stop('allocation does not match the backup');
    }
    L.exec('COMMIT');
    console.log('RESTORED', good.length, 'payments,', work.size, 'certificates; all other records unchanged');
  } catch (e) { if (apply) { try { L.exec('ROLLBACK'); } catch { /* already closed */ } } throw e; }
}
try { main(); } catch (e) { console.log('STOPPED, nothing written:', e instanceof Stop ? e.message : (e.code || e.name)); process.exit(1); }
