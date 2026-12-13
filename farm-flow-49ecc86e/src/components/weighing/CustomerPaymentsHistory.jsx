import React, { useEffect, useMemo, useState } from "react";
import { format } from "date-fns";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Loader2, Trash2, Pencil } from "lucide-react";
import { CustomerPayment } from "@/entities/all";
import { apiFetch, BASE_URL } from "@/api/localClient";
import { useToast } from "@/components/ui/use-toast";
import CustomerPaymentDialog, { METHOD_HE, money } from "./CustomerPaymentDialog";

const fmtDate = (d) => { try { return format(new Date(d), "dd/MM/yyyy"); } catch { return d || ""; } };

export async function cancelCustomerPayment(payment, farmId) {
  const n = (payment.allocations || []).length;
  if (!window.confirm(`לבטל את התשלום של ${money(payment.amount)} מ-${payment.customer_name || "הלקוח"}?\nהשיוך יוסר מ-${n} תעודות והיתרות שלהן יחזרו.`)) return false;
  await apiFetch(`${BASE_URL}/customer-payments/${payment.id}?farm_id=${encodeURIComponent(farmId || "")}`, { method: "DELETE" });
  return true;
}

/** היסטוריית תשלומי לקוחות — עם השיוך לתעודות, עריכת תשלום וביטול. */
export default function CustomerPaymentsHistory({ open, onOpenChange, farmId, onChanged }) {
  const { toast } = useToast();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [q, setQ] = useState("");
  const [busyId, setBusyId] = useState(null);
  const [allocating, setAllocating] = useState(null); // התשלום הנערך

  const load = () => {
    if (!farmId) return;
    setLoading(true);
    CustomerPayment.filter({ farm_id: farmId }, "-date")
      .then(r => setRows(Array.isArray(r) ? r : []))
      .catch(() => setRows([]))
      .finally(() => setLoading(false));
  };
  useEffect(() => { if (open) { setQ(""); load(); } }, [open, farmId]);

  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return rows
      .filter(p => !s || String(p.customer_name || "").toLowerCase().includes(s) || String(p.reference || "").toLowerCase().includes(s))
      .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")) || String(b.created_at || "").localeCompare(String(a.created_at || "")));
  }, [rows, q]);

  const handleCancel = async (p) => {
    setBusyId(p.id);
    try {
      if (await cancelCustomerPayment(p, farmId)) {
        toast({ title: "התשלום בוטל" });
        setRows(prev => prev.filter(x => x.id !== p.id));
        onChanged?.();
      }
    } catch (e) {
      toast({ title: "שגיאה בביטול התשלום", description: e?.message, variant: "destructive" });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent dir="rtl" className="max-w-2xl max-h-[92vh] overflow-y-auto">
        <DialogHeader><DialogTitle>תשלומי לקוחות</DialogTitle></DialogHeader>
        <Input value={q} onChange={e => setQ(e.target.value)} placeholder="חיפוש לפי לקוח או אסמכתא..." className="h-9" />
        {loading ? (
          <div className="flex justify-center py-8"><Loader2 className="w-5 h-5 animate-spin text-gray-400" /></div>
        ) : shown.length === 0 ? (
          <p className="text-sm text-gray-500 text-center py-8">לא נרשמו תשלומי לקוחות</p>
        ) : (
          <ul className="divide-y rounded-lg border">
            {shown.map(p => (
              <li key={p.id} className="px-3 py-2.5">
                <div className="flex items-start gap-3">
                  <div className="flex-1 min-w-0 cursor-pointer" onClick={() => setAllocating(p)}>
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <span className="font-semibold">{p.customer_name || "—"}</span>
                      <span className="font-bold tabular-nums">{money(p.amount)}</span>
                      <span className="text-xs text-gray-500">{fmtDate(p.date)} · {METHOD_HE[p.method] || p.method}{p.reference ? ` · אסמכתא ${p.reference}` : ""}</span>
                    </div>
                    <div className="text-xs text-gray-600 mt-1">
                      {(p.allocations || []).length
                        ? (p.allocations || []).map(a => `${a.certificate_id === "__opening__" ? "יתרת פתיחה" : `#${a.certificate_number}`} ${money(a.amount)}`).join(" · ")
                        : <span className="text-blue-700">לא שויך לתעודות</span>}
                      {Number(p.unallocated_amount) > 0.009 && <span className="text-blue-700"> · זכות {money(p.unallocated_amount)}</span>}
                    </div>
                    {p.notes && <div className="text-xs text-gray-500 mt-0.5">{p.notes}</div>}
                  </div>
                  <Button variant="outline" size="sm" className="h-9 shrink-0" disabled={!!busyId} onClick={() => setAllocating(p)}
                    aria-label="ערוך תשלום" title="עריכת פרטי התשלום והשיוך לתעודות">
                    <Pencil className="w-4 h-4 sm:ml-1" /><span className="hidden sm:inline">עריכה</span>
                  </Button>
                  <Button variant="ghost" size="icon" aria-label="בטל תשלום" className="h-9 w-9 text-gray-400 hover:text-red-600 shrink-0"
                    disabled={!!busyId} onClick={() => handleCancel(p)}>
                    {busyId === p.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </DialogContent>
      <CustomerPaymentDialog
        open={!!allocating}
        onOpenChange={(o) => { if (!o) setAllocating(null); }}
        farmId={farmId}
        editPayment={allocating}
        onSaved={(saved) => {
          if (saved?.id) setRows(prev => prev.map(x => x.id === saved.id ? { ...x, ...saved } : x));
          onChanged?.();
        }}
      />
    </Dialog>
  );
}
