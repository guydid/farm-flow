import React, { useMemo, useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Check, ChevronDown, Plus } from "lucide-react";
import { cn } from "@/lib/utils";
import QuickAddDialog from "./QuickAddDialog";
import { QUICK_ADD } from "./quickAddRegistry";

/**
 * בורר רשומה אחיד עם "הוספה מהירה": Select + כפתור ➕ שפותח טופס מינימלי,
 * ואחרי השמירה הרשומה החדשה נבחרת אוטומטית והפוקוס חוזר לטופס.
 *
 *  - options       מערך רשומות
 *  - value / onValueChange
 *  - getLabel      (rec) => string   (ברירת מחדל: name / full_name)
 *  - quickAdd      מפתח QUICK_ADD ('customer' / 'supplier' / ...) או false
 *  - farmId        משק פעיל
 *  - onCreated     (rec) => void — ההורה מוסיף לרשימה שלו
 *  - noneLabel     אם מוגדר, מתווסף פריט "ללא" עם הערך "__none__"
 *  - quickAddInitial  ערכים ראשוניים לטופס ההוספה
 *  - searchable    שדה חיפוש בתוך הרשימה הנפתחת
 */
export default function EntitySelect({
  options = [], value, onValueChange, getLabel, placeholder = "בחר...", quickAdd, farmId, onCreated,
  noneLabel, disabled, required, id, className, triggerClassName, quickAddInitial, quickAddExtraFields, size, searchable,
}) {
  const [adding, setAdding] = useState(false);
  const label = getLabel || ((r) => r?.name || r?.full_name || [r?.first_name, r?.last_name].filter(Boolean).join(" ") || r?.id);
  const cfg = quickAdd ? QUICK_ADD[quickAdd] : null;
  const sorted = useMemo(() => [...(Array.isArray(options) ? options : [])].filter(Boolean), [options]);

  const handleCreated = (rec) => {
    onCreated?.(rec);
    onValueChange?.(rec.id);
  };

  return (
    <div className={cn("flex gap-2", className)}>
      {searchable ? (
        <SearchableList options={sorted} value={value} onSelect={onValueChange} label={label} noneLabel={noneLabel}
                        placeholder={placeholder} disabled={disabled} required={required} id={id}
                        triggerClassName={cn(size === "sm" && "h-9 md:h-8 text-xs", triggerClassName)} />
      ) : (
      <Select value={value || (noneLabel ? "__none__" : undefined)} onValueChange={(v) => onValueChange?.(v === "__none__" ? "" : v)} disabled={disabled} required={required}>
        <SelectTrigger id={id} className={cn("flex-1 min-w-0", size === "sm" && "h-9 md:h-8 text-xs", triggerClassName)} aria-required={required || undefined}>
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent>
          {noneLabel && <SelectItem value="__none__">{noneLabel}</SelectItem>}
          {sorted.map((r) => <SelectItem key={r.id} value={r.id}>{label(r)}</SelectItem>)}
          {sorted.length === 0 && !noneLabel && <div className="px-3 py-2 text-sm text-muted-foreground">אין רשומות עדיין</div>}
        </SelectContent>
      </Select>
      )}
      {cfg && (
        <>
          <Button type="button" variant="outline" size="icon" className="shrink-0" disabled={disabled}
                  aria-label={`${cfg.labelOne} חדש`} title={`${cfg.labelOne} חדש`} onClick={() => setAdding(true)}>
            <Plus className="w-4 h-4" aria-hidden="true" />
          </Button>
          <QuickAddDialog kind={quickAdd} open={adding} onOpenChange={setAdding} farmId={farmId}
                          initial={quickAddInitial} extraFields={quickAddExtraFields} onCreated={handleCreated} />
        </>
      )}
    </div>
  );
}

function SearchableList({ options, value, onSelect, label, noneLabel, placeholder, disabled, required, id, triggerClassName }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const shown = options.filter((r) => String(label(r)).toLowerCase().includes(q));
  const selected = options.find((r) => r.id === value);
  const toggle = (next) => { setOpen(next); if (!next) setQuery(""); };
  const pick = (v) => { onSelect?.(v); toggle(false); };

  return (
    // modal: בלעדיו אי אפשר לגלול את הרשימה כשהשדה נמצא בתוך Dialog
    <Popover open={open} onOpenChange={toggle} modal>
      <PopoverTrigger asChild>
        <Button id={id} type="button" variant="outline" role="combobox" aria-expanded={open} aria-required={required || undefined}
                disabled={disabled} className={cn("flex-1 min-w-0 justify-between gap-2 px-3 font-normal", triggerClassName)}>
          <span className={cn("truncate", !selected && "text-muted-foreground")}>{selected ? label(selected) : (noneLabel || placeholder)}</span>
          <ChevronDown className="w-4 h-4 shrink-0 opacity-50" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" dir="rtl" className="w-[--radix-popover-trigger-width] min-w-[14rem] p-0">
        <Command shouldFilter={false}>
          <CommandInput value={query} onValueChange={setQuery} placeholder="חיפוש..." className="pr-2" />
          <CommandList className="p-1">
            {noneLabel && !q && <CommandItem value="__none__" onSelect={() => pick("")}>{noneLabel}</CommandItem>}
            {shown.map((r) => (
              <CommandItem key={r.id} value={String(r.id)} onSelect={() => pick(r.id)} className="min-h-[40px] md:min-h-0 justify-between">
                <span className="truncate">{label(r)}</span>
                {r.id === value && <Check aria-hidden="true" />}
              </CommandItem>
            ))}
            {shown.length === 0 && <div className="px-3 py-2 text-sm text-muted-foreground">{q ? "לא נמצאו תוצאות" : "אין רשומות עדיין"}</div>}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
