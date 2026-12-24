import React, { useEffect, useMemo, useState } from "react";
import { format } from "date-fns";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Loader2, Trash2, Pencil, RotateCcw } from "lucide-react";
import { CustomerPayment, CancelledCustomerPayment } from "@/entities/all";
import { apiFetch, BASE_URL } from "@/api/localClient";
import { useToast } from "@/components/ui/use-toast";
import CustomerPaymentDialog, { METHOD_HE, money } from "./CustomerPaymentDialog";

const fmtDate = (d) => { try { return format(new Date(d), "dd/MM/yyyy"); } catch { return d || ""; } };

export async function cancelCustomerPayment(payment, farmId) {
  const n = (payment.allocations || []).length;
  if (!window.confirm(`לבטל את התשלום של ${money(payment.amount)} מ-${payment.customer_name || "הלקוח"}?\nהשיוך יוסר מ-${n} תעודות והיתרות שלהן יחזרו להיות פתוחות.\nאפשר לשחזר אחר כך מ"תשלומי לקוחות", בלשונית "מבוטלים".`)) return false;
  await apiFetch(`${BASE_URL}/customer-payments/${payment.id}?farm_id=${encodeURIComponent(farmId || "")}`, { method: "DELETE" });
  return true;
}

// מחזיר את התשלום המשוחזר, או null אם המשתמש חזר בו
async function restoreCustomerPayment(payment, farmId) {
  const post = (force) => apiFetch(`${BASE_URL}/customer-payments/${payment.id}/restore?farm_id=${encodeURIComponent(farmId || "")}`, { method: "POST", body: JSON.stringify({ force }) });
  try { return await post(false); }
  catch (e) {
    if (e.code !== "possible_duplicate") throw e;
    if (!window.confirm(`${e.message}. אם רשמת אותו מחדש אחרי הביטול, השחזור ייצור כפילות.\nלשחזר בכל זאת?`)) return null;
    return post(true);
  }
}

