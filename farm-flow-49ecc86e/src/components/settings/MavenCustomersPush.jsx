import React, { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Loader2, Upload, CheckCircle2, AlertTriangle, FlaskConical } from "lucide-react";
import { getToken } from "@/api/localClient";

const BASE_URL = import.meta.env.VITE_API_URL || "/api";
const FIELD_LABELS = { name: "שם", identification: "ח.פ / ת.ז", phone: "טלפון", email: "אימייל", address: "כתובת" };
const LTR = new Set(["identification", "phone", "email"]);
const Value = ({ field, children }) => <bdi dir={LTR.has(field) ? "ltr" : undefined} className="break-words">{children}</bdi>;

async function post(path, farmId, body = {}) {
  const res = await fetch(`${BASE_URL}/integrations/maven/customers-push/${path}?farm_id=${encodeURIComponent(farmId)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${getToken()}` },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `שגיאת שרת (${res.status})`);
  return data;
}

function Section({ title, hint, children }) {
  return (
    <section className="space-y-2">
      <div>
        <h3 className="text-sm font-semibold text-gray-900">{title}</h3>
        {hint && <p className="text-xs text-gray-600">{hint}</p>}
      </div>
      <div className="space-y-2">{children}</div>
    </section>
  );
}

function PickRow({ item, checked, onChange, children }) {
  return (
    <label className="flex items-start gap-3 p-3 min-h-[44px] rounded-lg border cursor-pointer hover:bg-gray-50">
      <input type="checkbox" className="mt-0.5 w-5 h-5 shrink-0 accent-indigo-600" checked={checked} onChange={onChange} />
      <span className="min-w-0 text-sm">
        <span className="font-medium text-gray-900 block">{item.name}</span>
        <span className="text-xs text-gray-600 block">{children}</span>
      </span>
    </label>
  );
}

