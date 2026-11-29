// סיכום תשלומים לתעודת שקילה — אותו חישוב כמו בשרת (backend/stateGuards.js derivePayments),
// כדי שהתצוגה תתעדכן מיד גם כשהסכום הכולל של התעודה משתנה.
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export function paymentSummary(cert) {
  const payments = Array.isArray(cert?.payments) ? cert.payments : [];
  const total = round2(cert?.total_amount);
  const paid = round2(payments.reduce((s, p) => s + (Number(p?.amount) || 0), 0));
  const balance = round2(total - paid);
  const status = paid <= 0 ? 'unpaid' : balance > 0.009 ? 'partial' : 'paid';
  return { payments, total, paid, balance, status };
}
