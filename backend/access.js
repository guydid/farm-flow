// Role policy shared by the REST API, the dedicated read routes and MCP.

const MANAGERS = ['owner', 'manager'];
const WRITERS = ['owner', 'manager', 'worker'];

// Staff and money records — not readable with the viewer role
const VIEWER_HIDDEN = new Set([
  'employees', 'employee_events', 'employee_logs', 'clock_workers', 'attendance_records', 'temp_worker_groups',
  'invoices', 'expenses', 'payments', 'customer_payments', 'cancelled_customer_payments',
  'leases', 'lease_payments', 'lease_invoices', 'meter_readings',
]);

// Field-worker accounts use one data-entry screen and get nothing beyond what it needs
const FIELD_READ = new Set([
  'farms', 'seedings', 'plots', 'plot_seedings', 'activity_types', 'varieties', 'crops', 'packaging', 'products', 'company_settings',
]);
const FIELD_CREATE = new Set(['harvests', 'activities']);

// `role` is the user's role in the farm that owns the record
function canReadEntity(user, role, entity) {
  if (user.is_admin) return true;
  if (user.field_worker) return FIELD_READ.has(entity);
  return !(role === 'viewer' && VIEWER_HIDDEN.has(entity));
}

// Routes (relative to /api) a field worker may call; record types are still checked on read
function fieldWorkerAllowed(method, path) {
  if (/^\/auth\//.test(path) || path === '/health') return true;
  if (method === 'POST') return path === '/batch' || FIELD_CREATE.has(path.slice(1));
  const m = path.match(/^\/([a-z_]+)(\/[A-Za-z0-9_-]+)?$/);
  return (method === 'GET' || method === 'HEAD') && !!m && FIELD_READ.has(m[1]);
}

module.exports = { MANAGERS, WRITERS, VIEWER_HIDDEN, canReadEntity, fieldWorkerAllowed };
