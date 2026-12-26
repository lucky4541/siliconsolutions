-- Silicon Solutions service admin — PostgreSQL schema
-- Safe to run on an empty database. Money is stored as numeric(12,2).

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ───────────────────────── Roles & users ─────────────────────────
-- permissions holds keys such as 'jobsheets.manage' (see server/src/permissions.ts). '*' = everything.
CREATE TABLE IF NOT EXISTS roles (
  id          serial PRIMARY KEY,
  key         text NOT NULL UNIQUE,        -- stable id: 'super_admin', 'admin', 'staff', 'sales' or a slug
  name        text NOT NULL UNIQUE,
  description text NOT NULL DEFAULT '',
  permissions text[] NOT NULL DEFAULT '{}',
  is_system   boolean NOT NULL DEFAULT false, -- built-in roles can't be deleted
  created_at  timestamptz NOT NULL DEFAULT now()
);

INSERT INTO roles (key, name, description, permissions, is_system) VALUES
  ('super_admin', 'Super admin', 'Full access, including users, roles and settings', '{*}', true),
  ('admin', 'Admin', 'Runs the service center and prepares quotations',
    '{dashboard.view,jobsheets.view,jobsheets.manage,jobsheets.delete,invoices.view,invoices.manage,invoices.delete,inventory.view,inventory.manage,customers.view,customers.manage,enquiries.manage,reports.view,catalog.manage,leads.view_all,quotations.manage,invoices.unlock}', true),
  ('staff', 'Staff', 'Front desk and technicians: job sheets, invoices and stock',
    '{dashboard.view,jobsheets.view,jobsheets.manage,invoices.view,invoices.manage,inventory.view,inventory.manage,customers.view,customers.manage,enquiries.manage,leads.view_all}', true),
  ('sales', 'Sales person', 'Field sales: creates leads, shares quotations, approves deals', '{leads.own}', true)
ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS users (
  id              serial PRIMARY KEY,
  name            text NOT NULL,
  email           text NOT NULL UNIQUE,
  phone           text NOT NULL DEFAULT '',
  password_hash   text NOT NULL,          -- bcrypt; legacy MD5 hashes are upgraded on first login
  role_id         integer REFERENCES roles(id),
  commission_rate numeric(5,2) NOT NULL DEFAULT 0, -- % of invoice total for leads this user brings in
  is_active       boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now()
);
-- Upgrade databases created before roles existed
ALTER TABLE users ADD COLUMN IF NOT EXISTS role_id integer REFERENCES roles(id);
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone text NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS commission_rate numeric(5,2) NOT NULL DEFAULT 0;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'role') THEN
    UPDATE users SET role_id = (SELECT id FROM roles WHERE key = 'super_admin') WHERE role_id IS NULL AND role = 'admin';
    UPDATE users SET role_id = (SELECT id FROM roles WHERE key = 'staff') WHERE role_id IS NULL AND role = 'staff';
    ALTER TABLE users DROP COLUMN role;
  END IF;
END $$;

