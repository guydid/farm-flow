import React, { useMemo, useState } from 'react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Card, CardContent } from '@/components/ui/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { countsInTotals, fmtMoney, lastMonths, monthKey, monthlySummary, partySummary, sumInvoices, yearMonths } from '@/lib/supplierInvoices';

// שני צבעים שנבדקו לעיוורון צבעים; הסכומים המדויקים תמיד גם בטבלה שמתחת לגרף
const PAID = '#257de0', OPEN = '#f47230';
const CURRENCY_LABEL = { ILS: '₪ שקל', USD: '$ דולר', EUR: '€ יורו' };
const TOP = 10;

const compact = (v) => (Math.abs(v) >= 1e6 ? `${+(v / 1e6).toFixed(1)}M` : Math.abs(v) >= 1e4 ? `${+(v / 1e3).toFixed(1)}K` : v.toLocaleString('he-IL'));

function Tile({ label, value, note, tone = 'text-gray-900' }) {
  return (
    <Card><CardContent className="p-3 sm:p-4">
      <p className="text-xs text-gray-500">{label}</p>
      <p className={`text-lg sm:text-2xl font-bold ${tone}`}>{value}</p>
      {note && <p className="text-xs text-gray-500">{note}</p>}
    </CardContent></Card>
  );
}

const Swatch = ({ color, children }) => (
  <span className="inline-flex items-center gap-1.5"><span className="w-3 h-3 rounded-sm" style={{ background: color }} aria-hidden="true" />{children}</span>
);

function MonthTooltip({ active, payload, currency }) {
  const m = active && payload?.[0]?.payload;
  if (!m) return null;
  return (
    <div dir="rtl" className="bg-white border rounded-lg shadow-md p-3 text-sm space-y-1 text-gray-700">
      <p className="font-semibold text-gray-900">{m.label} · {m.count} חשבוניות</p>
      <p>סה&quot;כ {fmtMoney(m.total, currency)}</p>
      <p><Swatch color={PAID}>שולם {fmtMoney(m.paid, currency)}</Swatch></p>
      <p><Swatch color={OPEN}>פתוח {fmtMoney(m.open, currency)}</Swatch></p>
    </div>
  );
}

