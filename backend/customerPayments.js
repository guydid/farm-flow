// ─── תשלומי לקוחות על תעודות שקילה ─────────────────────────────────────────────
// תשלום לקוח (customer_payments) נרשם פעם אחת ומשויך לתעודות שהוא סוגר:
//   allocations[] = { certificate_id, certificate_number, date, amount }
// לכל שיוך נוספת שורה ב-payments[] של התעודה עם customer_payment_id, והשדות הנגזרים
// (paid_amount / balance_due / payment_status) מחושבים מחדש (stateGuards.derivePayments).
// שיוך חלקי אפשרי (התעודה האחרונה נסגרת חלקית); סכום שלא שויך נשמר כ-unallocated (זכות ללקוח).
// ביטול התשלום מסיר את השורות מכל התעודות. הכל בטרנזקציה אחת.
// הראוטים הגנריים (/api/customer_payments) חסומים לכתיבה ב-stateGuards.

const { derivePayments } = require('./stateGuards');

const METHODS = ['cash', 'bank_transfer', 'check', 'credit', 'bit', 'other'];
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const isIsoDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));

function makeCustomerPaymentsCore({ db, uuidv4, NOW }) {
  const parse = (r) => { try { return { id: r.id, farm_id: r.farm_id, created_at: r.created_at, updated_at: r.updated_at, ...JSON.parse(r.data) }; } catch { return { id: r.id, farm_id: r.farm_id }; } };
  const getRow = (type, id, farmId) => { if (!id) return null; const r = db.prepare('SELECT * FROM entities WHERE entity_type = ? AND id = ? AND farm_id = ?').get(type, String(id), farmId); return r ? parse(r) : null; };
  const writeData = (type, id, data) => {
    const clean = { ...data }; ['id', 'farm_id', 'created_at', 'updated_at'].forEach(k => delete clean[k]);
    db.prepare('UPDATE entities SET data = ?, updated_at = ? WHERE entity_type = ? AND id = ?').run(JSON.stringify(clean), NOW(), type, id);
  };
  const fail = (msg, status = 400) => { throw Object.assign(new Error(msg), { status }); };
  const certNo = (c) => c.reference_number || c.certificate_number || String(c.id).slice(-5);
  const tx = (fn) => { db.exec('BEGIN'); try { const out = fn(); db.exec('COMMIT'); return out; } catch (e) { try { db.exec('ROLLBACK'); } catch { /* ignore */ } throw e; } };

  function createPayment(farmId, by, body = {}) {
    const customerId = String(body.customer_id || '');
    const customer = getRow('customers', customerId, farmId);
    if (!customer) fail('לקוח לא נמצא');
    const amount = round2(body.amount);
    if (!(amount > 0)) fail('סכום התשלום חייב להיות גדול מאפס');
    const date = isIsoDate(body.date) ? body.date : NOW().slice(0, 10);
    const method = METHODS.includes(body.method) ? body.method : 'other';
    const reference = String(body.reference || '').trim().slice(0, 100);
    const notes = String(body.notes || '').trim().slice(0, 500);

    const raw = Array.isArray(body.allocations) ? body.allocations : [];
    const seen = new Set();
    const allocations = [];
    for (const a of raw) {
      const certId = String(a?.certificate_id || '');
      const amt = round2(a?.amount);
      if (!certId || !(amt > 0)) continue;
      if (seen.has(certId)) fail('תעודה מופיעה פעמיים בשיוך');
      seen.add(certId);
      const cert = getRow('weighing_certificates', certId, farmId);
      if (!cert) fail(`תעודה לא נמצאה: ${certId}`);
      if (cert.customer_id !== customerId) fail(`תעודה ${certNo(cert)} שייכת ללקוח אחר`);
      const balance = round2(derivePayments({ ...cert }).balance_due);
      if (amt > balance + 0.009) fail(`הסכום לתעודה ${certNo(cert)} (${amt}) גבוה מהיתרה שלה (${balance})`);
      allocations.push({ cert, amount: amt });
    }
    const allocated = round2(allocations.reduce((s, a) => s + a.amount, 0));
    if (allocated > amount + 0.009) fail(`סכום השיוך (${allocated}) גבוה מסכום התשלום (${amount})`);

    return tx(() => {
      const id = uuidv4(), now = NOW();
      const record = {
        customer_id: customerId, customer_name: customer.name || '',
        date, amount, method, reference, notes,
        allocations: allocations.map(a => ({ certificate_id: a.cert.id, certificate_number: certNo(a.cert), date: a.cert.date || null, amount: a.amount })),
        allocated_amount: allocated, unallocated_amount: round2(amount - allocated),
        created_by: by || '',
      };
      db.prepare('INSERT INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, 'customer_payments', farmId, JSON.stringify(record), now, now);
      for (const a of allocations) {
        const next = derivePayments({
          ...a.cert,
          payments: [...(Array.isArray(a.cert.payments) ? a.cert.payments : []), {
            id: uuidv4(), customer_payment_id: id, date, amount: a.amount, method, reference, notes,
            created_at: now, created_by: by || '',
          }],
        });
        writeData('weighing_certificates', a.cert.id, next);
      }
      return { id, farm_id: farmId, created_at: now, updated_at: now, ...record };
    });
  }

  function deletePayment(farmId, by, id) {
    const payment = getRow('customer_payments', id, farmId);
    if (!payment) fail('תשלום לא נמצא', 404);
    return tx(() => {
      const certIds = new Set((payment.allocations || []).map(a => a.certificate_id));
      // גם תעודות שאינן ברשימה (ליתר ביטחון) — לפי customer_payment_id
      const linked = db.prepare(`SELECT * FROM entities WHERE entity_type = 'weighing_certificates' AND farm_id = ? AND data LIKE ?`).all(farmId, `%${id}%`).map(parse);
      for (const c of linked) certIds.add(c.id);
      let touched = 0;
      for (const certId of certIds) {
        const cert = getRow('weighing_certificates', certId, farmId);
        if (!cert) continue;
        const before = Array.isArray(cert.payments) ? cert.payments : [];
        const after = before.filter(p => !(p && p.customer_payment_id === id));
        if (after.length === before.length) continue;
        writeData('weighing_certificates', cert.id, derivePayments({ ...cert, payments: after }));
        touched++;
      }
      db.prepare("DELETE FROM entities WHERE entity_type = 'customer_payments' AND id = ? AND farm_id = ?").run(id, farmId);
      return { ok: true, id, certificates_updated: touched, deleted_by: by || '' };
    });
  }

  return { createPayment, deletePayment };
}

function registerCustomerPaymentRoutes(app, deps) {
  const { getUser, authMiddleware, getFarmMember } = deps;
  const core = makeCustomerPaymentsCore(deps);
  const ctxOf = (req, res) => {
    const user = getUser(req.user.id);
    const farmId = req.query.farm_id || req.body?.farm_id || user?.current_farm_id;
    if (!user || !farmId) { res.status(400).json({ error: 'No farm selected' }); return null; }
    if (!user.is_admin && !user.farm_ids.includes(farmId)) { res.status(403).json({ error: 'Forbidden' }); return null; }
    const role = getFarmMember(farmId, user.id)?.role || null;
    if (!user.is_admin && !['owner', 'manager', 'worker'].includes(role)) { res.status(403).json({ error: 'אין הרשאת כתיבה' }); return null; }
    return { farmId, by: user.full_name || user.email };
  };
  const wrap = (fn) => (req, res) => {
    const ctx = ctxOf(req, res);
    if (!ctx) return;
    try { res.json(fn(ctx, req)); }
    catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); console.error('[customer-payments]', req.method, req.path, e); res.status(500).json({ error: 'Server error' }); }
  };
  app.post('/api/customer-payments', authMiddleware, wrap((ctx, req) => core.createPayment(ctx.farmId, ctx.by, req.body || {})));
  app.delete('/api/customer-payments/:id', authMiddleware, wrap((ctx, req) => core.deletePayment(ctx.farmId, ctx.by, req.params.id)));
  return core;
}

module.exports = { makeCustomerPaymentsCore, registerCustomerPaymentRoutes };
