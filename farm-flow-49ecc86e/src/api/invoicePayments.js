// תשלומים וניפוי/שחזור של חשבוניות ספקים (backend/supplierInvoices.js)
import { getToken } from '@/api/localClient';

const BASE_URL = import.meta.env.VITE_API_URL || '/api';

async function call(method, path, body) {
  const res = await fetch(`${BASE_URL}/invoices${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export const payInvoices = (payload) => call('POST', '/pay', payload);
export const deleteInvoicePayment = (id, paymentId) => call('DELETE', `/${id}/payments/${paymentId}`);
export const markNotInvoice = (id) => call('POST', `/${id}/not-invoice`);
export const restoreInvoice = (id) => call('POST', `/${id}/restore-invoice`);
