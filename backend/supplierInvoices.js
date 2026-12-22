// ─── תשלומים על חשבוניות ספקים + ניפוי מסמכים שאינם חשבונית ───────────────────
// payments[] על החשבונית הוא מקור האמת; paid_amount / balance_due / payment_status נגזרים
// (stateGuards.deriveInvoicePayments). השדות האלה, ו-not_invoice, נכתבים רק מכאן — הראוטים
// הגנריים ו-MCP שומרים על הערך הקיים.
// זיכוי: הסכומים נשמרים כערך חיובי, ו"שולם" פירושו שהזיכוי קוזז / הוחזר.

const { deriveInvoicePayments } = require('./stateGuards');

const METHODS = ['cash', 'bank_transfer', 'check', 'credit', 'bit', 'other'];
const MAX_BATCH = 500;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const isIsoDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !isNaN(Date.parse(v));
const isBlank = (v) => v === null || v === undefined || v === '';

function makeSupplierInvoicesCore({ db, uuidv4, NOW }) {
  const fail = (msg, status = 400) => { throw Object.assign(new Error(msg), { status }); };
  const getInvoice = (farmId, id) => {
    const r = db.prepare("SELECT data FROM entities WHERE entity_type='invoices' AND id=? AND farm_id=?").get(String(id), farmId);
    if (!r) return null;
    try { return JSON.parse(r.data || '{}'); } catch { return {}; }
  };
  const write = (farmId, id, data) => db.prepare("UPDATE entities SET data=?, updated_at=? WHERE entity_type='invoices' AND id=? AND farm_id=?").run(JSON.stringify(data), NOW(), String(id), farmId);
  const tx = (fn) => { db.exec('BEGIN'); try { const out = fn(); db.exec('COMMIT'); return out; } catch (e) { try { db.exec('ROLLBACK'); } catch { /* ignore */ } throw e; } };
  const publicFields = (id, d) => ({ id, payments: d.payments, paid_amount: d.paid_amount, balance_due: d.balance_due, payment_status: d.payment_status });

  // חשבונית אחת: amount חופשי (עד היתרה) או ריק = כל היתרה. כמה חשבוניות: תמיד כל היתרה של כל אחת.
  // חשבוניות שאין מה לשלם בהן (שולמו / בלי סכום / נופו / לא במשק) מדולגות ומוחזרות עם הסיבה.
  function pay(farmId, by, body = {}) {
    const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(String))];
    if (!ids.length) fail('לא נבחרו חשבוניות');
    if (ids.length > MAX_BATCH) fail(`אפשר לעדכן עד ${MAX_BATCH} חשבוניות בפעולה אחת`);
    const single = ids.length === 1;
    const amount = isBlank(body.amount) ? null : round2(body.amount);
    if (amount !== null && !single) fail('סכום חלקי אפשרי רק בחשבונית אחת');
    if (amount !== null && !(amount > 0)) fail('סכום התשלום חייב להיות גדול מאפס');
    const date = isIsoDate(body.date) ? body.date : NOW().slice(0, 10);
    const method = METHODS.includes(body.method) ? body.method : 'other';
    const reference = String(body.reference || '').trim().slice(0, 100);
    const notes = String(body.notes || '').trim().slice(0, 500);

    return tx(() => {
      const updated = [], skipped = [];
      const skip = (id, reason) => { if (single) fail(reason); skipped.push({ id, reason }); };
      for (const id of ids) {
        const inv = getInvoice(farmId, id);
        if (!inv) { skip(id, 'החשבונית לא נמצאה'); continue; }
        if (inv.not_invoice) { skip(id, 'המסמך סומן כלא-חשבונית'); continue; }
        if (isBlank(inv.total) || !round2(inv.total)) { skip(id, 'לחשבונית אין סכום'); continue; }
        const cur = deriveInvoicePayments({ ...inv });
        if (!(cur.balance_due > 0)) { skip(id, 'החשבונית כבר שולמה'); continue; }
        if (amount !== null && amount > cur.balance_due + 0.009) fail(`הסכום (${amount}) גבוה מהיתרה לתשלום (${cur.balance_due})`);
        const next = deriveInvoicePayments({
          ...inv,
          payments: [...cur.payments, {
            id: uuidv4(), amount: amount ?? cur.balance_due,
            date: body.use_invoice_date && isIsoDate(inv.date) ? inv.date : date,
            method, reference, notes, created_at: NOW(), created_by: by || '',
          }],
        });
        write(farmId, id, next);
        updated.push(publicFields(id, next));
      }
      return { success: true, updated, skipped };
    });
  }

  function removePayment(farmId, id, paymentId) {
    const inv = getInvoice(farmId, id);
    if (!inv) fail('החשבונית לא נמצאה', 404);
    const before = Array.isArray(inv.payments) ? inv.payments : [];
    const after = before.filter(p => p && p.id !== paymentId);
    if (after.length === before.length) fail('התשלום לא נמצא', 404);
    const next = deriveInvoicePayments({ ...inv, payments: after });
    write(farmId, id, next);
    return { success: true, ...publicFields(id, next) };
  }

  // ניפוי הפיך: הרשומה נשארת (ולכן גם לא תיובא שוב מהמייל), אבל לא נספרת בחשבוניות
  function exclude(farmId, by, id, { rule_id = null } = {}) {
    const inv = getInvoice(farmId, id);
    if (!inv) fail('החשבונית לא נמצאה', 404);
    write(farmId, id, { ...inv, not_invoice: true, not_invoice_at: NOW(), not_invoice_by: by || '', not_invoice_rule_id: rule_id, delivery_note_ids: [] });
    return { success: true };
  }

  // מחזיר לרשימה; הכלל שנלמד מהמסמך הזה נמחק, אחרת הקבצים הבאים מאותו שולח ימשיכו להידלג
  function restore(farmId, id) {
    const inv = getInvoice(farmId, id);
    if (!inv) fail('החשבונית לא נמצאה', 404);
    const { not_invoice, not_invoice_at, not_invoice_by, not_invoice_rule_id, ...rest } = inv; // eslint-disable-line no-unused-vars
    return tx(() => {
      write(farmId, id, rest);
      if (not_invoice_rule_id) db.prepare("DELETE FROM entities WHERE entity_type='gmail_ignore_rules' AND id=? AND farm_id=?").run(not_invoice_rule_id, farmId);
      return { success: true, rule_removed: !!not_invoice_rule_id };
    });
  }

  return { pay, removePayment, exclude, restore };
}