/** סיכום החשבוניות שעברו את הסינון: כרטיסי סה"כ, גרף חודשי (שולם / פתוח), ספקים/לקוחות מובילים וטבלה חודשית. */
export default function InvoiceSummary({ invoices, supplierName, customerName }) {
  const [period, setPeriod] = useState('last12');
  const [currencyPick, setCurrency] = useState('ILS');
  const [groupBy, setGroupBy] = useState('supplier');

  const counted = useMemo(() => invoices.filter(countsInTotals), [invoices]);
  const currencies = useMemo(() => [...new Set(counted.map(i => i.currency || 'ILS'))], [counted]);
  const currency = currencies.includes(currencyPick) ? currencyPick : currencies[0] || 'ILS';
  const years = useMemo(() => [...new Set(counted.map(i => monthKey(i)?.slice(0, 4)).filter(Boolean))].sort().reverse(), [counted]);

  const { months, totals, parties, undated } = useMemo(() => {
    const keys = period === 'last12' || !years.includes(period) ? lastMonths(12) : yearMonths(period);
    const inCurrency = counted.filter(i => (i.currency || 'ILS') === currency);
    const set = new Set(keys);
    const list = inCurrency.filter(i => set.has(monthKey(i)));
    const bySupplier = groupBy === 'supplier';
    return {
      months: monthlySummary(list, keys), totals: sumInvoices(list), undated: inCurrency.filter(i => !monthKey(i)).length,
      parties: partySummary(list,
        i => (bySupplier ? i.supplier_id || i.supplier_name : i.customer_id) || '—',
        i => (bySupplier ? supplierName(i) : i.customer_id ? customerName(i) : 'ללא שיוך ללקוח')),
    };
  }, [counted, currency, period, years, groupBy, supplierName, customerName]);

  const money = (n) => fmtMoney(n, currency, 0);
  const exact = (n) => fmtMoney(n, currency);
  const top = parties.slice(0, TOP);
  const max = Math.max(1, ...top.map(p => p.total));
  const rejected = invoices.filter(i => i.status === 'rejected').length;
  const rows = [...months].reverse().filter(m => m.count);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        <Select value={years.includes(period) ? period : 'last12'} onValueChange={setPeriod}>
          <SelectTrigger className="w-52 h-11 sm:h-9 bg-white" aria-label="תקופה"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="last12">שנה אחרונה (12 חודשים)</SelectItem>
            {years.map(y => <SelectItem key={y} value={y}>שנת {y}</SelectItem>)}
          </SelectContent>
        </Select>
        {currencies.length > 1 && (
          <Select value={currency} onValueChange={setCurrency}>
            <SelectTrigger className="w-28 h-11 sm:h-9 bg-white" aria-label="מטבע"><SelectValue /></SelectTrigger>
            <SelectContent>{currencies.map(c => <SelectItem key={c} value={c}>{CURRENCY_LABEL[c] || c}</SelectItem>)}</SelectContent>
          </Select>
        )}
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Tile label={'סה"כ חשבוניות'} value={money(totals.total)} note={`${totals.count} חשבוניות${totals.noTotal ? `, ${totals.noTotal} בלי סכום` : ''}`} />
        <Tile label="שולם" value={money(totals.paid)} />
        <Tile label="פתוח לתשלום" value={money(totals.open)} />
        <Tile label="מתוכו באיחור" value={money(totals.overdue)} tone={totals.overdue > 0 ? 'text-red-700' : undefined} note="עבר תאריך הפירעון" />
      </div>

      <Card><CardContent className="p-3 sm:p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <h3 className="font-semibold text-gray-900">חשבוניות לפי חודש</h3>
          <div className="flex gap-4 text-xs text-gray-600"><Swatch color={PAID}>שולם</Swatch><Swatch color={OPEN}>פתוח</Swatch></div>
        </div>
        {totals.count === 0 ? <p className="py-12 text-center text-sm text-gray-500">אין חשבוניות בתקופה הזו</p> : (
          <div className="h-64" dir="ltr" role="img" aria-label="גרף חשבוניות לפי חודש, הנתונים המלאים בטבלה שמתחת">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={months} stackOffset="sign" margin={{ top: 8, right: 4, left: 0, bottom: 0 }}>
                <CartesianGrid vertical={false} stroke="#e5e7eb" />
                <XAxis dataKey="short" tick={{ fontSize: 11, fill: '#6b7280' }} tickLine={false} axisLine={{ stroke: '#d1d5db' }} minTickGap={4} />
                <YAxis tickFormatter={compact} width={48} tick={{ fontSize: 11, fill: '#6b7280' }} tickLine={false} axisLine={false} />
                <Tooltip content={<MonthTooltip currency={currency} />} cursor={{ fill: '#f3f4f6' }} />
                <Bar dataKey="paid" stackId="m" fill={PAID} stroke="#fff" strokeWidth={1} maxBarSize={24} isAnimationActive={false} />
                <Bar dataKey="open" stackId="m" fill={OPEN} stroke="#fff" strokeWidth={1} maxBarSize={24} radius={[4, 4, 0, 0]} isAnimationActive={false} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </CardContent></Card>

      {rows.length > 0 && (
        <Card><CardContent className="p-0">
          {/* נייד: שורה לכל חודש; מסך רחב: טבלה מלאה */}
          <ul className="sm:hidden divide-y" aria-label="סיכום חודשי">
            {rows.map(m => (
              <li key={m.key} className="p-3 text-sm">
                <div className="flex justify-between font-semibold text-gray-900"><span>{m.label} <span className="font-normal text-gray-500">({m.count})</span></span><span>{exact(m.total)}</span></div>
                <div className="flex justify-between text-xs text-gray-600 mt-1"><span>שולם {exact(m.paid)}</span><span>פתוח {exact(m.open)}</span></div>
                <p className="text-xs text-gray-500 mt-0.5">מע&quot;מ {exact(m.vat)}</p>
              </li>
            ))}
          </ul>
          <table className="hidden sm:table w-full text-sm tabular-nums">
            <caption className="sr-only">סיכום חודשי</caption>
            <thead className="text-xs text-gray-500 border-b">
              <tr>{['חודש', 'חשבוניות', 'לפני מע"מ', 'מע"מ', 'סה"כ', 'שולם', 'פתוח'].map(h => <th key={h} scope="col" className="text-right font-medium p-3">{h}</th>)}</tr>
            </thead>
            <tbody className="divide-y">
              {rows.map(m => (
                <tr key={m.key}>
                  <th scope="row" className="text-right font-medium p-3 text-gray-900">{m.label}</th>
                  <td className="p-3">{m.count}</td><td className="p-3">{exact(m.total - m.vat)}</td><td className="p-3">{exact(m.vat)}</td>
                  <td className="p-3 font-semibold">{exact(m.total)}</td><td className="p-3">{exact(m.paid)}</td><td className="p-3">{exact(m.open)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot className="border-t-2 font-semibold bg-gray-50">
              <tr><th scope="row" className="text-right p-3">סה&quot;כ</th><td className="p-3">{totals.count}</td><td className="p-3">{exact(totals.total - totals.vat)}</td><td className="p-3">{exact(totals.vat)}</td><td className="p-3">{exact(totals.total)}</td><td className="p-3">{exact(totals.paid)}</td><td className="p-3">{exact(totals.open)}</td></tr>
            </tfoot>
          </table>
        </CardContent></Card>
      )}

      {top.length > 0 && (
        <Card><CardContent className="p-3 sm:p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <h3 className="font-semibold text-gray-900">{groupBy === 'supplier' ? 'לפי ספק' : 'לפי לקוח'}{parties.length > TOP ? ` (${TOP} הגדולים מתוך ${parties.length})` : ''}</h3>
            <div className="flex rounded-lg border overflow-hidden text-sm">
              {[['supplier', 'ספק'], ['customer', 'לקוח']].map(([k, l]) => (
                <button key={k} type="button" aria-pressed={groupBy === k} onClick={() => setGroupBy(k)}
                  className={`px-4 min-h-[44px] sm:min-h-0 sm:py-1.5 ${groupBy === k ? 'bg-indigo-600 text-white' : 'bg-white text-gray-600'}`}>{l}</button>
              ))}
            </div>
          </div>
          <ul className="space-y-3">
            {top.map(p => (
              <li key={p.key} title={`${p.count} חשבוניות · שולם ${exact(p.paid)} · פתוח ${exact(p.open)}`}>
                <div className="flex justify-between gap-3 text-sm mb-1"><span className="truncate text-gray-800">{p.name}</span><span className="font-semibold whitespace-nowrap">{exact(p.total)}</span></div>
                <div className="h-2.5"><div className="h-full rounded-l" style={{ width: `${Math.max(0, p.total) / max * 100}%`, background: PAID }} /></div>
                {p.open !== 0 && <p className="text-xs text-gray-500 mt-0.5">פתוח {exact(p.open)}</p>}
              </li>
            ))}
          </ul>
        </CardContent></Card>
      )}

      <p className="text-xs text-gray-500">
        לפי תאריך החשבונית, כולל מע&quot;מ. זיכויים מקטינים את הסכום.
        {rejected > 0 && ` ${rejected} חשבוניות שנדחו לא נספרו.`}{undated > 0 && ` ${undated} חשבוניות בלי תאריך לא נספרו.`}
      </p>
    </div>
  );
}
