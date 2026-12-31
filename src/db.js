// SQLite 資料庫（使用 Node.js 內建的 node:sqlite，不需要另外安裝資料庫）
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = process.env.DB_FILE || path.join(DATA_DIR, 'shop.db');
// 綠界金鑰：有設定環境變數就用環境變數（不存進資料庫、後台也看不到內容），三個要一起設定
const ECPAY_ENV = { ecpay_merchant_id: 'ECPAY_MERCHANT_ID', ecpay_hash_key: 'ECPAY_HASH_KEY', ecpay_hash_iv: 'ECPAY_HASH_IV' };
const ecpayFromEnv = () => Object.values(ECPAY_ENV).every((k) => String(process.env[k] || '').trim());
// 後台上傳的圖片（商品圖、橫幅、圖文選單…）：存在資料資料夾，和資料庫放一起
// 正式網站把 DATA_DIR 指到永久磁碟，更新程式時圖片才不會不見；網址一樣是 /uploads/檔名
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
// 舊版存在 public/uploads 的圖片搬過來（只搬還沒有的檔案，不刪原檔）
try {
  const legacy = path.join(PUBLIC_DIR, 'uploads');
  if (path.resolve(legacy) !== path.resolve(UPLOAD_DIR) && fs.existsSync(legacy)) {
    for (const f of fs.readdirSync(legacy)) {
      if (f.startsWith('.')) continue;
      const to = path.join(UPLOAD_DIR, f);
      if (!fs.existsSync(to) && fs.statSync(path.join(legacy, f)).isFile()) fs.copyFileSync(path.join(legacy, f), to);
    }
  }
} catch (e) {
  console.warn('搬移舊的上傳圖片失敗：', e.message);
}
// 網址（/img/…、/uploads/…）→ 實際檔案位置；不在允許的資料夾裡就回傳 null
function publicFile(url) {
  const u = String(url || '').split('?')[0];
  if (!u.startsWith('/') || u.includes('..') || u.includes('\\')) return null;
  const [root, rel] = u.startsWith('/uploads/') ? [UPLOAD_DIR, u.slice('/uploads/'.length)] : [PUBLIC_DIR, u.slice(1)];
  const file = path.join(root, rel);
  return file.startsWith(path.resolve(root) + path.sep) ? file : null;
}

const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'staff', active INTEGER NOT NULL DEFAULT 1,
  last_login TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')));

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, parent_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  sequence INTEGER NOT NULL DEFAULT 0, icon TEXT, description TEXT, published INTEGER NOT NULL DEFAULT 1);

CREATE TABLE IF NOT EXISTS brands (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, logo TEXT, sequence INTEGER NOT NULL DEFAULT 0);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY, sku TEXT UNIQUE, name TEXT NOT NULL,
  price REAL NOT NULL DEFAULT 0, compare_price REAL, cost REAL,
  stock INTEGER NOT NULL DEFAULT 0, track_stock INTEGER NOT NULL DEFAULT 0,
  brand_id INTEGER REFERENCES brands(id) ON DELETE SET NULL,
  description TEXT, description_html TEXT, license_no TEXT,
  image TEXT, images TEXT NOT NULL DEFAULT '[]',
  published INTEGER NOT NULL DEFAULT 1, featured INTEGER NOT NULL DEFAULT 0, sequence INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')), updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')));

CREATE TABLE IF NOT EXISTS product_categories (
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  PRIMARY KEY (product_id, category_id));

CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE COLLATE NOCASE, password TEXT,
  phone TEXT, zip TEXT, city TEXT, street TEXT, note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')));

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY, name TEXT UNIQUE, customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL, email TEXT NOT NULL, phone TEXT,
  zip TEXT, city TEXT, street TEXT, cvs_store TEXT,
  shipping_method TEXT, shipping_fee REAL NOT NULL DEFAULT 0,
  payment_method TEXT, payment_status TEXT NOT NULL DEFAULT 'unpaid',
  status TEXT NOT NULL DEFAULT 'pending',
  invoice_type TEXT, invoice_detail TEXT, vat TEXT, company_name TEXT,
  note TEXT, admin_note TEXT, tracking_number TEXT,
  subtotal REAL NOT NULL DEFAULT 0, total REAL NOT NULL DEFAULT 0, access_token TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')), updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')));

CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
  name TEXT NOT NULL, sku TEXT, price REAL NOT NULL, qty INTEGER NOT NULL, subtotal REAL NOT NULL);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, phone TEXT, order_ref TEXT,
  message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'new', reply_note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')));

CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY, admin_id INTEGER, admin_name TEXT, action TEXT NOT NULL, detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')));

CREATE TABLE IF NOT EXISTS sessions (sid TEXT PRIMARY KEY, data TEXT NOT NULL, expires INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS shipment_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL,
  code TEXT, msg TEXT, state TEXT, status_at TEXT, source TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_shipment_events_order ON shipment_events(order_id);
CREATE TABLE IF NOT EXISTS mail_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, to_addr TEXT, subject TEXT, html TEXT,
  status TEXT NOT NULL DEFAULT 'pending', error TEXT, order_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')));
CREATE INDEX IF NOT EXISTS idx_mail_log_order ON mail_log(order_id);
CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY, customer_id INTEGER NOT NULL, expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL, order_id INTEGER,
  customer_name TEXT, author TEXT, rating INTEGER NOT NULL, body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', reply TEXT, replied_at TEXT, published_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')), updated_at TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS idx_reviews_mine ON reviews(product_id, customer_id);
CREATE INDEX IF NOT EXISTS idx_reviews_product ON reviews(product_id, status);
CREATE TABLE IF NOT EXISTS turnkey_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER NOT NULL, kind TEXT NOT NULL, invoice_no TEXT NOT NULL, filename TEXT NOT NULL,
  xml TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')), sent_at TEXT, done_at TEXT);
CREATE INDEX IF NOT EXISTS idx_turnkey_queue_status ON turnkey_queue(status);
CREATE TABLE IF NOT EXISTS email_verifications (
  token_hash TEXT PRIMARY KEY, customer_id INTEGER NOT NULL, expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0, redirect TEXT);