function ConflictField({ customer, c, value, onChange }) {
  const options = [["app", "מהאפליקציה", c.app], ["maven", "מ-Maven", c.maven], ["", "השאר שונה", null]];
  return (
    <fieldset>
      <legend className="text-xs text-gray-600 mb-1">{FIELD_LABELS[c.field]}</legend>
      <div className="grid gap-1.5 sm:grid-cols-[1fr_1fr_auto]">
        {options.map(([key, label, text]) => (
          <label key={key} className={`flex items-start gap-2 p-2 min-h-[44px] rounded-md border text-sm cursor-pointer ${value === key ? "border-indigo-500 bg-indigo-50" : "hover:bg-gray-50"}`}>
            <input type="radio" className="mt-0.5 w-4 h-4 shrink-0 accent-indigo-600" name={`${customer.id}-${c.field}`} checked={value === key} onChange={() => onChange(key)} />
            <span className="min-w-0">
              <span className="text-xs text-gray-600 block">{label}</span>
              {text && <Value field={c.field}>{text}</Value>}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

// שליחת לקוחות מהאפליקציה ל-Maven: בדיקה → תצוגה של מה ייווצר / יושלם / שונה → שליחה של מה שסומן
export default function MavenCustomersPush({ farmId, disabled, onDone, className }) {
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState(null);
  const [picked, setPicked] = useState(new Set());
  const [choices, setChoices] = useState({});
  const [error, setError] = useState(null);
  const [progress, setProgress] = useState(null);
  const [report, setReport] = useState(null);

  const check = async () => {
    setOpen(true); setPreview(null); setReport(null); setError(null); setChoices({});
    try {
      const d = await post("preview", farmId);
      setPreview(d);
      setPicked(new Set(d.items.filter(i => i.kind === "create" || (i.kind === "update" && (i.link || i.fills.length))).map(i => i.id)));
    } catch (e) { setError(e.message); }
  };

  const items = preview?.items || [];
  const creates = items.filter(i => i.kind === "create");
  const fills = items.filter(i => i.kind === "update" && (i.link || i.fills.length));
  const conflicts = items.filter(i => i.kind === "update" && i.conflicts.length);
  const blocked = items.filter(i => i.kind === "blocked");
  const decided = (id) => Object.values(choices[id] || {}).some(Boolean);
  const toSend = items.filter(i => i.kind !== "blocked" && (picked.has(i.id) || decided(i.id)));

  const toggle = (id) => setPicked(prev => { const s = new Set(prev); if (s.has(id)) s.delete(id); else s.add(id); return s; });
  const toggleAll = (list) => setPicked(prev => {
    const s = new Set(prev);
    const all = list.every(i => s.has(i.id));
    list.forEach(i => (all ? s.delete(i.id) : s.add(i.id)));
    return s;
  });
  const AllButton = ({ list }) => list.length > 1 && (
    <Button type="button" variant="ghost" size="sm" className="min-h-[44px]" onClick={() => toggleAll(list)}>
      {list.every(i => picked.has(i.id)) ? "נקה סימון" : "סמן הכול"}
    </Button>
  );

  const send = async () => {
    const list = toSend.map(i => ({ id: i.id, fill: picked.has(i.id), choices: choices[i.id] || {} }));
    const results = [];
    let stopped = null;
    setError(null);
    try {
      for (let i = 0; i < list.length && !stopped; i += preview.batch) {
        setProgress({ done: i, total: list.length });
        const d = await post("apply", farmId, { token: preview.token, items: list.slice(i, i + preview.batch) });
        results.push(...d.results);
        stopped = d.stopped;
      }
    } catch (e) { stopped = e.message; }
    setProgress(null);
    const count = (a) => results.filter(r => r.action === a).length;
    setReport({
      test: preview.test_mode, stopped, failed: results.filter(r => r.error),
      created: count("created"), updated: count("updated"), linked: count("linked"),
      missing: list.length - results.length,
    });
    onDone?.();
  };

  return (
    <>
      <Button type="button" variant="outline" onClick={check} disabled={disabled || !farmId} className={className}>
        <Upload className="w-4 h-4 ml-1" />שלח לקוחות ל-Maven
      </Button>
      <Dialog open={open} onOpenChange={(v) => { if (!progress) setOpen(v); }}>
        <DialogContent dir="rtl" className="max-w-2xl max-h-[90dvh] grid-rows-[auto_minmax(0,1fr)_auto] p-4 sm:p-6">
          <DialogHeader className="text-start pr-8">
            <DialogTitle>שליחת לקוחות ל-Maven</DialogTitle>
            <DialogDescription>{report ? "סיכום השליחה" : "כלום לא נשלח לפני שתאשר."}</DialogDescription>
          </DialogHeader>

          <div className="overflow-y-auto space-y-5 -mx-1 px-1" aria-live="polite">
            {!preview && !error && <p className="flex items-center gap-2 text-sm text-gray-600 py-6"><Loader2 className="w-4 h-4 animate-spin" />משווה את הלקוחות מול Maven…</p>}
            {error && <p role="alert" className="text-sm p-3 rounded-lg border bg-red-50 text-red-700 border-red-200">{error}</p>}

            {preview?.test_mode && (
              <p className="flex items-start gap-2 text-sm p-3 rounded-lg border bg-amber-50 text-amber-800 border-amber-200">
                <FlaskConical className="w-4 h-4 mt-0.5 shrink-0" />מצב בדיקה פעיל: Maven יבדוק את הנתונים, אבל שום דבר לא יישמר. לשליחה אמיתית כבה את מצב הבדיקה בהגדרות Maven.
              </p>
            )}

            {report ? (
              <div className="space-y-3 text-sm">
                <p className="flex items-start gap-2 text-gray-900">
                  <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0 text-green-600" />
                  {report.test ? "נבדקו בלי לשמור: " : ""}{report.created} נוצרו · {report.updated} עודכנו · {report.linked} קושרו
                </p>
                {report.stopped && <p role="alert" className="text-red-700">השליחה נעצרה: {report.stopped}{report.missing > 0 ? ` (${report.missing} לקוחות ללא אישור שליחה)` : ""}</p>}
                {report.failed.length > 0 && (
                  <div>
                    <p className="font-medium text-red-700">{report.failed.length} לא נשלחו:</p>
                    <ul className="list-disc pr-5 text-gray-700">{report.failed.map(f => <li key={f.id}>{f.name}: {f.error}</li>)}</ul>
                  </div>
                )}
              </div>
            ) : preview && (
              <>
                <p className="text-sm text-gray-600">{preview.remote} לקוחות ב-Maven · {preview.synced} כבר תואמים</p>
                {!creates.length && !fills.length && !conflicts.length && (
                  <p className="text-sm text-green-700 flex items-center gap-1"><CheckCircle2 className="w-4 h-4" />אין מה לשלוח.</p>
                )}
                {creates.length > 0 && (
                  <Section title={`ייווצרו ב-Maven (${creates.length})`}>
                    <AllButton list={creates} />
                    {creates.map(i => (
                      <PickRow key={i.id} item={i} checked={picked.has(i.id)} onChange={() => toggle(i.id)}>
                        {i.fills.length ? i.fills.map((f, n) => <React.Fragment key={f.field}>{n > 0 && " · "}<Value field={f.field}>{f.value}</Value></React.Fragment>) : "שם בלבד"}
                      </PickRow>
                    ))}
                  </Section>
                )}
                {fills.length > 0 && (
                  <Section title={`קיימים ב-Maven, יושלמו פרטים חסרים (${fills.length})`}>
                    <AllButton list={fills} />
                    {fills.map(i => (
                      <PickRow key={i.id} item={i} checked={picked.has(i.id)} onChange={() => toggle(i.id)}>
                        {i.fills.length ? i.fills.map((f, n) => <React.Fragment key={f.field}>{n > 0 && " · "}{FIELD_LABELS[f.field]}: <Value field={f.field}>{f.value}</Value></React.Fragment>) : "קישור בלבד, בלי שינוי ב-Maven"}
                      </PickRow>
                    ))}
                  </Section>
                )}
                {conflicts.length > 0 && (
                  <Section title={`פרטים שונים בשני הצדדים (${conflicts.length})`} hint="בחר מה נכון. הבחירה תעדכן את הצד השני. בלי בחירה, שום צד לא משתנה.">
                    {conflicts.map(i => (
                      <div key={i.id} className="p-3 rounded-lg border space-y-3">
                        <p className="text-sm font-medium text-gray-900">{i.name}</p>
                        {i.conflicts.map(c => (
                          <ConflictField key={c.field} customer={i} c={c} value={choices[i.id]?.[c.field] || ""}
                            onChange={(v) => setChoices(prev => ({ ...prev, [i.id]: { ...prev[i.id], [c.field]: v } }))} />
                        ))}
                      </div>
                    ))}
                  </Section>
                )}
                {blocked.length > 0 && (
                  <details className="rounded-lg border p-3 text-sm">
                    <summary className="cursor-pointer min-h-[28px]"><AlertTriangle className="inline w-4 h-4 ml-1 text-amber-600" />{blocked.length} לקוחות לא יישלחו</summary>
                    <ul className="mt-2 space-y-1 text-gray-700">{blocked.map(i => <li key={i.id}><span className="font-medium">{i.name || "ללא שם"}</span>: {i.reason}</li>)}</ul>
                  </details>
                )}
              </>
            )}
          </div>

          <div className="flex flex-wrap gap-2">
            {report || error ? (
              <>
                <Button className="min-h-[44px]" onClick={() => setOpen(false)}>סגור</Button>
                {error && <Button variant="outline" className="min-h-[44px]" onClick={check}>נסה שוב</Button>}
              </>
            ) : (
              <>
                <Button className="min-h-[44px]" onClick={send} disabled={!preview || !toSend.length || !!progress}>
                  {progress ? <><Loader2 className="w-4 h-4 animate-spin ml-1" />שולח… {progress.done} מתוך {progress.total}</> : `${preview?.test_mode ? "בדוק" : "אשר"} ${toSend.length} לקוחות`}
                </Button>
                <Button variant="outline" className="min-h-[44px]" onClick={() => setOpen(false)} disabled={!!progress}>ביטול</Button>
              </>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
