import React, { useEffect, useMemo, useState } from 'react';
import { Invoice } from '@/entities/all';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Loader2, Sparkles, UserCheck } from 'lucide-react';
import { useToast } from '@/components/ui/use-toast';
import InlineEntityPicker from '@/components/common/InlineEntityPicker';
import { customerLabel, matchCustomer, sortCustomers } from '@/lib/supplierInvoices';

// שיוך כמה חשבוניות ללקוח: בחירה ידנית לכולן, או התאמה אוטומטית לפי ח.פ / שם הספק.
export default function AssignCustomerDialog({ invoices, customers, suppliers, open, onOpenChange, onSaved }) {
  const [customerId, setCustomerId] = useState('');
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();
  useEffect(() => { if (open) setCustomerId(''); }, [open]);

  const options = useMemo(() => sortCustomers(customers).map(c => ({ id: c.id, name: customerLabel(c) })), [customers]);
  const auto = useMemo(() => {
    const sup = new Map((suppliers || []).map(s => [s.id, s]));
    return (invoices || []).filter(i => !i.customer_id)
      .map(inv => ({ inv, customer: matchCustomer(inv, sup.get(inv.supplier_id), customers || []) })).filter(x => x.customer);
  }, [invoices, suppliers, customers]);
  const linked = (invoices || []).filter(i => i.customer_id).length;

  const run = async (pairs, verb) => {
    setBusy(true);
    let ok = 0, fail = 0;
    for (const { inv, customer } of pairs) {
      try { await Invoice.update(inv.id, { customer_id: customer?.id || null, customer_name: customer?.name || null }); ok++; } catch { fail++; }
    }
    setBusy(false);
    toast({ title: `${ok} חשבוניות ${verb}`, description: fail ? `${fail} נכשלו` : undefined, variant: fail ? 'destructive' : undefined });
    onOpenChange(false);
    onSaved?.();
  };
  const chosen = (customers || []).find(c => c.id === customerId);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent dir="rtl" className="sm:max-w-md max-h-[92dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="pr-7">שיוך {invoices?.length} חשבוניות ללקוח</DialogTitle>
          <DialogDescription>לקוחות Maven מופיעים ראשונים.{linked > 0 && ` ${linked} מהמסומנות כבר משויכות, ובחירה ידנית תחליף את השיוך שלהן.`}</DialogDescription>
        </DialogHeader>
        {auto.length > 0 && (
          <Button variant="outline" disabled={busy} onClick={() => run(auto, 'שויכו אוטומטית')} className="h-auto min-h-[44px] whitespace-normal text-violet-700 border-violet-300">
            <Sparkles className="w-4 h-4 ml-1 shrink-0" /> שייך אוטומטית {auto.length} לפי ח.פ / שם הספק
          </Button>
        )}
        <InlineEntityPicker options={options} value={customerId} onValueChange={setCustomerId} label="לקוח" searchPlaceholder="חיפוש לקוח..." />
        <DialogFooter className="gap-2">
          {linked > 0 && (
            <Button variant="ghost" disabled={busy} className="h-11 sm:h-9 text-red-600" onClick={() => run(invoices.filter(i => i.customer_id).map(inv => ({ inv, customer: null })), 'נותקו מלקוח')}>הסר שיוך</Button>
          )}
          <Button variant="outline" disabled={busy} className="h-11 sm:h-9" onClick={() => onOpenChange(false)}>ביטול</Button>
          <Button disabled={busy || !chosen} className="h-11 sm:h-9" onClick={() => run(invoices.map(inv => ({ inv, customer: chosen })), 'שויכו')}>
            {busy ? <Loader2 className="w-4 h-4 animate-spin ml-1" /> : <UserCheck className="w-4 h-4 ml-1" />} שייך
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