-- ───────────────────────── Settings (key/value) ─────────────────────────
CREATE TABLE IF NOT EXISTS settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────── Customers ─────────────────────────
CREATE TABLE IF NOT EXISTS customers (
  id         serial PRIMARY KEY,
  title      text NOT NULL DEFAULT '',
  name       text NOT NULL,
  phone      text NOT NULL,
  alt_phone  text NOT NULL DEFAULT '',
  email      text NOT NULL DEFAULT '',
  address    text NOT NULL DEFAULT '',
  state      text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS customers_phone_idx ON customers (phone);
CREATE INDEX IF NOT EXISTS customers_name_trgm ON customers USING gin (name gin_trgm_ops);

-- ───────────────────────── Catalog: brands, models, problems ─────────────────────────
CREATE TABLE IF NOT EXISTS brands (
  id           serial PRIMARY KEY,
  name         text NOT NULL UNIQUE,
  manufacturer text NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS device_models (
  id       serial PRIMARY KEY,
  brand_id integer REFERENCES brands(id) ON DELETE CASCADE,
  name     text NOT NULL
);
CREATE INDEX IF NOT EXISTS device_models_brand_idx ON device_models (brand_id);

CREATE TABLE IF NOT EXISTS problems (
  id   serial PRIMARY KEY,
  name text NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS symptoms (
  id         serial PRIMARY KEY,
  problem_id integer NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
  code       text NOT NULL DEFAULT '',
  name       text NOT NULL
);
CREATE INDEX IF NOT EXISTS symptoms_problem_idx ON symptoms (problem_id);

-- ───────────────────────── Job sheets ─────────────────────────
-- repair_status: 1 Open, 2 Work in progress, 3 Waiting for parts, 4 Waiting for customer approval,
--                5 Completed, 6 Non repairable, 7 Customer rejected, 8 In observation, 9 Return without repair
-- device_status: 1 Not delivered, 2 Delivered
CREATE TABLE IF NOT EXISTS jobsheets (
  id                 serial PRIMARY KEY,
  jobsheet_no        text NOT NULL UNIQUE,
  customer_id        integer REFERENCES customers(id) ON DELETE SET NULL,
  title              text NOT NULL DEFAULT '',
  customer_name      text NOT NULL DEFAULT '',
  phone              text NOT NULL DEFAULT '',
  alt_phone          text NOT NULL DEFAULT '',
  email              text NOT NULL DEFAULT '',
  address            text NOT NULL DEFAULT '',
  state              text NOT NULL DEFAULT '',
  service_type       text NOT NULL DEFAULT 'Walk-In',
  device_type        text NOT NULL DEFAULT '',
  brand              text NOT NULL DEFAULT '',
  model              text NOT NULL DEFAULT '',
  imei               text NOT NULL DEFAULT '',
  warranty_type      text NOT NULL DEFAULT '',
  device_config      text NOT NULL DEFAULT '',
  device_color       text NOT NULL DEFAULT '',
  estimated_cost     text NOT NULL DEFAULT '',     -- free text in legacy data ("Cost On Call")
  advance_paid       numeric(12,2) NOT NULL DEFAULT 0,
  expected_delivery  date,
  problems           text[] NOT NULL DEFAULT '{}',
  symptoms           text[] NOT NULL DEFAULT '{}',
  lock_type          text NOT NULL DEFAULT 'none' CHECK (lock_type IN ('none','pin','pattern')),
  lock_value         text NOT NULL DEFAULT '',
  accessories        text[] NOT NULL DEFAULT '{}',
  loaner_given       boolean NOT NULL DEFAULT false,
  loaner_brand       text NOT NULL DEFAULT '',
  loaner_imei        text NOT NULL DEFAULT '',
  remarks            text NOT NULL DEFAULT '',
  technician_remarks text NOT NULL DEFAULT '',
  repair_status      smallint NOT NULL DEFAULT 1 CHECK (repair_status BETWEEN 1 AND 9),
  device_status      smallint NOT NULL DEFAULT 1 CHECK (device_status IN (1,2)),
  invoiced           boolean NOT NULL DEFAULT false,
  rejection_reason   text NOT NULL DEFAULT '',
  review_status      text NOT NULL DEFAULT '',
  reference          text NOT NULL DEFAULT '',
  delivered_at       timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS jobsheets_customer_idx ON jobsheets (customer_id);
CREATE INDEX IF NOT EXISTS jobsheets_phone_idx ON jobsheets (phone);
CREATE INDEX IF NOT EXISTS jobsheets_status_idx ON jobsheets (repair_status, device_status);
CREATE INDEX IF NOT EXISTS jobsheets_created_idx ON jobsheets (created_at DESC);
CREATE INDEX IF NOT EXISTS jobsheets_imei_idx ON jobsheets (imei);

CREATE TABLE IF NOT EXISTS jobsheet_updates (
  id                 serial PRIMARY KEY,
  jobsheet_id        integer NOT NULL REFERENCES jobsheets(id) ON DELETE CASCADE,
  repair_status      smallint NOT NULL,
  device_status      smallint NOT NULL,
  remarks            text NOT NULL DEFAULT '',
  technician_remarks text NOT NULL DEFAULT '',
  user_id            integer REFERENCES users(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS jobsheet_updates_js_idx ON jobsheet_updates (jobsheet_id, created_at);

-- ───────────────────────── Inventory ─────────────────────────
CREATE TABLE IF NOT EXISTS spare_parts (
  id             serial PRIMARY KEY,
  part_code      text NOT NULL DEFAULT '',
  name           text NOT NULL,                  -- legacy "Spare_type"
  vendor         text NOT NULL DEFAULT '',
  batch_id       text NOT NULL DEFAULT '',
  brand          text NOT NULL DEFAULT '',
  model          text NOT NULL DEFAULT '',
  colour         text NOT NULL DEFAULT '',
  purchase_price numeric(12,2) NOT NULL DEFAULT 0,
  sale_price     numeric(12,2) NOT NULL DEFAULT 0,
  warranty       text NOT NULL DEFAULT '',
  quantity       integer NOT NULL DEFAULT 0,
  purchase_date  date,
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS products (
  id             serial PRIMARY KEY,
  name           text NOT NULL,
  batch_id       text NOT NULL DEFAULT '',
  brand          text NOT NULL DEFAULT '',
  model          text NOT NULL DEFAULT '',
  colour         text NOT NULL DEFAULT '',
  purchase_price numeric(12,2) NOT NULL DEFAULT 0,
  sale_price     numeric(12,2) NOT NULL DEFAULT 0,
  quantity       integer NOT NULL DEFAULT 0,
  purchase_date  date,
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────── Service invoices ─────────────────────────
-- All prices are GST-inclusive. subtotal = taxable value; total = amount payable.
CREATE TABLE IF NOT EXISTS service_invoices (
  id                 serial PRIMARY KEY,
  invoice_no         text NOT NULL UNIQUE,
  jobsheet_id        integer REFERENCES jobsheets(id) ON DELETE SET NULL,
  customer_id        integer REFERENCES customers(id) ON DELETE SET NULL,
  title              text NOT NULL DEFAULT '',
  customer_name      text NOT NULL DEFAULT '',
  phone              text NOT NULL DEFAULT '',
  email              text NOT NULL DEFAULT '',
  address            text NOT NULL DEFAULT '',
  state              text NOT NULL DEFAULT '',
  imei               text NOT NULL DEFAULT '',
  brand              text NOT NULL DEFAULT '',
  model              text NOT NULL DEFAULT '',
  swap_given         boolean NOT NULL DEFAULT false,
  swap_imei          text NOT NULL DEFAULT '',
  serial_no          text NOT NULL DEFAULT '',
  warranty           text NOT NULL DEFAULT '',
  service_charge     numeric(12,2) NOT NULL DEFAULT 0,
  discount           numeric(12,2) NOT NULL DEFAULT 0,
  subtotal           numeric(12,2) NOT NULL DEFAULT 0,
  cgst               numeric(12,2) NOT NULL DEFAULT 0,
  sgst               numeric(12,2) NOT NULL DEFAULT 0,
  igst               numeric(12,2) NOT NULL DEFAULT 0,
  total_gst          numeric(12,2) NOT NULL DEFAULT 0,
  total              numeric(12,2) NOT NULL DEFAULT 0,
  payment_method     text NOT NULL DEFAULT '',
  payment_status     text NOT NULL DEFAULT 'paid' CHECK (payment_status IN ('paid','pending')),
  email_sent         boolean NOT NULL DEFAULT false,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS service_invoices_created_idx ON service_invoices (created_at DESC);
CREATE INDEX IF NOT EXISTS service_invoices_jobsheet_idx ON service_invoices (jobsheet_id);
CREATE INDEX IF NOT EXISTS service_invoices_customer_idx ON service_invoices (customer_id);

CREATE TABLE IF NOT EXISTS service_invoice_items (
  id            serial PRIMARY KEY,
  invoice_id    integer NOT NULL REFERENCES service_invoices(id) ON DELETE CASCADE,
  spare_part_id integer REFERENCES spare_parts(id) ON DELETE SET NULL,
  name          text NOT NULL,
  price         numeric(12,2) NOT NULL DEFAULT 0,
  qty           integer NOT NULL DEFAULT 1,
  cgst          numeric(12,2) NOT NULL DEFAULT 0,
  sgst          numeric(12,2) NOT NULL DEFAULT 0,
  total         numeric(12,2) NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS service_invoice_items_inv_idx ON service_invoice_items (invoice_id);

-- ───────────────────────── Sales invoices ─────────────────────────
CREATE TABLE IF NOT EXISTS sales_invoices (
  id             serial PRIMARY KEY,
  invoice_no     text NOT NULL UNIQUE,
  invoice_date   date NOT NULL DEFAULT CURRENT_DATE,
  customer_id    integer REFERENCES customers(id) ON DELETE SET NULL,
  title          text NOT NULL DEFAULT '',
  customer_name  text NOT NULL DEFAULT '',
  phone          text NOT NULL DEFAULT '',
  email          text NOT NULL DEFAULT '',
  address        text NOT NULL DEFAULT '',
  state          text NOT NULL DEFAULT '',
  serial_no      text NOT NULL DEFAULT '',
  warranty       text NOT NULL DEFAULT '',
  discount       numeric(12,2) NOT NULL DEFAULT 0,
  subtotal       numeric(12,2) NOT NULL DEFAULT 0,
  cgst           numeric(12,2) NOT NULL DEFAULT 0,
  sgst           numeric(12,2) NOT NULL DEFAULT 0,
  igst           numeric(12,2) NOT NULL DEFAULT 0,
  total_gst      numeric(12,2) NOT NULL DEFAULT 0,
  total          numeric(12,2) NOT NULL DEFAULT 0,
  payment_method text NOT NULL DEFAULT '',
  payment_status text NOT NULL DEFAULT 'paid' CHECK (payment_status IN ('paid','pending')),
  email_sent     boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sales_invoices_date_idx ON sales_invoices (invoice_date DESC);
CREATE INDEX IF NOT EXISTS sales_invoices_customer_idx ON sales_invoices (customer_id);

CREATE TABLE IF NOT EXISTS sales_invoice_items (
  id         serial PRIMARY KEY,
  invoice_id integer NOT NULL REFERENCES sales_invoices(id) ON DELETE CASCADE,
  product_id integer REFERENCES products(id) ON DELETE SET NULL,
  name       text NOT NULL,
  price      numeric(12,2) NOT NULL DEFAULT 0,
  qty        integer NOT NULL DEFAULT 1,
  cgst       numeric(12,2) NOT NULL DEFAULT 0,
  sgst       numeric(12,2) NOT NULL DEFAULT 0,
  total      numeric(12,2) NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS sales_invoice_items_inv_idx ON sales_invoice_items (invoice_id);

-- ───────────────────────── Quick (device sale) invoices — legacy "doinvoices" ─────────────────────────
CREATE TABLE IF NOT EXISTS quick_invoices (
  id           serial PRIMARY KEY,
  invoice_no   text NOT NULL,
  invoice_date date,
  name         text NOT NULL DEFAULT '',
  phone        text NOT NULL DEFAULT '',
  address      text NOT NULL DEFAULT '',
  product      text NOT NULL DEFAULT '',
  imei         text NOT NULL DEFAULT '',
  rate         numeric(12,2) NOT NULL DEFAULT 0,
  cgst         numeric(12,2) NOT NULL DEFAULT 0,
  sgst         numeric(12,2) NOT NULL DEFAULT 0,
  amount_words text NOT NULL DEFAULT '',
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────── Enquiries ─────────────────────────
CREATE TABLE IF NOT EXISTS enquiries (
  id          serial PRIMARY KEY,
  name        text NOT NULL,
  phone       text NOT NULL DEFAULT '',
  email       text NOT NULL DEFAULT '',
  enquiry     text NOT NULL DEFAULT '',
  approx_cost numeric(12,2) NOT NULL DEFAULT 0,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','served','not_served')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────── Sales leads & quotations ─────────────────────────
-- status flow:
--   new → quoted (admin sent quote to sales) → shared (sales sent link to customer)
--   → customer_approved | customer_rejected | revision (customer or sales asked for changes → back to admin)
--   → approved (sales approved the deal to admin) → pickup (device on its way) → in_service (job sheet created)
--   → completed (job sheet delivered and invoiced, or marked completed after delivery)
--   closed = rejected / cancelled
CREATE TABLE IF NOT EXISTS leads (
  id                  serial PRIMARY KEY,
  lead_no             text NOT NULL UNIQUE,
  sales_user_id       integer REFERENCES users(id) ON DELETE SET NULL,
  customer_id         integer REFERENCES customers(id) ON DELETE SET NULL,
  title               text NOT NULL DEFAULT '',
  customer_name       text NOT NULL,
  phone               text NOT NULL,
  alt_phone           text NOT NULL DEFAULT '',
  email               text NOT NULL DEFAULT '',
  address             text NOT NULL DEFAULT '',
  state               text NOT NULL DEFAULT '',
  device_type         text NOT NULL DEFAULT '',
  brand               text NOT NULL DEFAULT '',
  model               text NOT NULL DEFAULT '',
  imei                text NOT NULL DEFAULT '',
  device_color        text NOT NULL DEFAULT '',
  problems            text[] NOT NULL DEFAULT '{}',
  description         text NOT NULL DEFAULT '',
  expected_price      numeric(12,2),
  status              text NOT NULL DEFAULT 'new' CHECK (status IN
                        ('new','quoted','shared','customer_approved','customer_rejected','revision','approved','pickup','in_service','completed','closed')),
  close_reason        text NOT NULL DEFAULT '',
  pickup_mode         text CHECK (pickup_mode IN ('sales','customer')),
  pickup_note         text NOT NULL DEFAULT '',
  jobsheet_id         integer REFERENCES jobsheets(id) ON DELETE SET NULL,
  approved_at         timestamptz,
  received_at         timestamptz,
  received_by         integer REFERENCES users(id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS leads_status_idx ON leads (status);
CREATE INDEX IF NOT EXISTS leads_sales_idx ON leads (sales_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS lead_photos (
  id         serial PRIMARY KEY,
  lead_id    integer NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  data       text NOT NULL,                 -- resized JPEG as a data URL
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lead_photos_lead_idx ON lead_photos (lead_id);

CREATE TABLE IF NOT EXISTS quotations (
  id              serial PRIMARY KEY,
  lead_id         integer NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  version         integer NOT NULL,
  items           jsonb NOT NULL DEFAULT '[]',   -- [{name, price, qty, total, ref_id}]
  service_charge  numeric(12,2) NOT NULL DEFAULT 0,
  discount        numeric(12,2) NOT NULL DEFAULT 0,
  subtotal        numeric(12,2) NOT NULL DEFAULT 0,
  cgst            numeric(12,2) NOT NULL DEFAULT 0,
  sgst            numeric(12,2) NOT NULL DEFAULT 0,
  igst            numeric(12,2) NOT NULL DEFAULT 0,
  total_gst       numeric(12,2) NOT NULL DEFAULT 0,
  total           numeric(12,2) NOT NULL DEFAULT 0,
  valid_until     date,
  ready_in_days   integer,
  warranty        text NOT NULL DEFAULT '',
  note            text NOT NULL DEFAULT '',
  -- active → customer_approved / customer_rejected / revision; superseded when a newer version is sent
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active','customer_approved','customer_rejected','revision','superseded')),
  public_token    text NOT NULL UNIQUE,
  customer_note   text NOT NULL DEFAULT '',
  customer_decided_at timestamptz,
  viewed_at       timestamptz,
  created_by      integer REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (lead_id, version)
);

CREATE TABLE IF NOT EXISTS lead_events (
  id         serial PRIMARY KEY,
  lead_id    integer NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  type       text NOT NULL,
  message    text NOT NULL DEFAULT '',
  actor      text NOT NULL DEFAULT '',     -- user name, or 'Customer'
  user_id    integer REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lead_events_lead_idx ON lead_events (lead_id, created_at);

ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS lead_id integer REFERENCES leads(id) ON DELETE SET NULL;

-- Private customer tracking link per job sheet (QR code on the printed job sheet)
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS track_token text;
UPDATE jobsheets SET track_token = substr(md5(random()::text || id::text || clock_timestamp()::text) || md5(random()::text), 1, 32)
  WHERE track_token IS NULL;
ALTER TABLE jobsheets ALTER COLUMN track_token SET DEFAULT substr(md5(random()::text || clock_timestamp()::text) || md5(random()::text), 1, 32);
ALTER TABLE jobsheets ALTER COLUMN track_token SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS jobsheets_track_token_idx ON jobsheets (track_token);

-- 'completed' stage (added later): upgrade the status check and close leads whose job is already done
ALTER TABLE leads ADD COLUMN IF NOT EXISTS completed_at timestamptz;
ALTER TABLE leads DROP CONSTRAINT IF EXISTS leads_status_check;
ALTER TABLE leads ADD CONSTRAINT leads_status_check CHECK (status IN
  ('new','quoted','shared','customer_approved','customer_rejected','revision','approved','pickup','in_service','completed','closed'));
UPDATE leads l SET status = 'completed', completed_at = now(), updated_at = now()
FROM jobsheets j WHERE j.id = l.jobsheet_id AND l.status = 'in_service' AND j.device_status = 2 AND j.invoiced;

-- ───────────────────────── In-app notifications ─────────────────────────
CREATE TABLE IF NOT EXISTS notifications (
  id         serial PRIMARY KEY,
  user_id    integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      text NOT NULL,
  body       text NOT NULL DEFAULT '',
  link       text NOT NULL DEFAULT '',
  read_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications (user_id, created_at DESC);

-- ───────────────────────── Default settings ─────────────────────────
INSERT INTO settings (key, value) VALUES
  ('company', '{"name":"SILICON SOLUTIONS","address":"Akshay complex, No-6 & 7, 16th Main Rd, BTM 2nd Stage, Bengaluru, Karnataka 560076","phone":"080-49715009","whatsapp":"9886092060","email":"","website":"www.siliconmobiles.com","gstin":"","state":"Karnataka"}'),
  ('tax', '{"gstRate":18}'),
  ('numbering', '{"jobsheetPrefix":"SS/SER/","salesPrefix":"SS/SLI/","servicePrefix":"SM/","leadPrefix":"SS/LD/","digits":7}'),
  ('terms', '{"jobsheet":"","service":"","sale":"","slip":"I have handed over the above device for service and agree to the terms & conditions printed on the job sheet. Please bring this slip when collecting the device."}')
ON CONFLICT (key) DO NOTHING;

-- ───────────────────────── Job sheet extras: intake ─────────────────────────
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS identifier_type   text NOT NULL DEFAULT 'IMEI';
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS data_loss_consent boolean NOT NULL DEFAULT false;
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS accessory_serials jsonb NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS jobsheets_imei_idx ON jobsheets (lower(imei)) WHERE imei <> '';

-- ───────────────────────── Job sheet extras: engineer workflow ─────────────────────────
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS diagnosis          text NOT NULL DEFAULT '';
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS repair_action      text NOT NULL DEFAULT '';
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS repair_category    text[] NOT NULL DEFAULT '{}';
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS awaiting_reason    text NOT NULL DEFAULT '';
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS closure_reason     text NOT NULL DEFAULT '';
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS engineer_id        integer REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS repair_outsourced  boolean NOT NULL DEFAULT false;
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS vendor_name        text NOT NULL DEFAULT '';
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS vendor_cost        numeric(12,2) NOT NULL DEFAULT 0;
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS final_amount       numeric(12,2);
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS ready_for_handover boolean NOT NULL DEFAULT false;

-- Parts used on a job. "own_inventory" parts are taken out of stock when added and put back when removed.
CREATE TABLE IF NOT EXISTS jobsheet_parts (
  id            serial PRIMARY KEY,
  jobsheet_id   integer NOT NULL REFERENCES jobsheets(id) ON DELETE CASCADE,
  spare_part_id integer REFERENCES spare_parts(id) ON DELETE SET NULL,
  name          text NOT NULL,
  qty           integer NOT NULL DEFAULT 1 CHECK (qty > 0),
  source        text NOT NULL DEFAULT 'own_inventory'
                CHECK (source IN ('own_inventory','local_market','customer_supplied','repaired_existing')),
  supplier      text NOT NULL DEFAULT '',
  cost          numeric(12,2) NOT NULL DEFAULT 0,   -- purchase cost per unit (internal, never printed)
  price         numeric(12,2) NOT NULL DEFAULT 0,   -- selling price per unit incl. GST
  bill_customer boolean NOT NULL DEFAULT true,
  warranty      text NOT NULL DEFAULT '',
  hsn           text NOT NULL DEFAULT '',
  gst_rate      numeric(5,2),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS jobsheet_parts_js_idx ON jobsheet_parts (jobsheet_id);

-- ───────────────────────── Billing masters ─────────────────────────
CREATE TABLE IF NOT EXISTS hsn_codes (
  id          serial PRIMARY KEY,
  code        text NOT NULL UNIQUE,
  description text NOT NULL DEFAULT '',
  type        text NOT NULL DEFAULT 'HSN' CHECK (type IN ('HSN','SAC')),
  gst_rate    numeric(5,2) NOT NULL DEFAULT 18,
  active      boolean NOT NULL DEFAULT true
);
CREATE TABLE IF NOT EXISTS billing_services (
  id       serial PRIMARY KEY,
  name     text NOT NULL,
  code     text NOT NULL DEFAULT '',
  hsn      text NOT NULL DEFAULT '',
  gst_rate numeric(5,2) NOT NULL DEFAULT 18,
  rate     numeric(12,2) NOT NULL DEFAULT 0,
  unit     text NOT NULL DEFAULT 'Nos',
  warranty text NOT NULL DEFAULT '',
  active   boolean NOT NULL DEFAULT true
);
CREATE TABLE IF NOT EXISTS payment_modes (
  id     serial PRIMARY KEY,
  name   text NOT NULL UNIQUE,
  active boolean NOT NULL DEFAULT true,
  sort   integer NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS warranties (
  id   serial PRIMARY KEY,
  name text NOT NULL UNIQUE,
  days integer NOT NULL DEFAULT 0,
  sort integer NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS units (
  id   serial PRIMARY KEY,
  name text NOT NULL UNIQUE
);
-- Invoice number series. {FY} in the prefix becomes the financial year: SM/{FY}/ -> SM/26-27/
CREATE TABLE IF NOT EXISTS invoice_series (
  id          serial PRIMARY KEY,
  kind        text NOT NULL CHECK (kind IN ('service','sales')),
  name        text NOT NULL,
  prefix      text NOT NULL,
  next_number integer NOT NULL DEFAULT 1,
  digits      integer NOT NULL DEFAULT 7 CHECK (digits BETWEEN 1 AND 12),
  active      boolean NOT NULL DEFAULT true,
  is_default  boolean NOT NULL DEFAULT false
);

INSERT INTO payment_modes (name, sort) VALUES ('UPI',1),('CASH',2),('CARD',3),('GPAY',4),('PHONEPE',5),('PAYTM',6),('BANK TRANSFER',7)
ON CONFLICT (name) DO NOTHING;
INSERT INTO warranties (name, days, sort) VALUES ('No Warranty',0,1),('30 Days',30,2),('60 Days',60,3),('90 Days',90,4),('180 Days',180,5),('One Year',365,6)
ON CONFLICT (name) DO NOTHING;
INSERT INTO units (name) VALUES ('Nos'),('Pcs'),('Set'),('Hrs') ON CONFLICT (name) DO NOTHING;
INSERT INTO hsn_codes (code, description, type, gst_rate) VALUES
  ('998729', 'Maintenance and repair of telecom equipment / mobile phones', 'SAC', 18),
  ('85177900', 'Parts of mobile phones (display, battery, board)', 'HSN', 18),
  ('85171300', 'Smartphones', 'HSN', 18)
ON CONFLICT (code) DO NOTHING;
INSERT INTO billing_services (name, code, hsn, gst_rate, rate, warranty)
SELECT * FROM (VALUES ('Service charge','SRV-01','998729',18::numeric,0::numeric,'30 Days'),
                      ('Software / flashing','SRV-02','998729',18,500,'No Warranty'),
                      ('Inspection / diagnosis charge','SRV-03','998729',18,300,'No Warranty')) v
WHERE NOT EXISTS (SELECT 1 FROM billing_services);
-- Default series copied from the numbering settings, so numbers continue exactly as before.
INSERT INTO invoice_series (kind, name, prefix, digits, is_default)
SELECT 'service', 'Service invoice', COALESCE(value->>'servicePrefix','SM/') || '{FY}/', COALESCE((value->>'digits')::int, 7), true
FROM settings WHERE key = 'numbering' AND NOT EXISTS (SELECT 1 FROM invoice_series WHERE kind = 'service');
INSERT INTO invoice_series (kind, name, prefix, digits, is_default)
SELECT 'sales', 'Sales invoice', COALESCE(value->>'salesPrefix','SS/SLI/'), COALESCE((value->>'digits')::int, 7), true
FROM settings WHERE key = 'numbering' AND NOT EXISTS (SELECT 1 FROM invoice_series WHERE kind = 'sales');

ALTER TABLE spare_parts ADD COLUMN IF NOT EXISTS hsn text NOT NULL DEFAULT '';
ALTER TABLE spare_parts ADD COLUMN IF NOT EXISTS gst_rate numeric(5,2);
ALTER TABLE products    ADD COLUMN IF NOT EXISTS hsn text NOT NULL DEFAULT '';
ALTER TABLE products    ADD COLUMN IF NOT EXISTS gst_rate numeric(5,2);

-- ───────────────────────── Invoice extras ─────────────────────────
ALTER TABLE service_invoices ADD COLUMN IF NOT EXISTS invoice_date date;
UPDATE service_invoices SET invoice_date = (created_at AT TIME ZONE 'Asia/Kolkata')::date WHERE invoice_date IS NULL;
ALTER TABLE service_invoices ALTER COLUMN invoice_date SET DEFAULT CURRENT_DATE;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['service_invoices','sales_invoices'] LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS series_id integer REFERENCES invoice_series(id) ON DELETE SET NULL', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS extra_discount numeric(12,2) NOT NULL DEFAULT 0', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS round_off numeric(12,2) NOT NULL DEFAULT 0', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS terms text', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS locked boolean NOT NULL DEFAULT false', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS line_mode boolean NOT NULL DEFAULT false', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['service_invoice_items','sales_invoice_items'] LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS item_type text NOT NULL DEFAULT %L', t, 'part');
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS hsn text NOT NULL DEFAULT %L', t, '');
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS gst_rate numeric(5,2)', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS discount numeric(12,2) NOT NULL DEFAULT 0', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS warranty text NOT NULL DEFAULT %L', t, '');
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS unit text NOT NULL DEFAULT %L', t, 'Nos');
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS taxable numeric(12,2)', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS igst numeric(12,2) NOT NULL DEFAULT 0', t);
  END LOOP;
END $$;
ALTER TABLE service_invoice_items ADD COLUMN IF NOT EXISTS job_part_id integer REFERENCES jobsheet_parts(id) ON DELETE SET NULL;

-- Only one default series per kind
CREATE OR REPLACE FUNCTION invoice_series_one_default() RETURNS trigger AS $$
BEGIN
  IF NEW.is_default THEN
    UPDATE invoice_series SET is_default = false WHERE kind = NEW.kind AND id <> NEW.id AND is_default;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS invoice_series_one_default ON invoice_series;
CREATE TRIGGER invoice_series_one_default AFTER INSERT OR UPDATE OF is_default ON invoice_series
  FOR EACH ROW EXECUTE FUNCTION invoice_series_one_default();

-- One-time upgrades (each runs once, so later role edits are kept)
CREATE TABLE IF NOT EXISTS schema_upgrades (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_upgrades WHERE name = 'admin_invoices_unlock') THEN
    UPDATE roles SET permissions = array_append(permissions, 'invoices.unlock')
    WHERE key = 'admin' AND NOT ('invoices.unlock' = ANY(permissions));
    INSERT INTO schema_upgrades (name) VALUES ('admin_invoices_unlock');
  END IF;
END $$;
ALTER TABLE jobsheet_updates ADD COLUMN IF NOT EXISTS ready_for_handover boolean NOT NULL DEFAULT false;

-- ───────────────────────── B2B: call types, partners, corporate clients, lead sources ─────────────────────────
-- Partners are dealers, freelancers and account managers who bring devices in.
CREATE TABLE IF NOT EXISTS partners (
  id             serial PRIMARY KEY,
  partner_code   text NOT NULL DEFAULT '',
  partner_type   text NOT NULL DEFAULT 'Dealer' CHECK (partner_type IN ('Dealer','Freelancer','Account Manager')),
  company_name   text NOT NULL,
  contact_person text NOT NULL DEFAULT '',
  mobile         text NOT NULL DEFAULT '',
  whatsapp       text NOT NULL DEFAULT '',
  email          text NOT NULL DEFAULT '',
  address        text NOT NULL DEFAULT '',
  state          text NOT NULL DEFAULT '',
  gstin          text NOT NULL DEFAULT '',
  pan            text NOT NULL DEFAULT '',
  remarks        text NOT NULL DEFAULT '',
  active         boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION partners_code() RETURNS trigger AS $$
BEGIN
  IF NEW.partner_code = '' THEN NEW.partner_code := 'SSP' || lpad(NEW.id::text, 4, '0'); END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS partners_code ON partners;
CREATE TRIGGER partners_code BEFORE INSERT ON partners FOR EACH ROW EXECUTE FUNCTION partners_code();

CREATE TABLE IF NOT EXISTS clients (
  id             serial PRIMARY KEY,
  client_name    text NOT NULL,
  client_type    text NOT NULL DEFAULT 'Corporate' CHECK (client_type IN ('Corporate','Individual')),
  contact_person text NOT NULL DEFAULT '',
  contact_no     text NOT NULL DEFAULT '',
  email          text NOT NULL DEFAULT '',
  address        text NOT NULL DEFAULT '',
  state          text NOT NULL DEFAULT '',
  gstin          text NOT NULL DEFAULT '',
  active         boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS client_branches (
  id             serial PRIMARY KEY,
  client_id      integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  branch_name    text NOT NULL,
  contact_person text NOT NULL DEFAULT '',
  contact_no     text NOT NULL DEFAULT '',
  address        text NOT NULL DEFAULT '',
  state          text NOT NULL DEFAULT '',
  gst_type       text NOT NULL DEFAULT 'client' CHECK (gst_type IN ('client','branch')),  -- bill on the client's GSTIN or the branch's own
  gstin          text NOT NULL DEFAULT '',
  active         boolean NOT NULL DEFAULT true
);
CREATE INDEX IF NOT EXISTS client_branches_client_idx ON client_branches (client_id);

CREATE TABLE IF NOT EXISTS lead_sources (
  id   serial PRIMARY KEY,
  name text NOT NULL UNIQUE,
  sort integer NOT NULL DEFAULT 0
);
INSERT INTO lead_sources (name, sort) VALUES ('Walk-In',1),('Google',2),('Facebook',3),('Instagram',4),('Friend',5),('Repeat Customer',6),('Brand website / careline',7)
ON CONFLICT (name) DO NOTHING;

ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS call_type        text NOT NULL DEFAULT 'Direct Walk-In';
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS partner_id       integer REFERENCES partners(id) ON DELETE SET NULL;
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS client_id        integer REFERENCES clients(id) ON DELETE SET NULL;
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS client_branch_id integer REFERENCES client_branches(id) ON DELETE SET NULL;

-- Invoices: who is billed (customer, dealer, corporate branch) and their GSTIN
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['service_invoices','sales_invoices'] LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS gstin text NOT NULL DEFAULT %L', t, '');
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS partner_id integer REFERENCES partners(id) ON DELETE SET NULL', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS client_id integer REFERENCES clients(id) ON DELETE SET NULL', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS client_branch_id integer REFERENCES client_branches(id) ON DELETE SET NULL', t);
  END LOOP;
  -- Where each invoice part came from (stock moves only for own inventory) and what it cost us
  FOREACH t IN ARRAY ARRAY['service_invoice_items','sales_invoice_items'] LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT %L', t, 'own_inventory');
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS supplier text NOT NULL DEFAULT %L', t, '');
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS cost numeric(12,2) NOT NULL DEFAULT 0', t);
  END LOOP;
END $$;

-- ───────────────────────── Part sources (Inventory → Part sources) ─────────────────────────
-- behaviour: stock    = taken out of your inventory (and put back if removed)
--            purchase = bought for this job (supplier + cost), no stock change
--            free     = customer supplied / repaired existing, no cost, no stock change
CREATE TABLE IF NOT EXISTS part_sources (
  id           serial PRIMARY KEY,
  code         text NOT NULL DEFAULT '' ,
  name         text NOT NULL,
  behaviour    text NOT NULL DEFAULT 'purchase' CHECK (behaviour IN ('stock','purchase','free')),
  ask_supplier boolean NOT NULL DEFAULT true,
  active       boolean NOT NULL DEFAULT true,
  sort         integer NOT NULL DEFAULT 0
);
CREATE OR REPLACE FUNCTION part_sources_code() RETURNS trigger AS $$
BEGIN
  IF NEW.code = '' THEN
    NEW.code := trim(both '_' from regexp_replace(lower(NEW.name), '[^a-z0-9]+', '_', 'g'));
    IF NEW.code = '' OR EXISTS (SELECT 1 FROM part_sources WHERE code = NEW.code) THEN NEW.code := NEW.code || '_' || NEW.id; END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS part_sources_code ON part_sources;
CREATE TRIGGER part_sources_code BEFORE INSERT ON part_sources FOR EACH ROW EXECUTE FUNCTION part_sources_code();
CREATE UNIQUE INDEX IF NOT EXISTS part_sources_code_idx ON part_sources (code);
INSERT INTO part_sources (code, name, behaviour, ask_supplier, sort) VALUES
  ('own_inventory', 'Own inventory', 'stock', false, 1),
  ('local_market', 'Local market', 'purchase', true, 2),
  ('customer_supplied', 'Customer supplied', 'free', false, 3),
  ('repaired_existing', 'Repaired existing', 'free', false, 4)
ON CONFLICT (code) DO NOTHING;

-- Sources are now a list, so the fixed check goes; each row remembers whether it took stock.
ALTER TABLE jobsheet_parts DROP CONSTRAINT IF EXISTS jobsheet_parts_source_check;
ALTER TABLE jobsheet_parts ADD COLUMN IF NOT EXISTS from_stock boolean;
UPDATE jobsheet_parts SET from_stock = (source = 'own_inventory' AND spare_part_id IS NOT NULL) WHERE from_stock IS NULL;
ALTER TABLE jobsheet_parts ALTER COLUMN from_stock SET DEFAULT false;
ALTER TABLE jobsheet_parts ALTER COLUMN from_stock SET NOT NULL;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['service_invoice_items','sales_invoice_items'] LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS from_stock boolean', t);
  END LOOP;
END $$;
UPDATE service_invoice_items SET from_stock = (item_type IN ('part','product') AND job_part_id IS NULL AND source = 'own_inventory') WHERE from_stock IS NULL;
UPDATE sales_invoice_items SET from_stock = (item_type IN ('part','product') AND source = 'own_inventory') WHERE from_stock IS NULL;
ALTER TABLE service_invoice_items ALTER COLUMN from_stock SET DEFAULT false;
ALTER TABLE sales_invoice_items ALTER COLUMN from_stock SET DEFAULT false;

-- ───────────────────────── Inventory module ─────────────────────────
CREATE TABLE IF NOT EXISTS inventory_categories (
  id       serial PRIMARY KEY,
  name     text NOT NULL UNIQUE,
  code     text NOT NULL DEFAULT '',          -- used in part codes, e.g. TDM in NOK-001-TDM
  hsn      text NOT NULL DEFAULT '',          -- default HSN for parts in this category
  gst_rate numeric(5,2),                      -- default GST %, blank = business default
  active   boolean NOT NULL DEFAULT true
);
INSERT INTO inventory_categories (name, code, hsn) VALUES
  ('Display / touch', 'DIS', '85177900'), ('Battery', 'BAT', '85076000'), ('Camera', 'CAM', '85177900'),
  ('Speaker / mic', 'SPK', '85177900'), ('Charging port / flex', 'CHG', '85177900'), ('Back panel / housing', 'BKP', '85177900'),
  ('Accessories', 'ACC', '85044030')
ON CONFLICT (name) DO NOTHING;

ALTER TABLE brands ADD COLUMN IF NOT EXISTS code text NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS brand_sequences (brand text PRIMARY KEY, last_seq integer NOT NULL DEFAULT 0);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['spare_parts','products'] LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS category_id integer REFERENCES inventory_categories(id) ON DELETE SET NULL', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS model_number text NOT NULL DEFAULT %L', t, '');
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS min_stock integer NOT NULL DEFAULT 2', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS avg_cost numeric(12,2)', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now()', t);
    EXECUTE format('UPDATE %I SET avg_cost = purchase_price WHERE avg_cost IS NULL', t);
  END LOOP;
END $$;
ALTER TABLE products ADD COLUMN IF NOT EXISTS part_code text NOT NULL DEFAULT '';

-- Every change to stock, with stock before and after and what caused it.
CREATE TABLE IF NOT EXISTS stock_movements (
  id         bigserial PRIMARY KEY,
  item_kind  text NOT NULL CHECK (item_kind IN ('spare','product')),
  item_id    integer NOT NULL,
  movement   text NOT NULL,            -- OPENING, PURCHASE, PURCHASE_REVERSAL, JOB_ISSUE, JOB_RETURN, INVOICE, INVOICE_REVERSAL, ADJUSTMENT
  qty        integer NOT NULL,         -- signed: + in, − out
  before_qty integer NOT NULL,
  after_qty  integer NOT NULL,
  unit_cost  numeric(12,2),
  ref_type   text NOT NULL DEFAULT '',  -- purchase, jobsheet, service_invoice, sales_invoice, adjustment
  ref_id     integer,
  ref_no     text NOT NULL DEFAULT '',
  remarks    text NOT NULL DEFAULT '',
  user_id    integer REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS stock_movements_item_idx ON stock_movements (item_kind, item_id, created_at DESC);
CREATE INDEX IF NOT EXISTS stock_movements_time_idx ON stock_movements (created_at DESC);

-- Purchases (stock in from a vendor)
CREATE TABLE IF NOT EXISTS purchases (
  id                  serial PRIMARY KEY,
  purchase_no         text NOT NULL UNIQUE,
  purchase_date       date NOT NULL DEFAULT CURRENT_DATE,
  vendor              text NOT NULL,
  vendor_invoice_no   text NOT NULL DEFAULT '',
  vendor_invoice_date date,
  remarks             text NOT NULL DEFAULT '',
  total               numeric(12,2) NOT NULL DEFAULT 0,
  user_id             integer REFERENCES users(id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS purchase_items (
  id              serial PRIMARY KEY,
  purchase_id     integer NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
  item_kind       text NOT NULL CHECK (item_kind IN ('spare','product')),
  item_id         integer NOT NULL,
  name            text NOT NULL,
  qty             integer NOT NULL CHECK (qty > 0),
  cost            numeric(12,2) NOT NULL DEFAULT 0,
  sale_price      numeric(12,2) NOT NULL DEFAULT 0,
  vendor_warranty text NOT NULL DEFAULT '',
  total           numeric(12,2) NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS purchase_items_purchase_idx ON purchase_items (purchase_id);

-- Stock adjustments (physical count)
CREATE TABLE IF NOT EXISTS stock_adjustments (
  id         serial PRIMARY KEY,
  adj_no     text NOT NULL UNIQUE,
  adj_date   date NOT NULL DEFAULT CURRENT_DATE,
  reason     text NOT NULL,
  remarks    text NOT NULL DEFAULT '',
  user_id    integer REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS stock_adjustment_items (
  id            serial PRIMARY KEY,
  adjustment_id integer NOT NULL REFERENCES stock_adjustments(id) ON DELETE CASCADE,
  item_kind     text NOT NULL CHECK (item_kind IN ('spare','product')),
  item_id       integer NOT NULL,
  name          text NOT NULL,
  system_qty    integer NOT NULL,
  counted_qty   integer NOT NULL,
  difference    integer NOT NULL
);

-- Starting point for the ledger: one OPENING row per item that has stock and no history yet
INSERT INTO stock_movements (item_kind, item_id, movement, qty, before_qty, after_qty, unit_cost, remarks)
SELECT 'spare', s.id, 'OPENING', s.quantity, 0, s.quantity, s.avg_cost, 'Stock when the ledger started'
FROM spare_parts s WHERE NOT EXISTS (SELECT 1 FROM stock_movements m WHERE m.item_kind = 'spare' AND m.item_id = s.id);
INSERT INTO stock_movements (item_kind, item_id, movement, qty, before_qty, after_qty, unit_cost, remarks)
SELECT 'product', p.id, 'OPENING', p.quantity, 0, p.quantity, p.avg_cost, 'Stock when the ledger started'
FROM products p WHERE NOT EXISTS (SELECT 1 FROM stock_movements m WHERE m.item_kind = 'product' AND m.item_id = p.id);

-- Internal comments on a job sheet: staff only. Never printed, never shown to customers or sales people.
CREATE TABLE IF NOT EXISTS jobsheet_notes (
  id          serial PRIMARY KEY,
  jobsheet_id integer NOT NULL REFERENCES jobsheets(id) ON DELETE CASCADE,
  user_id     integer REFERENCES users(id) ON DELETE SET NULL,
  body        text NOT NULL,
  pinned      boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz
);
CREATE INDEX IF NOT EXISTS jobsheet_notes_js_idx ON jobsheet_notes (jobsheet_id, created_at DESC);

-- ───────────────────────── Stock out: purchase returns (to vendor) and material out ─────────────────────────
CREATE TABLE IF NOT EXISTS stock_outs (
  id          serial PRIMARY KEY,
  out_no      text NOT NULL UNIQUE,                 -- PRT-2026-0001 (return) / MOUT-2026-0001 (material out)
  kind        text NOT NULL CHECK (kind IN ('purchase_return','material_out')),
  out_date    date NOT NULL DEFAULT CURRENT_DATE,
  party       text NOT NULL DEFAULT '',             -- vendor for returns; person / branch / vendor for material out
  purchase_id integer REFERENCES purchases(id) ON DELETE SET NULL,
  reason      text NOT NULL DEFAULT '',
  reference   text NOT NULL DEFAULT '',             -- vendor's credit note no., gate pass no., courier docket…
  remarks     text NOT NULL DEFAULT '',
  total       numeric(12,2) NOT NULL DEFAULT 0,
  status      text NOT NULL DEFAULT 'done' CHECK (status IN ('done','cancelled')),
  user_id     integer REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz
);
CREATE TABLE IF NOT EXISTS stock_out_items (
  id           serial PRIMARY KEY,
  stock_out_id integer NOT NULL REFERENCES stock_outs(id) ON DELETE CASCADE,
  item_kind    text NOT NULL CHECK (item_kind IN ('spare','product')),
  item_id      integer NOT NULL,
  name         text NOT NULL,
  qty          integer NOT NULL CHECK (qty > 0),
  cost         numeric(12,2) NOT NULL DEFAULT 0,
  total        numeric(12,2) NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS stock_out_items_out_idx ON stock_out_items (stock_out_id);
CREATE INDEX IF NOT EXISTS stock_outs_purchase_idx ON stock_outs (purchase_id);

-- ───────────────────────── DOV (device) invoices: panel + Excel import ─────────────────────────
CREATE TABLE IF NOT EXISTS dov_import_batches (
  id         serial PRIMARY KEY,
  file_name  text NOT NULL DEFAULT '',
  rows       integer NOT NULL DEFAULT 0,
  skipped    integer NOT NULL DEFAULT 0,
  user_id    integer REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE quick_invoices ADD COLUMN IF NOT EXISTS hsn text NOT NULL DEFAULT '85171290';
ALTER TABLE quick_invoices ADD COLUMN IF NOT EXISTS gst_rate numeric(5,2) NOT NULL DEFAULT 18;
ALTER TABLE quick_invoices ADD COLUMN IF NOT EXISTS qty integer NOT NULL DEFAULT 1;
ALTER TABLE quick_invoices ADD COLUMN IF NOT EXISTS payment_mode text NOT NULL DEFAULT '';
ALTER TABLE quick_invoices ADD COLUMN IF NOT EXISTS remarks text NOT NULL DEFAULT '';
ALTER TABLE quick_invoices ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'panel';
ALTER TABLE quick_invoices ADD COLUMN IF NOT EXISTS batch_id integer REFERENCES dov_import_batches(id) ON DELETE SET NULL;
ALTER TABLE quick_invoices ADD COLUMN IF NOT EXISTS user_id integer REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE quick_invoices ADD COLUMN IF NOT EXISTS updated_at timestamptz;
CREATE INDEX IF NOT EXISTS quick_invoices_no_idx ON quick_invoices (lower(invoice_no));
CREATE INDEX IF NOT EXISTS quick_invoices_date_idx ON quick_invoices (invoice_date);

-- ───────────────────────── Operations: technician panel ─────────────────────────
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS engineer_assigned_at timestamptz;
CREATE INDEX IF NOT EXISTS jobsheets_engineer_idx ON jobsheets (engineer_id, repair_status);

-- ───────────────────────── Operations: vendor repairs ─────────────────────────
-- A device or part sent out to another shop/vendor for repair, tracked until it comes back and is paid for.
CREATE TABLE IF NOT EXISTS vendor_repairs (
  id             serial PRIMARY KEY,
  vr_no          text NOT NULL UNIQUE,
  jobsheet_id    integer REFERENCES jobsheets(id) ON DELETE SET NULL,
  item_type      text NOT NULL DEFAULT 'device' CHECK (item_type IN ('device','part')),
  description    text NOT NULL,
  serial_no      text NOT NULL DEFAULT '',
  problem        text NOT NULL DEFAULT '',
  vendor         text NOT NULL,
  vendor_phone   text NOT NULL DEFAULT '',
  sent_date      date NOT NULL DEFAULT CURRENT_DATE,
  expected_date  date,
  sent_with      text NOT NULL DEFAULT '',
  estimated_cost numeric(12,2) NOT NULL DEFAULT 0,
  status         text NOT NULL DEFAULT 'sent' CHECK (status IN ('sent','returned','cancelled')),
  result         text NOT NULL DEFAULT '' CHECK (result IN ('','repaired','not_repaired')),
  returned_date  date,
  final_cost     numeric(12,2) NOT NULL DEFAULT 0,
  vendor_bill_no text NOT NULL DEFAULT '',
  return_remarks text NOT NULL DEFAULT '',
  remarks        text NOT NULL DEFAULT '',
  user_id        integer REFERENCES users(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz
);
CREATE INDEX IF NOT EXISTS vendor_repairs_status_idx ON vendor_repairs (status, sent_date);
CREATE INDEX IF NOT EXISTS vendor_repairs_job_idx ON vendor_repairs (jobsheet_id);
CREATE TABLE IF NOT EXISTS vendor_repair_payments (
  id               serial PRIMARY KEY,
  vendor_repair_id integer NOT NULL REFERENCES vendor_repairs(id) ON DELETE CASCADE,
  pay_date         date NOT NULL DEFAULT CURRENT_DATE,
  amount           numeric(12,2) NOT NULL CHECK (amount > 0),
  mode             text NOT NULL DEFAULT '',
  reference        text NOT NULL DEFAULT '',
  user_id          integer REFERENCES users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────── Operations: partner settlements ─────────────────────────
-- receipt = partner pays us for invoices billed on their jobs; payout = we pay a partner their commission.
ALTER TABLE partners ADD COLUMN IF NOT EXISTS commission_type text NOT NULL DEFAULT 'none';
ALTER TABLE partners ADD COLUMN IF NOT EXISTS commission_value numeric(12,2) NOT NULL DEFAULT 0;
DO $$ BEGIN
  ALTER TABLE partners ADD CONSTRAINT partners_commission_type_check CHECK (commission_type IN ('none','percent','fixed'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE TABLE IF NOT EXISTS partner_settlements (
  id            serial PRIMARY KEY,
  settlement_no text NOT NULL UNIQUE,
  partner_id    integer NOT NULL REFERENCES partners(id) ON DELETE RESTRICT,
  kind          text NOT NULL CHECK (kind IN ('receipt','payout')),
  settle_date   date NOT NULL DEFAULT CURRENT_DATE,
  gross         numeric(12,2) NOT NULL DEFAULT 0,
  adjustment    numeric(12,2) NOT NULL DEFAULT 0,
  amount        numeric(12,2) NOT NULL DEFAULT 0,
  mode          text NOT NULL DEFAULT '',
  reference     text NOT NULL DEFAULT '',
  remarks       text NOT NULL DEFAULT '',
  status        text NOT NULL DEFAULT 'done' CHECK (status IN ('done','cancelled')),
  user_id       integer REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  cancelled_at  timestamptz
);
CREATE INDEX IF NOT EXISTS partner_settlements_partner_idx ON partner_settlements (partner_id, settle_date);
CREATE TABLE IF NOT EXISTS partner_settlement_items (
  id            serial PRIMARY KEY,
  settlement_id integer NOT NULL REFERENCES partner_settlements(id) ON DELETE CASCADE,
  invoice_kind  text NOT NULL CHECK (invoice_kind IN ('service','sales')),
  invoice_id    integer NOT NULL,
  invoice_no    text NOT NULL DEFAULT '',
  amount        numeric(12,2) NOT NULL DEFAULT 0,
  was_paid      boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS partner_settlement_items_inv_idx ON partner_settlement_items (invoice_kind, invoice_id);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_upgrades WHERE name = 'admin_settlements') THEN
    UPDATE roles SET permissions = array_append(permissions, 'settlements.manage')
    WHERE key = 'admin' AND NOT ('settlements.manage' = ANY(permissions));
    INSERT INTO schema_upgrades (name) VALUES ('admin_settlements');
  END IF;
END $$;
ALTER TABLE jobsheet_updates ADD COLUMN IF NOT EXISTS internal boolean NOT NULL DEFAULT false;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_upgrades WHERE name = 'operations_permissions') THEN
    UPDATE roles SET permissions = permissions || ARRAY['technician.panel','vendor_repairs.manage']
    WHERE 'jobsheets.manage' = ANY(permissions) AND NOT ('technician.panel' = ANY(permissions));
    INSERT INTO schema_upgrades (name) VALUES ('operations_permissions');
  END IF;
END $$;

-- Symptoms on sales leads (picked under each major problem; copied to the job sheet on conversion)
ALTER TABLE leads ADD COLUMN IF NOT EXISTS symptoms text[] NOT NULL DEFAULT '{}';

-- Job sheets made from sales leads came in as "Sales Lead" (older conversions were saved as Direct Walk-In)
UPDATE jobsheets SET call_type = 'Sales Lead' WHERE lead_id IS NOT NULL AND call_type = 'Direct Walk-In';

-- Device type on models, so the job sheet only lists e.g. smartphone models under "Smart Phone".
ALTER TABLE device_models ADD COLUMN IF NOT EXISTS device_type text NOT NULL DEFAULT '';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_upgrades WHERE name = 'model_device_types') THEN
    -- Learn each model's type from past job sheets (most used device type for that brand + model).
    UPDATE device_models m SET device_type = x.device_type
    FROM (
      SELECT DISTINCT ON (dm.id) dm.id, j.device_type
      FROM device_models dm JOIN brands b ON b.id = dm.brand_id
      JOIN jobsheets j ON lower(j.brand) = lower(b.name) AND lower(trim(j.model)) = lower(trim(dm.name)) AND j.device_type <> ''
      GROUP BY dm.id, j.device_type ORDER BY dm.id, count(*) DESC
    ) x WHERE x.id = m.id AND m.device_type = '';
    INSERT INTO schema_upgrades (name) VALUES ('model_device_types');
  END IF;
END $$;

-- Device types per brand (a brand can have several: Samsung = Smart Phone + Tablet). The job sheet lists a brand only under its types.
ALTER TABLE brands ADD COLUMN IF NOT EXISTS device_types text[] NOT NULL DEFAULT '{}';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_upgrades WHERE name = 'brand_device_types_v2') THEN
    -- From past job sheets: a brand's main type, plus any other type with 15+ jobs, or 20%+ of its jobs with at least 2 jobs,
    -- so one-off wrong entries (a laptop brand booked as "Smart Phone" by default) are ignored.
    WITH usage AS (
      SELECT b.id, j.device_type, count(*) AS n, sum(count(*)) OVER (PARTITION BY b.id) AS total,
             row_number() OVER (PARTITION BY b.id ORDER BY count(*) DESC, (j.device_type = 'Smart Phone') DESC, j.device_type) AS rk
      FROM brands b JOIN jobsheets j ON lower(trim(j.brand)) = lower(b.name) AND j.device_type <> ''
      GROUP BY b.id, j.device_type
    ), keep AS (
      SELECT id, array_agg(device_type ORDER BY n DESC) AS types
      FROM usage WHERE rk = 1 OR n >= 15 OR (n >= 2 AND n::numeric / total >= 0.2) GROUP BY id
    )
    UPDATE brands b SET device_types = k.types FROM keep k WHERE k.id = b.id AND b.device_types = '{}';
    -- Models whose type doesn't fit their brand: use the brand's only type, or clear it.
    UPDATE device_models m SET device_type = CASE WHEN cardinality(b.device_types) = 1 THEN b.device_types[1] ELSE '' END
    FROM brands b WHERE b.id = m.brand_id AND m.device_type <> '' AND cardinality(b.device_types) > 0 AND NOT (m.device_type = ANY(b.device_types));
    -- Untyped models of single-type brands take that type.
    UPDATE device_models m SET device_type = b.device_types[1]
    FROM brands b WHERE b.id = m.brand_id AND m.device_type = '' AND cardinality(b.device_types) = 1;
    -- Brands never used on a job sheet: take the types of their models.
    UPDATE brands b SET device_types = x.types
    FROM (SELECT brand_id, array_agg(DISTINCT device_type) AS types FROM device_models WHERE device_type <> '' GROUP BY brand_id) x
    WHERE x.brand_id = b.id AND b.device_types = '{}';
    INSERT INTO schema_upgrades (name) VALUES ('brand_device_types_v2');
  END IF;
END $$;
-- A model's device type is always one of its brand's types (adding a Samsung tablet model adds "Tablet" to Samsung).
CREATE OR REPLACE FUNCTION device_model_type_to_brand() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.device_type <> '' THEN
    UPDATE brands SET device_types = array_append(device_types, NEW.device_type)
    WHERE id = NEW.brand_id AND NOT (NEW.device_type = ANY(device_types));
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS device_models_type_to_brand ON device_models;
CREATE TRIGGER device_models_type_to_brand AFTER INSERT OR UPDATE OF device_type, brand_id ON device_models
  FOR EACH ROW EXECUTE FUNCTION device_model_type_to_brand();

-- Optional digital signatures on the job sheet (PNG data URLs), printed in the signature boxes.
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS customer_signature text;
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS customer_signed_at timestamptz;
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS shop_signature text;
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS shop_signed_by text NOT NULL DEFAULT '';
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS shop_signed_at timestamptz;

-- Google review link for the QR code on invoices (set once; change it in Settings → Business details).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_upgrades WHERE name = 'company_review_url') THEN
    UPDATE settings SET value = jsonb_set(value, '{reviewUrl}', '"https://share.google/rVH5j5JFd0UGOxHRl"')
    WHERE key = 'company' AND COALESCE(value->>'reviewUrl', '') = '';
    INSERT INTO schema_upgrades (name) VALUES ('company_review_url');
  END IF;
END $$;

-- New Google review link + UPI "scan to pay" QR on invoices (change both in Settings → Business details).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_upgrades WHERE name = 'company_review_url_v2_upi') THEN
    UPDATE settings SET value = jsonb_set(value, '{reviewUrl}', '"https://g.page/r/CTeT5UOdZzrKEAE/review"')
    WHERE key = 'company' AND COALESCE(value->>'reviewUrl', '') IN ('', 'https://share.google/rVH5j5JFd0UGOxHRl');
    UPDATE settings SET value = value || '{"upiId":"9108563691@ybl","upiName":"Mr Shekar"}'::jsonb
    WHERE key = 'company' AND COALESCE(value->>'upiId', '') = '';
    INSERT INTO schema_upgrades (name) VALUES ('company_review_url_v2_upi');
  END IF;
END $$;

-- ═════════ Google Reviews Monitoring ═════════
-- A connected Google login (OAuth). Tokens are stored encrypted (AES-256-GCM, key from GOOGLE_TOKEN_KEY).
CREATE TABLE IF NOT EXISTS google_accounts (
  id                serial PRIMARY KEY,
  email             text NOT NULL UNIQUE,
  display_name      text NOT NULL DEFAULT '',
  refresh_token_enc text NOT NULL DEFAULT '',
  access_token_enc  text NOT NULL DEFAULT '',
  token_expires_at  timestamptz,
  scope             text NOT NULL DEFAULT '',
  status            text NOT NULL DEFAULT 'connected' CHECK (status IN ('connected','disconnected','revoked','error')),
  is_mock           boolean NOT NULL DEFAULT false,
  last_error        text NOT NULL DEFAULT '',
  connected_by      integer REFERENCES users(id) ON DELETE SET NULL,
  connected_at      timestamptz NOT NULL DEFAULT now(),
  disconnected_at   timestamptz
);

-- A Google Business Profile location the login can manage. Only "monitored" locations are synced.
CREATE TABLE IF NOT EXISTS google_locations (
  id                    serial PRIMARY KEY,
  account_id            integer NOT NULL REFERENCES google_accounts(id) ON DELETE CASCADE,
  business_account      text NOT NULL,            -- accounts/123
  business_account_name text NOT NULL DEFAULT '',
  google_location_id    text NOT NULL UNIQUE,     -- locations/456
  title                 text NOT NULL DEFAULT '',
  address               text NOT NULL DEFAULT '',
  maps_uri              text NOT NULL DEFAULT '',
  review_uri            text NOT NULL DEFAULT '',
  monitored             boolean NOT NULL DEFAULT false,
  available             boolean NOT NULL DEFAULT true, -- false when the login can no longer see it
  google_review_count   integer,
  google_average_rating numeric(3,2),
  last_sync_at          timestamptz,
  last_sync_status      text NOT NULL DEFAULT '',
  last_complete_sync_at timestamptz,
  next_sync_at          timestamptz,
  sync_started_at       timestamptz,               -- lock: a sync is running
  created_at            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS google_reviews (
  id                         serial PRIMARY KEY,
  location_id                integer NOT NULL REFERENCES google_locations(id) ON DELETE RESTRICT,
  google_location_id         text NOT NULL,
  google_review_id           text NOT NULL,
  google_review_name         text NOT NULL DEFAULT '',  -- accounts/../locations/../reviews/..
  customer_name              text NOT NULL DEFAULT '',
  customer_photo             text NOT NULL DEFAULT '',
  is_anonymous               boolean NOT NULL DEFAULT false,
  star_rating                smallint NOT NULL CHECK (star_rating BETWEEN 1 AND 5),
  review_comment             text NOT NULL DEFAULT '',
  review_create_time         timestamptz,
  google_update_time         timestamptz,
  reply_comment              text NOT NULL DEFAULT '',
  reply_update_time          timestamptz,
  first_seen_at              timestamptz NOT NULL DEFAULT now(),
  last_seen_at               timestamptz NOT NULL DEFAULT now(),
  review_status              text NOT NULL DEFAULT 'ACTIVE' CHECK (review_status IN ('ACTIVE','POTENTIALLY_REMOVED','REMOVAL_CONFIRMED','RESTORED')),
  first_missing_at           timestamptz,
  last_missing_check_at      timestamptz,
  removal_confirmed_at       timestamptz,
  removal_verification_count integer NOT NULL DEFAULT 0,
  alert_acknowledged_at      timestamptz,
  acknowledged_by            integer REFERENCES users(id) ON DELETE SET NULL,
  restored_at                timestamptz,
  new_seen_at                timestamptz,      -- NULL = still counted as a "new review"
  updated_at                 timestamptz,      -- last time the customer changed rating/text or the reply changed
  update_seen_at             timestamptz,      -- NULL while updated_at is set = still counted as "updated"
  initial_import             boolean NOT NULL DEFAULT false, -- loaded by the first sync of the location (not a "new" review)
  created_at                 timestamptz NOT NULL DEFAULT now(),
  UNIQUE (google_location_id, google_review_id)
);
ALTER TABLE google_reviews ADD COLUMN IF NOT EXISTS initial_import boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS google_reviews_location_idx ON google_reviews (location_id, review_status);
CREATE INDEX IF NOT EXISTS google_reviews_status_idx ON google_reviews (review_status, alert_acknowledged_at);
CREATE INDEX IF NOT EXISTS google_reviews_created_idx ON google_reviews (review_create_time DESC);

-- Every earlier version of a review (rating/text edited by the customer, reply added/changed/removed).
CREATE TABLE IF NOT EXISTS google_review_history (
  id                 serial PRIMARY KEY,
  review_id          integer NOT NULL REFERENCES google_reviews(id) ON DELETE CASCADE,
  change_type        text NOT NULL,             -- content | rating | reply_added | reply_changed | reply_removed
  star_rating        smallint,
  review_comment     text NOT NULL DEFAULT '',
  reply_comment      text NOT NULL DEFAULT '',
  google_update_time timestamptz,
  recorded_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS google_review_history_idx ON google_review_history (review_id, recorded_at DESC);

CREATE TABLE IF NOT EXISTS google_sync_logs (
  id              serial PRIMARY KEY,
  location_id     integer REFERENCES google_locations(id) ON DELETE CASCADE,
  account_id      integer REFERENCES google_accounts(id) ON DELETE CASCADE,
  trigger         text NOT NULL DEFAULT 'schedule',   -- schedule | manual | pubsub | verify
  status          text NOT NULL DEFAULT 'running',    -- running | success | partial | failed | skipped
  complete        boolean NOT NULL DEFAULT false,      -- every page fetched and the counts add up
  removal_checked boolean NOT NULL DEFAULT false,
  pages           integer NOT NULL DEFAULT 0,
  fetched         integer NOT NULL DEFAULT 0,
  google_total    integer,
  new_count       integer NOT NULL DEFAULT 0,
  updated_count   integer NOT NULL DEFAULT 0,
  missing_count   integer NOT NULL DEFAULT 0,
  confirmed_count integer NOT NULL DEFAULT 0,
  restored_count  integer NOT NULL DEFAULT 0,
  attempts        integer NOT NULL DEFAULT 0,
  message         text NOT NULL DEFAULT '',
  started_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz
);
CREATE INDEX IF NOT EXISTS google_sync_logs_idx ON google_sync_logs (started_at DESC);

-- Removal / restoration history. Never deleted.
CREATE TABLE IF NOT EXISTS review_removal_events (
  id          serial PRIMARY KEY,
  review_id   integer NOT NULL REFERENCES google_reviews(id) ON DELETE CASCADE,
  event_type  text NOT NULL CHECK (event_type IN ('POTENTIALLY_REMOVED','STILL_MISSING','REMOVAL_CONFIRMED','REAPPEARED','RESTORED','ACKNOWLEDGED')),
  sync_log_id integer REFERENCES google_sync_logs(id) ON DELETE SET NULL,
  user_id     integer REFERENCES users(id) ON DELETE SET NULL,
  note        text NOT NULL DEFAULT '',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS review_removal_events_idx ON review_removal_events (review_id, created_at);
CREATE INDEX IF NOT EXISTS review_removal_events_type_idx ON review_removal_events (event_type, created_at);

-- Pub/Sub message ids already handled (Google can deliver the same message more than once).
CREATE TABLE IF NOT EXISTS google_pubsub_messages (
  message_id  text PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT now(),
  type        text NOT NULL DEFAULT '',
  location    text NOT NULL DEFAULT ''
);

-- Development only (GOOGLE_REVIEWS_MOCK=1): what the fake Google returns.
CREATE TABLE IF NOT EXISTS google_mock_reviews (
  id                 serial PRIMARY KEY,
  google_location_id text NOT NULL,
  review_id          text NOT NULL,
  reviewer           text NOT NULL DEFAULT '',
  star_rating        smallint NOT NULL DEFAULT 5,
  comment            text NOT NULL DEFAULT '',
  reply              text NOT NULL DEFAULT '',
  create_time        timestamptz NOT NULL DEFAULT now(),
  update_time        timestamptz NOT NULL DEFAULT now(),
  reply_time         timestamptz,
  visible            boolean NOT NULL DEFAULT true,
  UNIQUE (google_location_id, review_id)
);

INSERT INTO settings (key, value) VALUES
  ('google_reviews', '{"confirmAfter": 2, "minMinutesBetweenChecks": 10, "syncMinutes": 20, "negativeMax": 2, "maxMissingPercent": 50, "notifyNew": true}')
ON CONFLICT (key) DO NOTHING;

-- Who can see reviews / acknowledge alerts: given to roles that see reports (admins); super admin has everything.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_upgrades WHERE name = 'google_reviews_permissions') THEN
    UPDATE roles SET permissions = permissions || ARRAY['reviews.view','reviews.manage']
    WHERE 'reports.view' = ANY(permissions) AND NOT ('reviews.view' = ANY(permissions));
    INSERT INTO schema_upgrades (name) VALUES ('google_reviews_permissions');
  END IF;
END $$;

-- Brand portal the job is also registered on (Nothing / HMD / Others / Silicon) and its job number there; searchable.
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS booked_in text NOT NULL DEFAULT '';
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS ref_jobsheet_no text NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS jobsheets_ref_no_idx ON jobsheets (lower(ref_jobsheet_no)) WHERE ref_jobsheet_no <> '';

DO $$
BEGIN
  -- Imported service invoices got the import day as their invoice date; use the day they were really made.
  IF NOT EXISTS (SELECT 1 FROM schema_upgrades WHERE name = 'service_invoice_dates_fix') THEN
    UPDATE service_invoices SET invoice_date = (created_at AT TIME ZONE 'Asia/Kolkata')::date
    WHERE invoice_date > (created_at AT TIME ZONE 'Asia/Kolkata')::date;
    INSERT INTO schema_upgrades (name) VALUES ('service_invoice_dates_fix');
  END IF;
  -- Models learned as "Others" from job sheets booked with the wrong type: phones, laptops and watches by their names.
  IF NOT EXISTS (SELECT 1 FROM schema_upgrades WHERE name = 'model_types_from_names') THEN
    UPDATE device_models SET device_type = 'Smart Watch'
    WHERE device_type = 'Others' AND name ~* '\mwatch\M';
    UPDATE device_models SET device_type = 'Laptop'
    WHERE device_type = 'Others' AND name ~* '(latitude|inspiron|vostro|thinkpad|ideapad|thinkbook|pavilion|vivobook|zenbook|aspire|travelmate|extensa|macbook|elitebook|probook|chromebook|legion|victus|\mxps\M|\menvy\M|\momen\M|\mnitro\M)';
    UPDATE device_models m SET device_type = 'Smart Phone'
    FROM brands b
    WHERE b.id = m.brand_id AND m.device_type = 'Others' AND 'Smart Phone' = ANY(b.device_types)
      AND m.name !~* '(bud|\mear|pod|neck|head|phones?\s*\(?pro|watch|power|bank|adapter|charger|cable|speaker|kindle|pen ?drive|card|dongle|router|shredder|hdd|ssd|stove|fryer|stand|tws|band|bluetooth|earphone|mouse|keyboard|monitor|printer|camera|trimmer)'
      AND m.name ~* '(galaxy|redmi|poco|iphone|pixel|nord|\mmoto|vivo|oppo|realme|narzo|\mnokia|\mphone\s*\(|^\s*[a-z]?\s*\d{1,3}\s*[a-z]?\s*(pro|plus|ultra|lite|5g|neo|\+)?\s*$|\m5g\M)';
    INSERT INTO schema_upgrades (name) VALUES ('model_types_from_names');
  END IF;
END $$;
-- Name of the portal when "Booked in" is Others. "Silicon" is no longer an option (it meant not booked elsewhere).
ALTER TABLE jobsheets ADD COLUMN IF NOT EXISTS booked_in_name text NOT NULL DEFAULT '';
UPDATE jobsheets SET booked_in = '' WHERE booked_in = 'Silicon';
UPDATE jobsheets SET ref_jobsheet_no = '' WHERE booked_in = '' AND ref_jobsheet_no <> '';

-- More devices on the same job sheet (device 1 stays on the job sheet itself). One job status covers them all;
-- repair_status here is optional and only set when a device's repair needs its own status (NULL = follows the job).
CREATE TABLE IF NOT EXISTS jobsheet_devices (
  id                serial PRIMARY KEY,
  jobsheet_id       integer NOT NULL REFERENCES jobsheets(id) ON DELETE CASCADE,
  position          integer NOT NULL DEFAULT 2,
  device_type       text NOT NULL DEFAULT '',
  brand             text NOT NULL DEFAULT '',
  model             text NOT NULL DEFAULT '',
  identifier_type   text NOT NULL DEFAULT 'IMEI',
  imei              text NOT NULL DEFAULT '',
  problems          text[] NOT NULL DEFAULT '{}',
  remarks           text NOT NULL DEFAULT '',
  ref_jobsheet_no   text NOT NULL DEFAULT '',
  repair_status     integer,
  status_note       text NOT NULL DEFAULT '',
  status_updated_at timestamptz,
  status_user_id    integer REFERENCES users(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS jobsheet_devices_job_idx ON jobsheet_devices (jobsheet_id);
CREATE INDEX IF NOT EXISTS jobsheet_devices_imei_idx ON jobsheet_devices (lower(imei)) WHERE imei <> '';
-- Which device an invoice line is for, when the job sheet has more than one ("Device 2 · Nothing Phone (2a)").
ALTER TABLE service_invoice_items ADD COLUMN IF NOT EXISTS device_label text NOT NULL DEFAULT '';
