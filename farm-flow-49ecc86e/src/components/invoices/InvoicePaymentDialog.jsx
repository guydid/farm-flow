import React, { useMemo, useState } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { DateInput } from '@/components/ui/date-input';
import { Checkbox } from '@/components/ui/checkbox';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Loader2, Wallet } from 'lucide-react';
import { useToast } from '@/components/ui/use-toast';
import { PAYMENT_METHODS } from '@/components/weighing/CustomerPaymentDialog';
import { payInvoices } from '@/api/invoicePayments';
import { canPay, fmtMoney, localToday, paymentInfo } from '@/lib/supplierInvoices';

// רישום תשלום לספק: חשבונית אחת (אפשר סכום חלקי) או כמה יחד (כל אחת נסגרת ביתרה שלה).
export default function InvoicePaymentDialog({ invoices, open, onOpenChange, onSaved }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* בלי פוקוס אוטומטי: בנייד הוא פותח מקלדת מעל הטופס */}
      <DialogContent dir="rtl" className="sm:max-w-md max-h-[92dvh] overflow-y-auto" onOpenAutoFocus={e => e.preventDefault()}>
        <PaymentForm invoices={invoices} onOpenChange={onOpenChange} onSaved={onSaved} />
      </DialogContent>
    </Dialog>
  );
}

// נבנה מחדש בכל פתיחה, ולכן ערכי ההתחלה נקבעים ב-useState ולא באפקט
function PaymentForm({ invoices, onOpenChange, onSaved }) {
  const payable = useMemo(() => (invoices || []).filter(canPay), [invoices]);
  const single = invoices?.length === 1 ? payable[0] : null;
  const skipped = (invoices?.length || 0) - payable.length;
  const [form, setForm] = useState(() => ({ amount: single ? String(paymentInfo(single).balance) : '', date: localToday(), method: 'bank_transfer', reference: '', notes: '', byInvoiceDate: false }));
  const [saving, setSaving] = useState(false);
  const { toast } = useToast();
  const set = (patch) => setForm(f => ({ ...f, ...patch }));

  const totals = useMemo(() => {
    const t = {};
    for (const inv of payable) { const p = paymentInfo(inv), c = inv.currency || 'ILS'; t[c] = (t[c] || 0) + p.sign * p.balance; }
    return Object.entries(t).map(([c, v]) => fmtMoney(v, c)).join(' · ');
  }, [payable]);

  const balance = single ? paymentInfo(single).balance : null;
  const amount = Number(form.amount);
  const amountError = single && form.amount !== '' && (!(amount > 0) ? 'הסכום חייב להיות גדול מאפס' : amount > balance + 0.009 ? `גבוה מהיתרה (${fmtMoney(balance, single.currency)})` : '');
  const invalid = !payable.length || (single && (form.amount === '' || !!amountError)) || (!form.byInvoiceDate && !form.date);

  const save = async () => {
    setSaving(true);
    try {
      const r = await payInvoices({
        ids: payable.map(i => i.id), ...(single ? { amount } : {}), date: form.date, method: form.method,
        reference: form.reference, notes: form.notes, use_invoice_date: !!form.byInvoiceDate,
      });
      toast({
        title: single ? 'התשלום נרשם' : `${r.updated.length} חשבוניות סומנו כשולמו`,
        description: r.skipped.length ? `${r.skipped.length} דולגו: ${[...new Set(r.skipped.map(s => s.reason))].join(', ')}` : undefined,
      });
      onOpenChange(false);
      onSaved?.(r);
    } catch (e) {
      toast({ title: 'רישום התשלום נכשל', description: e.message, variant: 'destructive' });
    } finally { setSaving(false); }
  };

  return (
    <>
        <DialogHeader>
          <DialogTitle className="pr-7">{single ? 'רישום תשלום לספק' : `סימון ${payable.length} חשבוניות כשולמו`}</DialogTitle>
          <DialogDescription>
            {single
              ? `${single.supplier_name || 'ספק'}${single.invoice_number ? ` · מס׳ ${single.invoice_number}` : ''} · יתרה ${fmtMoney(balance, single.currency)}`
              : payable.length ? `סה"כ לתשלום: ${totals}. כל חשבונית תיסגר ביתרה המלאה שלה.` : 'אין בבחירה חשבוניות עם יתרה לתשלום.'}
            {!single && skipped > 0 && ` ${skipped} ידולגו (כבר שולמו / בלי סכום / נופו).`}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {single && (
            <div className="space-y-1">
              <Label htmlFor="ip-amount">סכום ששולם</Label>
              <Input id="ip-amount" type="number" inputMode="decimal" step="0.01" min="0" value={form.amount ?? ''} onChange={e => set({ amount: e.target.value })}
                aria-invalid={!!amountError} className="h-11 text-base font-semibold" />
              {amountError && <p className="text-xs text-red-600" role="alert">{amountError}</p>}
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="ip-date">תאריך תשלום</Label>
              <DateInput id="ip-date" value={form.date} disabled={form.byInvoiceDate} onChange={e => set({ date: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="ip-method">אמצעי</Label>
              <Select value={form.method} onValueChange={v => set({ method: v })}>
                <SelectTrigger id="ip-method" className="h-10 md:h-9"><SelectValue /></SelectTrigger>
                <SelectContent>{PAYMENT_METHODS.map(([v, l]) => <SelectItem key={v} value={v}>{l}</SelectItem>)}</SelectContent>
              </Select>
            </div>
          </div>
          {!single && (
            <label className="flex items-center gap-2 min-h-[44px] text-sm cursor-pointer">
              <Checkbox checked={!!form.byInvoiceDate} onCheckedChange={v => set({ byInvoiceDate: !!v })} />
              לרשום לכל חשבונית את תאריך החשבונית (נוח לחשבוניות עבר)
            </label>
          )}
          <div className="space-y-1">
            <Label htmlFor="ip-ref">אסמכתא (לא חובה)</Label>
            <Input id="ip-ref" value={form.reference ?? ''} maxLength={100} onChange={e => set({ reference: e.target.value })} placeholder="מס' צ'ק / העברה" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="ip-notes">הערה (לא חובה)</Label>
            <Input id="ip-notes" value={form.notes ?? ''} maxLength={500} onChange={e => set({ notes: e.target.value })} />
          </div>
        </div>
        <DialogFooter className="gap-2">
          <Button variant="outline" className="h-11 sm:h-9" onClick={() => onOpenChange(false)} disabled={saving}>ביטול</Button>
          <Button onClick={save} disabled={saving || invalid} className="h-11 sm:h-9">
            {saving ? <Loader2 className="w-4 h-4 animate-spin ml-1" /> : <Wallet className="w-4 h-4 ml-1" />}
            {single ? 'שמור תשלום' : 'סמן כשולמו'}
          </Button>
        </DialogFooter>
    </>
  );
}
