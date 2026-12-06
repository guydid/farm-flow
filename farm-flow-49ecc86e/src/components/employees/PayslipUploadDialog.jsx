import { useRef, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Loader2, Upload, CheckCircle2, AlertTriangle, FileText } from "lucide-react";
import { BASE_URL, getToken } from "@/api/localClient";

// העלאת PDF של תלושי שכר (קובץ חודשי עם כל העובדים, או כמה קבצים) → תלוש בתיק של כל עובד.
// השרת מפצל לעמודים ומזהה עובד (מספר דרכון / שם מלא) וחודש — אותו מנוע כמו הייבוא מהמייל.
const fmtMonth = (p) => `${p.slice(5, 7)}/${p.slice(0, 4)}`;

export default function PayslipUploadDialog({ open, onOpenChange, farmId, onDone }) {
  const [files, setFiles] = useState([]);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [err, setErr] = useState(null);
  const inputRef = useRef(null);

  const reset = () => { setFiles([]); setResult(null); setErr(null); if (inputRef.current) inputRef.current.value = ""; };
  const close = (v) => { if (busy) return; if (!v) reset(); onOpenChange(v); };

  const upload = async () => {
    if (!files.length) return;
    setBusy(true); setErr(null); setResult(null);
    try {
      const fd = new FormData();
      files.forEach(f => fd.append("files", f));
      if (farmId) fd.append("farm_id", farmId);
      const q = farmId ? `?farm_id=${encodeURIComponent(farmId)}` : "";
      const token = getToken();
      const res = await fetch(`${BASE_URL}/employee-documents/import-payslips${q}`, {
        method: "POST", body: fd, headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || res.statusText);
      setResult(data);
      if (data.created + data.replaced > 0) onDone?.();
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent dir="rtl" className="max-w-lg max-h-[88vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Upload className="w-5 h-5 text-primary" aria-hidden="true" />העלאת תלושי שכר</DialogTitle>
          <DialogDescription>
            בחר קובץ PDF של תלושים (אפשר קובץ אחד עם כל העובדים, או כמה קבצים). המערכת מפצלת לעמודים, מזהה בכל עמוד את העובד
            (לפי מספר דרכון או שם מלא) ואת החודש, ושומרת תלוש בתיק של כל עובד. תלוש שכבר קיים לא יישמר שוב; תלוש חדש לאותו
            חודש מחליף את הקודם, אלא אם הקודם כבר נחתם.
          </DialogDescription>
        </DialogHeader>

        {!result && (
          <div className="space-y-2">
            <input ref={inputRef} type="file" accept="application/pdf,.pdf" multiple className="hidden"
              onChange={(e) => setFiles(Array.from(e.target.files || []))} />
            <Button type="button" variant="outline" className="w-full h-16 border-dashed" disabled={busy} onClick={() => inputRef.current?.click()}>
              <FileText className="w-5 h-5 ml-2" />{files.length ? "החלף קבצים" : "בחר קובצי PDF"}
            </Button>
            {files.length > 0 && (
              <ul className="text-sm text-gray-700 space-y-0.5">
                {files.map((f, i) => <li key={i} className="truncate">• {f.name} <span className="text-gray-400">({Math.round(f.size / 1024)}KB)</span></li>)}
              </ul>
            )}
          </div>
        )}

        {busy && <p className="flex items-center gap-2 text-sm"><Loader2 className="w-4 h-4 animate-spin" />מפצל ומשייך תלושים…</p>}

        {result && (
          <div className="space-y-3 text-sm">
            <p className="flex items-center gap-1.5 font-semibold text-green-700"><CheckCircle2 className="w-4 h-4" />העלאה הסתיימה</p>
            <ul className="grid grid-cols-2 gap-x-4 gap-y-1">
              <li>עמודי תלוש: <b>{result.pages}</b></li>
              <li>עובדים: <b>{result.employees}</b></li>
              <li>תלושים חדשים: <b>{result.created}</b></li>
              <li>הוחלפו: <b>{result.replaced}</b></li>
              <li>כבר היו בתיק: <b>{result.duplicates}</b></li>
              {result.kept_signed > 0 && <li>לא הוחלפו (נחתמו): <b>{result.kept_signed}</b></li>}
            </ul>
            {result.months.length > 0 && <p className="text-gray-600">חודשים: {result.months.map(fmtMonth).join(", ")}</p>}
            {result.no_period > 0 && (
              <p className="text-amber-700">{result.no_period} עמודים בלי חודש מזוהה — כתוב את החודש בשם הקובץ (למשל "תלושים 11.26.pdf") והעלה שוב.</p>
            )}
            {result.unmatched.length > 0 && (
              <div className="border border-amber-200 bg-amber-50 rounded-lg p-3">
                <p className="font-semibold text-amber-800 mb-1">{result.unmatched.length} תלושים לא שויכו לעובד</p>
                <p className="text-xs text-amber-800 mb-2">השיוך לפי מספר דרכון, ואם אין — לפי שם העובד (לפחות שתי מילים מהשם, בעברית או באנגלית). בדוק שהדרכון או השם בכרטיס העובד זהים לתלוש, ועדכן והעלה שוב — מה שכבר נשמר לא יישמר פעמיים.</p>
                <ul className="text-xs space-y-0.5 max-h-40 overflow-y-auto" dir="ltr">
                  {result.unmatched.map((u, i) => <li key={i}>{fmtMonth(u.period)} · {u.name || "?"}{u.passport ? ` · ${u.passport}` : ""}</li>)}
                </ul>
              </div>
            )}
            {result.no_payslip_files.length > 0 && (
              <p className="text-red-600 flex items-start gap-1.5"><AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />לא נמצאו תלושים בקובץ: {result.no_payslip_files.join(", ")}</p>
            )}
            {result.errors.length > 0 && <p className="text-xs text-red-600">שגיאות: {result.errors.join(" · ")}</p>}
          </div>
        )}

        {err && <p className="text-sm text-red-600">{err}</p>}

        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={() => close(false)} disabled={busy}>סגור</Button>
          {result
            ? <Button onClick={reset}>העלה קבצים נוספים</Button>
            : <Button onClick={upload} disabled={!files.length || busy}>{busy ? <Loader2 className="w-4 h-4 animate-spin" /> : "העלה ושייך"}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
