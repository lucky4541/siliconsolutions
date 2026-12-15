/** Every permission a role can be given. Shown as checkboxes in Settings → Roles. */
export const PERMISSIONS = [
  { group: "Dashboard", key: "dashboard.view", label: "See the dashboard (revenue, counts)" },
  { group: "Job sheets", key: "jobsheets.view", label: "View job sheets" },
  { group: "Job sheets", key: "jobsheets.manage", label: "Create and edit job sheets, update status" },
  { group: "Job sheets", key: "jobsheets.delete", label: "Delete job sheets" },
  { group: "Invoices", key: "invoices.view", label: "View service, sales and device invoices" },
  { group: "Invoices", key: "invoices.manage", label: "Create, edit and email invoices" },
  { group: "Invoices", key: "invoices.delete", label: "Delete invoices" },
  { group: "Invoices", key: "invoices.unlock", label: "Edit or delete locked (finalized) invoices" },
  { group: "Operations", key: "technician.panel", label: "Technician panel: see the repair queue, pick up and update jobs" },
  { group: "Operations", key: "vendor_repairs.manage", label: "Vendor repairs: send devices to vendors, mark returned, pay vendors" },
  { group: "Operations", key: "settlements.manage", label: "Partner settlements: receive partner payments and pay commission" },
  { group: "Inventory", key: "inventory.view", label: "View spare parts and products" },
  { group: "Inventory", key: "inventory.manage", label: "Add, edit, import and delete stock" },
  { group: "Customers", key: "customers.view", label: "View customers and their history" },
  { group: "Customers", key: "customers.manage", label: "Add, edit and delete customers" },
  { group: "Customers", key: "enquiries.manage", label: "Manage enquiries" },
  { group: "Sales leads", key: "leads.own", label: "Sales person: create own leads, share quotations, approve deals" },
  { group: "Sales leads", key: "leads.view_all", label: "See all sales leads" },
  { group: "Sales leads", key: "quotations.manage", label: "Prepare quotations and convert leads to job sheets" },
  { group: "Google reviews", key: "reviews.view", label: "See Google reviews and get review / removal alerts" },
  { group: "Google reviews", key: "reviews.manage", label: "Connect Google, choose locations, sync, reply and acknowledge alerts" },
  { group: "Admin", key: "reports.view", label: "Reports and sales commissions" },
  { group: "Admin", key: "catalog.manage", label: "Edit brands, models, problems and symptoms" },
  { group: "Admin", key: "settings.manage", label: "Change business settings, GST, numbering, terms and billing masters" },
  { group: "Admin", key: "users.manage", label: "Manage users and roles" },
] as const;

export type Permission = (typeof PERMISSIONS)[number]["key"];
export const PERMISSION_KEYS = PERMISSIONS.map((p) => p.key) as string[];

export const has = (perms: string[] | undefined, p: Permission) => !!perms && (perms.includes("*") || perms.includes(p));