CREATE TABLE IF NOT EXISTS coupons (
  id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT,
  type TEXT NOT NULL DEFAULT 'amount', value REAL NOT NULL DEFAULT 0, min_spend REAL NOT NULL DEFAULT 0, max_discount REAL,
  starts_at TEXT, ends_at TEXT, usage_limit INTEGER, per_customer INTEGER, used_count INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1, batch TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')));
CREATE INDEX IF NOT EXISTS idx_coupons_batch ON coupons(batch);

CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
CREATE INDEX IF NOT EXISTS idx_items_order ON order_items(order_id);
`);

// ---------- 資料庫升級（舊資料庫自動補上新欄位） ----------
function addColumn(table, col, def) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}
// 會員 Email 驗證：email_unverified = 1 表示註冊後還沒點驗證連結，不能登入（舊會員、後台建立的會員都是 0）
addColumn('customers', 'email_unverified', 'INTEGER NOT NULL DEFAULT 0');
addColumn('customers', 'email_verified_at', 'TEXT');
// LINE／Google 快速登入的帳號識別碼
addColumn('customers', 'google_sub', 'TEXT');
addColumn('customers', 'line_sub', 'TEXT');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_google ON customers(google_sub) WHERE google_sub IS NOT NULL; CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_line ON customers(line_sub) WHERE line_sub IS NOT NULL;');
addColumn('products', 'is_medical', 'INTEGER NOT NULL DEFAULT 0');
addColumn('products', 'license_holder', 'TEXT');
addColumn('products', 'manufacturer', 'TEXT');
addColumn('products', 'origin', 'TEXT');
addColumn('products', 'spec', 'TEXT');
addColumn('products', 'size_chart', 'TEXT');
addColumn('products', 'precautions', 'TEXT');
addColumn('products', 'sold_count', 'INTEGER NOT NULL DEFAULT 0');
addColumn('products', 'ship_size', 'TEXT'); // 宅配包裹尺寸（logistics.js TCAT_SPEC；空白 = 用預設）
addColumn('orders', 'logistics_spec', 'TEXT'); // 實際送給黑貓的包裹尺寸
addColumn('orders', 'paid_at', 'TEXT');
addColumn('orders', 'shipped_at', 'TEXT');
addColumn('orders', 'discount', 'REAL NOT NULL DEFAULT 0');
addColumn('orders', 'carrier', 'TEXT'); // 貨運公司代碼（shipping.js CARRIERS）
addColumn('orders', 'received_at', 'TEXT'); // 顧客按「我已收到商品」的時間
addColumn('orders', 'cancelled_at', 'TEXT');
addColumn('orders', 'cancelled_by', 'TEXT'); // customer / admin
addColumn('orders', 'cancel_reason', 'TEXT');
addColumn('orders', 'refund_info', 'TEXT'); // 顧客填的退款帳號
addColumn('orders', 'refunded_at', 'TEXT');
// 綠界物流
for (const c of ['cvs_brand', 'cvs_store_id', 'cvs_address', 'logistics_id', 'logistics_trade_no', 'logistics_sub', 'logistics_payno', 'logistics_valno', 'logistics_mode', 'logistics_status', 'logistics_state']) addColumn('orders', c, 'TEXT');
addColumn('orders', 'member_discount', 'REAL NOT NULL DEFAULT 0'); // 會員等級折扣
addColumn('orders', 'member_level', 'TEXT'); // 下單當時的會員等級名稱
addColumn('customers', 'level_override', 'INTEGER'); // 後台手動指定的保底等級（0–3）
// 會員記住的發票設定（結帳自動帶入）
for (const c of ['inv_type', 'inv_carrier', 'inv_cert', 'inv_vat', 'inv_company', 'inv_donate']) addColumn('customers', c, 'TEXT');
addColumn('customers', 'registered_at', 'TEXT'); // 註冊成為會員的時間（新會員折價券從這裡開始算天數）
addColumn('coupons', 'new_member_days', 'INTEGER'); // 新會員專屬：註冊後幾天內可用（NULL = 所有人）
addColumn('coupons', 'description', 'TEXT'); // 給顧客看的說明
db.exec("UPDATE customers SET registered_at = created_at WHERE password IS NOT NULL AND registered_at IS NULL");
addColumn('orders', 'coupon_code', 'TEXT');
addColumn('orders', 'payment_ref', 'TEXT'); // 綠界交易編號（MerchantTradeNo）
addColumn('orders', 'payment_info', 'TEXT'); // 綠界回傳資訊（JSON）：虛擬帳號、繳費代碼、交易序號
addColumn('orders', 'transfer_report', 'TEXT'); // 顧客匯款回報（JSON）
// 電子發票（綠界）
addColumn('orders', 'invoice_status', 'TEXT'); // NULL 未開立／issued 已開立／void 已作廢／failed 開立失敗
addColumn('orders', 'invoice_no', 'TEXT');
addColumn('orders', 'invoice_date', 'TEXT');
addColumn('orders', 'invoice_random', 'TEXT');
addColumn('orders', 'invoice_sim', 'INTEGER NOT NULL DEFAULT 0'); // 1 = 模擬開立，不是真的發票
addColumn('orders', 'invoice_seq', 'INTEGER NOT NULL DEFAULT 0'); // 作廢後重開要換新的自訂編號
addColumn('orders', 'invoice_error', 'TEXT');
addColumn('orders', 'invoice_void_reason', 'TEXT');
addColumn('orders', 'invoice_void_at', 'TEXT');
addColumn('orders', 'invoice_upload', 'TEXT'); // 待上傳財政部：issue 開立／void 作廢／both 開立和作廢都還沒上傳；NULL 已上傳或不需上傳
addColumn('orders', 'imported_at', 'TEXT'); // 從試算表匯入的歷史訂單：不扣庫存、不寄信、不開發票
db.exec(`CREATE TABLE IF NOT EXISTS invoice_tracks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, period TEXT NOT NULL, track TEXT NOT NULL,
  start_no INTEGER NOT NULL, end_no INTEGER NOT NULL, next_no INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')))`);



// ---------- 小工具 ----------
const all = (sql, ...p) => db.prepare(sql).all(...p);
const get = (sql, ...p) => db.prepare(sql).get(...p);
const run = (sql, ...p) => db.prepare(sql).run(...p);
function tx(fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function hashPassword(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return salt + ':' + crypto.scryptSync(String(pw), salt, 32).toString('hex');
}
function checkPassword(pw, stored) {
  if (!stored) return false;
  const [salt] = stored.split(':');
  const a = Buffer.from(hashPassword(pw, salt));
  const b = Buffer.from(stored);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------- 網站設定 ----------
const DEFAULT_SETTINGS = {
  store_name: '康伴',
  company_name: '【公司全名】',
  founded_year: '【年份】',
  tax_id: '00237114',
  license_no: '【執照字號】',
  address: '臺北市中正區重慶南路1段83號6樓',
  phone: '【電話】',
  email: '【Email】',
  line_id: '【@LINE ID】',
  line_url: 'https://lin.ee/6QdsF4D',
  facebook_url: '',
  instagram_url: '',
  service_hours: '週一至週五 上午 9:00–下午 6:00',
  reply_days: '1',
  partner_brands_text: '【品牌／代理商名稱】',
  shipping_home: '100',
  shipping_cvs: '60',
  free_shipping_threshold: '1500',
  ship_days: '1–3',
  auto_complete_days: '7',
  ship_demo: '1',
  customer_cancel: '1',
  delivery_days: '1–2',
  payment_deadline_days: '3',
  refund_days: '7',
  pay_card: '1',
  pay_ecpay_atm: '1',
  pay_atm: '1',
  pay_cod: '1',
  lg_mode: 'simulate',
  lg_cvs_type: 'C2C',
  lg_unimart: '1',
  lg_fami: '1',
  lg_hilife: '1',
  lg_okmart: '1',
  lg_tcat: '1',
  lg_merchant_id: '',
  lg_hash_key: '',
  lg_hash_iv: '',
  lg_sender_name: '',
  lg_sender_phone: '',
  lg_sender_tel: '',
  lg_sender_zip: '',
  lg_sender_address: '',
  lg_tcat_spec: '0001',
  lg_tcat_temp: '0001',
  // Email 通知（mailer.js）：simulate＝不真的寄、只記在寄信紀錄；live＝用 SMTP 寄出
  mail_mode: 'simulate',
  smtp_host: 'smtp.gmail.com',
  smtp_port: '465',
  smtp_user: '',
  smtp_pass: '',
  mail_from_name: '',
  mail_from: '',
  notify_email: '',
  site_url: '',
  member_tiers_on: '1',
  member_tiers: JSON.stringify([
    { name: '一般會員', min: 0, discount: 0 },
    { name: '銀卡會員', min: 3000, discount: 3 },
    { name: '金卡會員', min: 10000, discount: 5 },
    { name: '白金會員', min: 30000, discount: 8 },
  ]),
  pay_mode: 'simulate', // simulate = 模擬付款（不扣款）；live = 啟用綠界收款
  ecpay_merchant_id: '',
  ecpay_hash_key: '',
  ecpay_hash_iv: '',
  invoice_provider: 'self', // self = 網站自行開立（財政部字軌）；ecpay = 透過綠界 API 開立
  invoice_mode: 'simulate', // simulate = 模擬開立（不是真的發票）；live = 透過綠界開立
  invoice_issue_on: 'paid', // paid 付款後自動開立／shipped 出貨時自動開立／manual 手動
  invoice_hash_key: '',
  invoice_hash_iv: '',
  // 預設捐贈單位：沒設定環境變數時用創世基金會（捐贈碼 919）；可用環境變數先設定好（測試網站資料重置後也會自動帶入），之後在後台「發票設定」也能改
  invoice_love_code: /^\d{3,7}$/.test(process.env.INVOICE_LOVE_CODE || '') ? process.env.INVOICE_LOVE_CODE : '919',
  invoice_love_name: /^\d{3,7}$/.test(process.env.INVOICE_LOVE_CODE || '') ? String(process.env.INVOICE_LOVE_NAME || '').trim().slice(0, 40) : '創世基金會',
  invoice_member_carrier: '', // 會員載具類別號碼（向財政部申請）
  turnkey_token_hash: '',
  turnkey_last_seen: '',
  turnkey_agent: '',
  // 匯款資訊：環境變數 BANK_INFO（用 \\n 換行）可預先設定
  bank_info: process.env.BANK_INFO ? String(process.env.BANK_INFO).replace(/\\n/g, '\n') : '銀行：【銀行名稱與代碼】\n帳號：【帳號】\n戶名：【戶名】',
  low_stock_threshold: '5',
  review_moderation: '1', // 商品評價需要審核才公開
  oauth_google_id: '',
  oauth_google_secret: '',
  oauth_line_id: '',
  oauth_line_secret: '',
  announcement: '此網站目前為測試版本，商品資訊與內容僅供參考，正式上線後將以最新公告為準。',
  fda_lookup_url: 'https://info.fda.gov.tw/MLMS/H0001.aspx',
  hot_keywords: '護膝,護腰,助眠,運動襪,護腕',
  google_sheet_url: '',
  order_sheet_url: '',
};
for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) run('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', k, v);
// 舊資料庫還是預留文字的，換成正式資料（店家自己改過的不動）
for (const [k, old] of [['tax_id', '【統一編號】'], ['address', '【地址】']]) run('UPDATE settings SET value = ? WHERE key = ? AND value = ?', DEFAULT_SETTINGS[k], k, old);
if (ecpayFromEnv()) run("UPDATE settings SET value = '' WHERE key IN ('ecpay_merchant_id', 'ecpay_hash_key', 'ecpay_hash_iv')");
// Google 匯入改成貼網址就能讀，舊的金鑰不再使用，直接刪掉
run("DELETE FROM settings WHERE key IN ('google_api_key', 'google_service_account', 'google_sheet_range')");
// 舊版物流帳號另外存在 lg_*；現在付款和物流共用 ecpay_*，付款沒填時把物流那組搬過來
{
  const val = (k) => (get('SELECT value FROM settings WHERE key = ?', k) || {}).value || '';
  if (!val('ecpay_merchant_id') && val('lg_merchant_id')) {
    for (const k of ['merchant_id', 'hash_key', 'hash_iv']) run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', 'ecpay_' + k, val('lg_' + k));
  }
}

let settingsCache = null;
function settings() {
  if (!settingsCache) {
    settingsCache = Object.fromEntries(all('SELECT key, value FROM settings').map((r) => [r.key, r.value]));
    if (ecpayFromEnv()) for (const [k, e] of Object.entries(ECPAY_ENV)) settingsCache[k] = String(process.env[e]).trim();
  }
  return settingsCache;
}
function saveSettings(vals) {
  tx(() => {
    for (const [k, v] of Object.entries(vals)) if (!(ecpayFromEnv() && k in ECPAY_ENV)) run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, String(v ?? ''));
  });
  settingsCache = null;
}

const DEFAULT_PRECAUTIONS = '使用前請詳閱說明書及注意事項。\n皮膚有傷口、紅腫或過敏時請暫停使用。\n如有身體不適，請諮詢醫師或藥師。';

// ---------- 第一次啟動：匯入示範資料 ----------
function seedIfEmpty() {
  if (get('SELECT COUNT(*) AS n FROM categories').n) return;
  const demo = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'demo.json'), 'utf8'));
  tx(() => {
    for (const c of demo.categories) run('INSERT INTO categories (id, name, sequence, icon) VALUES (?, ?, ?, ?)', c.id, c.name, c.sequence, c.icon);
    for (const b of demo.brands) run('INSERT INTO brands (id, name, logo) VALUES (?, ?, ?)', b.id, b.name, b.logo);
    for (const p of demo.products) {
      run(
        `INSERT INTO products (id, sku, name, price, stock, track_stock, brand_id, description, image, featured, sequence, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
        p.id, 'FS-' + String(p.id).padStart(3, '0'), p.name, p.price, 50, p.brandIds[0] || null, p.description, p.image,
        p.popular ? 1 : 0, p.sequence, p.createDate + ' 10:00:00'
      );
      for (const c of p.categoryIds) run('INSERT INTO product_categories (product_id, category_id) VALUES (?, ?)', p.id, c);
      run("UPDATE products SET origin = '台灣', spec = ?, precautions = ? WHERE id = ?", p.spec || '', DEFAULT_PRECAUTIONS, p.id);
      if (p.sizeChart) run('UPDATE products SET size_chart = ? WHERE id = ?', p.sizeChart, p.id);
    }
  });
  console.log('已建立示範商品資料');
}
seedIfEmpty();

// 分類說明（首頁分類卡片使用，後台可改）；只補空白的
const CATEGORY_DESC = {
  身體護具與支撐: '膝、腰、手腕的日常支撐',
  睡眠與放鬆: '睡前放鬆，找回好眠',
  健康監測與量測: '血壓、體溫在家就能量',
  按摩與舒緩用品: '舒緩痠痛與疲勞',
  居家照護用品: '照顧長輩更安心',
  足部與行動照護: '走得穩、走得舒服',
  個人照護用品: '日常清潔與保養',
};
for (const [name, d] of Object.entries(CATEGORY_DESC)) db.prepare("UPDATE categories SET description = ? WHERE name = ? AND (description IS NULL OR description = '')").run(d, name);

// 新增商品批次（data/catalog-add-*.json）：每個檔案只套用一次；已存在的貨號、品牌、分類不重複建立，也不覆蓋店家改過的內容
function applyCatalogAdds() {
  const dir = path.join(__dirname, '..', 'data');
  for (const file of fs.readdirSync(dir).filter((f) => /^catalog-add-\d+\.json$/.test(f)).sort()) {
    const flag = 'catalog_applied_' + file.replace(/\.json$/, '');
    if (get('SELECT 1 FROM settings WHERE key = ?', flag)) continue;
    const add = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    let n = 0;
    tx(() => {
      for (const b of add.brands || []) run('INSERT OR IGNORE INTO brands (name, logo, sequence) VALUES (?, ?, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM brands))', b.name, b.logo || null);
      for (const c of add.categories || []) {
        run('INSERT OR IGNORE INTO categories (name, icon, description, sequence) VALUES (?, ?, ?, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM categories))', c.name, c.icon || null, c.description || '');
      }
      for (const p of add.products || []) {
        if (get('SELECT 1 FROM products WHERE sku = ?', p.sku)) continue;
        const brand = get('SELECT id FROM brands WHERE name = ?', p.brand);
        const r = run(
          `INSERT INTO products (sku, name, price, compare_price, stock, track_stock, brand_id, description, image, images, origin, spec, precautions, published)
           VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, 1)`,
          p.sku, p.name, p.price, p.compare_price || null, brand ? brand.id : null, p.description || '', p.images[0] || null, JSON.stringify(p.images || []),
          p.origin || '', p.spec || '', p.precautions || ''
        );
        const cat = get('SELECT id FROM categories WHERE name = ?', p.category);
        if (cat) run('INSERT OR IGNORE INTO product_categories (product_id, category_id) VALUES (?, ?)', Number(r.lastInsertRowid), cat.id);
        n++;
      }
      run('INSERT INTO settings (key, value) VALUES (?, ?)', flag, new Date().toISOString());
    });
    if (n) console.log(`已新增 ${n} 項商品（${file}）`);
  }
}
applyCatalogAdds();

// 一次性更新：LINE 官方帳號連結、測試版公告（店家要求；之後在後台修改不會再被改回）
if (!get("SELECT 1 FROM settings WHERE key = 'update_line_testnotice_1'")) {
  tx(() => {
    run("INSERT INTO settings (key, value) VALUES ('line_url', 'https://lin.ee/6QdsF4D') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    run("INSERT INTO settings (key, value) VALUES ('announcement', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", '此網站目前為測試版本，商品資訊與內容僅供參考，正式上線後將以最新公告為準。');
    run("INSERT INTO settings (key, value) VALUES ('update_line_testnotice_1', ?)", new Date().toISOString());
  });
  settingsCache = null;
}

module.exports = { db, all, get, run, tx, hashPassword, checkPassword, settings, saveSettings, DATA_DIR, UPLOAD_DIR, publicFile, ecpayFromEnv };
