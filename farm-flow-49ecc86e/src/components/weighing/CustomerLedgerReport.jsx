import React, { useEffect, useMemo, useRef, useState } from "react";
import { format } from "date-fns";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { DateInput } from "@/components/ui/date-input";
import EntitySelect from "@/components/common/EntitySelect";
import { Loader2, Printer, Share2 } from "lucide-react";
import { WeighingCertificate, CustomerPayment } from "@/entities/all";
import { useToast } from "@/components/ui/use-toast";
import { printA4, elementToA4Pdf, A4_DOC_CSS } from "@/components/print/a4";
import { METHOD_HE } from "./CustomerPaymentDialog";

// דוח תנועות לקוח (כרטסת): תעודות שקילה = חובה, תשלומי לקוח = זכות, עם יתרה מצטברת.
// יתרת פתיחה = כל התנועות שלפני "מתאריך". תשלומים ישנים שנרשמו ישירות על תעודה (בלי תשלום לקוח) נכללים כזכות.

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const fmtMoney = (n) => (Number(n) || 0).toLocaleString("he-IL", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtDate = (d) => { try { return d ? format(new Date(d), "dd/MM/yyyy") : ""; } catch { return d || ""; } };
const certNo = (c) => c?.reference_number || c?.certificate_number || String(c?.id || "").slice(-5);
const STATUS_HE = { draft: "טיוטה", completed: "הושלם", shipped: "נשלח" };
const balanceText = (b) => b < -0.009 ? `${fmtMoney(-b)} זכות` : fmtMoney(b);

function buildLedger(certs, payments, from, to, customer) {
  const moves = [];
  // יתרת פתיחה של הלקוח (לפני המערכת): חיובית = חובה, שלילית = זכות
  const ob = round2(customer?.opening_balance);
  if (ob) moves.push({ key: "opening", date: customer.opening_balance_date || "", order: -1, time: "", type: "opening",
    ref: "יתרת פתיחה", details: "יתרה קודמת של הלקוח", debit: ob > 0 ? ob : 0, credit: ob < 0 ? -ob : 0 });
  for (const c of certs) {
    const total = round2(c.total_amount);
    if (total > 0) moves.push({ key: `c-${c.id}`, date: c.date || "", order: 0, time: c.time || "", type: "cert",
      ref: `תעודה #${certNo(c)}`, details: STATUS_HE[c.status] || "", debit: total, credit: 0 });
    // תשלומים ישנים שנרשמו ישירות על התעודה
    for (const p of (Array.isArray(c.payments) ? c.payments : [])) {
      if (!p || p.customer_payment_id || !(Number(p.amount) > 0)) continue;
      moves.push({ key: `cp-${c.id}-${p.id}`, date: p.date || c.date || "", order: 1, time: "", type: "payment",
        ref: `תשלום${p.reference ? ` ${p.reference}` : ""}`, details: `${METHOD_HE[p.method] || ""} · על תעודה #${certNo(c)}`, debit: 0, credit: round2(p.amount) });
    }
  }
  for (const p of payments) {
    const allocs = (p.allocations || []).map(a => (a.certificate_id === "__opening__" ? "יתרת פתיחה" : `#${a.certificate_number}`)).join(", ");
    moves.push({ key: `p-${p.id}`, date: p.date || "", order: 1, time: p.created_at || "", type: "payment",
      ref: `תשלום${p.reference ? ` ${p.reference}` : ""}`,
      details: [METHOD_HE[p.method] || p.method, allocs ? `על ${allocs}` : "לא שויך", p.notes].filter(Boolean).join(" · "),
      debit: 0, credit: round2(p.amount) });
  }
  moves.sort((a, b) => a.date.localeCompare(b.date) || a.order - b.order || String(a.time).localeCompare(String(b.time)));

  let opening = 0;
  const rows = [];
  let running = 0;
  for (const m of moves) {
    if (from && m.date && m.date < from) { opening = round2(opening + m.debit - m.credit); continue; }
    if (to && m.date && m.date > to) continue;
    if (!rows.length) running = opening;
    running = round2(running + m.debit - m.credit);
    rows.push({ ...m, balance: running });
  }
  const debit = round2(rows.reduce((s, r) => s + r.debit, 0));
  const credit = round2(rows.reduce((s, r) => s + r.credit, 0));
  return { opening, rows, debit, credit, closing: round2(opening + debit - credit) };
}

function LedgerLayout({ customer, farmName, from, to, ledger }) {
  const range = from || to ? `${from ? fmtDate(from) : "התחלה"} – ${to ? fmtDate(to) : "היום"}` : "כל התקופה";
  const W = [22, 30, 54, 26, 26, 28];
  return (
    <div className="ff-doc" dir="rtl">
      <style dangerouslySetInnerHTML={{ __html: A4_DOC_CSS }} />
      <header className="ff-head">
        <div className="ff-brand">
          <h1>{farmName || "FarmFlow"}</h1>
          <div className="ff-sub">הופק: {format(new Date(), "dd/MM/yyyy HH:mm")}</div>
        </div>
        <div className="ff-title"><div className="ff-title-text">
          <h2>דוח תנועות לקוח</h2>
          <div className="ff-doc-no">{customer.name}</div>
          <div className="ff-sub">{range}</div>
        </div></div>
      </header>

      <div className="ff-kpis">
        {[[`₪${balanceText(ledger.opening)}`, "יתרת פתיחה"], [`₪${fmtMoney(ledger.debit)}`, "חובה (תעודות)"],
          [`₪${fmtMoney(ledger.credit)}`, "זכות (תשלומים)"], [`₪${balanceText(ledger.closing)}`, "יתרה לסוף התקופה"]]
          .map(([v, l], i) => <div key={i} className="ff-kpi"><div className="v">{v}</div><div className="l">{l}</div></div>)}
      </div>

      <table className="ff-table">
        <colgroup>{W.map((w, i) => <col key={i} style={{ width: `${w}mm` }} />)}</colgroup>
        <thead><tr><th>תאריך</th><th>אסמכתא</th><th>פרטים</th><th>חובה</th><th>זכות</th><th>יתרה</th></tr></thead>
        <tbody>
          <tr className="ff-sub"><td className="r" colSpan={5}>יתרת פתיחה</td><td>₪{balanceText(ledger.opening)}</td></tr>
          {ledger.rows.length === 0 ? (
            <tr><td colSpan={6} className="ff-empty">אין תנועות בתקופה</td></tr>
          ) : ledger.rows.map(r => (
            <tr key={r.key}>
              <td>{fmtDate(r.date)}</td>
              <td className={r.type !== "cert" ? "b" : ""}>{r.ref}</td>
              <td className="r">{r.details}</td>
              <td>{r.debit ? `₪${fmtMoney(r.debit)}` : ""}</td>
              <td className={r.credit ? "b" : ""}>{r.credit ? `₪${fmtMoney(r.credit)}` : ""}</td>
              <td className="b">₪{balanceText(r.balance)}</td>
            </tr>
          ))}
          <tr className="ff-total">
            <td className="r" colSpan={3}>סה"כ {ledger.rows.length} תנועות</td>
            <td>₪{fmtMoney(ledger.debit)}</td><td>₪{fmtMoney(ledger.credit)}</td><td>₪{balanceText(ledger.closing)}</td>
          </tr>
        </tbody>
      </table>

      <footer className="ff-foot"><span>דוח תנועות לקוח · {customer.name}</span><span>הופק באמצעות FarmFlow</span></footer>
    </div>
  );
}

export default function CustomerLedgerReport({ open, onOpenChange, farmId, farmName, customers }) {
  const { toast } = useToast();
  const ref = useRef(null);
  const [customerId, setCustomerId] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [data, setData] = useState(null); // { certs, payments }
  const [loading, setLoading] = useState(false);
  const [sharing, setSharing] = useState(false);

  useEffect(() => { if (!open) { setData(null); } }, [open]);

  useEffect(() => {
    if (!open || !customerId || !farmId) { setData(null); return; }
    let cancelled = false;
    setLoading(true);
    Promise.all([
      WeighingCertificate.filter({ farm_id: farmId, customer_id: customerId }),
      CustomerPayment.filter({ farm_id: farmId, customer_id: customerId }),
    ]).then(([certs, payments]) => {
      if (!cancelled) setData({ certs: Array.isArray(certs) ? certs : [], payments: Array.isArray(payments) ? payments : [] });
    }).catch(() => {
      if (!cancelled) { setData(null); toast({ title: "שגיאה בטעינת הדוח", variant: "destructive" }); }
    }).finally(() => !cancelled && setLoading(false));
    return () => { cancelled = true; };
  }, [open, customerId, farmId]);

  const customer = (customers || []).find(c => c.id === customerId);
  const ledger = useMemo(() => data ? buildLedger(data.certs, data.payments, from, to, customer) : null, [data, from, to, customer]);
  const title = `דוח תנועות לקוח - ${customer?.name || ""}`;

  const print = () => ref.current && printA4({ title, bodyHtml: ref.current.innerHTML });
  const share = async () => {
    if (!ref.current) return;
    setSharing(true);
    try {
      const fileName = `דוח_תנועות_${customer?.name || "לקוח"}.pdf`.replace(/\s+/g, "_");
      const blob = await elementToA4Pdf(ref.current, { footerText: title });
      const file = new File([blob], fileName, { type: "application/pdf" });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title: fileName, text: `${title}\nיתרה: ₪${balanceText(ledger.closing)}` }); return; }
        catch (e) { if (e?.name === "AbortError") return; }
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a"); a.href = url; a.download = fileName; a.click();
      URL.revokeObjectURL(url);
      toast({ title: "הקובץ ירד", description: "צרף את ה-PDF לוואטסאפ או למייל." });
    } catch (e) {
      console.error("Ledger share failed:", e);
      toast({ title: "שגיאה", description: "שיתוף הדוח נכשל", variant: "destructive" });
    } finally {
      setSharing(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent dir="rtl" className="max-w-3xl max-h-[92vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>דוח תנועות לקוח</DialogTitle>
          <DialogDescription>תעודות (חובה) ותשלומים (זכות) לפי תאריך, עם יתרה מצטברת.</DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="col-span-2">
            <Label>לקוח</Label>
            <EntitySelect searchable className="mt-1" options={customers} value={customerId} onValueChange={setCustomerId} placeholder="בחר לקוח..." />
          </div>
          <div>
            <Label htmlFor="ledger-from">מתאריך</Label>
            <DateInput id="ledger-from" value={from} onChange={e => setFrom(e.target.value)} className="mt-1" />
          </div>
          <div>
            <Label htmlFor="ledger-to">עד תאריך</Label>
            <DateInput id="ledger-to" value={to} onChange={e => setTo(e.target.value)} className="mt-1" />
          </div>
        </div>

        {loading && <div className="flex justify-center py-8"><Loader2 className="w-6 h-6 animate-spin text-blue-500" /></div>}

        {customer && ledger && !loading && (
          <>
            <div className="flex flex-wrap gap-2">
              <Button onClick={share} disabled={sharing} className="flex-1 sm:flex-initial">
                {sharing ? <Loader2 className="w-4 h-4 ml-2 animate-spin" /> : <Share2 className="w-4 h-4 ml-2" />}שתף PDF
              </Button>
              <Button variant="outline" onClick={print} className="flex-1 sm:flex-initial"><Printer className="w-4 h-4 ml-2" />הדפס</Button>
              {(from || to) && <Button variant="ghost" onClick={() => { setFrom(""); setTo(""); }}>כל התקופה</Button>}
            </div>
            <div className="border rounded-xl overflow-x-auto bg-white p-4">
              <div style={{ width: "max-content", margin: "0 auto" }} ref={ref}>
                <LedgerLayout customer={customer} farmName={farmName} from={from} to={to} ledger={ledger} />
              </div>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
