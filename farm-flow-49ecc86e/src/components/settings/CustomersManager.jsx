
import React, { useState, useEffect } from "react";
import { Customer } from "@/entities/all";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { DateInput } from "@/components/ui/date-input";
import { Plus, Edit, Trash2, Loader2 } from "lucide-react";
import { useToast } from "@/components/ui/use-toast";
import MavenIdBadge from "@/components/common/MavenIdBadge";
import MavenCustomersPush from "./MavenCustomersPush";
import { getToken } from "@/api/localClient";

export default function CustomersManager({ currentFarm }) {
  const [customers, setCustomers] = useState([]);
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [editingCustomer, setEditingCustomer] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const { toast } = useToast();

  const initialFormData = {
    name: "",
    identification: "",
    contact_person: "",
    phone: "",
    email: "",
    address: "",
    opening_balance: "",
    opening_balance_date: ""
  };
  const [formData, setFormData] = useState(initialFormData);

  useEffect(() => {
    loadCustomers();
  }, [currentFarm?.id]);

  // כפתור השליחה ל-Maven מוצג רק כשהחיבור פעיל ולמי שמורשה לשלוח (בעלים / מנהל)
  const [mavenReady, setMavenReady] = useState(false);
  useEffect(() => {
    let current = true;
    setMavenReady(false);
    if (!currentFarm?.id) return undefined;
    fetch(`${import.meta.env.VITE_API_URL || "/api"}/integrations/maven/config?farm_id=${encodeURIComponent(currentFarm.id)}`, { headers: { Authorization: `Bearer ${getToken()}` } })
      .then(r => (r.ok ? r.json() : null))
      .then(d => { if (current) setMavenReady(!!(d?.enabled && d.can_manage)); })
      .catch(() => { /* בלי החיבור הכפתור פשוט לא מוצג */ });
    return () => { current = false; };
  }, [currentFarm?.id]);

  const loadCustomers = async () => {
    if (!currentFarm?.id) {
      setCustomers([]);
      setIsLoading(false);
      return;
    }

    setIsLoading(true);
    try {
      const data = await Customer.list();
      
      // STRONG client-side filter
      const filtered = Array.isArray(data) 
        ? data.filter(item => item.farm_id === currentFarm.id)
        : [];
      
      setCustomers(filtered);
    } catch (error) {
      console.error("Failed to load customers:", error);
      toast({ title: "שגיאה", description: "טעינת הלקוחות נכשלה", variant: "destructive" });
      setCustomers([]);
    } finally {
      setIsLoading(false);
    }
  };

  const handleEdit = (item) => {
    setEditingCustomer(item);
    setFormData({
      name: item.name || "",
      identification: item.identification || "",
      contact_person: item.contact_person || "",
      phone: item.phone || "",
      email: item.email || "",
      address: item.address || "",
      opening_balance: item.opening_balance ? String(item.opening_balance) : "",
      opening_balance_date: item.opening_balance_date || ""
    });
    setIsDialogOpen(true);
  };

  const handleDelete = async (id) => {
    if (window.confirm("האם אתה בטוח שברצונך למחוק לקוח זה?")) {
      try {
        await Customer.delete(id);
        toast({ title: "הצלחה", description: "הלקוח נמחק בהצלחה" });
        loadCustomers();
      } catch (error) {
        console.error("Failed to delete customer:", error);
        toast({ title: "שגיאה", description: "מחיקת הלקוח נכשלה", variant: "destructive" });
      }
    }
  };

  const resetForm = () => {
    setEditingCustomer(null);
    setFormData(initialFormData);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!currentFarm) {
      toast({ title: "שגיאה", description: "לא נבחר משק פעיל", variant: "destructive" });
      return;
    }

    try {
      const ob = Math.round((parseFloat(formData.opening_balance) || 0) * 100) / 100;
      const dataToSave = { ...formData, opening_balance: ob, opening_balance_date: ob ? (formData.opening_balance_date || new Date().toISOString().slice(0, 10)) : "", farm_id: currentFarm.id };

      console.log('CustomersManager - Saving:', dataToSave);

      if (editingCustomer) {
        await Customer.update(editingCustomer.id, dataToSave);
        toast({ title: "הצלחה", description: "הלקוח עודכן בהצלחה" });
      } else {
        await Customer.create(dataToSave);
        toast({ title: "הצלחה", description: "הלקוח נוסף בהצלחה" });
      }

      setIsDialogOpen(false);
      resetForm();
      loadCustomers();
    } catch (error) {
      console.error("Failed to save customer:", error);
      toast({ title: "שגיאה", description: "שמירת הלקוח נכשלה", variant: "destructive" });
    }
  };

  if (!currentFarm) {
    return (
      <Card>
        <CardHeader><CardTitle>ניהול לקוחות</CardTitle></CardHeader>
        <CardContent>
          <p className="text-center py-4 text-gray-500">
            אנא בחר משק פעיל כדי לנהל לקוחות.
          </p>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="mt-4">
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
          <CardTitle>ניהול לקוחות</CardTitle>
          <div className="flex flex-wrap gap-2">
          {mavenReady && <MavenCustomersPush farmId={currentFarm.id} onDone={loadCustomers} />}
          <Button onClick={() => { resetForm(); setIsDialogOpen(true); }}>
            <Plus className="w-4 h-4 ml-2" /> הוסף לקוח
          </Button>
          </div>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="flex justify-center py-8">
              <Loader2 className="w-8 h-8 animate-spin text-blue-500" />
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>פעולות</TableHead>
                  <TableHead>טלפון</TableHead>
                  <TableHead>איש קשר</TableHead>
                  <TableHead>שם הלקוח</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {customers.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={4} className="text-center py-4">
                      אין לקוחות זמינים עבור משק זה.
                    </TableCell>
                  </TableRow>
                ) : (
                  customers.map(customer => (
                    <TableRow key={customer.id}>
                      <TableCell>
                        <div className="flex gap-2">
                          <Button variant="ghost" size="icon" aria-label="ערוך" onClick={() => handleEdit(customer)}>
                            <Edit className="w-4 h-4" />
                          </Button>
                          <Button variant="ghost" size="icon" aria-label="מחק" onClick={() => handleDelete(customer.id)}>
                            <Trash2 className="w-4 h-4 text-red-500" />
                          </Button>
                        </div>
                      </TableCell>
                      <TableCell>{customer.phone || '-'}</TableCell>
                      <TableCell>{customer.contact_person || '-'}</TableCell>
                      <TableCell className="font-medium">
                        {customer.name}
                        {(customer.maven_id || customer.identification) && (
                          <div className="flex flex-wrap items-center gap-1.5 mt-0.5 font-normal">
                            {customer.identification && <span className="text-xs text-gray-500">ח.פ <span dir="ltr">{customer.identification}</span></span>}
                            <MavenIdBadge id={customer.maven_id} />
                          </div>
                        )}
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Dialog open={isDialogOpen} onOpenChange={(open) => { if (!open) { setIsDialogOpen(false); resetForm(); } }}>
        <DialogContent dir="rtl">
          <DialogHeader>
            <DialogTitle>{editingCustomer ? 'עריכת לקוח' : 'הוספת לקוח'}</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleSubmit}>
            <div className="space-y-4 py-4">
              <div className="space-y-2">
                <Label htmlFor="name">שם הלקוח *</Label>
                <Input
                  id="name"
                  value={formData.name}
                  onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                  required
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor="identification">ח.פ / ת.ז (לחשבוניות)</Label>
                <Input id="identification" dir="ltr" value={formData.identification} onChange={(e) => setFormData({ ...formData, identification: e.target.value })} placeholder="אופציונלי" />
              </div>
              <div className="space-y-2">
                <Label htmlFor="contact_person">איש קשר</Label>
                <Input
                  id="contact_person"
                  value={formData.contact_person}
                  onChange={(e) => setFormData({ ...formData, contact_person: e.target.value })}
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="phone">טלפון</Label>
                  <Input
                    id="phone"
                    value={formData.phone}
                    onChange={(e) => setFormData({ ...formData, phone: e.target.value })}
                  />
                </div>

                <div className="space-y-2">
                  <Label htmlFor="email">אימייל</Label>
                  <Input
                    id="email"
                    type="email"
                    value={formData.email}
                    onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                  />
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="address">כתובת</Label>
                <Input
                  id="address"
                  value={formData.address}
                  onChange={(e) => setFormData({ ...formData, address: e.target.value })}
                />
              </div>

              <div className="rounded-lg border bg-gray-50 p-3 space-y-2">
                <div className="text-sm font-medium">יתרת פתיחה</div>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <Label htmlFor="opening_balance">סכום (₪)</Label>
                    <Input id="opening_balance" type="number" inputMode="decimal" step="0.01" dir="ltr"
                      value={formData.opening_balance}
                      onChange={(e) => setFormData({ ...formData, opening_balance: e.target.value })}
                      placeholder="0" />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="opening_balance_date">נכון לתאריך</Label>
                    <DateInput id="opening_balance_date" value={formData.opening_balance_date}
                      onChange={(e) => setFormData({ ...formData, opening_balance_date: e.target.value })} />
                  </div>
                </div>
                <p className="text-xs text-gray-500">חוב קודם של הלקוח (לפני המערכת). סכום שלילי = זכות ללקוח. אפשר לסגור את החוב ב"תשלום לקוח", והוא מופיע בדוח תנועות לקוח.</p>
              </div>
            </div>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => { setIsDialogOpen(false); resetForm(); }}>
                ביטול
              </Button>
              <Button type="submit">
                {editingCustomer ? 'עדכן' : 'הוסף'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