function registerSupplierInvoiceRoutes(app, deps) {
  const { getUser, authMiddleware, getFarmMember } = deps;
  const core = makeSupplierInvoicesCore(deps);
  const wrap = (fn) => (req, res) => {
    const user = getUser(req.user.id);
    const farmId = user?.current_farm_id;
    if (!farmId) return res.status(400).json({ error: 'משתמש ללא חוות ברירת מחדל' });
    const role = getFarmMember(farmId, user.id)?.role || null;
    if (!user.is_admin && !['owner', 'manager', 'worker'].includes(role)) return res.status(403).json({ error: 'אין הרשאת כתיבה' });
    try { res.json(fn({ farmId, by: user.full_name || user.email }, req)); }
    catch (e) {
      if (e.status) return res.status(e.status).json({ error: e.message });
      console.error('[supplier-invoices]', req.method, req.path, e);
      res.status(500).json({ error: 'Server error' });
    }
  };
  app.post('/api/invoices/pay', authMiddleware, wrap((ctx, req) => core.pay(ctx.farmId, ctx.by, req.body || {})));
  app.delete('/api/invoices/:id/payments/:paymentId', authMiddleware, wrap((ctx, req) => core.removePayment(ctx.farmId, req.params.id, req.params.paymentId)));
  app.post('/api/invoices/:id/restore-invoice', authMiddleware, wrap((ctx, req) => core.restore(ctx.farmId, req.params.id)));
  return core;
}

module.exports = { makeSupplierInvoicesCore, registerSupplierInvoiceRoutes };
