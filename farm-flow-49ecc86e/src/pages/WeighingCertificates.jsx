
import React, { useState, useEffect, useMemo, useRef } from "react";
import { WeighingCertificate, Customer, User, Farm, WeighingItem, EntryCertificate, EntryItem, Supplier } from "@/entities/all";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import EntitySelect from "@/components/common/EntitySelect";
import InlineEntityPicker from "@/components/common/InlineEntityPicker";
import { sortByUsage } from "@/lib/sortByUsage";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { format, parseISO, isToday, isYesterday } from "date-fns";
import { he } from 'date-fns/locale'; // Import Hebrew locale
import { Plus, Edit, Eye, Printer, Truck, Trash2, Clock, User as UserIcon, Scale, X, Archive, Filter, Copy, CheckSquare, PieChart, Loader2, FileText, CheckCircle2, SlidersHorizontal, ChevronDown, ChevronUp, Share2, Check, MoreVertical, BarChart3, Tag, Wallet } from "lucide-react";
import BulkPriceDialog from "../components/weighing/BulkPriceDialog";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { createPageUrl } from "@/utils";
import { useToast } from "@/components/ui/use-toast";
import {
  Collapsible,
  CollapsibleContent,
} from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TableFooter } from "@/components/ui/table";
import useCertificateShare from "../components/weighing/useCertificateShare";
import { getMeCached, getFarmCached, getListCached, invalidateList } from "@/api/cachedReads";
import CustomerOpenReportLayout, { groupEntriesByProduct } from "../components/weighing/CustomerOpenReport";
import { printA4, elementToA4Pdf, escapeHtml } from "@/components/print/a4";


import { DateInput } from "@/components/ui/date-input";
import { PaymentStatusBadge, paymentSummary } from "../components/weighing/CertificatePaymentsCard";
import CustomerPaymentDialog from "../components/weighing/CustomerPaymentDialog";
import CustomerPaymentsHistory from "../components/weighing/CustomerPaymentsHistory";
import CustomerLedgerReport from "../components/weighing/CustomerLedgerReport";
// mode="purchase" — רשימת תעודות כניסה (קליטת תוצרת מחקלאי/ספק) באותו פורמט: entry_certificates /
// entry_items, ספק במקום לקוח (בתוך המסך בשדות customer_*, מתורגם בטעינה וביצירה), בלי תעודות משלוח.
const LIST_MODES = {
  sale: {
    cert: WeighingCertificate, item: WeighingItem, detail: 'WeighingDetail', title: 'תעודות שקילה', one: 'תעודת שקילה',
    party: 'לקוח', parties: 'לקוחות', pickParty: 'בחר לקוח...', searchParty: 'חיפוש לקוח...', mustParty: 'יש לבחור לקוח.',
    partyName: 'שם הלקוח', quickAdd: 'customer', summary: 'סיכום מכירות', report: 'דוח לקוח', reportLong: 'דוח תעודות פתוחות ללקוח',
    reportTitle: 'דוח תעודות ללקוח', noParties: 'אין לקוחות מוגדרים', notesHint: 'מופיע בתעודה המודפסת ובהערות המסמך ב-Maven.',
  },
  purchase: {
    cert: EntryCertificate, item: EntryItem, detail: 'EntryCertificateDetail', title: 'תעודות כניסה', one: 'תעודת כניסה',
    party: 'ספק', parties: 'ספקים', pickParty: 'בחר ספק / חקלאי...', searchParty: 'חיפוש ספק...', mustParty: 'יש לבחור ספק.',
    partyName: 'שם הספק / החקלאי', quickAdd: 'supplier', summary: 'סיכום קניות', report: 'דוח ספק', reportLong: 'דוח תעודות פתוחות לספק',
    reportTitle: 'דוח תעודות לספק', noParties: 'אין ספקים מוגדרים', notesHint: 'מופיע בתעודה המודפסת.',
  },
};

const hasCustomerPayment = (cert) => !!cert?.payments?.some(p => p?.customer_payment_id);
// תשלומים שנרשמו ישירות על התעודה (לא דרך "תשלום לקוח") — נמחקים יחד איתה
const directPaid = (cert) => Math.round((cert?.payments || []).reduce((s, p) => s + (p && !p.customer_payment_id ? Number(p.amount) || 0 : 0), 0) * 100) / 100;

