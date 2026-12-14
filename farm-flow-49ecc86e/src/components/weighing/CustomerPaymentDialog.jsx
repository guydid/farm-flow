import React, { useEffect, useMemo, useState } from "react";
import { format } from "date-fns";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from "@/components/ui/dialog";
import { DateInput } from "@/components/ui/date-input";
import EntitySelect from "@/components/common/EntitySelect";
import { Loader2, Check, X } from "lucide-react";
import { WeighingCertificate, Customer, CustomerPayment } from "@/entities/all";
import { apiFetch, BASE_URL } from "@/api/localClient";
import { useToast } from "@/components/ui/use-toast";
import { paymentSummary } from "./payments";

export const PAYMENT_METHODS = [
  ["cash", "מזומן"],
  ["bank_transfer", "העברה בנקאית"],
  ["check", "צ'ק"],
  ["credit", "אשראי"],
  ["bit", "ביט / פייבוקס"],
  ["other", "אחר"],
];
export const METHOD_HE = Object.fromEntries(PAYMENT_METHODS);

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
export const money = (n) => `₪${(Number(n) || 0).toLocaleString("he-IL", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmtDate = (d) => { try { return format(new Date(d), "dd/MM/yyyy"); } catch { return d || ""; } };
// שיוך ליתרת הפתיחה של הלקוח (customer.opening_balance) — מוצג כ"תעודה" ראשונה ברשימה
export const OPENING = "__opening__";
const certLabel = (c) => (c._opening ? "יתרת פתיחה" : `#${certNo(c)}`);
const certNo = (c) => c.reference_number || c.certificate_number || String(c.id || "").slice(-5);
const sortKey = (c) => `${c.date || ""} ${c.time || ""}`;

// חלוקה מהישנה לחדשה: כל תעודה מקבלת עד גובה היתרה שלה, עד שהסכום נגמר (האחרונה — חלקית)
function autoAllocate(amount, certs) {
  let left = round2(amount);
  const out = {};
  for (const c of certs) {
    if (left <= 0.009) break;
    const a = round2(Math.min(left, c._balance));
    if (a > 0) { out[c.id] = String(a); left = round2(left - a); }
  }
  return out;
}

/**
 * editPayment — תשלום קיים: הדיאלוג עורך רק את השיוך שלו לתעודות (סכום/לקוח/פרטים נעולים).
 * תשלום לקוח: מזינים תשלום אחד ומסמנים אילו תעודות שקילה הוא סוגר (אוטומטית מהישנה לחדשה, או ידנית).
 * התעודה האחרונה יכולה להיסגר חלקית; סכום שלא שויך נשמר כזכות ללקוח.
 */
