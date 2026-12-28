// ─── שליחת לקוחות מהמשק ל-Invoice Maven — הלוגיקה הטהורה (בלי DB ובלי רשת) ───
// planCustomersPush משווה את לקוחות המשק לרשימה שהוחזרה מ-searchCustomers ומחליט לכל לקוח:
//   create  — לא קיים ב-Maven, ייווצר
//   update  — קיים; fills = שדות שריקים ב-Maven ויושלמו, conflicts = שדות שונים שהמשתמש מכריע בהם
//   blocked — לא נשלח, עם סיבה (כדי לא ליצור כפילות או לדרוס לקוח אחר)
//   synced  — אין מה לשלוח
const norm = (s) => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const text = (s) => String(s ?? '').trim();
const digits = (s) => String(s ?? '').replace(/\D/g, '');
const idKey = (s) => digits(s).replace(/^0+/, '');
const phoneKey = (s) => digits(s).replace(/^(00)?972/, '').replace(/^0+/, '');
const tokens = (s) => norm(s).split(/[\s,]+/).filter(Boolean);

const FIELDS = ['name', 'identification', 'phone', 'email', 'address'];
const remoteEmails = (r) => {
  const seen = new Set();
  return [r.email, ...(Array.isArray(r.emails) ? r.emails : [])].map(text).filter(e => e && !seen.has(e.toLowerCase()) && seen.add(e.toLowerCase()));
};
// הכתובת שחוזרת מהחיפוש כבר כוללת עיר ומיקוד; מוסיפים את העיר רק אם אינה שם
const remoteAddress = (r) => {
  const a = text(r.address), c = text(r.city);
  return !c || norm(a).includes(norm(c)) ? a : [a, c].filter(Boolean).join(', ');
};
const remoteValue = (r, f) => ({
  name: text(r.name), identification: text(r.identification), phone: text(r.cell_phone) || text(r.phone_number),
  email: remoteEmails(r)[0] || '', address: remoteAddress(r),
}[f]);
function sameValue(f, local, r) {
  if (f === 'name') return norm(local) === norm(r.name);
  if (f === 'identification') return idKey(local) === idKey(r.identification);
  if (f === 'phone') return [r.cell_phone, r.phone_number].some(p => text(p) && phoneKey(p) === phoneKey(local));
  if (f === 'email') return remoteEmails(r).some(e => norm(e) === norm(local));
  const have = new Set(tokens(remoteAddress(r)));
  return tokens(local).every(t => have.has(t)); // הכתובת ב-Maven כוללת כבר את כל מה שיש אצלנו
}
const signature = (l) => JSON.stringify([...FIELDS.map(f => text(l[f])), l.maven_id || '']);

