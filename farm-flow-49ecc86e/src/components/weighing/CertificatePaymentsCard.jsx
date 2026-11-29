import React, { useState } from "react";
import { format } from "date-fns";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { DateInput } from "@/components/ui/date-input";
import { Wallet, Plus, Trash2, Loader2 } from "lucide-react";
import { paymentSummary } from "./payments";

export { paymentSummary };

export const PAYMENT_METHODS = [
  ["cash", "מזומן"],
  ["bank_transfer", "העברה בנקאית"],
  ["check", "צ'ק"],
  ["credit", "אשראי"],
  ["bit", "ביט / פייבוקס"],
  ["other", "אחר"],
];
const METHOD_HE = Object.fromEntries(PAYMENT_METHODS);
export const PAYMENT_STATUS = {
  unpaid: { label: "לא שולם", className: "bg-gray-100 text-gray-700 border-gray-200" },
  partial: { label: "שולם חלקית", className: "bg-amber-100 text-amber-800 border-amber-200" },
  paid: { label: "שולם", className: "bg-green-100 text-green-800 border-green-200" },
};

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const money = (n) => `₪${(Number(n) || 0).toLocaleString("he-IL", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function PaymentStatusBadge({ cert, className = "" }) {
  const { status, balance } = paymentSummary(cert);
  if (status === "unpaid" || !(Number(cert?.total_amount) > 0)) return null;
  const s = PAYMENT_STATUS[status];
  return (
    <Badge variant="outline" className={`${s.className} ${className}`} title={status === "partial" ? `יתרה לתשלום ${money(balance)}` : undefined}>
      {s.label}{status === "partial" ? ` · יתרה ${money(balance)}` : ""}
    </Badge>
  );
}

const fmtDate = (d) => { try { return format(new Date(d), "dd/MM/yyyy"); } catch { return d || ""; } };
const newId = () => (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `p-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);

/**
 * תשלומים על תעודת שקילה: רישום תשלום מלא או חלקי, ויתרה לתשלום.
 * onSave(payments) — שומר את הרשימה המלאה על התעודה (השרת גוזר paid_amount / balance_due / payment_status).
 */