export default function CustomerPaymentDialog({ open, onOpenChange, farmId, customers, defaultCustomerId, preselectCertIds, onSaved, editPayment }) {
  const editId = editPayment?.id || null;
  const preKey = (Array.isArray(preselectCertIds) ? preselectCertIds : []).join(",");
  const { toast } = useToast();
  const [customerId, setCustomerId] = useState("");
  const [certs, setCerts] = useState([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [amount, setAmount] = useState("");
  const [amountTouched, setAmountTouched] = useState(false);
  const [alloc, setAlloc] = useState({}); // certId -> string amount
  const [date, setDate] = useState(format(new Date(), "yyyy-MM-dd"));
  const [method, setMethod] = useState("bank_transfer");
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (editPayment) {
      setCustomerId(editPayment.customer_id || "");
      setAmount(String(editPayment.amount || "")); setAmountTouched(true); setAlloc({});
    } else {
      setCustomerId(defaultCustomerId || "");
      setAmount(""); setAmountTouched(false); setAlloc({});
    }
    setDate(editPayment?.date || format(new Date(), "yyyy-MM-dd"));
    setMethod(editPayment?.method || "bank_transfer");
    setReference(editPayment?.reference || ""); setNotes(editPayment?.notes || "");
  }, [open, defaultCustomerId, editId]);

  useEffect(() => {
    if (!open || !customerId || !farmId) { setCerts([]); return; }
    let cancelled = false;
    setLoading(true);
    setLoadFailed(false);
    Promise.all([
      WeighingCertificate.filter({ farm_id: farmId, customer_id: customerId }),
      Customer.get(customerId).catch(() => null),
      CustomerPayment.filter({ farm_id: farmId, customer_id: customerId }).catch(() => []),
    ])
      .then(([rows, customer, pays]) => {
        if (cancelled) return;
        // יתרת פתיחה: כמה כבר שולם עליה (בכל התשלומים, ובלי התשלום הנערך)
        const opening = round2(customer?.opening_balance);
        let openingRow = null;
        if (opening > 0) {
          const paidOf = (list) => round2(list.reduce((t, p) => t + (p.allocations || []).filter(a => a.certificate_id === OPENING).reduce((x, a) => x + round2(a.amount), 0), 0));
          const all = Array.isArray(pays) ? pays : [];
          const paidAll = paidOf(all), paidOthers = paidOf(all.filter(p => p.id !== editId));
          openingRow = { id: OPENING, _opening: true, date: customer.opening_balance_date || "", time: "", total_amount: opening,
            payments: paidAll ? [{ amount: paidAll }] : [], _balance: Math.max(0, round2(opening - paidOthers)), _closedNow: opening - paidAll <= 0.009 };
          if (!(openingRow._balance > 0.009)) openingRow = null;
        }
        const openCerts = (Array.isArray(rows) ? rows : [])
          // בעריכת שיוך: היתרה הזמינה לא כוללת את מה שהתשלום הזה כבר שייך לתעודה
          .map(c => ({ ...c,
            _balance: paymentSummary(editId ? { ...c, payments: (c.payments || []).filter(p => p?.customer_payment_id !== editId) } : c).balance,
            _closedNow: paymentSummary(c).balance <= 0.009 }))
          // תעודות שהושלמו לא מוצגות — אלא אם התשלום הנערך כבר משויך אליהן (כדי שהשיוך לא יימחק בשמירה)
          .filter(c => (Number(c.total_amount) || 0) > 0 && c._balance > 0.009
            && (c.status !== "completed" || (editId && (c.payments || []).some(p => p?.customer_payment_id === editId))))
          .sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
        if (openingRow) openCerts.unshift(openingRow);
        setCerts(openCerts);
        if (editId) {
          const ok = new Set(openCerts.map(c => c.id));
          setAlloc(Object.fromEntries((editPayment.allocations || []).filter(a => ok.has(a.certificate_id)).map(a => [a.certificate_id, String(a.amount)])));
          return;
        }
        const ids = preKey ? preKey.split(",") : [];
        const pre = customerId === defaultCustomerId ? openCerts.filter(c => ids.includes(c.id)) : [];
        setAlloc(Object.fromEntries(pre.map(c => [c.id, String(c._balance)])));
      })
      // בעריכה: שמירה בלי רשימת התעודות הייתה מוחקת את השיוך, לכן חוסמים אותה
      .catch(() => { if (!cancelled) { setCerts([]); setLoadFailed(true); } })
      .finally(() => !cancelled && setLoading(false));
    return () => { cancelled = true; };
  }, [open, customerId, farmId, preKey, defaultCustomerId, editId]);

  const allocNum = (id) => round2(alloc[id]);
  const allocated = useMemo(() => round2(Object.keys(alloc).reduce((s, id) => s + allocNum(id), 0)), [alloc]);
  // בעריכת שיוך: תעודות שהתשלום הזה כבר סוגר במלואן מוצגות בשורה מקוצרת; הרשימה מציגה רק תעודות פתוחות
  const closedHere = editId ? certs.filter(c => c._closedNow && alloc[c.id] != null && allocNum(c.id) >= c._balance - 0.009) : [];
  const openList = closedHere.length ? certs.filter(c => !closedHere.includes(c)) : certs;
  const totalOpen = useMemo(() => round2(openList.reduce((s, c) => s + c._balance, 0)), [openList]);
  const payAmount = amountTouched ? round2(amount) : allocated;
  const unallocated = round2(payAmount - allocated);
  const overCert = certs.filter(c => alloc[c.id] != null && allocNum(c.id) > c._balance + 0.009);
  const overPay = allocated > payAmount + 0.009;
  const canSave = !!customerId && payAmount > 0 && !overPay && overCert.length === 0 && !saving && !(editId && (loading || loadFailed));

  const onAmountChange = (v) => {
    setAmount(v);
    setAmountTouched(true);
    // בעריכה לא מחלקים מחדש — השיוך הקיים נשאר כמו שהמשתמש קבע
    if (!editId) setAlloc(autoAllocate(v, certs));
  };
  const toggle = (c) => {
    setAlloc(prev => {
      const next = { ...prev };
      if (next[c.id] != null) { delete next[c.id]; return next; }
      const left = amountTouched ? round2(round2(amount) - allocated) : c._balance;
      next[c.id] = String(round2(left > 0.009 ? Math.min(left, c._balance) : c._balance));
      return next;
    });
  };
  const keptClosed = () => Object.fromEntries(closedHere.map(c => [c.id, alloc[c.id]]));
  const selectAll = () => {
    if (editId) {
      const kept = keptClosed();
      const used = round2(Object.values(kept).reduce((s, v) => s + round2(v), 0));
      setAlloc({ ...kept, ...autoAllocate(round2(amount) - used, openList) });
      return;
    }
    if (amountTouched) setAlloc(autoAllocate(amount, certs));
    else setAlloc(Object.fromEntries(certs.map(c => [c.id, String(c._balance)])));
  };

  const handleSave = async () => {
    if (!canSave) return;
    if (editId) return saveEdit();
    if (unallocated > 0.009 && !window.confirm(`${money(unallocated)} מהתשלום לא שויכו לתעודות ויישמרו כזכות ללקוח. להמשיך?`)) return;
    setSaving(true);
    try {
      const body = {
        farm_id: farmId, customer_id: customerId, date, method, reference, notes, amount: payAmount,
        allocations: certs.filter(c => allocNum(c.id) > 0).map(c => ({ certificate_id: c.id, amount: allocNum(c.id) })),
      };
      const saved = await apiFetch(`${BASE_URL}/customer-payments`, { method: "POST", body: JSON.stringify(body) });
      const closed = body.allocations.filter(a => a.amount >= (certs.find(c => c.id === a.certificate_id)?._balance || 0) - 0.009).length;
      const partial = body.allocations.length - closed;
      toast({
        title: `תשלום ${money(payAmount)} נרשם`,
        description: [closed ? `${closed} תעודות נסגרו` : "", partial ? `${partial} נסגרה חלקית` : "", unallocated > 0.009 ? `זכות ${money(unallocated)}` : ""].filter(Boolean).join(" · ") || undefined,
      });
      onSaved?.(saved);
      onOpenChange(false);
    } catch (e) {
      toast({ title: "שגיאה ברישום התשלום", description: e?.message, variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  const saveEdit = async () => {
    setSaving(true);
    try {
      const allocations = certs.filter(c => allocNum(c.id) > 0).map(c => ({ certificate_id: c.id, amount: allocNum(c.id) }));
      const body = { farm_id: farmId, date, method, reference, notes, amount: payAmount, allocations };
      const saved = await apiFetch(`${BASE_URL}/customer-payments/${editId}?farm_id=${encodeURIComponent(farmId || "")}`, { method: "PUT", body: JSON.stringify(body) });
      toast({ title: "התשלום עודכן", description: `${allocations.length} תעודות · שויך ${money(allocated)}${unallocated > 0.009 ? ` · זכות ${money(unallocated)}` : ""}` });
      onSaved?.(saved);
      onOpenChange(false);
    } catch (e) {
      toast({ title: "שגיאה בעדכון התשלום", description: e?.message, variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !saving && onOpenChange(o)}>
      <DialogContent dir="rtl" className="max-w-2xl max-h-[92vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{editId ? "עריכת תשלום לקוח" : "תשלום לקוח"}</DialogTitle>
          <DialogDescription>{editId
            ? "אפשר לתקן את פרטי התשלום ואת התעודות שהוא סוגר. \"סמן הכל\" מחלק את הסכום מהתעודה הישנה לחדשה; מה שלא משויך נשאר כזכות ללקוח."
            : "הזן את התשלום וסמן אילו תעודות הוא סוגר. הקלדת סכום מחלקת אותו אוטומטית מהתעודה הישנה לחדשה."}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          {editId ? (
            <div className="rounded-lg bg-gray-50 px-3 py-2 text-sm">
              לקוח: <span className="font-semibold">{editPayment.customer_name || "—"}</span>
            </div>
          ) : (
          <div>
            <Label>לקוח *</Label>
            <EntitySelect searchable className="mt-1" options={customers} value={customerId} onValueChange={(v) => { setCustomerId(v); setAlloc({}); setAmount(""); setAmountTouched(false); }} placeholder="בחר לקוח..." />
          </div>
          )}

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="col-span-2 sm:col-span-1">
              <Label htmlFor="cp-amount">סכום (₪) *</Label>
              <Input id="cp-amount" type="number" inputMode="decimal" step="0.01" min="0" className="mt-1"
                value={amountTouched ? amount : (allocated ? String(allocated) : "")}
                placeholder={totalOpen ? String(totalOpen) : ""}
                onChange={e => onAmountChange(e.target.value)} />
            </div>
            <div className="col-span-2 sm:col-span-1">
              <Label htmlFor="cp-date">תאריך</Label>
              <DateInput id="cp-date" value={date} onChange={e => setDate(e.target.value)} className="mt-1" />
            </div>
            <div>
              <Label>אמצעי תשלום</Label>
              <Select value={method} onValueChange={setMethod}>
                <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                <SelectContent>{PAYMENT_METHODS.map(([v, l]) => <SelectItem key={v} value={v}>{l}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div>
              <Label htmlFor="cp-ref">אסמכתא</Label>
              <Input id="cp-ref" value={reference} onChange={e => setReference(e.target.value)} placeholder="מס' צ'ק / העברה" className="mt-1" />
            </div>
          </div>
          <div>
            <Label htmlFor="cp-notes">הערה</Label>
            <Input id="cp-notes" value={notes} onChange={e => setNotes(e.target.value)} className="mt-1" />
          </div>

          {closedHere.length > 0 && (
            <div className="rounded-lg border border-emerald-200 bg-emerald-50/50 px-3 py-2">
              <div className="text-xs font-medium text-emerald-800 mb-1">נסגרות בתשלום זה · {closedHere.length}</div>
              <div className="flex flex-wrap gap-1.5">
                {closedHere.map(c => (
                  <span key={c.id} className="inline-flex items-center gap-1 rounded-full bg-white border border-emerald-200 pr-2.5 pl-1 py-0.5 text-xs">
                    {certLabel(c)} · {money(allocNum(c.id))}
                    <button type="button" onClick={() => toggle(c)} aria-label={`הסר ${certLabel(c)} מהשיוך`}
                      className="w-5 h-5 rounded-full flex items-center justify-center text-gray-400 hover:text-red-600 hover:bg-red-50">
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </span>
                ))}
              </div>
            </div>
          )}

          {customerId && (
            <div className="rounded-lg border">
              <div className="flex items-center justify-between gap-2 px-3 py-2 bg-gray-50 border-b">
                <div className="text-sm font-medium">
                  תעודות פתוחות {openList.length ? <span className="text-gray-500 font-normal">· {openList.length} · יתרה כוללת {money(totalOpen)}</span> : null}
                </div>
                {openList.length > 0 && (
                  <div className="flex gap-1">
                    <Button type="button" variant="ghost" size="sm" className="h-8" onClick={selectAll}>סמן הכל</Button>
                    <Button type="button" variant="ghost" size="sm" className="h-8" onClick={() => setAlloc(editId ? keptClosed() : {})}>נקה</Button>
                  </div>
                )}
              </div>
              {loading ? (
                <div className="flex justify-center py-6"><Loader2 className="w-5 h-5 animate-spin text-gray-400" /></div>
              ) : openList.length === 0 ? (
                <p className="text-sm text-gray-500 text-center py-6">אין ללקוח תעודות עם יתרה לתשלום</p>
              ) : (
                <ul className="divide-y max-h-[40vh] overflow-y-auto">
                  {openList.map(c => {
                    const on = alloc[c.id] != null;
                    const a = allocNum(c.id);
                    const isPartial = on && a > 0 && a < c._balance - 0.009;
                    const bad = on && a > c._balance + 0.009;
                    return (
                      <li key={c.id} className={`flex items-center gap-3 px-3 py-2 ${on ? "bg-emerald-50/50" : ""}`}>
                        <button type="button" onClick={() => toggle(c)} aria-pressed={on} aria-label={certLabel(c)}
                          className={`w-6 h-6 rounded-md border-2 flex items-center justify-center shrink-0 ${on ? "bg-emerald-600 border-emerald-600" : "border-gray-300 bg-white"}`}>
                          {on && <Check className="w-4 h-4 text-white" />}
                        </button>
                        <div className="flex-1 min-w-0 cursor-pointer" onClick={() => toggle(c)}>
                          <div className="text-sm font-medium">
                            {certLabel(c)} {c.date ? <span className="text-gray-500 font-normal">· {fmtDate(c.date)}</span> : null}
                          </div>
                          <div className="text-xs text-gray-500">
                            סה"כ {money(c.total_amount)}{Number(c.paid_amount) > 0 || paymentSummary(c).paid > 0 ? ` · שולם ${money(paymentSummary(c).paid)}` : ""} · יתרה <span className="font-semibold text-gray-700">{money(c._balance)}</span>
                          </div>
                        </div>
                        {on && (
                          <div className="w-28 shrink-0">
                            <Input type="number" inputMode="decimal" step="0.01" min="0" value={alloc[c.id]}
                              onChange={e => setAlloc(prev => ({ ...prev, [c.id]: e.target.value }))}
                              className={`h-9 text-left tabular-nums ${bad ? "border-red-400" : ""}`} aria-label={`סכום ל${certLabel(c)}`} />
                            <div className={`text-[11px] mt-0.5 ${bad ? "text-red-600" : isPartial ? "text-amber-700" : "text-emerald-700"}`}>
                              {bad ? "מעל היתרה" : isPartial ? `חלקי · נשאר ${money(c._balance - a)}` : "נסגרת"}
                            </div>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}

          {customerId && (
            <div className="grid grid-cols-3 gap-2 text-center text-sm">
              <div className="rounded-lg bg-gray-50 p-2"><div className="text-[11px] text-gray-500">סכום התשלום</div><div className="font-bold tabular-nums">{money(payAmount)}</div></div>
              <div className="rounded-lg bg-emerald-50 p-2"><div className="text-[11px] text-emerald-700">שויך לתעודות</div><div className="font-bold tabular-nums text-emerald-800">{money(allocated)}</div></div>
              <div className={`rounded-lg p-2 ${overPay ? "bg-red-50" : unallocated > 0.009 ? "bg-blue-50" : "bg-gray-50"}`}>
                <div className={`text-[11px] ${overPay ? "text-red-700" : unallocated > 0.009 ? "text-blue-700" : "text-gray-500"}`}>{overPay ? "חריגה" : "לא שויך (זכות)"}</div>
                <div className="font-bold tabular-nums">{money(Math.abs(unallocated))}</div>
              </div>
            </div>
          )}
          {overPay && <p className="text-xs text-red-600">הסכום ששויך לתעודות גבוה מסכום התשלום.</p>}
        </div>

        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>ביטול</Button>
          <Button onClick={handleSave} disabled={!canSave}>
            {saving && <Loader2 className="w-4 h-4 ml-2 animate-spin" />}{editId ? "שמור שיוך" : "שמור תשלום"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
