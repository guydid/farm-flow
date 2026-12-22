import React, { useState, useEffect, useMemo, useCallback, useRef, lazy, Suspense } from 'react';
import { Customer, Invoice, Supplier } from '@/entities/all';
import { getMeCached } from '@/api/cachedReads';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { createPageUrl } from '@/utils';
import { getToken } from '@/api/localClient';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Progress } from '@/components/ui/progress';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog';
import {
  Plus, Search, FileText, Camera, Upload, Loader2, Mail,
  CheckCircle2, Clock, AlertTriangle, SlidersHorizontal, ChevronDown, ChevronUp,
  RefreshCw, Trash2, Send, CheckSquare, Square, X, Ban, List, LayoutGrid, Receipt, Sparkles,
  BarChart3, MoreHorizontal, RotateCcw, UserCheck, Wallet
} from 'lucide-react';
import { getMavenConfig, uploadInvoiceToMaven, mavenExpenseLabel } from '@/api/mavenExpense';
import { reextractInvoice, isMissingData } from '@/api/invoiceReextract';
import { format, parseISO } from 'date-fns';
import { useToast } from '@/components/ui/use-toast';
import PageHeader from "@/components/common/PageHeader";
import { Label } from '@/components/ui/label';
import { DateInput } from '@/components/ui/date-input';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { markNotInvoice, restoreInvoice } from '@/api/invoicePayments';
import InvoicePaymentDialog from '@/components/invoices/InvoicePaymentDialog';
import AssignCustomerDialog from '@/components/invoices/AssignCustomerDialog';
import PaymentBadge from '@/components/invoices/PaymentBadge';
import { INVOICE_TYPES, TYPE_LABEL, categoryOf, countsInTotals, customerLabel, fmtMoney, paymentInfo, sortCustomers, sumInvoices } from '@/lib/supplierInvoices';
// Lazy — the scanner (perspective/filters) only loads when the user scans an image
const ScanDialog = lazy(() => import('@/components/invoices/ScanDialog'));
// Lazy — recharts נטען רק כשפותחים את הסיכום
const InvoiceSummary = lazy(() => import('@/components/invoices/InvoiceSummary'));

const BASE_URL = import.meta.env.VITE_API_URL || '/api';

const SENT_VIA_LABEL = { whatsapp: 'וואטסאפ', email: 'מייל מתיבה אחרת', hand: 'נמסר ביד', supplier: 'הספק שלח ישירות', other: 'מקור אחר' };
const SENT_VIA_SHORT = { whatsapp: 'וואטסאפ', email: 'מייל', hand: 'ביד', supplier: 'ע״י הספק' };

const STATUS_LABEL = {
  pending: 'ממתין לבדיקה',
  reviewed: 'נבדק',
  approved: 'מאושר',
  rejected: 'נדחה',
  sent: 'נשלח לחשבונות', // נקבע אוטומטית ע"י השרת אחרי שליחה במייל למנהלת החשבונות
};
const STATUS_COLOR = {
  pending: 'bg-amber-100 text-amber-700 border-amber-200',
  reviewed: 'bg-blue-100 text-blue-700 border-blue-200',
  approved: 'bg-green-100 text-green-700 border-green-200',
  rejected: 'bg-red-100 text-red-700 border-red-200',
  sent: 'bg-emerald-100 text-emerald-700 border-emerald-200',
};
const SENT_BADGE_CLASS = 'bg-emerald-600 text-white border-emerald-600';
const MAVEN_BADGE_CLASS = 'bg-violet-600 text-white border-violet-600';
// הועלה באמת ל-Maven (העלאה במצב בדיקה לא נחשבת)
const inMaven = (inv) => !!(inv.maven_expense && !inv.maven_expense.test);
const SOURCE_LABEL = { upload: 'העלאה', gmail: 'Gmail', manual: 'ידני' };

// שמות חודשים קשיחים ולא locale של date-fns — נמנע מתלות בטעינת locale שאולי לא מותקן
const MONTH_NAMES = ['ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני',
  'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'];

const fmtCurrency = fmtMoney;

// זיכוי מוצג במינוס, כמו שהוא נספר בסכומים
const signedTotal = (inv) => { const p = paymentInfo(inv); return p.total === null ? null : p.sign * p.total; };

const CATEGORIES = [['invoice', 'חשבוניות'], ['other', 'לא חשבוניות'], ['excluded', 'נופו']];
const CATEGORY_HINT = {
  other: 'קבלות, תעודות משלוח ומסמכים מסוג "אחר". הם לא נספרים בסכומים. זוהה לא נכון? פתח את המסמך ושנה את הסוג.',
  excluded: 'מסמכים שסימנת כלא-חשבונית. הם לא נספרים, ואפשר לשחזר או למחוק אותם.',
};

