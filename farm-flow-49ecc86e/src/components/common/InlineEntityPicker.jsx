import React, { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Check, Plus } from "lucide-react";
import QuickAddDialog from "./QuickAddDialog";
import { QUICK_ADD } from "./quickAddRegistry";

/**
 * בחירת לקוח/ספק בנייד: הרשימה מוצגת ישירות בטופס (בלי חלונית נפתחת), עם חיפוש ושורות גדולות למגע.
 * אחרי בחירה הרשימה מתקפלת לשורה אחת עם "שנה". סדר הרשומות נקבע ע"י ההורה (למשל לפי תדירות).
 * כשהחיפוש לא מוצא — אפשר להוסיף רשומה חדשה עם השם שהוקלד.
 */
export default function InlineEntityPicker({
  options = [], value, onValueChange, label, searchPlaceholder = "חיפוש...", quickAdd, quickAddInitial, farmId, onCreated,
}) {
  const [query, setQuery] = useState("");
  const [choosing, setChoosing] = useState(false);
  const [adding, setAdding] = useState(false);
  const listRef = useRef(null);
  const q = query.trim().toLowerCase();
  const rows = (Array.isArray(options) ? options : []).filter(Boolean);
  const shown = rows.filter((r) => String(r.name || "").toLowerCase().includes(q));
  const selected = rows.find((r) => r.id === value);
  const newLabel = `${QUICK_ADD[quickAdd]?.labelOne || label} חדש`;

  useEffect(() => { if (listRef.current) listRef.current.scrollTop = 0; }, [q]);

  const pick = (id) => { onValueChange?.(id); setQuery(""); setChoosing(false); };

  const quickAddDialog = quickAdd && (
    <QuickAddDialog kind={quickAdd} open={adding} onOpenChange={setAdding} farmId={farmId}
      initial={{ ...quickAddInitial, ...(query.trim() ? { name: query.trim() } : {}) }}
      onCreated={(rec) => { onCreated?.(rec); pick(rec.id); }} />
  );

  if (selected && !choosing) {
    return (
      <div className="flex items-center gap-2 rounded-xl border border-indigo-400 bg-indigo-50 ps-3 pe-1 min-h-[52px]">
        <Check className="w-5 h-5 shrink-0 text-indigo-600" aria-hidden="true" />
        <span className="flex-1 min-w-0 font-semibold text-indigo-900 break-words py-2">{selected.name}</span>
        <Button type="button" variant="ghost" className="h-11 text-indigo-700" aria-label={`שנה ${label}`} onClick={() => setChoosing(true)}>שנה</Button>
        {quickAddDialog}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div className="flex gap-2">
        <Input type="search" enterKeyHint="search" autoComplete="off" value={query} onChange={(e) => setQuery(e.target.value)}
          placeholder={searchPlaceholder} aria-label={searchPlaceholder} className="flex-1 min-w-0 h-11"
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault(); // לא להגיש את הטופס
            if (q && shown.length === 1) pick(shown[0].id);
            else e.currentTarget.blur();
          }} />
        {quickAdd && (
          <Button type="button" variant="outline" className="h-11 px-3 shrink-0" onClick={() => setAdding(true)}>
            <Plus className="w-4 h-4 ml-1" aria-hidden="true" />{newLabel}
          </Button>
        )}
      </div>
      <ul ref={listRef} aria-label={label} className="border rounded-xl divide-y max-h-[45dvh] overflow-y-auto overscroll-contain">
        {shown.map((r) => (
          <li key={r.id}>
            <button type="button" aria-pressed={r.id === value} onClick={() => pick(r.id)}
              className={`w-full min-h-[48px] px-3 py-2 flex items-center justify-between gap-2 text-right text-base active:bg-indigo-50 ${r.id === value ? "bg-indigo-50 font-semibold" : ""}`}>
              <span className="min-w-0 break-words">{r.name || "ללא שם"}</span>
              {r.id === value && <Check className="w-5 h-5 shrink-0 text-indigo-600" aria-hidden="true" />}
            </button>
          </li>
        ))}
        {shown.length === 0 && (
          <li className="px-3 py-4 text-center text-sm text-muted-foreground">
            {q ? "לא נמצאו תוצאות" : "אין רשומות עדיין"}
            {q && quickAdd && (
              <Button type="button" variant="outline" className="mt-2 h-auto min-h-[44px] w-full whitespace-normal" onClick={() => setAdding(true)}>
                <Plus className="w-4 h-4 ml-1 shrink-0" aria-hidden="true" />הוסף את &quot;{query.trim()}&quot;
              </Button>
            )}
          </li>
        )}
      </ul>
      {quickAddDialog}
    </div>
  );
}