function planCustomersPush(locals, remotes) {
  const remote = (remotes || []).filter(r => r && r.id);
  const claimedBy = new Map(locals.filter(l => l.maven_id).map(l => [l.maven_id, l.id]));
  const newKeys = new Set();
  const items = [];
  for (const l of locals) {
    const base = { id: l.id, name: text(l.name), signature: signature(l) };
    const block = (reason) => items.push({ ...base, kind: 'blocked', reason });
    if (!base.name) { block('אין שם ללקוח'); continue; }
    const id = idKey(l.identification), email = norm(l.email);

    let match = null;
    if (l.maven_id) {
      match = remote.find(r => r.id === l.maven_id);
      if (!match) { block('מקושר ללקוח שלא נמצא ב-Maven (אולי נמחק שם)'); continue; }
    } else {
      match = remote.find(r => r.external_customer_id && r.external_customer_id === l.id) || null;
      if (!match && id) {
        const byId = remote.filter(r => idKey(r.identification) === id);
        if (byId.length > 1) { block('אותו ח.פ רשום ב-Maven אצל כמה לקוחות'); continue; }
        match = byId[0] || null;
      }
      if (!match) {
        const byName = remote.filter(r => norm(r.name) === norm(l.name));
        if (byName.length > 1) { block('יש ב-Maven כמה לקוחות בשם הזה'); continue; }
        match = byName[0] || null;
        if (match && id && idKey(match.identification)) { block('יש ב-Maven לקוח באותו שם עם ח.פ אחר'); continue; }
      }
    }
    if (match) {
      const owner = claimedBy.get(match.id);
      if (owner && owner !== l.id) { block('לקוח כפול באפליקציה: כרטיס אחר כבר מקושר לאותו לקוח ב-Maven'); continue; }
      claimedBy.set(match.id, l.id);
      const fills = [], conflicts = [];
      for (const f of FIELDS) {
        const value = text(l[f]);
        if (!value || sameValue(f, value, match)) continue;
        const theirs = remoteValue(match, f);
        if (theirs) conflicts.push({ field: f, app: value, maven: theirs }); else fills.push({ field: f, value });
      }
      const link = l.maven_id !== match.id;
      items.push({ ...base, kind: fills.length || conflicts.length || link ? 'update' : 'synced', maven_id: match.id, link, fills, conflicts });
      continue;
    }
    // Maven מזהה לקוח גם לפי מייל, ולכן מייל תפוס = לא לקוח חדש
    const mailOwner = email && remote.find(r => remoteEmails(r).some(e => norm(e) === email));
    if (mailOwner) { block(`המייל רשום ב-Maven אצל לקוח אחר: ${text(mailOwner.name)}`); continue; }
    const keys = [`n:${norm(l.name)}`, id && `i:${id}`, email && `e:${email}`].filter(Boolean);
    if (keys.some(k => newKeys.has(k))) { block('לקוח כפול באפליקציה (אותו שם, ח.פ או מייל)'); continue; }
    keys.forEach(k => newKeys.add(k));
    items.push({ ...base, kind: 'create', fills: FIELDS.filter(f => f !== 'name' && text(l[f])).map(f => ({ field: f, value: text(l[f]) })) });
  }
  return items;
}

const buildCreateBody = (l) => ({
  name: text(l.name),
  external_customer_id: l.id, // אם התשובה הלכה לאיבוד ושולחים שוב — Maven ידחה במקום ליצור כפילות
  ...(text(l.identification) ? { identification: text(l.identification) } : {}),
  ...(text(l.phone) ? { cell_phone: text(l.phone) } : {}),
  ...(text(l.email) ? { email: text(l.email) } : {}),
  ...(text(l.address) ? { address: text(l.address) } : {}),
});

// פיצול כתובת מהמשק לשדות של Maven, כך שלא תישאר עיר ישנה ליד כתובת חדשה
function addressFields(value, r) {
  const city = text(r.city);
  const parts = value.split(',').map(text).filter(Boolean);
  const last = parts[parts.length - 1];
  if (!city) return { address: value };
  if (parts.length > 1 && norm(last) === norm(city)) return { address: parts.slice(0, -1).join(', ') };
  if (parts.length > 1 && !/\d/.test(last)) return { address: parts.slice(0, -1).join(', '), city: last };
  return { address: value, city: '' };
}

// item מהתוכנית + ההכרעות → מה נשלח ל-Maven (null = אין מה לשלוח) ומה מתעדכן אצלנו
function resolveUpdate(item, r, { fill = false, choices = {} } = {}) {
  const send = {}, localPatch = {};
  if (fill) for (const f of item.fills) send[f.field] = f.value;
  for (const c of item.conflicts) {
    if (choices[c.field] === 'app') send[c.field] = c.app;
    else if (choices[c.field] === 'maven') localPatch[c.field] = c.maven;
  }
  let body = null;
  if (Object.keys(send).length) {
    const emails = remoteEmails(r);
    // רשימת המיילים נכתבת מחדש בכל עדכון, לכן שולחים תמיד את כולם
    const list = send.email ? [send.email, ...emails.slice(1).filter(e => norm(e) !== norm(send.email))] : emails;
    body = {
      id: r.id,
      name: send.name || text(r.name),
      ...(send.identification ? { identification: send.identification } : {}),
      ...(send.phone ? { [text(r.cell_phone) || !text(r.phone_number) ? 'cell_phone' : 'phone_number']: send.phone } : {}),
      ...(send.address ? addressFields(send.address, r) : {}),
      ...(list.length ? { email: list[0], emails: list.slice(1) } : {}),
    };
  }
  if (item.link && (fill || body || Object.keys(localPatch).length)) localPatch.maven_id = r.id;
  return { body, localPatch };
}

module.exports = { planCustomersPush, buildCreateBody, resolveUpdate, signature };
