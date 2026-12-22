// לוגיקה משותפת לחשבוניות ספקים: סיווג מסמכים, מצב תשלום, שיוך ללקוח וסיכומים חודשיים.

export const INVOICE_TYPES = [
  ['tax_invoice', 'חשבונית מס'],
  ['deal_invoice', 'חשבונית עסקה'],
  ['credit', 'זיכוי'],
  ['receipt', 'קבלה'],
  ['delivery_note', 'תעודת משלוח'],
  ['other', 'אחר'],
];
export const TYPE_LABEL = Object.fromEntries(INVOICE_TYPES);
const NON_INVOICE = new Set(['receipt', 'delivery_note', 'other']);

// invoice = נספר בחשבוניות; other = קבלה / תעודת משלוח / אחר; excluded = המשתמש סימן "לא חשבונית".
// סוג שלא זוהה נשאר בחשבוניות, כדי שחשבונית לא תיעלם בגלל זיהוי חסר.
export const categoryOf = (inv) =>
  inv?.not_invoice ? 'excluded' : NON_INVOICE.has(inv?.invoice_type) ? 'other' : 'invoice';

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const hasTotal = (inv) => inv?.total !== null && inv?.total !== undefined && inv?.total !== '' && Number.isFinite(Number(inv.total));
export const localToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

// מחושב מ-payments ולא מהשדות השמורים — לחשבוניות ישנות אין שדות נגזרים.
// sign: זיכוי מקטין את הסכומים; paid/balance עצמם תמיד חיוביים.
export function paymentInfo(inv, today = localToday()) {
  const sign = inv?.invoice_type === 'credit' || Number(inv?.total) < 0 ? -1 : 1;
  const paid = round2((Array.isArray(inv?.payments) ? inv.payments : []).reduce((s, p) => s + (Number(p?.amount) || 0), 0));
  const total = hasTotal(inv) ? Math.abs(round2(inv.total)) : null;
  const balance = total === null ? null : round2(total - paid);
  const status = paid <= 0 ? 'unpaid' : balance === null || balance > 0.009 ? 'partial' : 'paid';
  const overdue = sign > 0 && status !== 'paid' && balance > 0 && !!inv?.due_date && inv.due_date < today;
  return { sign, total, paid, balance, status, overdue };
}
export const canPay = (inv) => categoryOf(inv) !== 'excluded' && paymentInfo(inv).balance > 0;

export const PAY_LABEL = { unpaid: 'לא שולם', partial: 'שולם חלקית', paid: 'שולם' };
export const payLabel = (info) => (info.sign < 0 ? { unpaid: 'טרם קוזז', partial: 'קוזז חלקית', paid: 'קוזז' }[info.status] : PAY_LABEL[info.status]);

export function fmtMoney(n, currency = 'ILS', digits = 2) {
  if (n === null || n === undefined || isNaN(Number(n))) return '—';
  const sign = currency === 'USD' ? '$' : currency === 'EUR' ? '€' : '₪';
  const v = Number(n);
  return `${v < 0 ? '\u200e-' : ''}${sign}${Math.abs(v).toLocaleString('he-IL', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

// ── שיוך ללקוח ──
const digits = (v) => String(v || '').replace(/\D/g, '');
const normName = (s) => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();

// לקוח שהוא אותו גוף כמו הספק: לפי ח.פ, ואם אין — לפי שם זהה. רק כשיש התאמה אחת.
export function matchCustomer(inv, supplier, customers) {
  const one = (list) => (list.length === 1 ? list[0] : null);
  const vat = digits(supplier?.vat_id) || digits(inv?.extracted_raw?.supplier_vat_id);
  const byVat = vat.length >= 7 ? one(customers.filter(c => digits(c.identification) === vat)) : null;
  if (byVat) return byVat;
  const names = new Set([normName(supplier?.name), normName(inv?.supplier_name)].filter(Boolean));
  return one(customers.filter(c => names.has(normName(c.name)) && !(vat.length >= 7 && digits(c.identification).length >= 7)));
}
// לקוחות Maven קודם, אחריהם השאר — לפי א"ב
export const sortCustomers = (customers) => [...(Array.isArray(customers) ? customers : [])]
  .sort((a, b) => (b.maven_id ? 1 : 0) - (a.maven_id ? 1 : 0) || String(a.name || '').localeCompare(String(b.name || ''), 'he'));
export const customerLabel = (c) => `${c.name || 'ללא שם'}${c.maven_id ? ' · Maven' : ''}`;

// ── סיכומים ──
export const MONTH_NAMES = ['ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני', 'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'];
export const monthKey = (inv) => { const m = /^\d{4}-(0[1-9]|1[0-2])/.exec(String(inv?.date || inv?.created_at || '')); return m ? m[0] : null; };
export const monthLabel = (key) => `${MONTH_NAMES[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`;

// חשבונית שנדחתה אינה התחייבות לתשלום — לא נכנסת לסכומים
export const countsInTotals = (inv) => categoryOf(inv) === 'invoice' && inv.status !== 'rejected';

export function sumInvoices(list) {
  const t = { count: 0, total: 0, vat: 0, paid: 0, open: 0, overdue: 0, noTotal: 0 };
  for (const inv of list) {
    const p = paymentInfo(inv);
    t.count++;
    if (p.total === null) { t.noTotal++; continue; }
    t.total += p.sign * p.total;
    t.vat += p.sign * Math.abs(Number(inv.vat_amount) || 0);
    t.paid += p.sign * p.paid;
    t.open += p.sign * p.balance;
    if (p.overdue) t.overdue += p.balance;
  }
  for (const k of ['total', 'vat', 'paid', 'open', 'overdue']) t[k] = round2(t[k]);
  return t;
}

export function lastMonths(n, today = localToday()) {
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7)) - 1;
  return Array.from({ length: n }, (_, i) => { const d = new Date(y, m - (n - 1 - i), 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; });
}
export const yearMonths = (year) => Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`);

export function monthlySummary(list, months) {
  const by = new Map(months.map(k => [k, []]));
  for (const inv of list) by.get(monthKey(inv))?.push(inv);
  return months.map(key => ({ key, label: monthLabel(key), short: `${key.slice(5, 7)}/${key.slice(2, 4)}`, ...sumInvoices(by.get(key)) }));
}

export function partySummary(list, keyOf, nameOf) {
  const by = new Map();
  for (const inv of list) {
    const k = keyOf(inv);
    if (!by.has(k)) by.set(k, { key: k, name: nameOf(inv), items: [] });
    by.get(k).items.push(inv);
  }
  return [...by.values()].map(({ items, ...g }) => ({ ...g, ...sumInvoices(items) })).sort((a, b) => b.total - a.total);
}
