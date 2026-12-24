import React, { useState } from "react";
import { format } from "date-fns";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Wallet, Plus, Loader2, Link2, Unlink } from "lucide-react";
import { apiFetch, BASE_URL } from "@/api/localClient";
import { useToast } from "@/components/ui/use-toast";
import { paymentSummary } from "./payments";
import CustomerPaymentDialog, { METHOD_HE, money } from "./CustomerPaymentDialog";

export { paymentSummary };

export const PAYMENT_STATUS = {
  unpaid: { label: "לא שולם", className: "bg-gray-100 text-gray-700 border-gray-200" },
  partial: { label: "שולם חלקית", className: "bg-amber-100 text-amber-800 border-amber-200" },
  paid: { label: "שולם", className: "bg-green-100 text-green-800 border-green-200" },
};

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

/**
 * מצב התשלום של תעודת שקילה. התשלום עצמו נרשם כ"תשלום לקוח" (CustomerPaymentDialog) שמסמן אילו
 * תעודות הוא סוגר — הכפתור כאן פותח אותו עם הלקוח והתעודה הזו מסומנת מראש.
 *   onChanged()      — לרענון התעודה אחרי רישום/ביטול
 * אין כאן מחיקת תשלום: אפשר רק להסיר שיוך. ביטול תשלום נעשה מ"תשלומי לקוחות", ומשם גם משחזרים.
 */
export default function CertificatePaymentsCard({ certificate, farmId, customers, onChanged }) {
  const { toast } = useToast();
  const { payments, total, paid, balance, status } = paymentSummary(certificate);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [busyId, setBusyId] = useState(null);

  // מסיר את השיוך לתעודה הזו בלבד — התשלום נשאר, והסכום הופך לזכות ללקוח
  const unlinkEntry = async (p) => {
    if (!window.confirm(`להסיר את השיוך של ${money(p.amount)} מהתעודה?\nהתשלום עצמו לא יימחק. הסכום יישמר כזכות ללקוח, ואפשר לשייך אותו לתעודה אחרת דרך "תשלומי לקוחות", בעריכת התשלום.`)) return;
    setBusyId(p.id);
    try {
      await apiFetch(`${BASE_URL}/customer-payments/${p.customer_payment_id}/allocations/${certificate.id}?farm_id=${encodeURIComponent(farmId || "")}`, { method: "DELETE" });
      toast({ title: "השיוך הוסר, התשלום נשמר" });
      onChanged?.();
    } catch (e) {
      toast({ title: "הסרת השיוך נכשלה", description: e?.message, variant: "destructive" });
    } finally {
      setBusyId(null);
    }
  };

  const pct = total > 0 ? Math.min(100, Math.max(0, (paid / total) * 100)) : 0;
  const s = PAYMENT_STATUS[status];
  const canPay = !!certificate?.customer_id && balance > 0.009;

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <Wallet className="w-5 h-5 text-emerald-600" aria-hidden="true" />
            תשלומים
            <Badge variant="outline" className={s.className}>{s.label}</Badge>
          </CardTitle>
          <Button size="sm" onClick={() => setDialogOpen(true)} disabled={!canPay} className="min-h-[40px] sm:min-h-0"
            title={!certificate?.customer_id ? "לתעודה אין לקוח" : balance <= 0.009 ? "אין יתרה לתשלום" : undefined}>
            <Plus className="w-4 h-4 ml-1" />תשלום לקוח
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
                    {p.customer_payment_id && <span className="inline-flex items-center gap-0.5 text-[11px] text-emerald-700"><Link2 className="w-3 h-3" />תשלום לקוח</span>}
                  </div>
                  <div className="text-xs text-gray-500 truncate">
                    {fmtDate(p.date)}
                    {p.reference ? ` · אסמכתא ${p.reference}` : ""}
                    {p.notes ? ` · ${p.notes}` : ""}
                  </div>
                </div>
                {p.customer_payment_id && (
                  <Button variant="outline" size="sm" className="h-10 px-2.5 shrink-0" disabled={!!busyId} onClick={() => unlinkEntry(p)}
                    title="מסיר את התשלום מהתעודה הזו בלי למחוק אותו">
                    {busyId === p.id ? <Loader2 className="w-4 h-4 ml-1 animate-spin" /> : <Unlink className="w-4 h-4 ml-1" />}הסר שיוך
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </CardContent>

      <CustomerPaymentDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        farmId={farmId}
        customers={customers}
        defaultCustomerId={certificate?.customer_id}
        preselectCertIds={certificate?.id ? [certificate.id] : []}
        onSaved={() => onChanged?.()}
      />
    </Card>
  );
}