export default function Invoices({ embedded = false }) {
  const location = useLocation();
  const navigate = useNavigate();
  const [invoices, setInvoices] = useState([]);
  const [suppliers, setSuppliers] = useState([]);
  const [customers, setCustomers] = useState([]);
  const [category, setCategory] = useState('invoice'); // invoice | other | excluded | summary
  const [isLoading, setIsLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncStatus, setSyncStatus] = useState(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [supplierFilter, setSupplierFilter] = useState(new URLSearchParams(location.search).get('supplier_id') || 'all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [sourceFilter, setSourceFilter] = useState('all');
  const [payFilter, setPayFilter] = useState('all'); // all | open | unpaid | partial | paid | overdue
  const [customerFilter, setCustomerFilter] = useState('all');
  const [typeFilter, setTypeFilter] = useState('all');
  const [payOpen, setPayOpen] = useState(false);
  const [assignOpen, setAssignOpen] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [mavenCfg, setMavenCfg] = useState(null);
  // סימון ידני "נשלח לחשבונות" — למסמכים שהועברו בוואטסאפ / מייל אחר / ביד
  const [markSentOpen, setMarkSentOpen] = useState(false);
  const [markSentForm, setMarkSentForm] = useState({ via: 'whatsapp', sent_at: new Date().toISOString().slice(0, 10), note: '' });
  const [scanFiles, setScanFiles] = useState(null); // תמונות שנבחרו → מסך הסורק
  const [dupPrompt, setDupPrompt] = useState(null); // { existing, reason, files } — הסריקה זוהתה ככפילות
  const [view, setView] = useState(() => {
    try { return localStorage.getItem('invoices_view') === 'gallery' ? 'gallery' : 'list'; } catch { return 'list'; }
  });
  const [lightbox, setLightbox] = useState(null); // החשבונית שמוצגת בתצוגה מוגדלת
  // ממוזערות שנכשלו (PDF בלי pdftoppm בשרת / קובץ חסר) — מציגים אייקון ברשת, ואת הקובץ עצמו בתצוגה המוגדלת
  const [thumbErr, setThumbErr] = useState(() => new Set());
  const markThumbErr = (id) => setThumbErr(prev => { if (prev.has(id)) return prev; const n = new Set(prev); n.add(id); return n; });
  const isPdfFile = (inv) => /\.pdf$/i.test(inv?.file_name || inv?.file_url || '');
  const [collapsedMonths, setCollapsedMonths] = useState(() => {
    try { return new Set(JSON.parse(localStorage.getItem('invoices_collapsed_months') || '[]')); } catch { return new Set(); }
  });
  const fileRef = useRef(null);
  const cameraRef = useRef(null);
  const { toast } = useToast();

  const load = useCallback(async () => {
    setIsLoading(true);
    try {
      const user = await getMeCached();
      if (!user?.current_farm_id) return;
      getMavenConfig(user.current_farm_id).then(setMavenCfg);
      const [invList, supList, cusList] = await Promise.all([
        Invoice.filter({ farm_id: user.current_farm_id }),
        Supplier.filter({ farm_id: user.current_farm_id }),
        Customer.filter({ farm_id: user.current_farm_id }).catch(() => []),
      ]);
      setInvoices((Array.isArray(invList) ? invList : []).sort((a, b) => String(b.date || b.created_at).localeCompare(String(a.date || a.created_at))));
      setSuppliers(Array.isArray(supList) ? supList : []);
      setCustomers(sortCustomers(cusList));
    } catch (e) {
      console.error(e);
      toast({ title: 'שגיאה בטעינה', variant: 'destructive' });
    } finally {
      setIsLoading(false);
    }
  }, [toast]);

  useEffect(() => { load(); }, [load]);

  // Auto-open camera when invoked from quick-action FAB (?scan=true)
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get('scan') === 'true') {
      // Mobile: prefer camera; otherwise file picker
      const isMobile = typeof window !== 'undefined' && /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
      setTimeout(() => {
        if (isMobile) cameraRef.current?.click();
        else fileRef.current?.click();
      }, 80);
      // Strip param so re-renders don't re-trigger
      const url = new URL(window.location);
      url.searchParams.delete('scan');
      window.history.replaceState({}, '', url);
    }
  }, [location.search]);

  const matching = useMemo(() => {
    const s = search.trim().toLowerCase();
    return invoices.filter(inv => {
      if (payFilter !== 'all') {
        const p = paymentInfo(inv);
        if (payFilter === 'overdue' ? !p.overdue : payFilter === 'open' ? p.status === 'paid' : p.status !== payFilter) return false;
      }
      if (customerFilter === 'none' ? inv.customer_id : customerFilter === 'any' ? !inv.customer_id : customerFilter !== 'all' && inv.customer_id !== customerFilter) return false;
      if (typeFilter === 'unknown' ? TYPE_LABEL[inv.invoice_type] : typeFilter !== 'all' && inv.invoice_type !== typeFilter) return false;
      if (supplierFilter !== 'all' && inv.supplier_id !== supplierFilter) return false;
      if (statusFilter === 'sent_mail') { if (!inv.sent_to_bookkeeper_at) return false; }
      else if (statusFilter === 'unsent_mail') { if (inv.sent_to_bookkeeper_at) return false; }
      else if (statusFilter === 'missing_data') { if (!isMissingData(inv)) return false; }
      else if (statusFilter === 'in_maven') { if (!inMaven(inv)) return false; }
      else if (statusFilter === 'not_in_maven') { if (inMaven(inv)) return false; }
      else if (statusFilter !== 'all' && (inv.status || 'pending') !== statusFilter) return false;
      if (sourceFilter !== 'all' && inv.source !== sourceFilter) return false;
      if (!s) return true;
      return (
        String(inv.invoice_number || '').toLowerCase().includes(s) ||
        String(inv.supplier_name || '').toLowerCase().includes(s) ||
        String(inv.customer_name || '').toLowerCase().includes(s) ||
        String(inv.notes || '').toLowerCase().includes(s)
      );
    });
  }, [invoices, search, supplierFilter, statusFilter, sourceFilter, payFilter, customerFilter, typeFilter]);
  const isSummary = category === 'summary';
  const shownCategory = isSummary ? 'invoice' : category;
  const filtered = useMemo(() => matching.filter(inv => categoryOf(inv) === shownCategory), [matching, shownCategory]);
  const categoryCounts = useMemo(() => matching.reduce((c, inv) => { const k = categoryOf(inv); c[k] = (c[k] || 0) + 1; return c; }, {}), [matching]);
  const activeFilters = [supplierFilter, statusFilter, sourceFilter, payFilter, customerFilter, typeFilter].filter(v => v !== 'all').length + (search.trim() ? 1 : 0);
  const clearFilters = () => { setSearch(''); [setSupplierFilter, setStatusFilter, setSourceFilter, setPayFilter, setCustomerFilter, setTypeFilter].forEach(f => f('all')); };

  // קיבוץ לחודשים. הרשימה כבר ממוינת יורד לפי תאריך, כך שהסדר בתוך כל חודש נשמר.
  // סכום נצבר לפי מטבע — חיבור שקלים לדולרים לכותרת אחת היה נותן מספר חסר משמעות.
  const grouped = useMemo(() => {
    const map = new Map();
    for (const inv of filtered) {
      const raw = inv.date || inv.created_at;
      const d = raw ? new Date(raw) : null;
      const valid = d && !isNaN(d.getTime());
      const key = valid ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` : 'unknown';
      const label = valid ? `${MONTH_NAMES[d.getMonth()]} ${d.getFullYear()}` : 'ללא תאריך';
      if (!map.has(key)) map.set(key, { key, label, items: [], totals: {}, open: {} });
      map.get(key).items.push(inv);
    }
    for (const g of map.values()) {
      // בחשבוניות: זיכוי מקטין, ונדחתה לא נספרת. בלשוניות האחרות מוצג סכום המסמכים כמו שהוא.
      const counted = g.items.filter(inv => shownCategory !== 'invoice' || countsInTotals(inv));
      for (const c of new Set(counted.map(inv => inv.currency || 'ILS'))) {
        const t = sumInvoices(counted.filter(inv => (inv.currency || 'ILS') === c));
        if (t.count > t.noTotal) { g.totals[c] = t.total; if (shownCategory === 'invoice' && t.open) g.open[c] = t.open; }
      }
    }
    return [...map.values()].sort((a, b) => {
      if (a.key === 'unknown') return 1;
      if (b.key === 'unknown') return -1;
      return b.key.localeCompare(a.key); // חודש אחרון קודם
    });
  }, [filtered, shownCategory]);

  const toggleMonth = (key) => {
    setCollapsedMonths(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      try { localStorage.setItem('invoices_collapsed_months', JSON.stringify([...next])); } catch { /* מצב פרטי */ }
      return next;
    });
  };

  const allCollapsed = grouped.length > 0 && grouped.every(g => collapsedMonths.has(g.key));
  const toggleAllMonths = () => {
    const next = allCollapsed ? new Set() : new Set(grouped.map(g => g.key));
    setCollapsedMonths(next);
    try { localStorage.setItem('invoices_collapsed_months', JSON.stringify([...next])); } catch { /* מצב פרטי */ }
  };

  const selectMonth = (group) => {
    setSelected(prev => {
      const next = new Set(prev);
      const allIn = group.items.every(i => next.has(i.id));
      for (const i of group.items) { if (allIn) next.delete(i.id); else next.add(i.id); }
      return next;
    });
  };

  const supplierName = useCallback((id) => suppliers.find(s => s.id === id)?.name || '—', [suppliers]);
  const summarySupplier = useCallback((inv) => inv.supplier_name || supplierName(inv.supplier_id), [supplierName]);
  const customerName = useCallback((inv) => customers.find(c => c.id === inv.customer_id)?.name || inv.customer_name || 'לקוח שנמחק', [customers]);
  const switchCategory = (c) => { setCategory(c); exitSelect(); };

  // פונקציה ולא קומפוננטה: קומפוננטה שמוגדרת בתוך render היא טיפוס חדש בכל רינדור,
  // ו-React היה מפרק ובונה מחדש את הכותרת בכל שינוי סטייט.
  const renderMonthHeader = (group) => {
    const isCollapsed = collapsedMonths.has(group.key);
    const allIn = selectMode && group.items.every(i => selected.has(i.id));
    return (
      <div className="flex items-center gap-2 sticky top-0 z-10 bg-gray-50/95 backdrop-blur-sm py-2">
        {selectMode && (
          <button
            onClick={() => selectMonth(group)}
            className="text-indigo-600 flex-shrink-0"
            title={allIn ? 'בטל בחירת החודש' : 'בחר את כל החודש'}
          >
            {allIn ? <CheckSquare className="w-5 h-5" /> : <Square className="w-5 h-5 text-gray-300" />}
          </button>
        )}
        <button
          onClick={() => toggleMonth(group.key)}
          className="flex items-center gap-2 flex-1 min-w-0 text-right"
        >
          {isCollapsed ? <ChevronDown className="w-4 h-4 text-gray-400" /> : <ChevronUp className="w-4 h-4 text-gray-400" />}
          <span className="font-semibold text-gray-800">{group.label}</span>
          <Badge variant="outline" className="text-xs">{group.items.length}</Badge>
          <span className="flex-1" />
          <span className="text-left whitespace-nowrap">
            <span className="block text-sm font-bold text-gray-700">{Object.entries(group.totals).map(([c, v]) => fmtCurrency(v, c)).join(' · ') || '—'}</span>
            {Object.keys(group.open).length > 0 && <span className="block text-xs text-gray-500">פתוח {Object.entries(group.open).map(([c, v]) => fmtCurrency(v, c)).join(' · ')}</span>}
          </span>
        </button>
      </div>
    );
  };

  // ניפוי / שחזור מתוך הכרטיס. אזור המגע גדול מהטקסט.
  const renderSortOut = (inv) => {
    const Icon = inv.not_invoice ? RotateCcw : Ban;
    return (
      <button
        type="button"
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); if (inv.not_invoice) restoreOne(inv); else markOneNotInvoice(inv); }}
        className={`inline-flex items-center gap-1 text-xs min-h-[32px] ${inv.not_invoice ? 'text-indigo-600' : 'text-gray-500 hover:text-red-600'}`}
        title={inv.not_invoice ? 'החזר לרשימת החשבוניות' : 'הקובץ אינו חשבונית: העבר ל"נופו" ולמד לדלג עליו בעתיד'}
      >
        <Icon className="w-3 h-3" aria-hidden="true" /> {inv.not_invoice ? 'שחזר' : 'לא חשבונית'}
      </button>
    );
  };

  const switchView = (v) => {
    setView(v);
    try { localStorage.setItem('invoices_view', v); } catch { /* מצב פרטי — לא קריטי */ }
  };

  // הממוזערת מיוצרת ונשמרת במטמון בשרת; PDF מרונדר לעמוד 1. w=400 לרשת, w=1200 לתצוגה מוגדלת.
  const thumbUrl = (inv, w = 400) =>
    inv.file_name ? `${BASE_URL}/files/thumb/${encodeURIComponent(inv.file_name)}?w=${w}` : null;
  const fileUrl = (inv) =>
    inv.file_name ? `${BASE_URL.replace(/\/api$/, '')}/uploads/${encodeURIComponent(inv.file_name)}` : null;

  // תמונות → מסך הסורק (יישור, מסננים, כמה עמודים); PDF → ישר לסריקה
  const handlePicked = (fileList) => {
    const picked = [...(fileList || [])];
    if (fileRef.current) fileRef.current.value = '';
    if (cameraRef.current) cameraRef.current.value = '';
    if (!picked.length) return;
    const pdf = picked.find(f => f.type === 'application/pdf' || /\.pdf$/i.test(f.name || ''));
    if (pdf) {
      if (picked.length > 1) toast({ title: 'PDF נסרק לבד', description: 'קבצים נוספים שנבחרו יחד איתו לא נסרקו' });
      uploadAndScan([pdf]);
      return;
    }
    setScanFiles(picked);
  };

  // files: [PDF] — העלאה כמו שהוא; או עמודי JPEG מהסורק — השרת מאחד אותם ל-PDF אחד
  const uploadAndScan = async (files, { force = false } = {}) => {
    if (!files?.length) return;
    setScanning(files.length);
    try {
      const fd = new FormData();
      const isPdf = files.length === 1 && (files[0].type === 'application/pdf' || /\.pdf$/i.test(files[0].name || ''));
      if (isPdf) fd.append('file', files[0]);
      else files.forEach(f => fd.append('pages', f));
      if (force) fd.append('force', '1');
      const res = await fetch(`${BASE_URL}/invoices/scan`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getToken()}` },
        body: fd,
      });
      const data = await res.json();
      if (res.status === 422 && data.skipped === 'delivery_note') {
        // זוהתה תעודת משלוח — לא נשמרה; המשתמש יכול להתעקש לשמור בכל זאת
        setDupPrompt({ reason: 'delivery_note', extracted: data.extracted, files });
        return;
      }
      if (res.status === 409 && data.duplicate) {
        // השרת זיהה שהחשבונית כבר קיימת — המשתמש בוחר: לפתוח את הקיימת או לשמור בכל זאת.
        // שומרים את העמודים המעובדים, כדי ש"שמור בכל זאת" לא ידרוש לסרוק מחדש.
        setDupPrompt({ existing: data.existing, reason: data.reason, files });
        return;
      }
      if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);
      const invId = data.invoice.id;
      if (data.extraction_failed) {
        // ה-PDF נשמר, אבל הנתונים לא חולצו — לא שולחים למנהלת החשבונות חשבונית ריקה
        toast({ title: 'ה-PDF נשמר — מלא את הפרטים ידנית', description: data.extraction_error || 'חילוץ הנתונים נכשל', variant: 'destructive' });
        navigate(`${createPageUrl('InvoiceDetail')}?id=${invId}`);
        return;
      }
      const createdDesc = `סופק: ${data.supplier?.name || '—'} · סה"כ: ${fmtCurrency(data.extracted?.total, data.extracted?.currency)}`;

      // שליחה אוטומטית למנהלת החשבונות (אם הוגדרה כתובת ברירת מחדל ושליחה אוטומטית פעילה)
      let sentTo = null, sendError = null, attempted = false;
      try {
        const settings = await fetch(`${BASE_URL}/settings/bookkeeper`, {
          headers: { Authorization: `Bearer ${getToken()}` },
        }).then(r => r.json());
        if (settings?.recipient_email && settings.auto_send !== false) {
          attempted = true;
          const sres = await fetch(`${BASE_URL}/invoices/${invId}/send`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` },
            body: JSON.stringify({}),
          });
          const sdata = await sres.json().catch(() => ({}));
          if (sres.ok && sdata.success) sentTo = sdata.to;
          else sendError = sdata.error || `HTTP ${sres.status}`;
        }
      } catch (e) {
        attempted = true;
        sendError = e.message;
      }

      if (sentTo) {
        toast({ title: 'נסרק ונשלח למנהלת החשבונות', description: sentTo });
      } else if (attempted && sendError) {
        toast({ title: 'נסרק — השליחה האוטומטית נכשלה', description: sendError, variant: 'destructive' });
      } else {
        toast({ title: 'חשבונית נוצרה', description: createdDesc });
      }
      navigate(`${createPageUrl('InvoiceDetail')}?id=${invId}`);
    } catch (e) {
      console.error(e);
      toast({ title: 'הסריקה נכשלה', description: e.message, variant: 'destructive' });
    } finally {
      setScanning(false);
      if (fileRef.current) fileRef.current.value = '';
      if (cameraRef.current) cameraRef.current.value = '';
    }
  };

  const syncGmail = async () => {
    setSyncing(true);
    try {
      const res = await fetch(`${BASE_URL}/gmail/sync`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        const err = new Error(data.error || `HTTP ${res.status}`);
        err.needsReauth = !!data.needs_reauth;
        throw err;
      }
      // השרת סורק ברקע (ראה ההערה ב-POST /api/gmail/sync) — מתשאלים סטטוס עד לסיום
      const deadline = Date.now() + 15 * 60 * 1000;
      let st;
      do {
        const sr = await fetch(`${BASE_URL}/gmail/status`, { headers: { Authorization: `Bearer ${getToken()}` } });
        st = await sr.json();
        setSyncStatus(st);
        if (!st?.syncing) break;
        await new Promise(r => setTimeout(r, 2000));
      } while (Date.now() < deadline);

      if (st?.last_sync_result && !st.syncing) {
        const r = st.last_sync_result;
        const extra = r.deliveryNotes ? `, תעודות משלוח ${r.deliveryNotes}` : '';
        toast({ title: 'סנכרון Gmail הושלם', description: `נסרקו ${r.scanned}, נשמרו ${r.saved}, דולגו ${r.skipped}${extra}` });
      }
      await load();
    } catch (e) {
      toast({
        title: e.needsReauth ? 'חיבור Gmail פג תוקף' : 'סנכרון נכשל',
        description: e.needsReauth ? 'עבור להגדרות ← Gmail וחבר מחדש את החשבון.' : e.message,
        variant: 'destructive',
      });
    } finally {
      setSyncing(false);
    }
  };

  // ─── בחירה מרובה ─────────────────────────────────────────────────────────
  const toggleSelect = (id) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };
  const exitSelect = () => { setSelectMode(false); setSelected(new Set()); };
  // לחיצה ארוכה על מסמך (כ-450ms, בלי גרירה) נכנסת למצב בחירה ומסמנת אותו — כמו בגלריית התמונות בטלפון.
  // ה-click שמגיע אחרי לחיצה ארוכה נבלע, כדי שלא ייפתח המסמך / יבוטל הסימון.
  const longPress = useRef({ timer: null, fired: false, x: 0, y: 0 });
  const lpStart = (id) => (e) => {
    if (selectMode || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const lp = longPress.current;
    clearTimeout(lp.timer); lp.fired = false; lp.x = e.clientX; lp.y = e.clientY;
    lp.timer = setTimeout(() => {
      lp.timer = null; lp.fired = true;
      setSelectMode(true); setSelected(new Set([id]));
      try { navigator.vibrate?.(30); } catch { /* לא נתמך */ }
    }, 450);
  };
  const lpMove = (e) => {
    const lp = longPress.current;
    if (lp.timer && (Math.abs(e.clientX - lp.x) > 10 || Math.abs(e.clientY - lp.y) > 10)) { clearTimeout(lp.timer); lp.timer = null; }
  };
  const lpEnd = () => { const lp = longPress.current; clearTimeout(lp.timer); lp.timer = null; };
  const lpConsumeClick = (e) => {
    const lp = longPress.current;
    if (!lp.fired) return false;
    lp.fired = false; e.preventDefault(); e.stopPropagation(); return true;
  };
  const lpProps = (id) => ({
    onPointerDown: lpStart(id), onPointerMove: lpMove, onPointerUp: lpEnd, onPointerLeave: lpEnd, onPointerCancel: lpEnd,
    // תפריט ההקשר של הדפדפן בלחיצה ארוכה על תמונה (אנדרואיד) — נחסם רק בזמן לחיצה שלנו
    onContextMenu: (e) => { const lp = longPress.current; if (lp.timer || lp.fired) e.preventDefault(); },
  });
  const selectedInvoices = useMemo(() => invoices.filter(inv => selected.has(inv.id)), [invoices, selected]);
  const allFilteredSelected = filtered.length > 0 && filtered.every(inv => selected.has(inv.id));
  const toggleSelectAll = () => {
    setSelected(allFilteredSelected ? new Set() : new Set(filtered.map(inv => inv.id)));
  };

  // "לא חשבונית" — עובר ללשונית "נופו" (אפשר לשחזר), ולומד לדלג על קבצים כאלה בסריקות הבאות
  const markOneNotInvoice = async (inv) => {
    try {
      const data = await markNotInvoice(inv.id);
      toast({
        title: 'הועבר ל"נופו"',
        description: data.rule
          ? `קבצים בתבנית ${data.rule.filename_pattern} מ-${data.rule.from_email || 'כל שולח'} ידולגו בסריקות הבאות. שחזור המסמך מבטל את זה.`
          : 'אפשר לשחזר מהלשונית "נופו".',
      });
      await load();
    } catch (e) {
      toast({ title: 'הפעולה נכשלה', description: e.message, variant: 'destructive' });
    }
  };

  const runBulk = async (action, doneLabel) => {
    setBulkBusy(true);
    let ok = 0, fail = 0;
    for (const id of selected) {
      try { await action(id); ok++; } catch { fail++; }
    }
    setBulkBusy(false);
    toast({ title: `${ok} ${doneLabel}`, description: fail ? `${fail} נכשלו` : undefined, variant: fail ? 'destructive' : undefined });
    exitSelect();
    await load();
  };
  const bulkNotInvoice = () => {
    if (!confirm(`לנפות ${selected.size} מסמכים שאינם חשבונית?\nהם יעברו ללשונית "נופו", ואפשר לשחזר אותם משם.`)) return;
    runBulk(markNotInvoice, 'מסמכים נופו');
  };
  const bulkRestore = () => runBulk(restoreInvoice, 'מסמכים שוחזרו');
  const restoreOne = async (inv) => {
    try { await restoreInvoice(inv.id); toast({ title: 'המסמך שוחזר' }); await load(); }
    catch (e) { toast({ title: 'השחזור נכשל', description: e.message, variant: 'destructive' }); }
  };

  const bulkDelete = async () => {
    const ids = [...selected];
    if (!ids.length) return;
    if (!confirm(`למחוק ${ids.length} חשבוניות? פעולה זו אינה הפיכה.`)) return;
    setBulkBusy(true);
    let ok = 0, fail = 0;
    for (const id of ids) {
      try { await Invoice.delete(id); ok++; } catch { fail++; }
    }
    setBulkBusy(false);
    toast({
      title: `נמחקו ${ok} חשבוניות`,
      description: fail ? `${fail} נכשלו` : undefined,
      variant: fail ? 'destructive' : undefined,
    });
    exitSelect();
    await load();
  };

  const bulkMarkSent = async () => {
    const ids = [...selected];
    if (!ids.length) return;
    setBulkBusy(true);
    let ok = 0, fail = 0;
    for (const id of ids) {
      try {
        const res = await fetch(`${BASE_URL}/invoices/${id}/mark-sent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` },
          body: JSON.stringify(markSentForm),
        });
        if (!res.ok) throw new Error();
        ok++;
      } catch { fail++; }
    }
    setBulkBusy(false);
    setMarkSentOpen(false);
    toast({ title: `${ok} סומנו כנשלחו לחשבונות`, description: fail ? `${fail} נכשלו` : `דרך: ${SENT_VIA_LABEL[markSentForm.via]}`, variant: fail ? 'destructive' : undefined });
    exitSelect();
    await load();
  };

  // זיהוי פרטים מחדש למסומנות — ממלא רק שדות ריקים. נעצר אחרי 3 כשלונות ברצף (מפתח/קרדיט/עומס).
  const [reextractProgress, setReextractProgress] = useState(null);
  const bulkReextract = async () => {
    const todo = invoices.filter(inv => selected.has(inv.id) && (inv.file_name || inv.file_url));
    if (!todo.length) { toast({ title: 'אין קבצים לזיהוי', description: 'למסומנות אין קובץ מצורף' }); return; }
    if (!confirm(`לזהות מחדש את הפרטים ב-${todo.length} חשבוניות?\nימולאו רק שדות ריקים. שדות שכבר מילאת לא ישתנו.`)) return;
    setBulkBusy(true);
    let updated = 0, nothing = 0, fail = 0, streak = 0, firstErr = '', stopped = false;
    for (let i = 0; i < todo.length; i++) {
      setReextractProgress({ done: i, total: todo.length });
      try {
        const data = await reextractInvoice(todo[i].id);
        if (data.filled?.length) updated++; else nothing++;
        streak = 0;
      } catch (e) {
        fail++; streak++; if (!firstErr) firstErr = e.message;
        if (streak >= 3 || e.status === 429) { stopped = true; break; }
      }
    }
    setReextractProgress(null);
    setBulkBusy(false);
    toast({
      title: `עודכנו ${updated} חשבוניות`,
      description: [nothing ? `${nothing} ללא שינוי` : '', fail ? `${fail} נכשלו${stopped ? ' (נעצר)' : ''} · ${firstErr}` : ''].filter(Boolean).join(' · ') || undefined,
      variant: fail ? 'destructive' : undefined,
    });
    exitSelect();
    await load();
  };

  // העלאה מרוכזת ל-Invoice Maven כהוצאות. חשבוניות שכבר הועלו (לא במצב בדיקה) מדולגות.
  const bulkMaven = async () => {
    const picked = invoices.filter(inv => selected.has(inv.id));
    const todo = picked.filter(inv => !inMaven(inv) && (inv.file_name || inv.file_url));
    const skipped = picked.length - todo.length;
    if (!todo.length) { toast({ title: 'אין מה להעלות', description: 'כל המסומנות כבר הועלו ל-Maven או שאין להן קובץ' }); return; }
    const testNote = mavenCfg?.test_mode ? '\n(מצב בדיקה: שום דבר לא יישמר ב-Maven)' : '';
    if (!confirm(`להעלות ${todo.length} חשבוניות ל-Maven כהוצאות?${skipped ? `\n${skipped} ידולגו (כבר הועלו / בלי קובץ)` : ''}${testNote}`)) return;
    setBulkBusy(true);
    let ok = 0, dup = 0, fail = 0, firstErr = '';
    for (const inv of todo) {
      try {
        const data = await uploadInvoiceToMaven(inv);
        if (data.maven_expense?.duplicate) dup++; else ok++;
      } catch (e) {
        fail++; if (!firstErr) firstErr = e.message;
        if (e.code === '109' || e.code === '63' || e.code === 'not_enabled') break; // מכסה יומית / מנוי: אין טעם להמשיך
      }
    }
    setBulkBusy(false);
    toast({
      title: mavenCfg?.test_mode ? `נבדקו ${ok + dup} מול Maven (מצב בדיקה)` : `הועלו ${ok} חשבוניות ל-Maven`,
      description: [dup ? `${dup} כבר היו ב-Maven וקושרו` : '', skipped ? `${skipped} דולגו` : '', fail ? `${fail} נכשלו · ${firstErr}` : ''].filter(Boolean).join(' · ') || undefined,
      variant: fail ? 'destructive' : undefined,
    });
    exitSelect();
    await load();
  };

  const bulkSend = async () => {
    const ids = [...selected];
    if (!ids.length) return;
    if (!confirm(`לשלוח ${ids.length} חשבוניות למנהלת החשבונות?`)) return;
    setBulkBusy(true);
    let ok = 0, fail = 0, firstErr = '';
    for (const id of ids) {
      try {
        const res = await fetch(`${BASE_URL}/invoices/${id}/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` },
          body: JSON.stringify({}),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.success) ok++;
        else { fail++; if (!firstErr) firstErr = data.error || `HTTP ${res.status}`; }
      } catch (e) { fail++; if (!firstErr) firstErr = e.message; }
    }
    setBulkBusy(false);
    toast({
      title: `נשלחו ${ok} חשבוניות`,
      description: fail ? `${fail} נכשלו · ${firstErr}` : undefined,
      variant: fail ? 'destructive' : undefined,
    });
    exitSelect();
    await load();
  };

  if (isLoading) {
    return <div className="flex items-center justify-center h-64"><Loader2 className="w-6 h-6 animate-spin text-indigo-600" /></div>;
  }

  return (
    <div className={embedded ? "" : "p-4 sm:p-6 lg:p-8 bg-gray-50/50 min-h-screen"} dir="rtl">
      <div className={embedded ? "" : "max-w-screen-2xl mx-auto"}>
        {/* Header */}
        {syncStatus?.syncing && (
          <div className="mb-4 p-3 rounded-lg bg-indigo-50 border border-indigo-100 space-y-2">
            <div className="flex items-center gap-2 text-sm text-indigo-800">
              <Loader2 className="w-4 h-4 animate-spin flex-shrink-0" />
              <span className="font-medium">סורק את תיבת הדואר…</span>
            </div>
            <Progress
              value={syncStatus.progress?.total
                ? Math.min(100, Math.round((syncStatus.progress.scanned / syncStatus.progress.total) * 100))
                : 0}
              className="h-2"
            />
            <div className="flex justify-between text-xs text-indigo-700">
              <span>
                נסרקו {syncStatus.progress?.scanned ?? 0}
                {syncStatus.progress?.total ? ` מתוך ~${syncStatus.progress.total}` : ''}
              </span>
              <span>נשמרו {syncStatus.progress?.saved ?? 0} · דולגו {syncStatus.progress?.skipped ?? 0}</span>
            </div>
          </div>
        )}

        <PageHeader
          icon={embedded ? undefined : FileText}
          compact={embedded}
          level={embedded ? 2 : 1}
          title="חשבוניות ספקים"
          subtitle={activeFilters ? `${filtered.length} תואמים לסינון` : `${filtered.length} ${CATEGORIES.find(c => c[0] === shownCategory)[1]}`}
          actions={<>
            {!isSummary && <div className="flex rounded-lg border overflow-hidden">
              <button
                onClick={() => switchView('list')}
                className={`px-2.5 py-2 ${view === 'list' ? 'bg-indigo-600 text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
                title="תצוגת רשימה"
              >
                <List className="w-4 h-4" />
              </button>
              <button
                onClick={() => switchView('gallery')}
                className={`px-2.5 py-2 ${view === 'gallery' ? 'bg-indigo-600 text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
                title="תצוגת גלריה"
              >
                <LayoutGrid className="w-4 h-4" />
              </button>
            </div>}
            {filtered.length > 0 && !isSummary && (
              selectMode ? (
                <Button onClick={exitSelect} variant="outline" className="flex items-center gap-1.5">
                  <X className="w-4 h-4" /> בטל בחירה
                </Button>
              ) : (
                <Button onClick={() => setSelectMode(true)} variant="outline" className="flex items-center gap-1.5" title="או לחיצה ארוכה על מסמך">
                  <CheckSquare className="w-4 h-4" /> בחר
                </Button>
              )
            )}
            <Button onClick={syncGmail} variant="outline" disabled={syncing} className="flex items-center gap-1.5">
              {syncing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Mail className="w-4 h-4" />}
              <span className="hidden sm:inline">סנכרן Gmail</span>
            </Button>
            <Button onClick={() => cameraRef.current?.click()} variant="outline" disabled={scanning} className="flex items-center gap-1.5 sm:hidden">
              <Camera className="w-4 h-4" />
              צלם
            </Button>
            <Button onClick={() => fileRef.current?.click()} disabled={scanning} className="flex items-center gap-1.5">
              {scanning ? <Loader2 className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4" />}
              סרוק חשבונית
            </Button>
          </>}
        />
        <input ref={fileRef} type="file" accept="image/*,application/pdf" multiple className="hidden" onChange={e => handlePicked(e.target.files)} />
        <input ref={cameraRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={e => handlePicked(e.target.files)} />

        {scanning && (
          <Card className="mb-4 border-indigo-200 bg-indigo-50">
            <CardContent className="p-4 flex items-center gap-3">
              <Loader2 className="w-5 h-5 animate-spin text-indigo-600" />
              <div className="text-sm">
                <p className="font-medium text-indigo-900">
                  יוצר PDF{scanning > 1 ? ` (${scanning} עמודים)` : ''} ומחלץ נתונים מהחשבונית...
                </p>
                <p className="text-indigo-700 text-xs">עוצר עד 30 שניות. אל תסגור את החלון.</p>
              </div>
            </CardContent>
          </Card>
        )}

        {/* Mobile filters toggle */}
        <div className="sm:hidden mb-4">
          <button onClick={() => setFiltersOpen(o => !o)} className="w-full flex items-center justify-between px-3 py-2 rounded-xl bg-gray-100 border border-gray-200 text-sm font-medium text-gray-700">
            <div className="flex items-center gap-2">
              <SlidersHorizontal className="w-4 h-4 text-gray-500" />
              סינון וחיפוש{activeFilters > 0 && <Badge className="text-xs">{activeFilters}</Badge>}
            </div>
            {filtersOpen ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </button>
        </div>

        {/* Filters */}
        <Card className={`mb-4 ${filtersOpen ? '' : 'hidden'} sm:block`}>
          <CardContent className="p-3 sm:p-4">
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
              <div className="relative sm:col-span-2">
                <Search className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                <Input value={search} onChange={e => setSearch(e.target.value)} placeholder="חיפוש לפי מספר/ספק/הערה" className="pr-9" />
              </div>
              <Select value={supplierFilter} onValueChange={setSupplierFilter}>
                <SelectTrigger><SelectValue placeholder="ספק" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">כל הספקים</SelectItem>
                  {suppliers.map(s => <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>)}
                </SelectContent>
              </Select>
              <Select value={statusFilter} onValueChange={setStatusFilter}>
                <SelectTrigger><SelectValue placeholder="סטטוס" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">כל הסטטוסים</SelectItem>
                  <SelectItem value="pending">{STATUS_LABEL.pending}</SelectItem>
                  <SelectItem value="reviewed">{STATUS_LABEL.reviewed}</SelectItem>
                  <SelectItem value="approved">{STATUS_LABEL.approved}</SelectItem>
                  <SelectItem value="rejected">{STATUS_LABEL.rejected}</SelectItem>
                  <SelectItem value="sent">{STATUS_LABEL.sent}</SelectItem>
                  <SelectItem value="sent_mail">✉ נשלח לחשבונות</SelectItem>
                  <SelectItem value="unsent_mail">✉ טרם נשלח לחשבונות</SelectItem>
                  <SelectItem value="missing_data">⚠ חסרים פרטים (ספק / סכום)</SelectItem>
                  {mavenCfg?.enabled && <SelectItem value="in_maven">הועלה ל-Maven</SelectItem>}
                  {mavenCfg?.enabled && <SelectItem value="not_in_maven">טרם הועלה ל-Maven</SelectItem>}
                </SelectContent>
              </Select>
              <Select value={sourceFilter} onValueChange={setSourceFilter}>
                <SelectTrigger><SelectValue placeholder="מקור" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">כל המקורות</SelectItem>
                  <SelectItem value="upload">העלאה</SelectItem>
                  <SelectItem value="gmail">Gmail</SelectItem>
                  <SelectItem value="manual">ידני</SelectItem>
                </SelectContent>
              </Select>
              <Select value={payFilter} onValueChange={setPayFilter}>
                <SelectTrigger aria-label="מצב תשלום"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">כל מצבי התשלום</SelectItem>
                  <SelectItem value="open">פתוח (לא שולם / חלקי)</SelectItem>
                  <SelectItem value="overdue">באיחור</SelectItem>
                  <SelectItem value="unpaid">לא שולם</SelectItem>
                  <SelectItem value="partial">שולם חלקית</SelectItem>
                  <SelectItem value="paid">שולם</SelectItem>
                </SelectContent>
              </Select>
              <Select value={customerFilter} onValueChange={setCustomerFilter}>
                <SelectTrigger aria-label="לקוח"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">כל הלקוחות</SelectItem>
                  <SelectItem value="none">ללא שיוך ללקוח</SelectItem>
                  <SelectItem value="any">משויך ללקוח כלשהו</SelectItem>
                  {customers.map(c => <SelectItem key={c.id} value={c.id}>{customerLabel(c)}</SelectItem>)}
                </SelectContent>
              </Select>
              <Select value={typeFilter} onValueChange={setTypeFilter}>
                <SelectTrigger aria-label="סוג מסמך"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">כל סוגי המסמכים</SelectItem>
                  {INVOICE_TYPES.map(([v, l]) => <SelectItem key={v} value={v}>{l}</SelectItem>)}
                  <SelectItem value="unknown">סוג לא זוהה</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {activeFilters > 0 && (
              <button type="button" onClick={clearFilters} className="mt-2 min-h-[36px] text-sm text-indigo-600 hover:underline inline-flex items-center gap-1"><X className="w-3.5 h-3.5" /> נקה סינון</button>
            )}
          </CardContent>
        </Card>

          <div className="mb-3">
            <div className="flex gap-1 rounded-xl bg-gray-100 p-1 sm:w-fit">
              {CATEGORIES.map(([k, l]) => (
                <button key={k} type="button" aria-pressed={category === k} onClick={() => switchCategory(k)}
                  className={`flex-1 sm:flex-none px-1 sm:px-4 min-h-[44px] sm:min-h-[36px] rounded-lg text-sm whitespace-nowrap ${category === k ? 'bg-white shadow-sm font-semibold text-gray-900' : 'text-gray-600'}`}>
                  {l} <span className="text-xs text-gray-500">{categoryCounts[k] || 0}</span>
                </button>
              ))}
              <button type="button" aria-pressed={isSummary} onClick={() => switchCategory('summary')}
                className={`flex-1 sm:flex-none px-2 sm:px-4 min-h-[44px] sm:min-h-[36px] rounded-lg text-sm whitespace-nowrap inline-flex items-center justify-center gap-1 ${isSummary ? 'bg-white shadow-sm font-semibold text-gray-900' : 'text-gray-600'}`}>
                <BarChart3 className="w-4 h-4 hidden sm:inline" aria-hidden="true" /> סיכום
              </button>
            </div>
            {CATEGORY_HINT[category] && <p className="mt-2 text-xs text-gray-500">{CATEGORY_HINT[category]}</p>}
          </div>

        {/* List */}
        {isSummary ? (
          <Suspense fallback={<div className="flex justify-center py-16"><Loader2 className="w-6 h-6 animate-spin text-indigo-600" /></div>}>
            <InvoiceSummary invoices={filtered} supplierName={summarySupplier} customerName={customerName} />
          </Suspense>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 text-gray-400">
            <FileText className="w-12 h-12 mb-3" />
            <p className="text-sm">{category === 'invoice' ? 'אין חשבוניות תואמות' : 'אין כאן מסמכים'}</p>
          </div>
        ) : view === 'gallery' ? (
          <div className="space-y-2">
            <div className="flex items-center gap-3">
              {selectMode && (
                <button onClick={toggleSelectAll} className="flex items-center gap-2 py-2 text-sm font-medium text-indigo-700">
                  {allFilteredSelected ? <CheckSquare className="w-4 h-4" /> : <Square className="w-4 h-4" />}
                  {allFilteredSelected ? 'בטל בחירת הכל' : `בחר הכל (${filtered.length})`}
                </button>
              )}
              <span className="flex-1" />
              <button onClick={toggleAllMonths} className="py-2 text-sm text-gray-500 hover:text-gray-800">
                {allCollapsed ? 'הרחב הכל' : 'כווץ הכל'}
              </button>
            </div>
            {grouped.map(group => (
              <div key={group.key}>
                {renderMonthHeader(group)}
                {!collapsedMonths.has(group.key) && (
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 pb-2">
              {group.items.map(inv => {
                const isSel = selected.has(inv.id);
                const src = thumbUrl(inv);
                return (
                  <div
                    key={inv.id}
                    {...lpProps(inv.id)}
                    onClick={(e) => { if (lpConsumeClick(e)) return; if (selectMode) toggleSelect(inv.id); else setLightbox(inv); }}
                    className={`group relative rounded-xl border bg-white overflow-hidden cursor-pointer transition-shadow hover:shadow-md select-none [-webkit-touch-callout:none] ${isSel ? 'ring-2 ring-indigo-500' : ''}`}
                  >
                    <div className="aspect-[3/4] bg-gray-100 flex items-center justify-center overflow-hidden">
                      {src && !thumbErr.has(inv.id) ? (
                        <img
                          src={src}
                          alt={inv.supplier_name || 'מסמך'}
                          loading="lazy"
                          className="w-full h-full object-cover object-top"
                          onError={() => markThumbErr(inv.id)}
                        />
                      ) : (
                        <div className="flex flex-col items-center gap-1 text-gray-400 px-2 text-center">
                          <FileText className="w-10 h-10 text-gray-300" />
                          <span className="text-[10px] leading-tight">
                            {!src ? 'אין קובץ מצורף' : isPdfFile(inv) ? 'PDF · ללא תצוגה מקדימה' : 'ללא תצוגה מקדימה'}
                          </span>
                        </div>
                      )}
                    </div>

                    {selectMode && (
                      <div className="absolute top-2 right-2 bg-white/90 rounded-md p-0.5 text-indigo-600 shadow">
                        {isSel ? <CheckSquare className="w-5 h-5" /> : <Square className="w-5 h-5 text-gray-300" />}
                      </div>
                    )}
                    <Badge className={`absolute top-2 left-2 text-xs ${STATUS_COLOR[inv.status || 'pending']}`}>
                      {STATUS_LABEL[inv.status || 'pending']}
                    </Badge>
                    {inMaven(inv) && (
                      <Badge className={`absolute bottom-2 right-2 text-xs shadow ${MAVEN_BADGE_CLASS}`} title={mavenExpenseLabel(inv.maven_expense)}>
                        <Receipt className="w-3 h-3 ml-1" />Maven
                      </Badge>
                    )}
                    {inv.sent_to_bookkeeper_at && (
                      <Badge className={`absolute bottom-2 left-2 text-xs shadow ${SENT_BADGE_CLASS}`} title={`${inv.sent_manually ? 'סומן ידנית · ' : ''}נשלח אל ${inv.sent_to || ''} · ${inv.sent_to_bookkeeper_at.slice(0, 10)}`}>
                        {inv.sent_manually ? <CheckSquare className="w-3 h-3 ml-1" /> : <Mail className="w-3 h-3 ml-1" />}נשלח{inv.sent_via && inv.sent_via !== 'other' ? ` · ${SENT_VIA_SHORT[inv.sent_via] || ''}` : ''}
                      </Badge>
                    )}

                    <div className="p-2">
                      <p className="text-sm font-semibold text-gray-900 truncate">
                        {inv.supplier_name || supplierName(inv.supplier_id)}
                      </p>
                      <div className="flex items-center justify-between gap-1">
                        <span className="text-sm font-bold text-gray-900">{fmtCurrency(signedTotal(inv), inv.currency)}</span>
                        {inv.date && (
                          <span className="text-xs text-gray-400">
                            {(() => { try { return format(parseISO(inv.date), 'dd/MM/yy'); } catch { return inv.date; } })()}
                          </span>
                        )}
                      </div>
                      <PaymentBadge invoice={inv} className="mt-1" />
                      {!selectMode && (
                        <div className="flex items-center justify-between mt-1">
                          <Link
                            to={`${createPageUrl('InvoiceDetail')}?id=${inv.id}`}
                            onClick={(e) => e.stopPropagation()}
                            className="text-xs text-indigo-600 hover:underline"
                          >
                            פרטים
                          </Link>
                          {renderSortOut(inv)}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
                  </div>
                )}
              </div>
            ))}
          </div>
        ) : (
          <div className="space-y-2">
            <div className="flex items-center gap-3">
              {selectMode && (
                <button onClick={toggleSelectAll} className="flex items-center gap-2 py-2 text-sm font-medium text-indigo-700">
                  {allFilteredSelected ? <CheckSquare className="w-4 h-4" /> : <Square className="w-4 h-4" />}
                  {allFilteredSelected ? 'בטל בחירת הכל' : `בחר הכל (${filtered.length})`}
                </button>
              )}
              <span className="flex-1" />
              <button onClick={toggleAllMonths} className="py-2 text-sm text-gray-500 hover:text-gray-800">
                {allCollapsed ? 'הרחב הכל' : 'כווץ הכל'}
              </button>
            </div>
            {grouped.map(group => (
              <div key={group.key} className="space-y-2">
                {renderMonthHeader(group)}
                {!collapsedMonths.has(group.key) && group.items.map(inv => {
              const status = inv.status || 'pending';
              const isSel = selected.has(inv.id);
              const cardInner = (
                <Card className={`transition-shadow ${selectMode ? (isSel ? 'ring-2 ring-indigo-500 bg-indigo-50/40' : 'hover:bg-gray-50') : 'hover:shadow-md active:bg-gray-50'}`}>
                  <CardContent className="p-3 sm:p-4">
                    <div className="flex items-start gap-3">
                      {selectMode && (
                        <div className="pt-0.5 flex-shrink-0 text-indigo-600">
                          {isSel ? <CheckSquare className="w-5 h-5" /> : <Square className="w-5 h-5 text-gray-300" />}
                        </div>
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap mb-1">
                          <h3 className="font-semibold text-gray-900 truncate">{inv.supplier_name || supplierName(inv.supplier_id)}</h3>
                          <Badge className={`text-xs ${STATUS_COLOR[status]}`}>{STATUS_LABEL[status]}</Badge>
                          <PaymentBadge invoice={inv} />
                          {inv.invoice_type && inv.invoice_type !== 'tax_invoice' && TYPE_LABEL[inv.invoice_type] && <Badge variant="outline" className="text-xs">{TYPE_LABEL[inv.invoice_type]}</Badge>}
                          {inv.source === 'gmail' && <Badge variant="outline" className="text-xs"><Mail className="w-3 h-3 ml-1" />{SOURCE_LABEL[inv.source]}</Badge>}
                          {inv.sent_to_bookkeeper_at && (
                            <Badge className={`text-xs ${SENT_BADGE_CLASS}`} title={`${inv.sent_manually ? 'סומן ידנית · ' : ''}נשלח אל ${inv.sent_to || ''}`}>
                              {inv.sent_manually ? <CheckSquare className="w-3 h-3 ml-1" /> : <Mail className="w-3 h-3 ml-1" />}נשלח {inv.sent_to_bookkeeper_at.slice(8, 10)}/{inv.sent_to_bookkeeper_at.slice(5, 7)}{inv.sent_via && inv.sent_via !== 'other' ? ` · ${SENT_VIA_SHORT[inv.sent_via] || ''}` : ''}
                            </Badge>
                          )}
                          {inMaven(inv) && (
                            <Badge className={`text-xs ${MAVEN_BADGE_CLASS}`} title={mavenExpenseLabel(inv.maven_expense)}>
                              <Receipt className="w-3 h-3 ml-1" />Maven
                            </Badge>
                          )}
                        </div>
                        <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-gray-500">
                          {inv.invoice_number && <span>מס׳ {inv.invoice_number}</span>}
                          {inv.customer_id && <span className="inline-flex items-center gap-1 text-violet-700"><UserCheck className="w-3 h-3" aria-hidden="true" />{customerName(inv)}</span>}
                          {inv.date && <span>{(() => { try { return format(parseISO(inv.date), 'dd/MM/yyyy'); } catch { return inv.date; } })()}</span>}
                          {inv.due_date && <span className="text-amber-600">פירעון {(() => { try { return format(parseISO(inv.due_date), 'dd/MM/yyyy'); } catch { return inv.due_date; } })()}</span>}
                        </div>
                      </div>
                      <div className="text-right flex-shrink-0">
                        <p className="text-lg font-bold text-gray-900">{fmtCurrency(signedTotal(inv), inv.currency)}</p>
                        {inv.vat_amount != null && <p className="text-xs text-gray-500">מע"מ {fmtCurrency(inv.vat_amount, inv.currency)}</p>}
                        {!selectMode && renderSortOut(inv)}
                      </div>
                    </div>
                  </CardContent>
                </Card>
              );
              return selectMode ? (
                <div key={inv.id} onClick={() => toggleSelect(inv.id)} className="cursor-pointer select-none">{cardInner}</div>
              ) : (
                <Link key={inv.id} to={`${createPageUrl('InvoiceDetail')}?id=${inv.id}`} {...lpProps(inv.id)} onClick={lpConsumeClick} className="block select-none [-webkit-touch-callout:none]">{cardInner}</Link>
              );
            })}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* כפילות בסריקה — החשבונית כבר קיימת */}
      <Dialog open={!!dupPrompt} onOpenChange={(o) => { if (!o) setDupPrompt(null); }}>
        <DialogContent dir="rtl" className="max-w-sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-amber-700">
              <AlertTriangle className="w-5 h-5" />
              {dupPrompt?.reason === 'delivery_note' ? 'זוהתה תעודת משלוח' : 'חשבונית זו כבר קיימת'}
            </DialogTitle>
            <DialogDescription>
              {dupPrompt?.reason === 'delivery_note'
                ? 'המסמך נראה כתעודת משלוח ולא כחשבונית, ולכן לא נשמר.'
                : dupPrompt?.reason === 'same_file'
                  ? 'קובץ זהה כבר נשמר במערכת.'
                  : 'נמצאה חשבונית עם אותו מספר ואותו סכום.'}
            </DialogDescription>
          </DialogHeader>
          {dupPrompt?.reason === 'delivery_note' && dupPrompt?.extracted && (
            <div className="rounded-lg border bg-gray-50 p-3 text-sm space-y-1">
              <p className="font-semibold text-gray-900">{dupPrompt.extracted.supplier_name || '—'}</p>
              <p className="text-gray-600">
                {dupPrompt.extracted.invoice_number ? `מס׳ ${dupPrompt.extracted.invoice_number}` : ''}
                {dupPrompt.extracted.date ? ` · ${dupPrompt.extracted.date}` : ''}
                {dupPrompt.extracted.total != null ? ` · ${fmtCurrency(dupPrompt.extracted.total, dupPrompt.extracted.currency)}` : ''}
              </p>
            </div>
          )}
          {dupPrompt?.existing && (
            <div className="rounded-lg border bg-gray-50 p-3 text-sm space-y-1">
              <p className="font-semibold text-gray-900">{dupPrompt.existing.supplier_name || '—'}</p>
              <p className="text-gray-600">
                {fmtCurrency(dupPrompt.existing.total, dupPrompt.existing.currency)}
                {dupPrompt.existing.invoice_number ? ` · מס׳ ${dupPrompt.existing.invoice_number}` : ''}
                {dupPrompt.existing.date ? ` · ${dupPrompt.existing.date}` : ''}
              </p>
              <div className="flex flex-wrap gap-1 pt-1">
                <Badge className={`text-xs ${STATUS_COLOR[dupPrompt.existing.status || 'pending']}`}>{STATUS_LABEL[dupPrompt.existing.status || 'pending']}</Badge>
                {dupPrompt.existing.source && <Badge variant="outline" className="text-xs">{SOURCE_LABEL[dupPrompt.existing.source] || dupPrompt.existing.source}</Badge>}
                {dupPrompt.existing.sent_to_bookkeeper_at && (
                  <Badge className={`text-xs ${SENT_BADGE_CLASS}`}><Mail className="w-3 h-3 ml-1" />נשלח {dupPrompt.existing.sent_to_bookkeeper_at.slice(0, 10)}</Badge>
                )}
              </div>
            </div>
          )}
          <DialogFooter className="flex-col sm:flex-row gap-2">
            {dupPrompt?.reason === 'delivery_note' ? (
              <Button className="w-full sm:w-auto" onClick={() => setDupPrompt(null)}>
                אישור
              </Button>
            ) : (
              <Button
                className="w-full sm:w-auto"
                onClick={() => { const id = dupPrompt?.existing?.id; setDupPrompt(null); if (id) navigate(`${createPageUrl('InvoiceDetail')}?id=${id}`); }}
              >
                פתח את החשבונית הקיימת
              </Button>
            )}
            <Button
              variant="outline"
              className="w-full sm:w-auto"
              onClick={() => { const f = dupPrompt?.files; setDupPrompt(null); if (f) uploadAndScan(f, { force: true }); }}
            >
              שמור בכל זאת
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* מסך הסורק */}
      {scanFiles && (
        <Suspense fallback={null}>
          <ScanDialog
            files={scanFiles}
            onCancel={() => setScanFiles(null)}
            onConfirm={(pages) => { setScanFiles(null); uploadAndScan(pages); }}
          />
        </Suspense>
      )}

      {/* סרגל פעולות מרוכזות */}
      {selectMode && selected.size > 0 && (
        <div className="fixed bottom-16 sm:bottom-4 inset-x-0 z-40 px-4">
          <div className="max-w-xl mx-auto bg-white rounded-xl shadow-2xl border p-3 flex flex-wrap items-center gap-2 [&>button]:flex-auto sm:[&>button]:flex-none">
            <span className="w-full sm:w-auto sm:flex-1 text-sm font-semibold text-gray-700 px-1">{reextractProgress ? `מזהה ${reextractProgress.done + 1}/${reextractProgress.total}…` : `נבחרו ${selected.size}`}</span>
            {category === 'excluded' ? (
              <Button onClick={bulkRestore} disabled={bulkBusy} size="sm" className="h-10 sm:h-8 gap-1.5">
                {bulkBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <RotateCcw className="w-4 h-4" />} שחזר
              </Button>
            ) : (<>
              <Button onClick={() => setPayOpen(true)} disabled={bulkBusy} size="sm" className="h-10 sm:h-8 gap-1.5">
                {bulkBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Wallet className="w-4 h-4" />} שולם
              </Button>
              <Button onClick={() => setAssignOpen(true)} disabled={bulkBusy} size="sm" variant="outline" className="h-10 sm:h-8 gap-1.5">
                <UserCheck className="w-4 h-4" /> לקוח
              </Button>
              <Button onClick={bulkNotInvoice} disabled={bulkBusy} size="sm" variant="outline" className="h-10 sm:h-8 gap-1.5">
                <Ban className="w-4 h-4" /> נפה
              </Button>
            </>)}
            <DropdownMenu dir="rtl">
              <DropdownMenuTrigger asChild>
                <Button disabled={bulkBusy} size="sm" variant="outline" className="h-10 sm:h-8 px-2.5" aria-label="פעולות נוספות"><MoreHorizontal className="w-4 h-4" /></Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" side="top" className="[&>*]:min-h-[44px] sm:[&>*]:min-h-0">
                {category !== 'excluded' && (<>
                  <DropdownMenuItem onSelect={bulkSend}><Send className="w-4 h-4" /> שלח לחשבונות</DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => setTimeout(() => setMarkSentOpen(true))}><CheckSquare className="w-4 h-4" /> סמן כנשלח</DropdownMenuItem>
                  <DropdownMenuItem onSelect={bulkReextract}><Sparkles className="w-4 h-4" /> זהה פרטים מחדש</DropdownMenuItem>
                  {mavenCfg?.enabled && <DropdownMenuItem onSelect={bulkMaven}><Receipt className="w-4 h-4" /> העלה ל-Maven{mavenCfg.test_mode ? ' (בדיקה)' : ''}</DropdownMenuItem>}
                </>)}
                <DropdownMenuItem onSelect={bulkDelete} className="text-red-600"><Trash2 className="w-4 h-4" /> מחק לצמיתות</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      )}

      <InvoicePaymentDialog invoices={selectedInvoices} open={payOpen} onOpenChange={setPayOpen} onSaved={() => { exitSelect(); load(); }} />
      <AssignCustomerDialog invoices={selectedInvoices} customers={customers} suppliers={suppliers} open={assignOpen} onOpenChange={setAssignOpen} onSaved={() => { exitSelect(); load(); }} />

      {/* סימון ידני כנשלח — המסמך הועבר לחשבונות ממקור אחר */}
      <Dialog open={markSentOpen} onOpenChange={setMarkSentOpen}>
        <DialogContent dir="rtl" className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>סימון כנשלח לחשבונות</DialogTitle>
            <DialogDescription>{selected.size} מסמכים יסומנו כנשלחו. לא נשלח שום דבר — רק תיעוד שהמסמך כבר אצל מנהלת החשבונות.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="ms-via">איך הועבר</Label>
              <Select value={markSentForm.via} onValueChange={(v) => setMarkSentForm(f => ({ ...f, via: v }))}>
                <SelectTrigger id="ms-via"><SelectValue /></SelectTrigger>
                <SelectContent>{Object.entries(SENT_VIA_LABEL).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="ms-date">תאריך העברה</Label>
              <DateInput id="ms-date" value={markSentForm.sent_at} onChange={(v) => setMarkSentForm(f => ({ ...f, sent_at: v }))} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="ms-note">הערה (לא חובה)</Label>
              <Input id="ms-note" value={markSentForm.note} onChange={(e) => setMarkSentForm(f => ({ ...f, note: e.target.value }))} placeholder="למשל: נשלח לרו״ח בוואטסאפ עם כל חשבוניות אוקטובר" maxLength={300} />
            </div>
          </div>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setMarkSentOpen(false)}>ביטול</Button>
            <Button onClick={bulkMarkSent} disabled={bulkBusy}>{bulkBusy ? <Loader2 className="w-4 h-4 animate-spin ml-1" /> : <CheckSquare className="w-4 h-4 ml-1" />} סמן {selected.size} כנשלחו</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* תצוגה מוגדלת — JPEG של עמוד 1 (גם ל-PDF), כדי שגם בנייד לא צריך להוריד את הקובץ המלא */}
      {lightbox && (
        <div
          className="fixed inset-0 z-50 bg-black/80 flex flex-col"
          onClick={() => setLightbox(null)}
        >
          <div className="flex items-center gap-2 p-3 text-white" onClick={e => e.stopPropagation()}>
            <div className="min-w-0 flex-1">
              <p className="font-semibold truncate">{lightbox.supplier_name || supplierName(lightbox.supplier_id)}</p>
              <p className="text-xs text-white/70 truncate">
                {fmtCurrency(lightbox.total, lightbox.currency)}
                {lightbox.invoice_number ? ` · מס׳ ${lightbox.invoice_number}` : ''}
                {lightbox.sent_to_bookkeeper_at ? ` · ✉ נשלח ${lightbox.sent_to_bookkeeper_at.slice(0, 10)}` : ''}
              </p>
            </div>
            <a
              href={fileUrl(lightbox)}
              target="_blank"
              rel="noreferrer"
              className="text-xs bg-white/15 hover:bg-white/25 rounded-lg px-3 py-2"
            >
              פתח מקור
            </a>
            <Link
              to={`${createPageUrl('InvoiceDetail')}?id=${lightbox.id}`}
              className="text-xs bg-white/15 hover:bg-white/25 rounded-lg px-3 py-2"
            >
              פרטים
            </Link>
            <button onClick={() => setLightbox(null)} className="p-2 hover:bg-white/15 rounded-lg">
              <X className="w-5 h-5" />
            </button>
          </div>
          <div className="flex-1 overflow-auto p-3 flex items-start justify-center">
            {thumbUrl(lightbox, 1200) && !thumbErr.has(lightbox.id) ? (
              <img
                src={thumbUrl(lightbox, 1200)}
                alt={lightbox.supplier_name || 'מסמך'}
                className="max-w-full rounded-lg bg-white"
                onClick={e => e.stopPropagation()}
                onError={() => markThumbErr(lightbox.id)}
              />
            ) : fileUrl(lightbox) ? (
              // הממוזערת לא זמינה — מציגים את הקובץ המקורי עצמו (PDF במסגרת, תמונה ישירות)
              isPdfFile(lightbox) ? (
                <iframe
                  src={fileUrl(lightbox)}
                  title={lightbox.supplier_name || 'מסמך'}
                  className="w-full h-[78vh] rounded-lg bg-white"
                  onClick={e => e.stopPropagation()}
                />
              ) : (
                <img
                  src={fileUrl(lightbox)}
                  alt={lightbox.supplier_name || 'מסמך'}
                  className="max-w-full rounded-lg bg-white"
                  onClick={e => e.stopPropagation()}
                />
              )
            ) : (
              <p className="text-white/70 text-sm mt-8">אין קובץ מצורף לחשבונית זו</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