export default function WeighingCertificates({ mode = 'sale' }) {
  const M = LIST_MODES[mode] || LIST_MODES.sale;
  const isPurchase = mode === 'purchase';
  const WeighingCertificate = M.cert;
  const WeighingItem = M.item;
  const fromStored = (c) => (isPurchase && c ? { ...c, customer_id: c.supplier_id || '', customer_name: c.supplier_name || '', _doc_kind: 'entry' } : c);
  const location = useLocation();
  const navigate = useNavigate();
  const [certificates, setCertificates] = useState([]);
  const [customers, setCustomers] = useState([]);
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [editingCertificate, setEditingCertificate] = useState(null);
  const archivedKey = `weighing_show_archived_${isPurchase ? 'purchase' : 'sale'}`;
  const [showArchived, setShowArchived] = useState(() => { try { return localStorage.getItem(archivedKey) === "1"; } catch { return false; } });
  useEffect(() => { try { localStorage.setItem(archivedKey, showArchived ? "1" : "0"); } catch { /* ignore */ } }, [showArchived, archivedKey]);
  // const [showFilters, setShowFilters] = useState(false); // Filters are now always visible, no need for state
  const [currentFarm, setCurrentFarm] = useState(null);
  const [selectedCertificates, setSelectedCertificates] = useState(new Set());
  const [isBulkActionsOpen, setIsBulkActionsOpen] = useState(false);
  const [bulkProgress, setBulkProgress] = useState(null); // { done, total } בזמן פעולה מרוכזת
  const [selectMode, setSelectMode] = useState(false); // מצב בחירה מרובה בנייד
  const [bulkPriceOpen, setBulkPriceOpen] = useState(false); // עדכון מחירים לתעודות שסומנו
  // דוח תעודות פתוחות ללקוח
  const [reportOpen, setReportOpen] = useState(false);
  const [reportData, setReportData] = useState(null);
  const [reportBusy, setReportBusy] = useState(false);
  const [reportSharing, setReportSharing] = useState(false);
  const [reportMode, setReportMode] = useState('product'); // 'product' = לפי פריט (ברירת מחדל), 'day' = לפי יום
  // סטטוסי תעודות בדוח הלקוח: 'open' = כל מה שלא הושלם/נשלח (ברירת מחדל), 'completed', 'shipped'
  const [reportStatuses, setReportStatuses] = useState(['open']);
  const [reportRange, setReportRange] = useState({ from: '', to: '' }); // טווח תאריכים לדוח (ISO), ריק = ללא הגבלה
  const [reportCustomerId, setReportCustomerId] = useState(''); // נשמר גם כשאין תוצאות, כדי ששינוי סינון יפיק את הדוח מחדש
  const reportRequest = useRef(0); // רק הבקשה האחרונה מעדכנת את הדוח
  const [reportSearch, setReportSearch] = useState('');
  const reportRef = useRef(null);
  const [salesSummary, setSalesSummary] = useState(null);
  const [isSummaryLoading, setIsSummaryLoading] = useState(false);
  const [showSalesSummary, setShowSalesSummary] = useState(false);
  const { toast } = useToast();

  // שיתוף תעודה כ-PDF ישירות מהרשימה (וואטסאפ/מייל בנייד, הורדה במחשב)
  const { share: shareCertificatePdf, shareMany: shareManyCertificates, isSharing, shareLayoutElement } = useCertificateShare(toast);

  const handleBulkShare = () => {
    const selected = (Array.isArray(certificates) ? certificates : []).filter(c => selectedCertificates.has(c.id));
    if (selected.length === 0) {
      toast({ title: "שגיאה", description: "לא נבחרו תעודות לשיתוף.", variant: "destructive" });
      return;
    }
    setIsBulkActionsOpen(false);
    shareManyCertificates(selected);
  };

  // Auto-open create dialog when navigated with ?create=true (e.g. from FAB)
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get('create') === 'true') {
      setIsDialogOpen(true);
      navigate(location.pathname, { replace: true });
    }
  }, [location.search]);

  const [isMobile, setIsMobile] = useState(false);

  // הסינון נשמר (לכל מסך בנפרד) ונשאר עד שמנקים אותו — גם במעבר לתעודה וחזרה ובריענון
  const filtersKey = `weighing_filters_${isPurchase ? 'purchase' : 'sale'}`;
  const [filters, setFilters] = useState(() => {
    const base = {
      status: "all",
      customer: "",
      date_from: "",
      date_to: "",
      delivery_note: "all",
      payment: "all", // all | open (יתרה לתשלום) | unpaid | partial | paid
    };
    try {
      const saved = JSON.parse(localStorage.getItem(filtersKey) || "null");
      if (saved && typeof saved === "object") {
        for (const k of Object.keys(base)) if (typeof saved[k] === "string") base[k] = saved[k];
      }
    } catch { /* ignore */ }
    return base;
  });
  useEffect(() => {
    try { localStorage.setItem(filtersKey, JSON.stringify(filters)); } catch { /* ignore */ }
  }, [filters, filtersKey]);
  const [filtersOpen, setFiltersOpen] = useState(false);
  // תשלום לקוח: { customerId, certIds } כשהדיאלוג פתוח
  const [customerPayment, setCustomerPayment] = useState(null);
  const [paymentsHistoryOpen, setPaymentsHistoryOpen] = useState(false);
  const [ledgerOpen, setLedgerOpen] = useState(false);
  const openCustomerPayment = (certs = []) => {
    const list = (Array.isArray(certs) ? certs : []).filter(Boolean);
    const customerIds = [...new Set(list.map(c => c.customer_id).filter(Boolean))];
    if (customerIds.length > 1) {
      toast({ title: "התעודות שנבחרו שייכות לכמה לקוחות", description: "תשלום לקוח נרשם ללקוח אחד בכל פעם", variant: "destructive" });
      return;
    }
    setCustomerPayment({ customerId: customerIds[0] || "", certIds: list.map(c => c.id) });
  };

  const [formData, setFormData] = useState({
    date: format(new Date(), "yyyy-MM-dd"), // Keep ISO format for input type="date"
    time: format(new Date(), "HH:mm"),
    customer_id: "",
    customer_name: "",
    vehicle_type: "truck",
    vehicle_number: "",
    driver_name: "",
    notes: ""
  });


  useEffect(() => {
    loadData();
  }, []);

  // הבר התחתון (BottomNav) מוחלף בעמוד זה בפעולות תעודות ומשדר אירוע window
  useEffect(() => {
    const handler = (e) => {
      switch (e.detail) {
        case 'select':
          setSelectMode(prev => {
            if (prev) setSelectedCertificates(new Set());
            return !prev;
          });
          break;
        case 'create':
          resetForm();
          setIsDialogOpen(true);
          break;
        case 'archive':
          setShowArchived(p => !p);
          window.scrollTo({ top: 0, behavior: 'smooth' });
          break;
        case 'summary':
          setShowSalesSummary(p => !p);
          window.scrollTo({ top: 0, behavior: 'smooth' });
          break;
        default: break;
      }
    };
    window.addEventListener('weighing-list-action', handler);
    return () => window.removeEventListener('weighing-list-action', handler);
  }, []);

  // Detect mobile
  useEffect(() => {
    const checkMobile = () => setIsMobile(window.innerWidth < 768);
    checkMobile();
    window.addEventListener('resize', checkMobile);
    return () => window.removeEventListener('resize', checkMobile);
  }, []);

  const loadData = async () => {
    try {
        const user = await getMeCached();

        if (!user?.current_farm_id) {
          setCertificates([]);
          setCustomers([]);
          setCurrentFarm(null);
          return;
        }

        const farm = await getFarmCached(user.current_farm_id);
        setCurrentFarm(farm);

        const farmFilter = { farm_id: user.current_farm_id };

        const [certsResult, custsResult] = await Promise.all([
            WeighingCertificate.filter(farmFilter, "-date").catch(() => []),
            isPurchase
              ? Supplier.filter(farmFilter, "name").catch(() => [])
              : getListCached(`customers_${user.current_farm_id}`, () => Customer.filter(farmFilter, "name")).catch(() => [])
        ]);
        
        setCertificates(Array.isArray(certsResult) ? certsResult.map(fromStored) : []);
        const parties = Array.isArray(custsResult) ? custsResult : [];
        // ברכש: רק ספקים שמסומנים כחקלאים
        const farmers = isPurchase ? parties.filter(s => s.is_farmer) : [];
        setCustomers(isPurchase ? farmers : parties);
    } catch(e) {
        console.error("Failed to load weighing data:", e);
        setCertificates([]);
        setCustomers([]);
        setCurrentFarm(null);
    }
  };
  
  const handleDelete = async (certId) => {
      const cert = (certificates || []).find(c => c.id === certId);
      if (hasCustomerPayment(cert)) {
          toast({ title: "לא ניתן למחוק", description: "לתעודה משויך תשלום לקוח. פתח את התעודה ולחץ \"הסר שיוך\" ליד התשלום. התשלום עצמו יישמר", variant: "destructive" });
          return;
      }
      const paid = directPaid(cert);
      const paidNote = paid ? `\n\nשים לב: רשום על התעודה תשלום של ₪${paid.toLocaleString()}. הוא יימחק איתה ולא יהיה אפשר לשחזר אותו.` : "";
      if (window.confirm(`פעולה זו תמחק את התעודה וכל הנתונים המשוייכים אליה. האם אתה בטוח?${paidNote}`)) {
          try {
              await WeighingCertificate.delete(certId);
              toast({ title: "הצלחה", description: "התעודה נמחקה" });
              loadData();
          } catch(e) {
              toast({ title: "מחיקת התעודה נכשלה", description: e.message, variant: "destructive" });
          }
      }
  };
  
  const handleBulkPrint = (certificateIdsToPrint = Array.from(selectedCertificates)) => {
    if (certificateIdsToPrint.length === 0) {
      toast({ title: "שגיאה", description: "לא נבחרו תעודות להדפסה.", variant: "destructive" });
      return;
    }

    const selected = certificates
      .filter(cert => certificateIdsToPrint.includes(cert.id))
      .sort((a, b) => `${a.date || ''} ${a.time || ''}`.localeCompare(`${b.date || ''} ${b.time || ''}`));

    const n = (v, d = 1) => (parseFloat(v) || 0).toLocaleString('he-IL', { maximumFractionDigits: d });
    const m = (v) => `₪${(parseFloat(v) || 0).toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const totalWeight = selected.reduce((sum, cert) => sum + (parseFloat(cert.total_weight) || 0), 0);
    const totalPackages = selected.reduce((sum, cert) => sum + (parseInt(cert.total_packages) || 0), 0);
    const totalAmount = selected.reduce((sum, cert) => sum + (parseFloat(cert.total_amount) || 0), 0);
    const dates = selected.map(c => c.date).filter(Boolean).sort();
    const fd = (d) => { const p = new Date(d); return Number.isNaN(p.getTime()) ? String(d) : format(p, 'dd/MM/yyyy'); };
    const range = dates.length ? (fd(dates[0]) === fd(dates[dates.length - 1]) ? fd(dates[0]) : `${fd(dates[0])} – ${fd(dates[dates.length - 1])}`) : '';
    const customersCount = new Set(selected.map(c => c.customer_id || c.customer_name)).size;

    // רוחבי עמודות במ"מ (סה"כ 186)
    const cols = [['אסמכתא', 18], ['תאריך', 22], [M.party, 40, 'r'], ['מס\' רכב', 24], ['נטו ק"ג', 24], ['אריזות', 18], ['סה"כ', 24], ['סטטוס', 16]];
    const rows = selected.map(cert => `
      <tr>
        <td>${escapeHtml(cert.reference_number || String(cert.id).slice(-5))}</td>
        <td>${cert.date ? escapeHtml(fd(cert.date)) : ''}</td>
        <td class="r">${escapeHtml(cert.customer_name || '')}</td>
        <td>${escapeHtml(cert.vehicle_number || '')}</td>
        <td class="b">${n(cert.total_weight)}</td>
        <td>${parseInt(cert.total_packages) || 0}</td>
        <td class="b">${m(cert.total_amount)}</td>
        <td>${escapeHtml(translateStatus(cert.status))}</td>
      </tr>`).join('');

    const html = `
      <div class="ff-doc" dir="rtl">
        <header class="ff-head">
          <div class="ff-brand">
            <h1>${escapeHtml(currentFarm?.name || 'FarmFlow')}</h1>
            <div class="ff-sub">הופק: ${format(new Date(), 'dd/MM/yyyy HH:mm')}</div>
          </div>
          <div class="ff-title"><div class="ff-title-text">
            <h2>סיכום ${M.title}</h2>
            ${range ? `<div class="ff-sub">${escapeHtml(range)}</div>` : ''}
          </div></div>
        </header>
        <div class="ff-kpis">
          <div class="ff-kpi"><div class="v">${selected.length}</div><div class="l">תעודות</div></div>
          <div class="ff-kpi"><div class="v">${n(totalWeight)} ק"ג</div><div class="l">משקל נטו</div></div>
          <div class="ff-kpi"><div class="v">${totalPackages.toLocaleString('he-IL')}</div><div class="l">אריזות</div></div>
          <div class="ff-kpi"><div class="v">${m(totalAmount)}</div><div class="l">סה"כ</div></div>
        </div>
        <table class="ff-table">
          <colgroup>${cols.map(([, w]) => `<col style="width:${w}mm">`).join('')}</colgroup>
          <thead><tr>${cols.map(([l, , a]) => `<th${a ? ` class="${a}"` : ''}>${escapeHtml(l)}</th>`).join('')}</tr></thead>
          <tbody>
            ${rows}
            <tr class="ff-total">
              <td class="r" colspan="4">סה"כ ${selected.length} תעודות · ${customersCount} ${M.parties}</td>
              <td>${n(totalWeight)}</td>
              <td>${totalPackages.toLocaleString('he-IL')}</td>
              <td>${m(totalAmount)}</td>
              <td></td>
            </tr>
          </tbody>
        </table>
        <footer class="ff-foot"><span>סיכום ${M.title}</span><span>הופק באמצעות FarmFlow</span></footer>
      </div>`;

    printA4({ title: `סיכום ${M.title}${range ? ` ${range}` : ''}`, bodyHtml: html }).catch((error) => {
      console.error("Error in bulk print:", error);
      toast({ title: "שגיאה בהדפסה", description: "אירעה שגיאה במהלך הכנת הדוח להדפסה. נסה שוב מאוחר יותר.", variant: "destructive" });
    });
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    
    if (!formData.customer_id) {
        toast({ title: "שגיאה", description: M.mustParty, variant: "destructive" });
        return;
    }
    if (!currentFarm) {
        toast({ title: "שגיאה", description: "לא נבחר משק פעיל. לא ניתן ליצור תעודה.", variant: "destructive" });
        return;
    }
    
    const selectedCustomer = (customers || []).find(c => c.id === formData.customer_id);

    try {
        const { customer_id: partyId, customer_name: _cn, ...restForm } = formData;
        const newCertificate = await WeighingCertificate.create(isPurchase ? {
            ...restForm,
            farm_id: currentFarm.id,
            supplier_id: partyId,
            supplier_name: selectedCustomer?.name || '',
            // מספור רץ לתעודות הכניסה של המשק
            reference_number: String((certificates || []).reduce((m, c) => Math.max(m, parseInt(c.reference_number, 10) || 0), 0) + 1).padStart(4, '0'),
            barcode: `ENTRY-${Date.now()}`,
            status: "draft",
            total_weight: 0,
            total_packages: 0,
            total_amount: 0,
        } : {
            ...formData,
            farm_id: currentFarm.id,
            customer_name: selectedCustomer?.name || '', // Ensure customer_name is set
            status: "draft",
            total_weight: 0,
            total_packages: 0,
            total_amount: 0,
            // New fields for delivery note tracking
            delivery_note_issued: false,
            delivery_note_date: null,
        });
        
        toast({ title: "הצלחה!", description: "התעודה נוצרה. כעת תועבר להוספת משטחים." });

        setIsDialogOpen(false);
        resetForm();

        window.location.href = createPageUrl(`${M.detail}?id=${newCertificate.id}`);
    } catch(error) {
        console.error("Failed to save certificate:", error);
        toast({ title: "שגיאה", description: "שמירת התעודה נכשלה", variant: "destructive" });
    }
  };

  // לקוח שנוצר ב"הוספה מהירה" מתוך הטופס — נכנס לרשימה ונבחר (EntitySelect מטפל בבחירה)
  const addCustomerToList = (newCustomer) => {
    setCustomers(prev => [...(Array.isArray(prev) ? prev : []), newCustomer].sort((a, b) => (a.name || '').localeCompare(b.name || '')));
  };

  const resetForm = () => {
    setEditingCertificate(null);
    setFormData({
      date: format(new Date(), "yyyy-MM-dd"), // Keep ISO format for input type="date"
      time: format(new Date(), "HH:mm"),
      customer_id: "",
      customer_name: "",
      vehicle_type: "truck",
      vehicle_number: "",
      driver_name: "",
      notes: ""
    });
  };

  const handleCreateNewCertificate = () => {
    resetForm();
    setIsDialogOpen(true);
  };

  const handleEdit = (certificate) => {
    window.location.href = createPageUrl(`${M.detail}?id=${certificate.id}`);
  };

  const handleDuplicate = (certificate) => {
    setEditingCertificate(null); // Make sure we are in 'create' mode
    setFormData({
      date: format(new Date(), "yyyy-MM-dd"),
      time: format(new Date(), "HH:mm"),
      customer_id: certificate.customer_id,
      vehicle_type: certificate.vehicle_type || "truck",
      vehicle_number: certificate.vehicle_number || "",
      driver_name: certificate.driver_name || "",
      notes: "" // הערות הן לתעודה ספציפית ולא משוכפלות
    });
    setIsDialogOpen(true);
  };
  
  const handleToggleDeliveryNote = async (certificateId, currentValue) => {
    try {
      await WeighingCertificate.update(certificateId, { 
        delivery_note_issued: !currentValue,
        delivery_note_date: !currentValue ? new Date().toISOString() : null
      });
      toast({ 
        title: "הצלחה", 
        description: !currentValue ? "תעודת משלוח סומנה כהונפקה" : "הסימון בוטל"
      });
      loadData();
    } catch (error) {
      console.error("Error toggling delivery note status:", error);
      toast({ title: "שגיאה", description: "עדכון הסטטוס נכשל", variant: "destructive" });
    }
  };

  const REPORT_STATUS_OPTIONS = [['open', 'פתוחות'], ['completed', 'הושלמו'], ['shipped', 'נשלחו']];
  const reportStatusText = (statuses) => {
    const labels = REPORT_STATUS_OPTIONS.filter(([v]) => statuses.includes(v)).map(([, l]) => l);
    if (labels.length === REPORT_STATUS_OPTIONS.length) return { title: 'דוח תעודות', noun: 'תעודות' };
    return { title: `דוח תעודות ${labels.join(' + ')}`, noun: `תעודות ${labels.join(' / ')}` };
  };
  const toggleReportStatus = (value) => {
    const next = reportStatuses.includes(value) ? reportStatuses.filter(v => v !== value) : [...reportStatuses, value];
    if (next.length === 0) return; // חייב להישאר לפחות סטטוס אחד
    setReportStatuses(next);
    if (reportCustomerId) buildCustomerReport(reportCustomerId, next, reportRange);
  };
  const changeReportRange = (patch) => {
    const next = { ...reportRange, ...patch };
    if (next.from === reportRange.from && next.to === reportRange.to) return;
    setReportRange(next);
    if (reportCustomerId) buildCustomerReport(reportCustomerId, reportStatuses, next);
  };
  const openReport = () => { resetReport(); setReportSearch(''); setReportOpen(true); };
  const resetReport = () => {
    reportRequest.current++; // מבטל הפקה שעדיין רצה
    setReportBusy(false);
    setReportData(null);
    setReportCustomerId('');
  };

  const matchesReportStatus = (status, statuses) =>
    statuses.includes(status === 'completed' || status === 'shipped' ? status : 'open');
  // כשיש סינון תאריכים, תעודות בלי תאריך לא נכללות (כמו בסינון הרשימה)
  const matchesReportRange = (date, { from, to }) => {
    const day = String(date || '').slice(0, 10);
    return (!from || (day && day >= from)) && (!to || (day && day <= to));
  };
  const hasReportRange = !!(reportRange.from || reportRange.to);

  // תעודות ברכש כבר מומרות ל-customer_id (fromStored)
  const sortedCustomers = sortByUsage(customers, certificates);

  // בבורר הדוח מופיעים רק מי שיש להם תעודות בסטטוסים ובתאריכים שנבחרו
  const partiesWithCerts = new Set(
    (certificates || []).filter(c => c && matchesReportStatus(c.status, reportStatuses) && matchesReportRange(c.date, reportRange)).map(c => c.customer_id)
  );
  const reportParties = sortedCustomers.filter(c => partiesWithCerts.has(c.id));
  const reportQuery = reportSearch.trim().toLowerCase();
  const shownReportParties = reportParties.filter(c => (c.name || '').toLowerCase().includes(reportQuery));

  // דוח תעודות ללקוח לפי הסטטוסים שנבחרו (ברירת מחדל: פתוחות = לא הושלם/נשלח), מקובצות לפי יום עם פריטים
  const buildCustomerReport = async (customerId, statuses = reportStatuses, range = reportRange) => {
    const customer = (customers || []).find(c => c.id === customerId);
    if (!customer || !currentFarm?.id) return;
    const request = ++reportRequest.current;
    setReportCustomerId(customerId);
    setReportBusy(true);
    setReportData(null);
    try {
      const openCerts = (certificates || []).filter(c =>
        c && c.customer_id === customerId && matchesReportStatus(c.status, statuses) && matchesReportRange(c.date, range)
      );
      if (openCerts.length === 0) {
        toast({ title: "אין תעודות", description: `אין ${reportStatusText(statuses).noun} ל${M.party} ${customer.name}${range.from || range.to ? ' בתאריכים שנבחרו' : ''}` });
        return;
      }
      const allItems = await WeighingItem.filter({ farm_id: currentFarm.id });
      if (request !== reportRequest.current) return;
      const byCert = {};
      (Array.isArray(allItems) ? allItems : []).forEach(it => {
        if (it?.certificate_id) (byCert[it.certificate_id] = byCert[it.certificate_id] || []).push(it);
      });
      const groupsMap = {};
      openCerts
        .slice()
        .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
        .forEach(c => {
          const key = c.date || 'ללא תאריך';
          (groupsMap[key] = groupsMap[key] || []).push({ cert: c, items: byCert[c.id] || [] });
        });
      const groups = Object.entries(groupsMap).map(([date, entries]) => ({ date, entries }));
      const productGroups = groupEntriesByProduct(groups.flatMap(g => g.entries));
      const totals = {
        certs: openCerts.length,
        weight: openCerts.reduce((s, c) => s + (parseFloat(c.total_weight) || 0), 0),
        packages: openCerts.reduce((s, c) => s + (parseInt(c.total_packages) || 0), 0),
        amount: openCerts.reduce((s, c) => s + (parseFloat(c.total_amount) || 0), 0),
      };
      setReportData({ customer, groups, productGroups, totals, statuses: [...statuses], range });
    } catch (error) {
      if (request !== reportRequest.current) return;
      console.error("Failed to build customer report:", error);
      toast({ title: "שגיאה", description: "הפקת הדוח נכשלה", variant: "destructive" });
    } finally {
      if (request === reportRequest.current) setReportBusy(false);
    }
  };

  const shareReportPdf = async () => {
    const el = reportRef.current;
    if (!el || !reportData) return;
    setReportSharing(true);
    try {
      const modeLabel = reportMode === 'product' ? 'לפי_פריט' : 'לפי_יום';
      const st = reportStatusText(reportData.statuses || ['open']);
      const fileName = `${st.title.replace(/[\s+]+/g, '_')}_${modeLabel}_${reportData.customer.name}.pdf`;
      const blob = await elementToA4Pdf(el, { footerText: `${st.title} · ${reportData.customer.name}` });
      const file = new File([blob], fileName, { type: 'application/pdf' });
      const text = `${st.title} ${reportMode === 'product' ? 'לפי פריט' : 'לפי יום'} — ${reportData.customer.name}\n${reportData.totals.certs} תעודות · ${reportData.totals.weight.toLocaleString()} ק"ג · ₪${reportData.totals.amount.toLocaleString()}`;
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({ files: [file], title: fileName, text });
          return;
        } catch (err) {
          if (err?.name === 'AbortError') return;
        }
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      a.click();
      URL.revokeObjectURL(url);
      toast({ title: "הקובץ ירד", description: "צרף את ה-PDF לוואטסאפ או למייל." });
    } catch (error) {
      console.error("Report share failed:", error);
      toast({ title: "שגיאה", description: "שיתוף הדוח נכשל", variant: "destructive" });
    } finally {
      setReportSharing(false);
    }
  };

  const printReport = () => {
    const el = reportRef.current;
    if (!el) return;
    printA4({
      title: `${reportStatusText(reportData?.statuses || ['open']).title} ${reportMode === 'product' ? 'לפי פריט' : 'לפי יום'} - ${reportData?.customer?.name || ''}`,
      bodyHtml: el.innerHTML,
    }).catch((err) => {
      console.error("Report print failed:", err);
      toast({ title: "שגיאה", description: "הדפסת הדוח נכשלה", variant: "destructive" });
    });
  };

  const exitSelectMode = () => {
    setSelectMode(false);
    setSelectedCertificates(new Set());
  };

  const statusDot = (status) => ({
    draft: "bg-yellow-400",
    completed: "bg-green-500",
    shipped: "bg-blue-500"
  }[status] || "bg-gray-300");

  const formatDayLabel = (dateKey) => {
    const d = parseISO(dateKey);
    if (isToday(d)) return "היום";
    if (isYesterday(d)) return "אתמול";
    return format(d, "EEEE, d בMMMM", { locale: he });
  };

  const translateVehicleType = (type) => ({
    truck: "משאית",
    van: "טנדר",
    pickup: "רכב פתוח",
    trailer: "קרוואן"
  }[type] || type);

  const translateStatus = (status) => ({
    draft: "טיוטה",
    completed: "הושלם",
    shipped: "נשלח"
  }[status] || status);

  const getStatusColor = (status) => ({
    draft: "bg-yellow-100 text-yellow-800",
    completed: "bg-green-100 text-green-800",
    shipped: "bg-blue-100 text-blue-800"
  }[status] || "bg-gray-100 text-gray-800");

  const { filteredCerts, totalCount, timelineData } = useMemo(() => {
    const certsArray = Array.isArray(certificates) ? certificates : [];
    
    const activeCerts = certsArray.filter(cert => {
      if (!cert) return false;
      const isArchived = cert.status === 'completed' || cert.status === 'shipped';
      // סינון מפורש לסטטוס שהוא ארכיוני (הושלם/נשלח) מציג אותו גם מחוץ לתצוגת הארכיון
      if (filters.status === 'completed' || filters.status === 'shipped') return true;
      // סינון לפי תשלום חוצה ארכיון — התשלום מגיע בד"כ אחרי שהתעודה נשלחה
      if (!isPurchase && filters.payment !== 'all') return true;
      return showArchived ? isArchived : !isArchived;
    });

    const filtered = activeCerts.filter(cert => {
      if (!cert) return false;
      const statusMatch = filters.status === "all" || cert.status === filters.status;
      const customerMatch = !filters.customer || (cert.customer_name && cert.customer_name.toLowerCase().includes(filters.customer.toLowerCase()))
        || (isPurchase && String(cert.supplier_reference || '').toLowerCase().includes(filters.customer.toLowerCase()));
      const dateFromMatch = !filters.date_from || (cert.date && cert.date >= filters.date_from);
      const dateToMatch = !filters.date_to || (cert.date && cert.date <= filters.date_to);
      
      // New delivery note filter
      const pay = paymentSummary(cert);
      const paymentMatch = isPurchase || filters.payment === "all" ||
        (filters.payment === "open" ? pay.total > 0 && pay.balance > 0.009 : pay.total > 0 && pay.status === filters.payment);
      const deliveryNoteMatch = filters.delivery_note === "all" ||
        (filters.delivery_note === "issued" && cert.delivery_note_issued) ||
        (filters.delivery_note === "not_issued" && !cert.delivery_note_issued);
      
      return statusMatch && customerMatch && dateFromMatch && dateToMatch && deliveryNoteMatch && paymentMatch;
    });
    
    const newTimelineData = {}; 
    filtered.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()) // Sort by date descending
            .forEach(cert => {
      if (!cert?.date) return;
      const dateKey = cert.date; // Use date as key for grouping
      if (!newTimelineData[dateKey]) {
        newTimelineData[dateKey] = [];
      }
      newTimelineData[dateKey].push(cert);
    });

    return { filteredCerts: filtered, totalCount: filtered.length, timelineData: newTimelineData };
  }, [certificates, filters, showArchived, isPurchase]);

  useEffect(() => {
    const fetchSummary = async () => {
        if (!showSalesSummary || !filteredCerts || filteredCerts.length === 0 || !currentFarm?.id) {
            setSalesSummary(null);
            return;
        }
        
        setIsSummaryLoading(true);
        try {
            const certIds = filteredCerts.map(c => c.id);
            
            // Single API call to get all items from the current farm
            const allItems = await WeighingItem.filter({ farm_id: currentFarm.id });
            
            // Filter only items that belong to our filtered certificates
            const relevantItems = allItems.filter(item => 
                item && certIds.includes(item.certificate_id)
            );

            const summaryMap = new Map();

            for (const item of relevantItems) {
                if (!item.product_id) continue;
                
                let entry = summaryMap.get(item.product_id);
                if (!entry) {
                    entry = {
                        product_id: item.product_id,
                        product_name: item.product_name,
                        total_weight: 0,
                        total_packages: 0,
                        total_amount: 0
                    };
                }

                entry.total_weight += item.net_weight || 0;
                entry.total_packages += item.package_count || 0;
                entry.total_amount += item.item_total || 0;
                
                summaryMap.set(item.product_id, entry);
            }
            
            const summaryArray = Array.from(summaryMap.values()).sort((a,b) => b.total_amount - a.total_amount);
            setSalesSummary(summaryArray);

        } catch (error) {
            console.error("Error fetching sales summary:", error);
            toast({ title: "שגיאה", description: `טעינת ${M.summary} נכשלה`, variant: "destructive" });
        } finally {
            setIsSummaryLoading(false);
        }
    };

    // Add a small delay to avoid loading immediately
    const timer = setTimeout(() => {
        fetchSummary();
    }, 300);

    return () => clearTimeout(timer);
  }, [filteredCerts, showSalesSummary, toast, currentFarm]);

  const handleSelectCertificate = (certificateId, isSelected) => {
    const newSelected = new Set(selectedCertificates);
    if (isSelected) {
      newSelected.add(certificateId);
    } else {
      newSelected.delete(certificateId);
    }
    setSelectedCertificates(newSelected);
  };

  // בחירה מרובה לפי הסינון: התעודות שמוצגות עכשיו ברשימה (בכל הימים)
  const visibleCerts = Object.values(timelineData).flat();
  const allVisibleSelected = visibleCerts.length > 0 && visibleCerts.every(c => selectedCertificates.has(c.id));
  const visibleIds = new Set(visibleCerts.map(c => c.id));
  // נבחרו לפני שהסינון השתנה ולא רואים אותן — פעולה מרוכזת חלה גם עליהן, לכן מציגים את זה
  const hiddenSelected = Array.from(selectedCertificates).filter(id => !visibleIds.has(id)).length;
  const hasFilters = Object.entries(filters).some(([k, v]) => v && v !== "all" && !(isPurchase && k === "payment"));
  const toggleAllVisible = () => {
    if (!allVisibleSelected && isMobile) setSelectMode(true);
    handleSelectAll(visibleCerts, !allVisibleSelected);
  };

  const handleSelectAll = (certsInGroup, isSelected) => {
    const newSelected = new Set(selectedCertificates);
    if (isSelected) {
      certsInGroup.forEach(cert => newSelected.add(cert.id));
    } else {
      certsInGroup.forEach(cert => newSelected.delete(cert.id));
    }
    setSelectedCertificates(newSelected);
  };

  // שינוי סטטוס לתעודה בודדת (מהתפריט בכרטיס בנייד)
  const handleSingleStatusChange = async (certId, newStatus) => {
    try {
      await WeighingCertificate.update(certId, { status: newStatus });
      toast({ title: "הצלחה", description: `הסטטוס עודכן: ${translateStatus(newStatus)}` });
      loadData();
    } catch (error) {
      console.error("Error updating certificate status:", error);
      toast({ title: "שגיאה", description: "עדכון הסטטוס נכשל", variant: "destructive" });
    }
  };

  // לחיצה ארוכה על כרטיס בנייד — נכנסים למצב בחירה ומסמנים אותו
  const longPressRef = useRef({ timer: null, fired: false });
  const startLongPress = (certId) => {
    longPressRef.current.fired = false;
    clearTimeout(longPressRef.current.timer);
    longPressRef.current.timer = setTimeout(() => {
      longPressRef.current.fired = true;
      setSelectMode(true);
      setSelectedCertificates(prev => new Set(prev).add(certId));
      if (navigator.vibrate) navigator.vibrate(20);
    }, 450);
  };
  const cancelLongPress = () => clearTimeout(longPressRef.current.timer);

  const certLabel = (id) => {
    const cert = (certificates || []).find(c => c.id === id);
    return `#${(isPurchase && cert?.reference_number) || String(id).slice(-5)}`;
  };

  // כל תעודה מטופלת בנפרד: כישלון באחת לא מסתיר את מה שכבר הצליח באחרות
  const runOnSelected = async (ids, action) => {
    const failed = [];
    // השרת מגביל את מספר הבקשות בדקה — בבחירה גדולה ממתינים וממשיכים במקום להיכשל
    const patient = async (id) => {
      for (let attempt = 0; ; attempt++) {
        try { return await action(id); }
        catch (e) { if (e?.status !== 429 || attempt >= 6) throw e; await new Promise(res => setTimeout(res, 12000)); }
      }
    };
    for (let i = 0; i < ids.length; i += 5) {
      setBulkProgress({ done: i, total: ids.length });
      const chunk = ids.slice(i, i + 5);
      const results = await Promise.allSettled(chunk.map(patient));
      results.forEach((r, k) => { if (r.status === 'rejected') failed.push({ id: chunk[k], reason: r.reason?.message || 'שגיאה' }); });
    }
    setBulkProgress(null);
    return { done: ids.length - failed.length, failed };
  };

  // רק מה שנכשל נשאר מסומן, והרשימה נטענת מחדש בכל מקרה
  const finishBulk = (done, failed, successText, failTitle) => {
    if (failed.length) {
      const reasons = [...new Set(failed.map(f => f.reason))].map(reason => {
        const labels = failed.filter(f => f.reason === reason).map(f => certLabel(f.id));
        return `${labels.slice(0, 5).join(', ')}${labels.length > 5 ? ` ועוד ${labels.length - 5}` : ''}: ${reason}`;
      });
      toast({ title: done ? `${successText}, ${failed.length} נכשלו` : failTitle, description: reasons.join(' · '), variant: "destructive" });
      setSelectedCertificates(new Set(failed.map(f => f.id)));
    } else {
      toast({ title: "הצלחה", description: successText });
      exitSelectMode();
    }
    setIsBulkActionsOpen(false);
    loadData();
  };

  const handleBulkStatusChange = async (newStatus) => {
    if (selectedCertificates.size === 0) {
      toast({ title: "שגיאה", description: "לא נבחרו תעודות", variant: "destructive" });
      return;
    }

    const { done, failed } = await runOnSelected(Array.from(selectedCertificates), id => WeighingCertificate.update(id, { status: newStatus }));
    finishBulk(done, failed, `${done} תעודות עודכנו לסטטוס: ${translateStatus(newStatus)}`, "עדכון הסטטוס נכשל");
  };

  const handleBulkDelete = async () => {
    if (selectedCertificates.size === 0) {
      toast({ title: "שגיאה", description: "לא נבחרו תעודות", variant: "destructive" });
      return;
    }

    // תעודה שמשויך אליה תשלום לקוח חסומה למחיקה בשרת — מדלגים עליה ואומרים מראש
    const ids = Array.from(selectedCertificates);
    const locked = ids.filter(id => hasCustomerPayment((certificates || []).find(c => c.id === id)));
    const deletable = ids.filter(id => !locked.includes(id));
    if (deletable.length === 0) {
      toast({ title: "לא ניתן למחוק", description: "לתעודות שנבחרו משויך תשלום לקוח. פתח את התעודה ולחץ \"הסר שיוך\" ליד התשלום. התשלום עצמו יישמר", variant: "destructive" });
      return;
    }
    const lockedNote = locked.length ? `\n${locked.length} תעודות לא יימחקו כי משויך אליהן תשלום לקוח: ${locked.slice(0, 5).map(certLabel).join(', ')}${locked.length > 5 ? '…' : ''}` : '';
    const withPaid = deletable.filter(id => directPaid((certificates || []).find(c => c.id === id)));
    const paidSum = withPaid.reduce((s, id) => s + directPaid((certificates || []).find(c => c.id === id)), 0);
    const paidNote = withPaid.length ? `\n\nשים לב: על ${withPaid.length} מהן רשומים תשלומים בסך ₪${paidSum.toLocaleString()} (${withPaid.slice(0, 5).map(certLabel).join(', ')}${withPaid.length > 5 ? '…' : ''}). הם יימחקו איתן ולא יהיה אפשר לשחזר אותם.` : '';
    const hiddenNote = hiddenSelected ? `\n${hiddenSelected} מהתעודות שנבחרו לא מוצגות בסינון הנוכחי.` : '';
    if (!window.confirm(`האם אתה בטוח שברצונך למחוק ${deletable.length} תעודות? פעולה זו בלתי הפיכה.${hiddenNote}${lockedNote}${paidNote}`)) return;

    // 404 = כבר נמחקה (למשל בניסיון קודם או ממכשיר אחר) — התוצאה הרצויה הושגה
    const { done, failed } = await runOnSelected(deletable, id => WeighingCertificate.delete(id).catch(e => { if (e.status !== 404) throw e; }));
    finishBulk(done, failed, `${done} תעודות נמחקו`, "מחיקת התעודות נכשלה");
  };

  return (
    <div className={`p-4 lg:p-6 ${isMobile && selectMode ? 'pb-32' : ''}`}>
      <div className="max-w-7xl mx-auto space-y-4 sm:space-y-6">
        
        {/* Header and filters */}
        <Card>
          <CardHeader className="pb-3 sm:pb-6 space-y-4">
            <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 sm:gap-4">
              <CardTitle className="text-xl sm:text-2xl">
                  {showArchived ? "ארכיון" : M.title} ({totalCount})
                  {currentFarm && <span className="hidden sm:inline text-base font-normal text-gray-500 mr-2"> - {currentFarm.name}</span>}
                  {selectedCertificates.size > 0 && (
                    <span className="text-sm font-normal text-blue-600 mr-2">
                      ({selectedCertificates.size} נבחרו)
                    </span>
                  )}
              </CardTitle>

              {/* Desktop actions */}
              <div className="hidden sm:flex gap-2">
                 {selectedCertificates.size > 0 && (
                   <DropdownMenu open={isBulkActionsOpen} onOpenChange={setIsBulkActionsOpen}>
                     <DropdownMenuTrigger asChild>
                       <Button variant="outline" disabled={!!bulkProgress}>
                         <CheckSquare className="w-4 h-4 ml-2" />
                         פעולות ({selectedCertificates.size})
                       </Button>
                     </DropdownMenuTrigger>
                     <DropdownMenuContent align="end" className="w-48">
                       <DropdownMenuItem onClick={() => handleBulkStatusChange("draft")}>
                         עדכן לטיוטה
                       </DropdownMenuItem>
                       <DropdownMenuItem onClick={() => handleBulkStatusChange("completed")}>
                         עדכן להושלם
                       </DropdownMenuItem>
                       <DropdownMenuItem onClick={() => handleBulkStatusChange("shipped")}>
                         עדכן לנשלח
                       </DropdownMenuItem>
                       <DropdownMenuItem onClick={() => setBulkPriceOpen(true)}>
                         <Tag className="w-4 h-4 ml-2" />
                         עדכון מחירים
                       </DropdownMenuItem>
                       {!isPurchase && (
                         <DropdownMenuItem onClick={() => openCustomerPayment((certificates || []).filter(c => selectedCertificates.has(c.id)))}>
                           <Wallet className="w-4 h-4 ml-2" />
                           תשלום לקוח
                         </DropdownMenuItem>
                       )}
                       <DropdownMenuItem onClick={() => handleBulkPrint()}> {/* Call with default selectedCertificates */}
                         <Printer className="w-4 h-4 ml-2" />
                         הדפס סיכום
                       </DropdownMenuItem>
                       <DropdownMenuItem onClick={handleBulkShare} disabled={isSharing}>
                         {isSharing
                           ? <Loader2 className="w-4 h-4 ml-2 animate-spin" />
                           : <Share2 className="w-4 h-4 ml-2" />}
                         שתף תעודות
                       </DropdownMenuItem>
                       <DropdownMenuItem onClick={handleBulkDelete} className="text-red-600">
                         מחק תעודות
                       </DropdownMenuItem>
                     </DropdownMenuContent>
                   </DropdownMenu>
                 )}
                 <Button variant="outline" onClick={openReport}>
                    <FileText className="w-4 h-4 ml-2" />
                    {M.report}
                 </Button>
                 {isPurchase && (
                   <Button variant="outline" onClick={() => navigate(createPageUrl("EntryQuantities"))}>
                      <BarChart3 className="w-4 h-4 ml-2" />
                      דוח כמויות ומחירים
                   </Button>
                 )}
                 <Button variant="outline" onClick={() => setShowSalesSummary(prev => !prev)}>
                    <PieChart className="w-4 h-4 ml-2" />
                    {M.summary}
                 </Button>
                 {!isPurchase && (
                   <DropdownMenu>
                     <DropdownMenuTrigger asChild>
                       <Button variant="outline">
                         <Wallet className="w-4 h-4 ml-2" />
                         תשלומים
                         <ChevronDown className="w-4 h-4 mr-1" />
                       </Button>
                     </DropdownMenuTrigger>
                     <DropdownMenuContent align="end">
                       <DropdownMenuItem onClick={() => openCustomerPayment([])}>
                         <Plus className="w-4 h-4 ml-2" />תשלום לקוח חדש
                       </DropdownMenuItem>
                       <DropdownMenuItem onClick={() => setPaymentsHistoryOpen(true)}>
                         <FileText className="w-4 h-4 ml-2" />תשלומי לקוחות
                       </DropdownMenuItem>
                       <DropdownMenuItem onClick={() => setLedgerOpen(true)}>
                         <BarChart3 className="w-4 h-4 ml-2" />דוח תנועות לקוח
                       </DropdownMenuItem>
                     </DropdownMenuContent>
                   </DropdownMenu>
                 )}
                 <Button variant="outline" onClick={() => setShowArchived(prev => !prev)}>
                    <Archive className="w-4 h-4 ml-2" />
                    {showArchived ? "תעודות פתוחות" : "ארכיון"}
                 </Button>
                 <Button onClick={handleCreateNewCertificate}>
                    <Plus className="w-4 h-4 ml-2" />
                    תעודה חדשה
                 </Button>
              </div>

              {/* בנייד: כפתור דוח לקוח קומפקטי */}
              <Button
                variant="outline"
                size="sm"
                className="sm:hidden w-full h-9"
                onClick={openReport}
              >
                <FileText className="w-4 h-4 ml-2" />
                {M.reportLong}
              </Button>
              {!isPurchase && (
                <div className="sm:hidden grid grid-cols-2 gap-2 w-full">
                  <Button variant="outline" size="sm" className="h-9" onClick={() => openCustomerPayment([])}>
                    <Wallet className="w-4 h-4 ml-2" />תשלום לקוח
                  </Button>
                  <Button variant="outline" size="sm" className="h-9" onClick={() => setPaymentsHistoryOpen(true)}>
                    <FileText className="w-4 h-4 ml-2" />תשלומי לקוחות
                  </Button>
                  <Button variant="outline" size="sm" className="h-9 col-span-2" onClick={() => setLedgerOpen(true)}>
                    <BarChart3 className="w-4 h-4 ml-2" />דוח תנועות לקוח
                  </Button>
                </div>
              )}
              {isPurchase && (
                <Button variant="outline" size="sm" className="sm:hidden w-full h-9" onClick={() => navigate(createPageUrl("EntryQuantities"))}>
                  <BarChart3 className="w-4 h-4 ml-2" />
                  דוח כמויות ומחירים לספקים
                </Button>
              )}

              {/* בנייד הפעולות עברו לבר התחתון; נשאר רק חיווי מצב בחירה */}
              {selectMode && (
                <div className="flex sm:hidden items-center justify-between w-full text-sm text-blue-700 bg-blue-50 border border-blue-200 rounded-xl px-3 py-2">
                  <span className="font-medium">מצב בחירה — הקש על תעודות לסימון</span>
                  <button onClick={exitSelectMode} className="font-semibold">סיום</button>
                </div>
              )}
            </div>
            
            {/* Mobile filters toggle */}
            <div className="sm:hidden pt-3 border-t">
              <button
                onClick={() => setFiltersOpen(o => !o)}
                className="w-full flex items-center justify-between px-3 py-2 rounded-xl bg-gray-100 border border-gray-200 text-sm font-medium text-gray-700"
              >
                <div className="flex items-center gap-2">
                  <SlidersHorizontal className="w-4 h-4 text-gray-500" />
                  <span>
                    סינון
                    {filters.status !== 'all' && <span className="mr-1 text-blue-600">· {filters.status === 'draft' ? 'טיוטה' : filters.status === 'completed' ? 'הושלם' : 'נשלח'}</span>}
                    {filters.customer && <span className="mr-1 text-blue-600">· {filters.customer}</span>}
                    {!isPurchase && filters.payment !== 'all' && <span className="mr-1 text-blue-600">· {{ open: 'יתרה לתשלום', unpaid: 'לא שולם', partial: 'שולם חלקית', paid: 'שולם' }[filters.payment]}</span>}
                    {filters.date_from && <span className="mr-1 text-blue-600">· {filters.date_from}</span>}
                  </span>
                </div>
                {filtersOpen ? <ChevronUp className="w-4 h-4 text-gray-500" /> : <ChevronDown className="w-4 h-4 text-gray-500" />}
              </button>
              {filtersOpen && (
                <div className="mt-2 p-3 rounded-xl bg-white border border-gray-200 space-y-3">
                  <div>
                    <Label className="text-sm">{M.party}</Label>
                    <Input value={filters.customer} onChange={e => setFilters({...filters, customer: e.target.value})} placeholder={M.searchParty} className="h-9 mt-1" />
                  </div>
                  <div>
                    <Label className="text-sm">סטטוס</Label>
                    <Select value={filters.status} onValueChange={value => { setFilters({...filters, status: value}); setFiltersOpen(false); }}>
                      <SelectTrigger className="h-9 mt-1"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">כל הסטטוסים</SelectItem>
                        <SelectItem value="draft">טיוטה</SelectItem>
                        <SelectItem value="completed">הושלם</SelectItem>
                        <SelectItem value="shipped">נשלח</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  {!isPurchase && <div>
                    <Label className="text-sm">תעודת משלוח</Label>
                    <Select value={filters.delivery_note} onValueChange={value => { setFilters({...filters, delivery_note: value}); setFiltersOpen(false); }}>
                      <SelectTrigger className="h-9 mt-1"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">הכל</SelectItem>
                        <SelectItem value="not_issued">טרם הונפקה</SelectItem>
                        <SelectItem value="issued">הונפקה</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>}
                  {!isPurchase && <div>
                    <Label className="text-sm">תשלום</Label>
                    <Select value={filters.payment} onValueChange={value => { setFilters({...filters, payment: value}); setFiltersOpen(false); }}>
                      <SelectTrigger className="h-9 mt-1"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">הכל</SelectItem>
                        <SelectItem value="open">יש יתרה לתשלום</SelectItem>
                        <SelectItem value="unpaid">לא שולם</SelectItem>
                        <SelectItem value="partial">שולם חלקית</SelectItem>
                        <SelectItem value="paid">שולם במלואו</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>}
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <Label className="text-sm">מתאריך</Label>
                      <DateInput value={filters.date_from} onChange={e => setFilters({...filters, date_from: e.target.value})} className="h-9 mt-1" />
                    </div>
                    <div>
                      <Label className="text-sm">עד תאריך</Label>
                      <DateInput value={filters.date_to} onChange={e => setFilters({...filters, date_to: e.target.value})} className="h-9 mt-1" />
                    </div>
                  </div>
                  <Button variant="outline" size="sm" onClick={() => { setFilters({status: "all", customer: "", date_from: "", date_to: "", delivery_note: "all", payment: "all"}); setFiltersOpen(false); }} className="w-full h-9">
                    <X className="w-4 h-4 ml-2" /> נקה מסננים
                  </Button>
                </div>
              )}
            </div>

            {/* Desktop filters - always visible */}
            <div className={`hidden sm:grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 ${isPurchase ? "xl:grid-cols-6" : "xl:grid-cols-7"} gap-3 pt-4 border-t`}>
              <div>
                <Label className="text-sm">{M.party}</Label>
                <Input
                  value={filters.customer}
                  onChange={e => setFilters({...filters, customer: e.target.value})}
                  placeholder={M.searchParty}
                  className="h-9"
                />
              </div>
              <div>
                <Label className="text-sm">סטטוס</Label>
                <Select value={filters.status} onValueChange={value => setFilters({...filters, status: value})}>
                  <SelectTrigger className="h-9"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">כל הסטטוסים</SelectItem>
                    <SelectItem value="draft">טיוטה</SelectItem>
                    <SelectItem value="completed">הושלם</SelectItem>
                    <SelectItem value="shipped">נשלח</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {!isPurchase && <div>
                <Label className="text-sm">תעודת משלוח</Label>
                <Select value={filters.delivery_note} onValueChange={value => setFilters({...filters, delivery_note: value})}>
                  <SelectTrigger className="h-9"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">הכל</SelectItem>
                    <SelectItem value="not_issued">טרם הונפקה</SelectItem>
                    <SelectItem value="issued">הונפקה</SelectItem>
                  </SelectContent>
                </Select>
              </div>}
              {!isPurchase && <div>
                <Label className="text-sm">תשלום</Label>
                <Select value={filters.payment} onValueChange={value => setFilters({...filters, payment: value})}>
                  <SelectTrigger className="h-9"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">הכל</SelectItem>
                    <SelectItem value="open">יש יתרה לתשלום</SelectItem>
                    <SelectItem value="unpaid">לא שולם</SelectItem>
                    <SelectItem value="partial">שולם חלקית</SelectItem>
                    <SelectItem value="paid">שולם במלואו</SelectItem>
                  </SelectContent>
                </Select>
              </div>}
              <div>
                <Label className="text-sm">מתאריך</Label>
                <DateInput
                  value={filters.date_from}
                  onChange={e => setFilters({...filters, date_from: e.target.value})}
                  className="h-9"
                />
              </div>
              <div>
                <Label className="text-sm">עד תאריך</Label>
                <DateInput
                  value={filters.date_to}
                  onChange={e => setFilters({...filters, date_to: e.target.value})}
                  className="h-9"
                />
              </div>
              <div className="flex items-end">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setFilters({status: "all", customer: "", date_from: "", date_to: "", delivery_note: "all", payment: "all"})}
                  className="w-full h-9"
                >
                  <X className="w-4 h-4 ml-2" />
                  נקה מסננים
                </Button>
              </div>
            </div>
          </CardHeader>
        </Card>
        
        {/* Summary cards - DESKTOP ONLY */}
        {!isMobile && (
          <div className={`grid gap-4 md:grid-cols-2 ${isPurchase ? "lg:grid-cols-4" : "lg:grid-cols-5"}`}>
            <Card>
              <CardHeader className="flex flex-row items-center justify-between pb-2">
                <CardTitle className="text-sm font-medium">תעודות פעילות</CardTitle>
                <FileText className="h-4 w-4 text-muted-foreground" />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold">{totalCount}</div>
                <p className="text-xs text-muted-foreground">תעודות בטיפול</p>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="flex flex-row items-center justify-between pb-2">
                <CardTitle className="text-sm font-medium">משקל כולל</CardTitle>
                <Scale className="h-4 w-4 text-muted-foreground" />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold">
                  {filteredCerts.reduce((sum, cert) => sum + (cert.total_weight || 0), 0).toLocaleString(undefined, { maximumFractionDigits: 2 })} ק"ג
                </div>
                <p className="text-xs text-muted-foreground">נטו</p>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="flex flex-row items-center justify-between pb-2">
                <CardTitle className="text-sm font-medium">{isPurchase ? "סה\"כ סכום קנייה" : "סה\"כ לתשלום"}</CardTitle>
                <PieChart className="h-4 w-4 text-muted-foreground" />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold">
                  ₪{filteredCerts.reduce((sum, cert) => sum + (cert.total_amount || 0), 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </div>
                <p className="text-xs text-muted-foreground">סכום כולל</p>
              </CardContent>
            </Card>

            {!isPurchase && <Card>
              <CardHeader className="flex flex-row items-center justify-between pb-2">
                <CardTitle className="text-sm font-medium">ללא ת. משלוח</CardTitle>
                <Truck className="h-4 w-4 text-muted-foreground" />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold">
                  {filteredCerts.filter(c => !c.delivery_note_issued).length}
                </div>
                <p className="text-xs text-muted-foreground">ממתינות</p>
              </CardContent>
            </Card>}

            {!isPurchase && (() => {
              const open = filteredCerts.map(paymentSummary).filter(p => p.total > 0 && p.balance > 0.009);
              return (
                <Card className="cursor-pointer hover:border-amber-300" onClick={() => setFilters(f => ({ ...f, payment: f.payment === 'open' ? 'all' : 'open' }))}
                  title="הצג רק תעודות עם יתרה לתשלום">
                  <CardHeader className="flex flex-row items-center justify-between pb-2">
                    <CardTitle className="text-sm font-medium">יתרה לתשלום</CardTitle>
                    <Wallet className="h-4 w-4 text-muted-foreground" />
                  </CardHeader>
                  <CardContent>
                    <div className="text-2xl font-bold text-amber-700">
                      ₪{open.reduce((s, p) => s + p.balance, 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </div>
                    <p className="text-xs text-muted-foreground">{open.length} תעודות פתוחות לתשלום</p>
                  </CardContent>
                </Card>
              );
            })()}
          </div>
        )}

        {/* Sales summary section */}
        <Collapsible open={showSalesSummary}>
          <CollapsibleContent>
            <Card>
              <CardHeader>
                <div className="flex justify-between items-center">
                  <CardTitle className="text-lg">{M.summary}</CardTitle>
                  <Button variant="ghost" size="sm" onClick={() => setShowSalesSummary(false)}>
                    <X className="w-4 h-4" />
                  </Button>
                </div>
              </CardHeader>
              <CardContent>
                {isSummaryLoading ? (
                  <div className="flex justify-center py-8">
                    <Loader2 className="w-6 h-6 animate-spin" />
                  </div>
                ) : salesSummary && salesSummary.length > 0 ? (
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>מוצר</TableHead>
                          <TableHead className="text-center">משקל (ק"ג)</TableHead>
                          <TableHead className="text-center">אריזות</TableHead>
                          <TableHead className="text-center">סכום (₪)</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {salesSummary.map((item, idx) => (
                          <TableRow key={idx}>
                            <TableCell className="font-medium">{item.product_name}</TableCell>
                            <TableCell className="text-center">{item.total_weight.toLocaleString(undefined, { maximumFractionDigits: 2 })}</TableCell>
                            <TableCell className="text-center">{item.total_packages || 0}</TableCell>
                            <TableCell className="text-center">₪{item.total_amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                      <TableFooter>
                          <TableRow className="bg-gray-50 font-bold">
                              <TableCell>סה"כ</TableCell>
                              <TableCell className="text-center">{salesSummary.reduce((sum, item) => sum + item.total_weight, 0).toLocaleString(undefined, { maximumFractionDigits: 2 })}</TableCell>
                              <TableCell className="text-center">{salesSummary.reduce((sum, item) => sum + item.total_packages, 0).toLocaleString()}</TableCell>
                              <TableCell className="text-center">₪{salesSummary.reduce((sum, item) => sum + item.total_amount, 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</TableCell>
                          </TableRow>
                      </TableFooter>
                    </Table>
                  </div>
                ) : (
                  <p className="text-center text-gray-500 py-4">אין נתונים להצגה</p>
                )}
              </CardContent>
            </Card>
          </CollapsibleContent>
        </Collapsible>

        {/* Timeline view */}
        {!showSalesSummary && (visibleCerts.length > 0 || hiddenSelected > 0) && (!isMobile || selectMode || hasFilters) && (
          <div className="rounded-xl border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-gray-800">
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0">
                <span className="font-semibold">{visibleCerts.length} תעודות</span>
                {hasFilters && " בסינון"}
                <span className="text-gray-600"> · <bdi>₪{visibleCerts.reduce((t, c) => t + (Number(c.total_amount) || 0), 0).toLocaleString(undefined, { maximumFractionDigits: 0 })}</bdi></span>
              </span>
              <Button size="sm" variant={allVisibleSelected ? "outline" : "default"} className="h-10 shrink-0"
                disabled={!!bulkProgress || visibleCerts.length === 0} onClick={toggleAllVisible}>
                <CheckSquare className="w-4 h-4 ml-1.5" />
                {allVisibleSelected ? "בטל בחירה" : `בחר את כולן (${visibleCerts.length})`}
              </Button>
            </div>
            {hiddenSelected > 0 && (
              <div className="mt-1 flex items-center justify-between gap-2 text-amber-800">
                <span>{hiddenSelected} מהנבחרות לא מוצגות בסינון</span>
                <button type="button" className="shrink-0 px-2 py-2 font-medium underline"
                  onClick={() => setSelectedCertificates(prev => new Set(Array.from(prev).filter(id => visibleIds.has(id))))}>הסר אותן</button>
              </div>
            )}
          </div>
        )}
        {bulkProgress && (
          <div role="status" className="fixed inset-x-0 top-20 z-50 mx-auto flex w-fit items-center gap-2 rounded-full bg-gray-900 px-4 py-2 text-sm text-white shadow-lg">
            <Loader2 className="w-4 h-4 animate-spin" />מעדכן {bulkProgress.done} מתוך {bulkProgress.total}
          </div>
        )}
        {!showSalesSummary && totalCount > 0 && (
          <div className="space-y-4">
            {Object.entries(timelineData).map(([dateKey, certs]) => (
              isMobile ? (
                <div key={dateKey}>
                  {/* כותרת יום קומפקטית */}
                  <div className="flex items-baseline justify-between px-1 mb-2">
                    <h3 className="text-sm font-bold text-gray-800">{formatDayLabel(dateKey)}</h3>
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-gray-500 tabular-nums">
                        {certs.length} · {certs.reduce((sum, c) => sum + (c.total_weight || 0), 0).toLocaleString(undefined, { maximumFractionDigits: 0 })} ק"ג
                      </span>
                      {selectMode && (
                        <button
                          onClick={() => handleSelectAll(certs, !certs.every(c => selectedCertificates.has(c.id)))}
                          className="text-xs font-medium text-blue-600"
                        >
                          {certs.every(c => selectedCertificates.has(c.id)) ? "בטל הכל" : "בחר הכל"}
                        </button>
                      )}
                    </div>
                  </div>
                  {/* כרטיסי תעודות */}
                  <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden divide-y divide-gray-100 shadow-sm">
                    {certs.map((cert) => {
                      const isSelected = selectedCertificates.has(cert.id);
                      return (
                        <div
                          key={cert.id}
                          onTouchStart={() => startLongPress(cert.id)}
                          onTouchEnd={cancelLongPress}
                          onTouchMove={cancelLongPress}
                          onTouchCancel={cancelLongPress}
                          onContextMenu={(e) => { if (longPressRef.current.fired) e.preventDefault(); }}
                          onClick={() => {
                            if (longPressRef.current.fired) { longPressRef.current.fired = false; return; }
                            if (selectMode) {
                              handleSelectCertificate(cert.id, !isSelected);
                            } else {
                              window.location.href = createPageUrl(`${M.detail}?id=${cert.id}`);
                            }
                          }}
                          className={`flex items-center gap-3 px-4 py-3.5 cursor-pointer transition-colors active:bg-gray-100 ${isSelected ? 'bg-blue-50' : ''}`}
                        >
                          {selectMode && (
                            <div className={`w-6 h-6 rounded-full border-2 flex items-center justify-center shrink-0 transition-colors ${isSelected ? 'bg-blue-600 border-blue-600' : 'border-gray-300 bg-white'}`}>
                              {isSelected && <Check className="w-4 h-4 text-white" />}
                            </div>
                          )}
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="font-semibold text-gray-900 truncate">{cert.customer_name || 'ללא שם'}</span>
                              {cert.delivery_note_issued && <CheckCircle2 className="w-3.5 h-3.5 text-green-600 shrink-0" />}
                            </div>
                            <div className="flex items-center gap-1.5 text-xs text-gray-500 mt-1">
                              <span className={`w-2 h-2 rounded-full shrink-0 ${statusDot(cert.status)}`} />
                              <span>{translateStatus(cert.status)}</span>
                              <span className="text-gray-300">·</span>
                              <span className="font-mono">#{(isPurchase && cert.reference_number) || cert.id?.slice(-5)}</span>
                              {isPurchase && cert.supplier_reference && <><span className="text-gray-300">·</span><span>ת.מ {cert.supplier_reference}</span></>}
                            </div>
                            {!isPurchase && <PaymentStatusBadge cert={cert} className="mt-1 text-[11px] px-1.5 py-0" />}
                          </div>
                          <div className="text-left shrink-0">
                            <div className="font-bold text-gray-900 tabular-nums">
                              {(cert.total_weight || 0).toLocaleString(undefined, { maximumFractionDigits: 1 })}
                              <span className="text-xs font-normal text-gray-400"> ק"ג</span>
                            </div>
                            {(cert.total_amount || 0) > 0 && (
                              <div className="text-xs text-gray-500 tabular-nums">₪{(cert.total_amount || 0).toLocaleString(undefined, { maximumFractionDigits: 0 })}</div>
                            )}
                          </div>
                          {!selectMode && (
                            <div onClick={(e) => e.stopPropagation()} className="shrink-0">
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <Button variant="ghost" size="icon" aria-label="פעולות נוספות" className="h-9 w-9 text-gray-400">
                                    <MoreVertical className="w-5 h-5" />
                                  </Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end">
                                  <DropdownMenuItem onClick={() => shareCertificatePdf(cert)} disabled={isSharing}>
                                    {isSharing
                                      ? <Loader2 className="w-4 h-4 ml-2 animate-spin" />
                                      : <Share2 className="w-4 h-4 ml-2" />}
                                    שתף
                                  </DropdownMenuItem>
                                  {[["completed","סמן הושלם"],["shipped","סמן נשלח"],["draft","החזר לטיוטה"]]
                                    .filter(([st]) => st !== cert.status)
                                    .map(([st, label]) => (
                                      <DropdownMenuItem key={st} onClick={() => handleSingleStatusChange(cert.id, st)}>
                                        <CheckCircle2 className="w-4 h-4 ml-2" />{label}
                                      </DropdownMenuItem>
                                  ))}
                                  <DropdownMenuItem onClick={() => { setSelectMode(true); setSelectedCertificates(prev => new Set(prev).add(cert.id)); }}>
                                    <Check className="w-4 h-4 ml-2" />בחר
                                  </DropdownMenuItem>
                                  {!isPurchase && <DropdownMenuItem onClick={() => handleToggleDeliveryNote(cert.id, cert.delivery_note_issued)}>
                                    {cert.delivery_note_issued ? (
                                      <><X className="w-4 h-4 ml-2" />בטל תעודת משלוח</>
                                    ) : (
                                      <><CheckCircle2 className="w-4 h-4 ml-2" />סמן כהונפקה</>
                                    )}
                                  </DropdownMenuItem>}
                                  {!isPurchase && paymentSummary(cert).balance > 0.009 && cert.customer_id && (
                                    <DropdownMenuItem onClick={() => openCustomerPayment([cert])}>
                                      <Wallet className="w-4 h-4 ml-2" />תשלום לקוח
                                    </DropdownMenuItem>
                                  )}
                                  <DropdownMenuItem onClick={() => handleDuplicate(cert)}>
                                    <Copy className="w-4 h-4 ml-2" />
                                    שכפל
                                  </DropdownMenuItem>
                                  <DropdownMenuSeparator />
                                  <DropdownMenuItem onClick={() => handleDelete(cert.id)} className="text-red-600">
                                    <Trash2 className="w-4 h-4 ml-2" />
                                    מחק
                                  </DropdownMenuItem>
                                </DropdownMenuContent>
                              </DropdownMenu>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <Card key={dateKey}>
                  <CardHeader className="pb-3 bg-gray-50">
                    <div className="flex justify-between items-center">
                      <div>
                        <CardTitle className="text-base sm:text-lg">
                          {format(parseISO(dateKey), 'EEEE, d בMMMM yyyy', { locale: he })}
                        </CardTitle>
                        <p className="text-xs sm:text-sm text-muted-foreground mt-1">
                          {certs.length} תעודות • 
                          {' '}{certs.reduce((sum, c) => sum + (c.total_weight || 0), 0).toLocaleString(undefined, { maximumFractionDigits: 2 })} ק"ג נטו
                        </p>
                      </div>
                      {!isMobile && certs.length > 0 && (
                        <Button 
                          variant="outline" 
                          size="sm"
                          onClick={() => handleBulkPrint(certs.map(c => c.id))}
                        >
                          <Printer className="w-4 h-4 ml-2" />
                          הדפס הכל ({certs.length})
                        </Button>
                      )}
                    </div>
                  </CardHeader>
                  <CardContent className="p-0">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="w-6 px-2 text-right">
                            <input
                              type="checkbox"
                              checked={certs.length > 0 && certs.every(cert => selectedCertificates.has(cert.id))}
                              onChange={(e) => handleSelectAll(certs, e.target.checked)}
                              className="w-4 h-4"
                            />
                          </TableHead>
                          <TableHead className="w-[100px] hidden sm:table-cell">מספר</TableHead>
                          <TableHead>{M.party}</TableHead>
                          <TableHead className="text-center hidden sm:table-cell">משקל</TableHead>
                          <TableHead className="text-center hidden md:table-cell">אריזות</TableHead>
                          <TableHead className="text-center hidden lg:table-cell">סכום</TableHead>
                          <TableHead className="text-center hidden sm:table-cell">סטטוס</TableHead>
                          <TableHead className="text-center w-[100px]">פעולות</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {certs.map((cert) => (
                          <TableRow key={cert.id} className="hover:bg-gray-50 cursor-pointer"
                            onClick={() => navigate(createPageUrl(M.detail) + `?id=${cert.id}`)}>
                            <TableCell className="w-6 px-2 text-right" onClick={(e) => e.stopPropagation()}>
                              <input
                                type="checkbox"
                                checked={selectedCertificates.has(cert.id)}
                                onChange={(e) => handleSelectCertificate(cert.id, e.target.checked)}
                                className="w-4 h-4"
                              />
                            </TableCell>
                            <TableCell className="font-medium hidden sm:table-cell">
                              #{(isPurchase && cert.reference_number) || cert.id?.slice(-5)}
                            </TableCell>
                            <TableCell>
                              <div>
                                <div className="font-medium">{cert.customer_name || 'ללא שם'}</div>
                                {isPurchase && cert.supplier_reference && <div className="text-xs text-gray-500">אסמכתא ספק (ת.מ): {cert.supplier_reference}</div>}
                                <div className="sm:hidden text-xs text-muted-foreground mt-1">
                                  {cert.total_weight?.toLocaleString(undefined, { maximumFractionDigits: 2 }) || 0} ק"ג
                                  {cert.delivery_note_issued && (
                                    <CheckCircle2 className="inline w-3 h-3 text-green-600 mr-1" title="הונפקה תעודת משלוח" />
                                  )}
                                </div>
                              </div>
                            </TableCell>
                            <TableCell className="text-center hidden sm:table-cell">
                              {cert.total_weight?.toLocaleString(undefined, { maximumFractionDigits: 2 }) || 0} ק"ג
                            </TableCell>
                            <TableCell className="text-center hidden md:table-cell">
                              {cert.total_packages || 0}
                            </TableCell>
                            <TableCell className="text-center hidden lg:table-cell">
                              ₪{cert.total_amount?.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) || 0}
                            </TableCell>
                            <TableCell className="text-center hidden sm:table-cell">
                              <div className="flex items-center justify-center gap-2">
                                <Badge className={getStatusColor(cert.status)}>
                                  {translateStatus(cert.status)}
                                </Badge>
                                {!isPurchase && <PaymentStatusBadge cert={cert} />}
                                {cert.delivery_note_issued && (
                                  <CheckCircle2 className="w-4 h-4 text-green-600" title="הונפקה תעודת משלוח" />
                                )}
                              </div>
                            </TableCell>
                            <TableCell onClick={(e) => e.stopPropagation()}>
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <Button variant="ghost" size="sm">
                                    ⋮
                                  </Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end">
                                  <DropdownMenuItem asChild>
                                    <Link to={createPageUrl(M.detail) + `?id=${cert.id}`}>
                                      <Eye className="w-4 h-4 ml-2" />
                                      צפייה/עריכה
                                    </Link>
                                  </DropdownMenuItem>
                                  <DropdownMenuItem 
                                    className={isPurchase ? "hidden" : undefined}
                                    onClick={() => handleToggleDeliveryNote(cert.id, cert.delivery_note_issued)}
                                  >
                                    {cert.delivery_note_issued ? (
                                      <>
                                        <X className="w-4 h-4 ml-2" />
                                        בטל תעודת משלוח
                                      </>
                                    ) : (
                                      <>
                                        <CheckCircle2 className="w-4 h-4 ml-2" />
                                        סמן כהונפקה
                                      </>
                                    )}
                                  </DropdownMenuItem>
                                  {!isPurchase && paymentSummary(cert).balance > 0.009 && cert.customer_id && (
                                    <DropdownMenuItem onClick={() => openCustomerPayment([cert])}>
                                      <Wallet className="w-4 h-4 ml-2" />תשלום לקוח
                                    </DropdownMenuItem>
                                  )}
                                  <DropdownMenuItem onClick={() => handleDuplicate(cert)}>
                                    <Copy className="w-4 h-4 ml-2" />
                                    שכפל
                                  </DropdownMenuItem>
                                  <DropdownMenuItem onClick={() => shareCertificatePdf(cert)} disabled={isSharing}>
                                    {isSharing
                                      ? <Loader2 className="w-4 h-4 ml-2 animate-spin" />
                                      : <Share2 className="w-4 h-4 ml-2" />}
                                    שתף
                                  </DropdownMenuItem>
                                  <DropdownMenuSeparator />
                                  <DropdownMenuItem 
                                    onClick={() => handleDelete(cert.id)}
                                    className="text-red-600"
                                  >
                                    <Trash2 className="w-4 h-4 ml-2" />
                                    מחק
                                  </DropdownMenuItem>
                                </DropdownMenuContent>
                              </DropdownMenu>
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </CardContent>
                </Card>
              )
            ))}
          </div>
        )}

        {!showSalesSummary && totalCount === 0 && (
          <Card>
            <CardContent className="text-center py-12">
              <FileText className="w-12 h-12 mx-auto text-gray-400 mb-4" />
              <h3 className="text-lg font-semibold mb-2">אין תעודות</h3>
              <p className="text-muted-foreground">לא נמצאו תעודות התואמות את הסינון</p>
              {!showArchived && (
                <div className="text-center p-6">
                    <p className="text-gray-500 mb-4">צור {M.one} ראשונה כדי להתחיל</p>
                    <Button onClick={handleCreateNewCertificate}>
                      <Plus className="w-4 h-4 ml-2" />
                      צור {M.one} חדשה
                    </Button>
                  </div>
              )}
            </CardContent>
          </Card>
        )}

      </div>

      {/* סרגל פעולות תחתון במצב בחירה (נייד) — מעל ה-BottomNav */}
      {isMobile && selectMode && (
        <div className="fixed bottom-16 inset-x-0 z-40 bg-white/95 backdrop-blur border-t px-3 py-2.5 flex items-center gap-2 shadow-[0_-4px_12px_rgba(0,0,0,0.08)]">
          <span className="text-sm font-semibold text-gray-800 whitespace-nowrap">{selectedCertificates.size} נבחרו</span>
          <div className="flex flex-1 min-w-0 justify-end gap-1 [&>button]:flex-1 [&>button]:min-w-0 [&>button]:max-w-12 [&>button]:px-0">
            <Button size="sm" variant="outline" className="h-10 px-3.5" title="עדכון מחירים" aria-label="עדכון מחירים"
              disabled={selectedCertificates.size === 0} onClick={() => setBulkPriceOpen(true)}>
              <Tag className="w-4 h-4" />
            </Button>
            {!isPurchase && (
              <Button size="sm" variant="outline" className="h-10 px-3.5" title="תשלום לקוח" aria-label="תשלום לקוח"
                disabled={selectedCertificates.size === 0} onClick={() => openCustomerPayment((certificates || []).filter(c => selectedCertificates.has(c.id)))}>
                <Wallet className="w-4 h-4" />
              </Button>
            )}
            <Button size="sm" variant="outline" className="h-10 px-3.5" title="שתף"
              disabled={selectedCertificates.size === 0 || isSharing} onClick={handleBulkShare}>
              {isSharing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Share2 className="w-4 h-4" />}
            </Button>
            <Button size="sm" variant="outline" className="h-10 px-3.5" title="הדפס סיכום"
              disabled={selectedCertificates.size === 0} onClick={() => handleBulkPrint()}>
              <Printer className="w-4 h-4" />
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="sm" variant="outline" className="h-10 px-3.5" title="שנה סטטוס"
                  disabled={selectedCertificates.size === 0 || !!bulkProgress}>
                  <CheckCircle2 className="w-4 h-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" side="top">
                <DropdownMenuItem onClick={() => handleBulkStatusChange("completed")}>סמן הושלם</DropdownMenuItem>
                <DropdownMenuItem onClick={() => handleBulkStatusChange("shipped")}>סמן נשלח</DropdownMenuItem>
                <DropdownMenuItem onClick={() => handleBulkStatusChange("draft")}>החזר לטיוטה</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button size="sm" variant="outline" className="h-10 px-3.5 text-red-600" title="מחק"
              disabled={selectedCertificates.size === 0 || !!bulkProgress} onClick={handleBulkDelete}>
              <Trash2 className="w-4 h-4" />
            </Button>
            <Button size="sm" variant="ghost" className="h-10 px-3" onClick={exitSelectMode} title="סגור">
              <X className="w-5 h-5" />
            </Button>
          </div>
        </div>
      )}

      <BulkPriceDialog
        open={bulkPriceOpen}
        farmId={currentFarm?.id}
        certificates={bulkPriceOpen ? (Array.isArray(certificates) ? certificates : []).filter(c => selectedCertificates.has(c.id)) : []}
        certEntity={WeighingCertificate}
        itemEntity={WeighingItem}
        partyLabel={M.party}
        onClose={() => setBulkPriceOpen(false)}
        onSaved={() => { setBulkPriceOpen(false); loadData(); }}
      />

      {/* Simplified New certificate dialog */}
      <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
        {/* בנייד: החלון צמוד לראש המסך כדי שהמקלדת לא תכסה את הרשימה, ובלי פוקוס אוטומטי שפותח אותה */}
        <DialogContent
          className={isMobile ? "w-[95vw] max-w-[95vw] top-3 translate-y-0 max-h-[96dvh] overflow-y-auto gap-2 p-4 rounded-lg outline-none focus-visible:outline-none focus-visible:ring-0 data-[state=open]:slide-in-from-top-4 data-[state=closed]:slide-out-to-top-4" : "sm:max-w-lg"}
          onOpenAutoFocus={isMobile ? (e) => { e.preventDefault(); e.currentTarget?.focus?.(); } : undefined}
          dir="rtl">
          <DialogHeader>
            <DialogTitle>{M.one} חדשה</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleSubmit} className="space-y-4 pt-4">
              {isMobile ? (
                // Mobile - simplified version with only essentials
                <>
                  <div>
                    <Label className="text-base font-semibold">{M.party} *</Label>
                    <div className="mt-1">
                      <InlineEntityPicker
                        options={sortedCustomers}
                        value={formData.customer_id}
                        onValueChange={(value) => setFormData(prev => ({ ...prev, customer_id: value }))}
                        label={M.party}
                        searchPlaceholder={M.searchParty}
                        quickAdd={M.quickAdd}
                        quickAddInitial={isPurchase ? { is_farmer: true } : undefined}
                        farmId={currentFarm?.id}
                        onCreated={addCustomerToList}
                      />
                    </div>
                    {isPurchase && (
                      <p className={`text-xs mt-1.5 ${(customers || []).length ? "text-muted-foreground" : "text-amber-700"}`}>
                        {(customers || []).length
                          ? "מוצגים רק ספקים שסומנו כחקלאים."
                          : "אין עדיין ספקים שמסומנים כחקלאים. "}
                        <Link to={createPageUrl("Suppliers")} className="underline">לסימון בעמוד ספקים</Link>
                        {" "}· או הוסף חקלאי חדש עם ＋
                      </p>
                    )}
                  </div>
                  {isPurchase && (
                    <div>
                      <Label htmlFor="wc-supref">אסמכתא ספק (מס' ת.מ) — אם יש</Label>
                      <Input id="wc-supref" className="mt-1" dir="ltr" value={formData.supplier_reference || ""}
                        onChange={e => setFormData(prev => ({ ...prev, supplier_reference: e.target.value }))} placeholder="מס' תעודת המשלוח של הספק" />
                    </div>
                  )}

                  <div className="text-xs text-gray-500 bg-blue-50 p-3 rounded">
                    💡 פרטים נוספים (תאריך, רכב, נהג) ניתן להוסיף מאוחר יותר בעמוד התעודה
                  </div>
                </>
              ) : (
                // Desktop - full version with all fields
                <>
                  <div className="grid grid-cols-2 gap-4">
                      <div>
                          <Label>תאריך</Label>
                          <DateInput 
                            value={formData.date} 
                            onChange={e => setFormData({...formData, date: e.target.value})} 
                            required 
                          />
                      </div>
                      <div>
                          <Label>שעת הפקה</Label>
                          <Input 
                            type="time" 
                            value={formData.time} 
                            onChange={e => setFormData({...formData, time: e.target.value})}
                          />
                      </div>
                  </div>

                  <div>
                      <Label htmlFor="wc-customer">{M.partyName}</Label>
                      <EntitySelect searchable
                        id="wc-customer"
                        className="mt-1"
                        options={sortedCustomers}
                        value={formData.customer_id}
                        onValueChange={(value) => setFormData(prev => ({ ...prev, customer_id: value }))}
                        placeholder={M.pickParty}
                        quickAdd={M.quickAdd}
                      quickAddInitial={isPurchase ? { is_farmer: true } : undefined}
                        farmId={currentFarm?.id}
                        onCreated={addCustomerToList}
                        required
                      />
                      {isPurchase && !(customers || []).length && (
                        <p className="text-xs mt-1.5 text-amber-700">אין עדיין ספקים שמסומנים כחקלאים. <Link to={createPageUrl("Suppliers")} className="underline">לסימון בעמוד ספקים</Link> · או הוסף חקלאי חדש עם ＋</p>
                      )}
                  </div>
                  {isPurchase && (
                    <div>
                      <Label htmlFor="wc-supref-d">אסמכתא ספק (מס' ת.מ) — אם יש</Label>
                      <Input id="wc-supref-d" className="mt-1" dir="ltr" value={formData.supplier_reference || ""}
                        onChange={e => setFormData(prev => ({ ...prev, supplier_reference: e.target.value }))} placeholder="מס' תעודת המשלוח של הספק" />
                    </div>
                  )}

                  <div className="grid grid-cols-2 gap-4">
                      <div>
                          <Label>סוג רכב</Label>
                          <Select value={formData.vehicle_type} onValueChange={v => setFormData({...formData, vehicle_type: v})}>
                              <SelectTrigger><SelectValue /></SelectTrigger>
                              <SelectContent>
                                  <SelectItem value="truck">משאית</SelectItem>
                                  <SelectItem value="van">טנדר</SelectItem>
                                  <SelectItem value="pickup">רכב פתוח</SelectItem>
                                  <SelectItem value="trailer">קרוואן</SelectItem>
                              </SelectContent>
                          </Select>
                      </div>
                      <div>
                          <Label>מספר רכב</Label>
                          <Input 
                            value={formData.vehicle_number} 
                            onChange={e => setFormData({...formData, vehicle_number: e.target.value})}
                          />
                      </div>
                  </div>

                  <div>
                    <Label>שם הנהג</Label>
                    <Input 
                      value={formData.driver_name} 
                      onChange={e => setFormData({...formData, driver_name: e.target.value})}
                    />
                  </div>

                  <div>
                    <Label htmlFor="wc-notes">הערות</Label>
                    <Textarea id="wc-notes" rows={2} maxLength={1000} value={formData.notes || ""}
                      onChange={e => setFormData({...formData, notes: e.target.value})}
                      placeholder="לדוגמה: סחורה לקירור מיידי, להשאיר משטחים ריקים (אופציונלי)" />
                    <p className="text-xs text-muted-foreground mt-1">{M.notesHint}</p>
                  </div>
                </>
              )}
            
            <DialogFooter className="pt-4 gap-2 sm:gap-0">
              <Button type="button" variant="outline" onClick={() => setIsDialogOpen(false)}>
                ביטול
              </Button>
              <Button type="submit" className="bg-blue-600 hover:bg-blue-700">
                {isMobile ? "המשך" : "צור והמשך"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* פריסת תעודה נסתרת לצילום PDF בעת שיתוף */}
      {shareLayoutElement}

      {/* דוח תעודות פתוחות ללקוח */}
      <Dialog open={reportOpen} onOpenChange={(open) => { if (!open) { setReportOpen(false); resetReport(); } }}>
        <DialogContent className="max-w-3xl max-h-[92vh] overflow-y-auto" dir="rtl">
          <DialogHeader>
            <DialogTitle>{M.reportTitle}</DialogTitle>
          </DialogHeader>

          {/* בחירת סטטוס תעודות (אפשר כמה) */}
          <div>
            <Label className="text-sm font-semibold">סטטוס תעודות</Label>
            <div className="flex flex-wrap gap-2 mt-2" role="group" aria-label="סטטוס תעודות">
              {REPORT_STATUS_OPTIONS.map(([value, label]) => {
                const on = reportStatuses.includes(value);
                return (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={on}
                    onClick={() => toggleReportStatus(value)}
                    className={`min-h-[40px] px-3 rounded-xl border text-sm font-medium transition-colors inline-flex items-center gap-1.5 ${on ? 'bg-indigo-50 text-indigo-700 border-indigo-400' : 'bg-white text-gray-600 border-gray-200 hover:border-gray-300'}`}
                  >
                    <span className={`w-4 h-4 rounded border flex items-center justify-center text-[11px] leading-none ${on ? 'bg-indigo-600 border-indigo-600 text-white' : 'border-gray-300'}`}>{on ? '✓' : ''}</span>
                    {label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* טווח תאריכים */}
          <div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="report-from" className="text-sm font-semibold">מתאריך</Label>
                <DateInput id="report-from" value={reportRange.from} onChange={e => changeReportRange({ from: e.target.value })} className="mt-1" />
              </div>
              <div>
                <Label htmlFor="report-to" className="text-sm font-semibold">עד תאריך</Label>
                <DateInput id="report-to" value={reportRange.to} onChange={e => changeReportRange({ to: e.target.value })} className="mt-1" />
              </div>
            </div>
            {reportRange.from && reportRange.to && reportRange.from > reportRange.to && (
              <p role="alert" className="text-sm text-red-600 mt-1">תאריך ההתחלה מאוחר מתאריך הסיום</p>
            )}
            {hasReportRange && (
              <Button variant="ghost" size="sm" className="mt-1" onClick={() => changeReportRange({ from: '', to: '' })}>כל התקופה</Button>
            )}
          </div>

          {/* בחירת לקוח */}
          <div>
            <Label className="text-sm font-semibold">{isPurchase ? "בחר ספק" : "בחר לקוח"}</Label>
            {reportParties.length > 0 && (
              <Input
                type="search"
                value={reportSearch}
                onChange={(e) => setReportSearch(e.target.value)}
                placeholder={isPurchase ? "חיפוש ספק..." : "חיפוש לקוח..."}
                aria-label={isPurchase ? "חיפוש ספק" : "חיפוש לקוח"}
                className="mt-2"
              />
            )}
            <div className="flex flex-wrap gap-2 mt-2 max-h-48 overflow-y-auto">
              {shownReportParties.map(c => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => buildCustomerReport(c.id)}
                  className={`px-3 py-2 rounded-xl border text-sm font-medium transition-colors ${reportCustomerId === c.id ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-gray-700 border-gray-200 hover:border-gray-300'}`}
                >
                  {c.name}
                </button>
              ))}
              {shownReportParties.length === 0 && (
                <span className="text-sm text-gray-500">
                  {(customers || []).length === 0 ? M.noParties
                    : reportParties.length === 0 ? `אין ${isPurchase ? 'ספקים' : 'לקוחות'} עם תעודות בסטטוס${hasReportRange ? ' ובתאריכים שנבחרו' : ' שנבחר'}`
                    : 'לא נמצאו תוצאות לחיפוש'}
                </span>
              )}
            </div>
          </div>

          {reportBusy && (
            <div className="flex justify-center py-8">
              <Loader2 className="w-6 h-6 animate-spin text-blue-500" />
            </div>
          )}

          {reportData && !reportBusy && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <div role="radiogroup" aria-label="סידור הדוח" className="inline-flex rounded-xl border border-gray-200 bg-white p-0.5">
                  {[['product', 'לפי פריט'], ['day', 'לפי יום']].map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      role="radio"
                      aria-checked={reportMode === value}
                      onClick={() => setReportMode(value)}
                      className={`min-h-[40px] px-3 rounded-[10px] text-sm font-medium transition-colors ${reportMode === value ? 'bg-indigo-600 text-white' : 'text-gray-700 hover:bg-gray-100'}`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <Button onClick={shareReportPdf} disabled={reportSharing} className="flex-1 sm:flex-initial">
                  {reportSharing ? <Loader2 className="w-4 h-4 ml-2 animate-spin" /> : <Share2 className="w-4 h-4 ml-2" />}
                  שתף PDF
                </Button>
                <Button variant="outline" onClick={printReport} className="flex-1 sm:flex-initial">
                  <Printer className="w-4 h-4 ml-2" />
                  הדפס
                </Button>
              </div>

              {/* תצוגה מקדימה — היא גם מה שמצולם ל-PDF ומודפס */}
              <div className="border rounded-xl overflow-x-auto bg-white p-4">
                <div style={{ width: 'max-content', margin: '0 auto' }} ref={reportRef}>
                  <CustomerOpenReportLayout
                    customer={reportData.customer}
                    groups={reportData.groups}
                    productGroups={reportData.productGroups}
                    totals={reportData.totals}
                    range={reportData.range}
                    farmName={currentFarm?.name}
                    mode={reportMode}
                    title={reportStatusText(reportData.statuses || ['open']).title}
                    certsNoun={reportStatusText(reportData.statuses || ['open']).noun}
                    showStatus={!(reportData.statuses || ['open']).every(v => v === 'open')}
                  />
                </div>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>

      {!isPurchase && (
        <>
          <CustomerPaymentDialog
            open={!!customerPayment}
            onOpenChange={(o) => { if (!o) setCustomerPayment(null); }}
            farmId={currentFarm?.id}
            customers={sortedCustomers}
            defaultCustomerId={customerPayment?.customerId}
            preselectCertIds={customerPayment?.certIds}
            onSaved={() => { if (selectMode) exitSelectMode(); else setSelectedCertificates(new Set()); loadData(); }}
          />
          <CustomerPaymentsHistory
            open={paymentsHistoryOpen}
            onOpenChange={setPaymentsHistoryOpen}
            farmId={currentFarm?.id}
            onChanged={loadData}
          />
          <CustomerLedgerReport
            open={ledgerOpen}
            onOpenChange={setLedgerOpen}
            farmId={currentFarm?.id}
            farmName={currentFarm?.name}
            customers={sortedCustomers}
          />
        </>
      )}
    </div>
  );
}
