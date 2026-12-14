const RECENT_DAYS = 90;

/**
 * ממיין לקוחות/ספקים לפי תדירות: מספר התעודות ב-90 הימים האחרונים,
 * בשוויון — סך כל התעודות, ובשוויון — הסדר המקורי (לפי שם).
 */
export function sortByUsage(parties, certificates, key = "customer_id") {
  const from = new Date(Date.now() - RECENT_DAYS * 864e5).toISOString().slice(0, 10);
  const recent = new Map();
  const total = new Map();
  for (const c of certificates || []) {
    const id = c?.[key];
    if (!id) continue;
    total.set(id, (total.get(id) || 0) + 1);
    if (String(c.date || "") >= from) recent.set(id, (recent.get(id) || 0) + 1);
  }
  const n = (map, r) => map.get(r.id) || 0;
  return [...(parties || [])].sort((a, b) => n(recent, b) - n(recent, a) || n(total, b) - n(total, a));
}