export default function CertificatePaymentsCard({ certificate, onSave, userName }) {
  const { payments, total, paid, balance, status } = paymentSummary(certificate);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState(null);
  const [form, setForm] = useState(null);

  const openAdd = () => {
    setForm({ date: format(new Date(), "yyyy-MM-dd"), amount: balance > 0 ? String(balance) : "", method: "cash", reference: "", notes: "" });
    setOpen(true);
  };

  const amountNum = round2(form?.amount);
  const overpay = form && amountNum > balance + 0.009;

  const handleAdd = async () => {
    if (!(amountNum > 0)) return;
    setSaving(true);
    try {
      const entry = {
        id: newId(), date: form.date, amount: amountNum, method: form.method,
        reference: form.reference.trim(), notes: form.notes.trim(),
        created_at: new Date().toISOString(), created_by: userName || "",
      };
      await onSave([...payments, entry]);
      setOpen(false);
    } catch { /* ההודעה מוצגת ע"י onSave; הדיאלוג נשאר פתוח */ } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id) => {
    setDeletingId(id);
    try { await onSave(payments.filter(p => p.id !== id)); } catch { /* הודעה ב-onSave */ } finally { setDeletingId(null); }
  };

  const pct = total > 0 ? Math.min(100, Math.max(0, (paid / total) * 100)) : 0;
  const s = PAYMENT_STATUS[status];

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <Wallet className="w-5 h-5 text-emerald-600" aria-hidden="true" />
            תשלומים
            <Badge variant="outline" className={s.className}>{s.label}</Badge>
          </CardTitle>
          <Button size="sm" onClick={openAdd} disabled={!(total > 0) && payments.length === 0} className="min-h-[40px] sm:min-h-0">
            <Plus className="w-4 h-4 ml-1" />רשום תשלום
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-3 gap-2 text-center">
          <div className="rounded-lg bg-gray-50 p-2">
            <div className="text-[11px] text-gray-500">סה"כ לתשלום</div>
            <div className="font-bold tabular-nums">{money(total)}</div>
          </div>
          <div className="rounded-lg bg-emerald-50 p-2">
            <div className="text-[11px] text-emerald-700">שולם</div>
            <div className="font-bold tabular-nums text-emerald-800">{money(paid)}</div>
          </div>
          <div className={`rounded-lg p-2 ${balance > 0.009 ? "bg-amber-50" : balance < -0.009 ? "bg-blue-50" : "bg-gray-50"}`}>
            <div className={`text-[11px] ${balance > 0.009 ? "text-amber-700" : balance < -0.009 ? "text-blue-700" : "text-gray-500"}`}>
              {balance < -0.009 ? "יתרת זכות" : "יתרה לתשלום"}
            </div>
            <div className={`font-bold tabular-nums ${balance > 0.009 ? "text-amber-800" : balance < -0.009 ? "text-blue-800" : ""}`}>{money(Math.abs(balance))}</div>
          </div>
        </div>
        {total > 0 && (
          <div className="h-2 rounded-full bg-gray-100 overflow-hidden" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100} aria-label="אחוז ששולם">
            <div className={`h-full ${status === "paid" ? "bg-green-500" : "bg-amber-500"}`} style={{ width: `${pct}%` }} />
          </div>
        )}

        {payments.length === 0 ? (
          <p className="text-sm text-gray-500 text-center py-2">לא נרשמו תשלומים לתעודה</p>
        ) : (
          <ul className="divide-y rounded-lg border">
            {[...payments].sort((a, b) => String(a.date || "").localeCompare(String(b.date || ""))).map(p => (
              <li key={p.id} className="flex items-center gap-3 px-3 py-2">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold tabular-nums">{money(p.amount)}</span>
                    <span className="text-xs text-gray-600">{METHOD_HE[p.method] || p.method || ""}</span>
                  </div>
                  <div className="text-xs text-gray-500 truncate">
                    {fmtDate(p.date)}
                    {p.reference ? ` · אסמכתא ${p.reference}` : ""}
                    {p.notes ? ` · ${p.notes}` : ""}
                  </div>
                </div>
                <Button variant="ghost" size="icon" aria-label="מחק תשלום" className="h-9 w-9 text-gray-400 hover:text-red-600"
                  disabled={!!deletingId}
                  onClick={() => { if (window.confirm(`למחוק תשלום של ${money(p.amount)}?`)) handleDelete(p.id); }}>
                  {deletingId === p.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </CardContent>

      <Dialog open={open} onOpenChange={(o) => !saving && setOpen(o)}>
        <DialogContent dir="rtl" className="max-w-md">
          <DialogHeader><DialogTitle>רישום תשלום</DialogTitle></DialogHeader>
          {form && (
            <div className="space-y-3">
              <div className="text-sm text-gray-600">
                יתרה לתשלום: <span className="font-semibold tabular-nums">{money(balance)}</span>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <Label htmlFor="pay-amount">סכום (₪)</Label>
                  <Input id="pay-amount" type="number" inputMode="decimal" step="0.01" min="0" value={form.amount}
                    onChange={e => setForm(f => ({ ...f, amount: e.target.value }))} className="mt-1" autoFocus />
                </div>
                <div>
                  <Label htmlFor="pay-date">תאריך</Label>
                  <DateInput id="pay-date" value={form.date} onChange={e => setForm(f => ({ ...f, date: e.target.value }))} className="mt-1" />
                </div>
              </div>
              {balance > 0 && (
                <div className="flex gap-2">
                  <Button type="button" variant="outline" size="sm" onClick={() => setForm(f => ({ ...f, amount: String(balance) }))}>מלוא היתרה</Button>
                  <Button type="button" variant="outline" size="sm" onClick={() => setForm(f => ({ ...f, amount: String(round2(balance / 2)) }))}>חצי</Button>
                </div>
              )}
              {overpay && <p className="text-xs text-amber-700">הסכום גבוה מהיתרה — ייווצר עודף (יתרת זכות) של {money(amountNum - balance)}.</p>}
              {amountNum > 0 && !overpay && amountNum < balance - 0.009 && (
                <p className="text-xs text-gray-600">תשלום חלקי — תישאר יתרה לתשלום של {money(balance - amountNum)}.</p>
              )}
              <div>
                <Label>אמצעי תשלום</Label>
                <Select value={form.method} onValueChange={v => setForm(f => ({ ...f, method: v }))}>
                  <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {PAYMENT_METHODS.map(([v, l]) => <SelectItem key={v} value={v}>{l}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label htmlFor="pay-ref">אסמכתא (מס' צ'ק / העברה)</Label>
                <Input id="pay-ref" value={form.reference} onChange={e => setForm(f => ({ ...f, reference: e.target.value }))} className="mt-1" />
              </div>
              <div>
                <Label htmlFor="pay-notes">הערה</Label>
                <Input id="pay-notes" value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} className="mt-1" />
              </div>
            </div>
          )}
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setOpen(false)} disabled={saving}>ביטול</Button>
            <Button onClick={handleAdd} disabled={saving || !(amountNum > 0)}>
              {saving && <Loader2 className="w-4 h-4 ml-2 animate-spin" />}שמור תשלום
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