/** היסטוריית תשלומי לקוחות — עם השיוך לתעודות, עריכת תשלום, ביטול ושחזור. */
export default function CustomerPaymentsHistory({ open, onOpenChange, farmId, onChanged }) {
  const { toast } = useToast();
  const [rows, setRows] = useState([]);
  const [cancelled, setCancelled] = useState([]);
  const [tab, setTab] = useState("active"); // active | cancelled
  const [loading, setLoading] = useState(false);
  const [q, setQ] = useState("");
  const [busyId, setBusyId] = useState(null);
  const [allocating, setAllocating] = useState(null); // התשלום הנערך

  const load = () => {
    if (!farmId) return;
    setLoading(true);
    Promise.all([CustomerPayment, CancelledCustomerPayment].map(E => E.filter({ farm_id: farmId }, "-date").then(r => (Array.isArray(r) ? r : []))))
      .then(([active, gone]) => { setRows(active); setCancelled(gone); })
      .catch((e) => { setRows([]); setCancelled([]); toast({ title: "טעינת התשלומים נכשלה", description: e?.message, variant: "destructive" }); })
      .finally(() => setLoading(false));
  };
  useEffect(() => { if (open) { setQ(""); setTab("active"); load(); } }, [open, farmId]);

  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    const at = (p) => String((tab === "cancelled" ? p.cancelled_at : p.date) || "");
    return (tab === "cancelled" ? cancelled : rows)
      .filter(p => !s || String(p.customer_name || "").toLowerCase().includes(s) || String(p.reference || "").toLowerCase().includes(s))
      .sort((a, b) => at(b).localeCompare(at(a)) || String(b.created_at || "").localeCompare(String(a.created_at || "")));
  }, [rows, cancelled, tab, q]);

  const handleCancel = async (p) => {
    setBusyId(p.id);
    try {
      if (await cancelCustomerPayment(p, farmId)) {
        toast({ title: "התשלום בוטל ועבר למבוטלים" });
        load();
        onChanged?.();
      }
    } catch (e) {
      toast({ title: "שגיאה בביטול התשלום", description: e?.message, variant: "destructive" });
    } finally {
      setBusyId(null);
    }
  };

  const handleRestore = async (p) => {
    setBusyId(p.id);
    try {
      const saved = await restoreCustomerPayment(p, farmId);
      if (!saved) return;
      const dropped = saved.dropped || [];
      if (dropped.length) {
        toast({
          title: "התשלום שוחזר, אבל חלק ממנו לא שויך",
          description: `${dropped.map(d => `${d.certificate_id === "__opening__" ? "יתרת פתיחה" : `#${d.certificate_number}`} ${money(d.amount)}`).join(" · ")}. הסכום נשאר כזכות ללקוח, כי התעודה נמחקה או שכבר אין בה יתרה`,
          variant: "destructive",
        });
      } else toast({ title: "התשלום שוחזר" });
      load();
      onChanged?.();
    } catch (e) {
      toast({ title: "שחזור התשלום נכשל", description: e?.message, variant: "destructive" });
    } finally {
      setBusyId(null);
    }
  };

  const isCancelled = tab === "cancelled";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent dir="rtl" className="max-w-2xl max-h-[92vh] overflow-y-auto">
        <DialogHeader><DialogTitle>תשלומי לקוחות</DialogTitle></DialogHeader>
        <div className="grid grid-cols-2 gap-1 rounded-lg bg-gray-100 p-1">
          {[["active", "פעילים", rows], ["cancelled", "מבוטלים", cancelled]].map(([key, label, list]) => (
            <button key={key} type="button" aria-pressed={tab === key} onClick={() => setTab(key)}
              className={`h-10 rounded-md text-sm font-medium transition-colors ${tab === key ? "bg-white shadow-sm text-gray-900" : "text-gray-600"}`}>
              {label} <span className="text-xs text-gray-500">{list.length}</span>
            </button>
          ))}
        </div>
        <Input value={q} onChange={e => setQ(e.target.value)} placeholder="חיפוש לפי לקוח או אסמכתא..." className="h-9" />
        {loading ? (
          <div className="flex justify-center py-8"><Loader2 className="w-5 h-5 animate-spin text-gray-400" /></div>
        ) : shown.length === 0 ? (
          <p className="text-sm text-gray-500 text-center py-8">{q.trim() ? "אין תשלומים שמתאימים לחיפוש" : isCancelled ? "אין תשלומים מבוטלים" : "לא נרשמו תשלומי לקוחות"}</p>
        ) : (
          <ul className="divide-y rounded-lg border">
            {shown.map(p => (
              <li key={p.id} className="px-3 py-2.5">
                <div className="flex items-start gap-3">
                  <div className={`flex-1 min-w-0 ${isCancelled ? "" : "cursor-pointer"}`} onClick={isCancelled ? undefined : () => setAllocating(p)}>
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <span className="font-semibold">{p.customer_name || "—"}</span>
                      <span className="font-bold tabular-nums">{money(p.amount)}</span>
                      <span className="text-xs text-gray-500">{fmtDate(p.date)} · {METHOD_HE[p.method] || p.method}{p.reference ? ` · אסמכתא ${p.reference}` : ""}</span>
                    </div>
                    <div className="text-xs text-gray-600 mt-1">
                      {(p.allocations || []).length
                        ? (p.allocations || []).map((a, i) => (
                          <React.Fragment key={a.certificate_id}>
                            {i > 0 && " · "}
                            <span className="inline-block"><bdi>{a.certificate_id === "__opening__" ? "יתרת פתיחה" : `#${a.certificate_number}`}</bdi> <bdi>{money(a.amount)}</bdi></span>
                          </React.Fragment>
                        ))
                        : <span className="text-blue-700">לא שויך לתעודות</span>}
                      {Number(p.unallocated_amount) > 0.009 && <span className="text-blue-700"> · זכות {money(p.unallocated_amount)}</span>}
                    </div>
                    {p.notes && <div className="text-xs text-gray-500 mt-0.5">{p.notes}</div>}
                    {isCancelled && <div className="text-xs text-red-700 mt-0.5">בוטל ב-{fmtDate(p.cancelled_at)}{p.cancelled_by ? ` ע"י ${p.cancelled_by}` : ""}</div>}
                  </div>
                  {isCancelled ? (
                    <Button variant="outline" size="sm" className="h-10 shrink-0" disabled={!!busyId} onClick={() => handleRestore(p)}>
                      {busyId === p.id ? <Loader2 className="w-4 h-4 ml-1 animate-spin" /> : <RotateCcw className="w-4 h-4 ml-1" />}שחזר
                    </Button>
                  ) : (<>
                  <Button variant="outline" size="sm" className="h-9 shrink-0" disabled={!!busyId} onClick={() => setAllocating(p)}
                    aria-label="ערוך תשלום" title="עריכת פרטי התשלום והשיוך לתעודות">
                    <Pencil className="w-4 h-4 sm:ml-1" /><span className="hidden sm:inline">עריכה</span>
                  </Button>
                  <Button variant="ghost" size="icon" aria-label="בטל תשלום" className="h-9 w-9 text-gray-400 hover:text-red-600 shrink-0"
                    disabled={!!busyId} onClick={() => handleCancel(p)}>
                    {busyId === p.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                  </Button>
                  </>)}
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
