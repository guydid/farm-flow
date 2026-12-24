// ─── תשלומי לקוחות על תעודות שקילה ─────────────────────────────────────────────
// תשלום לקוח (customer_payments) נרשם פעם אחת ומשויך לתעודות שהוא סוגר:
//   allocations[] = { certificate_id, certificate_number, date, amount }
// לכל שיוך נוספת שורה ב-payments[] של התעודה עם customer_payment_id, והשדות הנגזרים
// (paid_amount / balance_due / payment_status) מחושבים מחדש (stateGuards.derivePayments).
// שיוך חלקי אפשרי (התעודה האחרונה נסגרת חלקית); סכום שלא שויך נשמר כ-unallocated (זכות ללקוח).
// אפשר לשנות את השיוך אחר כך (PUT /:id/allocations). ביטול התשלום מסיר את השורות מכל התעודות ומעביר את
// הרשומה ל-cancelled_customer_payments (סוג נפרד — כך שום סיכום לא סופר אותה בטעות); POST /:id/restore מחזיר.
// הכל בטרנזקציה אחת.
// הראוטים הגנריים (/api/customer_payments) חסומים לכתיבה ב-stateGuards.

const { derivePayments } = require('./stateGuards');

// שיוך ליתרת הפתיחה של הלקוח (customer.opening_balance) — "תעודה" מדומה בלי שורות תשלום
const OPENING = '__opening__';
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

  // כמה נשאר לסגור מיתרת הפתיחה של הלקוח (בלי לספור את התשלום excludeId)
  function openingRemaining(farmId, customer, excludeId) {
    const opening = round2(customer?.opening_balance);
    if (!(opening > 0)) return 0;
    const rows = db.prepare(`SELECT * FROM entities WHERE entity_type = 'customer_payments' AND farm_id = ? AND data LIKE ?`).all(farmId, `%${customer.id}%`).map(parse);
    const paid = rows.filter(p => p.customer_id === customer.id && p.id !== excludeId)
      .reduce((t, p) => t + (p.allocations || []).filter(a => a.certificate_id === OPENING).reduce((x, a) => x + round2(a.amount), 0), 0);
    return Math.max(0, round2(opening - paid));
  }

  // שיוכים מבוקשים → [{cert, amount}] אחרי בדיקה. excludeId: תשלום ששורותיו לא נספרות ביתרה (עריכת שיוך)
  function validateAllocations(farmId, customerId, rawList, excludeId) {
    const raw = Array.isArray(rawList) ? rawList : [];
    const seen = new Set();
    const out = [];
    for (const a of raw) {
      const certId = String(a?.certificate_id || '');
      const amt = round2(a?.amount);
      if (!certId || !(amt > 0)) continue;
      if (seen.has(certId)) fail('תעודה מופיעה פעמיים בשיוך');
      seen.add(certId);
      if (certId === OPENING) {
        const customer = getRow('customers', customerId, farmId);
        const left = openingRemaining(farmId, customer, excludeId);
        if (amt > left + 0.009) fail(`הסכום ליתרת הפתיחה (${amt}) גבוה מהיתרה שנשארה (${left})`);
        out.push({ cert: { id: OPENING, opening: true, date: customer.opening_balance_date || null }, amount: amt });
        continue;
      }
      const cert = getRow('weighing_certificates', certId, farmId);
      if (!cert) fail(`תעודה לא נמצאה: ${certId}`);
      if (cert.customer_id !== customerId) fail(`תעודה ${certNo(cert)} שייכת ללקוח אחר`);
      const pays = (Array.isArray(cert.payments) ? cert.payments : []).filter(p => !(excludeId && p && p.customer_payment_id === excludeId));
      const balance = round2(derivePayments({ ...cert, payments: pays }).balance_due);
      if (amt > balance + 0.009) fail(`הסכום לתעודה ${certNo(cert)} (${amt}) גבוה מהיתרה שלה (${balance})`);
      out.push({ cert, amount: amt });
    }
    return out;
  }
  const linkedCertIds = (farmId, payment) => {
    const ids = new Set((payment.allocations || []).map(a => a.certificate_id));
    db.prepare(`SELECT id FROM entities WHERE entity_type = 'weighing_certificates' AND farm_id = ? AND data LIKE ?`).all(farmId, `%${payment.id}%`).forEach(r => ids.add(r.id));
    return ids;
  };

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

    const allocations = validateAllocations(farmId, customerId, body.allocations, null);
    const allocated = round2(allocations.reduce((s, a) => s + a.amount, 0));
    if (allocated > amount + 0.009) fail(`סכום השיוך (${allocated}) גבוה מסכום התשלום (${amount})`);

    return tx(() => {
      const id = uuidv4(), now = NOW();
      const record = {
        customer_id: customerId, customer_name: customer.name || '',
        date, amount, method, reference, notes,
        allocations: allocations.map(a => ({ certificate_id: a.cert.id, certificate_number: a.cert.opening ? 'יתרת פתיחה' : certNo(a.cert), date: a.cert.date || null, amount: a.amount })),
        allocated_amount: allocated, unallocated_amount: round2(amount - allocated),
        created_by: by || '',
      };
      db.prepare('INSERT INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, 'customer_payments', farmId, JSON.stringify(record), now, now);
      for (const a of allocations) {
        if (a.cert.opening) continue;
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

  // עריכת תשלום קיים: סכום, תאריך, אמצעי, אסמכתא, הערה והשיוך לתעודות. הלקוח לא משתנה.
  // שדה שלא נשלח נשאר כמו שהיה.
  function updatePayment(farmId, by, id, body = {}) {
    const existing = getRow('customer_payments', id, farmId);
    if (!existing) fail('תשלום לא נמצא', 404);
    const payment = { ...existing };
    if (body.amount !== undefined) payment.amount = round2(body.amount);
    if (isIsoDate(body.date)) payment.date = body.date;
    if (METHODS.includes(body.method)) payment.method = body.method;
    if (body.reference !== undefined) payment.reference = String(body.reference || '').trim().slice(0, 100);
    if (body.notes !== undefined) payment.notes = String(body.notes || '').trim().slice(0, 500);
    const amount = round2(payment.amount);
    if (!(amount > 0)) fail('סכום התשלום חייב להיות גדול מאפס');
    const rawAllocations = body.allocations !== undefined ? body.allocations : existing.allocations;
    const allocations = validateAllocations(farmId, payment.customer_id, rawAllocations, id);
    const allocated = round2(allocations.reduce((s, a) => s + a.amount, 0));
    if (allocated > amount + 0.009) fail(`סכום השיוך (${allocated}) גבוה מסכום התשלום (${amount})`);
    return tx(() => {
      const now = NOW();
      const byCert = new Map(allocations.map(a => [a.cert.id, a.amount]));
      const certIds = linkedCertIds(farmId, payment);
      for (const a of allocations) if (!a.cert.opening) certIds.add(a.cert.id);
      certIds.delete(OPENING);
      for (const certId of certIds) {
        const cert = getRow('weighing_certificates', certId, farmId);
        if (!cert) continue;
        const before = Array.isArray(cert.payments) ? cert.payments : [];
        const prevRow = before.find(p => p && p.customer_payment_id === id);
        const rest = before.filter(p => !(p && p.customer_payment_id === id));
        const amt = byCert.get(certId);
        if (!amt && !prevRow) continue;
        const payments = amt ? [...rest, {
          id: prevRow?.id || uuidv4(), customer_payment_id: id, date: payment.date, amount: amt,
          method: payment.method, reference: payment.reference || '', notes: payment.notes || '',
          created_at: prevRow?.created_at || now, created_by: prevRow?.created_by || by || '',
        }] : rest;
        writeData('weighing_certificates', cert.id, derivePayments({ ...cert, payments }));
      }
      const record = {
        ...payment,
        allocations: allocations.map(a => ({ certificate_id: a.cert.id, certificate_number: a.cert.opening ? 'יתרת פתיחה' : certNo(a.cert), date: a.cert.date || null, amount: a.amount })),
        allocated_amount: allocated, unallocated_amount: round2(amount - allocated),
        updated_by: by || '',
      };
      writeData('customer_payments', id, record);
      return { ...record, id, farm_id: farmId, updated_at: now };
    });
  }

  // החלפת השיוך בלבד (הוספה / שינוי סכום / הסרה)
  const setAllocations = (farmId, by, id, allocations) => updatePayment(farmId, by, id, { allocations: allocations || [] });

  function deletePayment(farmId, by, id) {
    const payment = getRow('customer_payments', id, farmId);
    if (!payment) fail('תשלום לא נמצא', 404);
    return tx(() => {
      const certIds = linkedCertIds(farmId, payment);
      certIds.delete(OPENING);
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
      const { id: _id, farm_id: _farm, created_at: createdAt, updated_at: _updated, ...data } = payment;
      const now = NOW();
      db.prepare('INSERT INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, 'cancelled_customer_payments', farmId, JSON.stringify({ ...data, cancelled_at: now, cancelled_by: by || '' }), createdAt || now, now);
      db.prepare("DELETE FROM entities WHERE entity_type = 'customer_payments' AND id = ? AND farm_id = ?").run(id, farmId);
      return { ok: true, id, certificates_updated: touched, deleted_by: by || '' };
    });
  }

  // הסרת השיוך של תשלום מתעודה אחת. התשלום ושאר השיוכים נשארים; הסכום שהתפנה הופך לזכות ללקוח.
  // לא עובר דרך updatePayment, כדי ששינוי בתעודה אחרת של אותו תשלום לא יחסום את ההסרה.
  function unlinkCertificate(farmId, by, id, certId) {
    const payment = getRow('customer_payments', id, farmId);
    if (!payment) fail('תשלום לא נמצא', 404);
    const cert = certId === OPENING ? null : getRow('weighing_certificates', certId, farmId);
    const isLinked = (p) => p && p.customer_payment_id === id;
    const rows = Array.isArray(cert?.payments) ? cert.payments : [];
    const allocations = payment.allocations || [];
    if (!rows.some(isLinked) && !allocations.some(a => a.certificate_id === certId)) fail('התשלום לא משויך לתעודה הזו', 404);
    return tx(() => {
      if (rows.some(isLinked)) writeData('weighing_certificates', cert.id, derivePayments({ ...cert, payments: rows.filter(p => !isLinked(p)) }));
      const rest = allocations.filter(a => a.certificate_id !== certId);
      const allocated = round2(rest.reduce((s, a) => s + round2(a.amount), 0));
      const record = { ...payment, allocations: rest, allocated_amount: allocated, unallocated_amount: round2(round2(payment.amount) - allocated), updated_by: by || '' };
      writeData('customer_payments', id, record);
      return { ...record, updated_at: NOW() };
    });
  }

  // שחזור תשלום שבוטל, עם אותו מזהה ואותו שיוך. מה שכבר לא נכנס (תעודה נמחקה, הועברה ללקוח אחר או
  // נסגרה בינתיים) נשאר כזכות ללקוח ומוחזר ב-dropped. force: גם אם נרשם בינתיים תשלום זהה.
  function restorePayment(farmId, by, id, { force = false } = {}) {
    const cancelled = getRow('cancelled_customer_payments', id, farmId);
    if (!cancelled) fail('התשלום לא נמצא ברשימת המבוטלים', 404);
    const customer = getRow('customers', cancelled.customer_id, farmId);
    if (!customer) fail('הלקוח של התשלום נמחק, ולכן אי אפשר לשחזר אותו');
    if (!force) {
      const twin = db.prepare(`SELECT * FROM entities WHERE entity_type = 'customer_payments' AND farm_id = ? AND data LIKE ?`).all(farmId, `%${customer.id}%`).map(parse)
        .find(p => p.customer_id === customer.id && p.date === cancelled.date && round2(p.amount) === round2(cancelled.amount));
      if (twin) throw Object.assign(new Error('כבר רשום ללקוח תשלום באותו סכום ובאותו תאריך'), { status: 409, code: 'possible_duplicate' });
    }
    return tx(() => {
      const wanted = [], dropped = [];
      for (const a of cancelled.allocations || []) {
        const amount = round2(a.amount);
        let room = 0;
        if (a.certificate_id === OPENING) room = openingRemaining(farmId, customer, null);
        else {
          const cert = getRow('weighing_certificates', a.certificate_id, farmId);
          if (cert && cert.customer_id === customer.id) room = Math.max(0, round2(derivePayments({ ...cert }).balance_due));
        }
        const fits = round2(Math.min(amount, room));
        if (fits > 0) wanted.push({ certificate_id: a.certificate_id, amount: fits });
        if (fits < amount) dropped.push({ certificate_id: a.certificate_id, certificate_number: a.certificate_number, amount: round2(amount - fits) });
      }
      const allocations = validateAllocations(farmId, customer.id, wanted, null);
      const allocated = round2(allocations.reduce((s, a) => s + a.amount, 0));
      const { id: _id, farm_id: _farm, created_at: createdAt, updated_at: _updated, cancelled_at: _at, cancelled_by: _by, ...data } = cancelled;
      const now = NOW();
      const record = {
        ...data, customer_name: customer.name || data.customer_name || '',
        allocations: allocations.map(a => ({ certificate_id: a.cert.id, certificate_number: a.cert.opening ? 'יתרת פתיחה' : certNo(a.cert), date: a.cert.date || null, amount: a.amount })),
        allocated_amount: allocated, unallocated_amount: round2(round2(data.amount) - allocated),
        restored_at: now, restored_by: by || '',
      };
      db.prepare('INSERT INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, 'customer_payments', farmId, JSON.stringify(record), createdAt || now, now);
      for (const a of allocations) {
        if (a.cert.opening) continue;
        writeData('weighing_certificates', a.cert.id, derivePayments({
          ...a.cert,
          payments: [...(Array.isArray(a.cert.payments) ? a.cert.payments : []), {
            id: uuidv4(), customer_payment_id: id, date: data.date, amount: a.amount, method: data.method,
            reference: data.reference || '', notes: data.notes || '', created_at: now, created_by: data.created_by || by || '',
          }],
        }));
      }
      db.prepare("DELETE FROM entities WHERE entity_type = 'cancelled_customer_payments' AND id = ? AND farm_id = ?").run(id, farmId);
      return { ...record, id, farm_id: farmId, created_at: createdAt || now, updated_at: now, dropped };
    });
  }

  return { createPayment, updatePayment, setAllocations, deletePayment, restorePayment, unlinkCertificate };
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
    catch (e) { if (e.status) return res.status(e.status).json({ error: e.message, ...(e.code ? { code: e.code } : {}) }); console.error('[customer-payments]', req.method, req.path, e); res.status(500).json({ error: 'Server error' }); }
  };
  app.post('/api/customer-payments', authMiddleware, wrap((ctx, req) => core.createPayment(ctx.farmId, ctx.by, req.body || {})));
  app.put('/api/customer-payments/:id/allocations', authMiddleware, wrap((ctx, req) => core.setAllocations(ctx.farmId, ctx.by, req.params.id, req.body?.allocations)));
  app.put('/api/customer-payments/:id', authMiddleware, wrap((ctx, req) => core.updatePayment(ctx.farmId, ctx.by, req.params.id, req.body || {})));
  app.delete('/api/customer-payments/:id', authMiddleware, wrap((ctx, req) => core.deletePayment(ctx.farmId, ctx.by, req.params.id)));
  app.delete('/api/customer-payments/:id/allocations/:certId', authMiddleware, wrap((ctx, req) => core.unlinkCertificate(ctx.farmId, ctx.by, req.params.id, req.params.certId)));
  app.post('/api/customer-payments/:id/restore', authMiddleware, wrap((ctx, req) => core.restorePayment(ctx.farmId, ctx.by, req.params.id, { force: req.body?.force === true })));
  return core;
}

module.exports = { OPENING, makeCustomerPaymentsCore, registerCustomerPaymentRoutes };
