import React from 'react';
import { Badge } from '@/components/ui/badge';
import { AlertTriangle, CheckCircle2, CircleDashed, Clock } from 'lucide-react';
import { fmtMoney, payLabel, paymentInfo } from '@/lib/supplierInvoices';

const STYLE = {
  paid: ['bg-green-100 text-green-800 border-green-200', CheckCircle2],
  partial: ['bg-amber-100 text-amber-800 border-amber-200', Clock],
  unpaid: ['bg-gray-100 text-gray-700 border-gray-200', CircleDashed],
  overdue: ['bg-red-100 text-red-700 border-red-200', AlertTriangle],
};

export default function PaymentBadge({ invoice, className = '' }) {
  const info = paymentInfo(invoice);
  if (info.total === null && info.status === 'unpaid') return null;
  const [cls, Icon] = STYLE[info.overdue ? 'overdue' : info.status];
  return (
    <Badge className={`text-xs ${cls} ${className}`} title={info.status === 'partial' && info.balance !== null ? `יתרה ${fmtMoney(info.balance, invoice.currency)}` : undefined}>
      <Icon className="w-3 h-3 ml-1" aria-hidden="true" />{payLabel(info)}{info.overdue ? ' · באיחור' : ''}
    </Badge>
  );
}
