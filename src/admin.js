// 管理後台 /admin
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const { all, get, run, tx, hashPassword, checkPassword, settings, saveSettings } = require('./db');
const { ORDER_STATUS, PAYMENT_STATUS, toProduct, PRODUCT_SQL, restoreOrder } = require('./store');
const { PAYMENTS, INVOICES, SHIPPING } = require('./constants');
const google = require('./google');
const geo = require('./geo');
const coupons = require('./coupons');
const payments = require('./payments');
const members = require('./members');
const shipping = require('./shipping');
const logistics = require('./logistics');
const mailer = require('./mailer');
const invoice = require('./invoice');

const router = express.Router();
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---------- 圖片上傳 ----------
const { UPLOAD_DIR, ecpayFromEnv } = require('./db');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const IMG_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, Date.now().toString(36) + '-' + crypto.randomBytes(6).toString('hex') + IMG_EXT[file.mimetype]),
  }),
  limits: { fileSize: 5 * 1024 * 1024, files: 12 },
  fileFilter: (req, file, cb) => cb(null, Boolean(IMG_EXT[file.mimetype])),
});
const csvUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
const fileUrl = (f) => '/uploads/' + f.filename;

// ---------- 工具 ----------
function log(req, action, detail = '') {
  const a = req.session.admin;
  run('INSERT INTO logs (admin_id, admin_name, action, detail) VALUES (?, ?, ?, ?)', a?.id || null, a?.name || '', action, String(detail).slice(0, 500));
}
function flash(req, type, text) {
  req.session.adminFlash = { type, text };
}
function paginate(req, total, per = 30) {
  const pages = Math.max(1, Math.ceil(total / per));
  const page = Math.min(Math.max(1, Number(req.query.page) || 1), pages);
  return { page, pages, per, offset: (page - 1) * per, total };
}
const like = (s) => `%${String(s).replace(/[%_]/g, (m) => '\\' + m)}%`;
const intOrNull = (v) => (v === '' || v == null ? null : Number(v));

router.use((req, res, next) => {
  Object.assign(res.locals, {
    admin: req.session.admin || null,
    adminFlash: req.session.adminFlash || null,
    path: req.path,
    query: req.query,
    ORDER_STATUS,
    PAYMENT_STATUS,
    PAYMENTS,
    INVOICES,
    SHIPPING,
    payInfo: payments.paymentInfo,
    CARRIERS: shipping.CARRIERS,
    TCAT_SPEC: logistics.TCAT_SPEC,
    LG_BRANDS: logistics.BRANDS,
    LG_STATE: logistics.STATE_LABEL,
    trackInfo: shipping.trackInfo,
    autoCompleteAt: shipping.autoCompleteAt,
    demoStatus: shipping.demoStatus,
    isEcpay: payments.isEcpay,
    couponText: coupons.describe,
  });
  delete req.session.adminFlash;
  next();
});

// ---------- 首次設定 / 登入 ----------
const hasAdmins = () => get('SELECT COUNT(*) AS n FROM admins').n > 0;

// 放在公開主機時：用環境變數自動建立老闆帳號，避免資料重置後被陌生人搶先建立管理員
(function seedOwnerFromEnv() {
  const email = String(process.env.ADMIN_EMAIL || '').trim();
  const password = String(process.env.ADMIN_PASSWORD || '');
  if (!email || hasAdmins()) return;
  if (password.length < 8) return console.warn('ADMIN_PASSWORD 至少要 8 個字元，未自動建立管理員帳號');
  run("INSERT INTO admins (name, email, password, role) VALUES (?, ?, ?, 'owner')", String(process.env.ADMIN_NAME || '老闆').trim(), email, hashPassword(password));
  console.log(`已依環境變數建立管理員帳號：${email}`);
})();

// 測試用客戶帳號：每次啟動時若不存在就自動建立（資料重置後也會再出現），方便測試會員、折價券、結帳
// 可用環境變數 TEST_USER_EMAIL / TEST_USER_PASSWORD 改帳密；TEST_USER=off 不建立
(function seedTestCustomer() {
  if (String(process.env.TEST_USER || '').toLowerCase() === 'off') return;
  const email = String(process.env.TEST_USER_EMAIL || 'test@example.com').trim();
  const password = String(process.env.TEST_USER_PASSWORD || 'test1234');
  if (password.length < 8) return console.warn('TEST_USER_PASSWORD 至少要 8 個字元，未建立測試客戶帳號');
  if (get('SELECT 1 FROM customers WHERE email = ?', email)) return;
  run(
    `INSERT INTO customers (name, email, phone, zip, city, street, note, password, registered_at)
     VALUES ('測試客戶', ?, '0900000000', '100', '台北市', '中正區測試路1號', '測試用帳號（系統自動建立）', ?, datetime('now','localtime'))`,
    email, hashPassword(password)
  );
  console.log(`已建立測試客戶帳號：${email}`);
})();

router.get('/setup', (req, res) => {
  if (hasAdmins()) return res.redirect('/admin/login');
  res.render('admin/login', { title: '建立管理員帳號', mode: 'setup', error: null, form: {} });
});
router.post('/setup', (req, res) => {
  if (hasAdmins()) return res.redirect('/admin/login');
  const { name, email, password, confirm } = req.body;
  const error = !name || !email || !password ? '請填寫所有欄位' : password.length < 8 ? '密碼至少 8 個字元' : password !== confirm ? '兩次密碼不一致' : null;
  if (error) return res.status(400).render('admin/login', { title: '建立管理員帳號', mode: 'setup', error, form: req.body });
  const r = run("INSERT INTO admins (name, email, password, role) VALUES (?, ?, ?, 'owner')", name.trim(), email.trim(), hashPassword(password));
  req.session.regenerate(() => {
    req.session.admin = { id: Number(r.lastInsertRowid), name: name.trim(), role: 'owner' };
    log(req, '建立管理員帳號', email);
    res.redirect('/admin');
  });
});

const attempts = new Map();
router.get('/login', (req, res) => {
  if (!hasAdmins()) return res.redirect('/admin/setup');
  res.render('admin/login', { title: '後台登入', mode: 'login', error: null, form: {} });
});
router.post('/login', (req, res) => {
  const key = req.ip + '|' + String(req.body.email || '').toLowerCase();
  const a = attempts.get(key) || { n: 0, until: 0 };
  if (a.until > Date.now()) {
    return res.status(429).render('admin/login', { title: '後台登入', mode: 'login', error: '嘗試次數過多，請 10 分鐘後再試', form: req.body });
  }
  const u = get('SELECT * FROM admins WHERE email = ? AND active = 1', String(req.body.email || '').trim());
  if (!u || !checkPassword(req.body.password || '', u.password)) {
    a.n += 1;
    if (a.n >= 5) (a.until = Date.now() + 10 * 60 * 1000), (a.n = 0);
    attempts.set(key, a);
    return res.status(401).render('admin/login', { title: '後台登入', mode: 'login', error: 'Email 或密碼錯誤', form: req.body });
  }
  attempts.delete(key);
  run("UPDATE admins SET last_login = datetime('now','localtime') WHERE id = ?", u.id);
  const keep = { cart: req.session.cart, compare: req.session.compare, user: req.session.user };
  req.session.regenerate(() => {
    Object.assign(req.session, keep, { admin: { id: u.id, name: u.name, role: u.role } });
    log(req, '登入後台');
    res.redirect(typeof req.query.next === 'string' && req.query.next.startsWith('/admin') ? req.query.next : '/admin');
  });
});
router.get('/logout', (req, res) => {
  delete req.session.admin;
  res.redirect('/admin/login');
});

// 以下都需要登入
router.use((req, res, next) => {
  const s = req.session.admin;
  const u = s && get('SELECT id, name, role, active FROM admins WHERE id = ?', s.id);
  if (!u || !u.active) {
    delete req.session.admin;
    if (!hasAdmins()) return res.redirect('/admin/setup');
    return res.redirect('/admin/login?next=' + encodeURIComponent(req.originalUrl));
  }
  req.session.admin = { id: u.id, name: u.name, role: u.role };
  res.locals.admin = req.session.admin;
  res.locals.badge = {
    orders: get("SELECT COUNT(*) AS n FROM orders WHERE status IN ('pending','paid') AND imported_at IS NULL").n,
    messages: get("SELECT COUNT(*) AS n FROM messages WHERE status = 'new'").n,
    reviews: require('./reviews').pendingCount(),
  };
  res.locals.lineReady = require('./linebot').ready();
  next();
});
const ownerOnly = (req, res, next) => (req.session.admin.role === 'owner' ? next() : res.status(403).render('admin/denied', { title: '權限不足' }));

// ---------- 儀表板 ----------
router.get('/', (req, res) => {
  const s = settings();
  const valid = "status != 'cancelled'";
  const sum = (where) => get(`SELECT COALESCE(SUM(total),0) AS v, COUNT(*) AS n FROM orders WHERE ${valid} AND ${where}`);
  const today = sum("date(created_at) = date('now','localtime')");
  const month = sum("strftime('%Y-%m', created_at) = strftime('%Y-%m','now','localtime')");
  const lastMonth = sum("strftime('%Y-%m', created_at) = strftime('%Y-%m','now','localtime','start of month','-1 month')");
  const range = [7, 30, 90].includes(Number(req.query.range)) ? Number(req.query.range) : 30;
  const days = all(
    `SELECT date(created_at) AS d, SUM(total) AS v, COUNT(*) AS n FROM orders WHERE ${valid} AND date(created_at) >= date('now','localtime','-${range - 1} days') GROUP BY d`
  );
  const byDay = Object.fromEntries(days.map((r) => [r.d, r]));
  const series = [];
  for (let i = range - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 864e5);
    const key = new Date(d.getTime() - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10);
    series.push({ d: key, v: byDay[key]?.v || 0, n: byDay[key]?.n || 0 });
  }
  const threshold = Number(s.low_stock_threshold || 0);
  const todo = {
    awaitingPayment: get("SELECT COUNT(*) AS n FROM orders WHERE status = 'pending' AND payment_status = 'unpaid' AND payment_method != 'cod'").n,
    toShip: get("SELECT COUNT(*) AS n FROM orders WHERE status = 'paid' OR (status = 'pending' AND payment_method = 'cod')").n,
    toRefund: get("SELECT COUNT(*) AS n FROM orders WHERE (status = 'cancelled' AND payment_status = 'paid')").n,
    toInvoice: get(`SELECT COUNT(*) AS n FROM orders WHERE ${INVOICE_TODO}`).n,
    toVoid: get("SELECT COUNT(*) AS n FROM orders WHERE status = 'cancelled' AND invoice_status = 'issued'").n,
    messages: get("SELECT COUNT(*) AS n FROM messages WHERE status = 'new'").n,
    lowStock: get('SELECT COUNT(*) AS n FROM products WHERE track_stock = 1 AND published = 1 AND stock <= ?', threshold).n,
  };
  const rangeTotal = series.reduce((a, d) => a + d.v, 0);
  const rangeCount = series.reduce((a, d) => a + d.n, 0);
  res.render('admin/dashboard', {
    title: '總覽',
    range,
    rangeTotal,
    rangeCount,
    todo,
    today,
    month,
    lastMonth,
    series,
    pendingOrders: get("SELECT COUNT(*) AS n FROM orders WHERE status = 'pending'").n,
    toShip: get("SELECT COUNT(*) AS n FROM orders WHERE status = 'paid'").n,
    newMessages: get("SELECT COUNT(*) AS n FROM messages WHERE status = 'new'").n,
    customers: get('SELECT COUNT(*) AS n FROM customers').n,
    lowStock: all('SELECT id, name, stock FROM products WHERE track_stock = 1 AND published = 1 AND stock <= ? ORDER BY stock LIMIT 8', Number(s.low_stock_threshold || 0)),
    recent: all('SELECT id, name, customer_name, total, status, payment_status, created_at FROM orders ORDER BY id DESC LIMIT 8'),
    top: all(
      `SELECT i.name, SUM(i.qty) AS qty, SUM(i.subtotal) AS amount FROM order_items i JOIN orders o ON o.id = i.order_id
       WHERE o.${valid} AND date(o.created_at) >= date('now','localtime','-${range - 1} days') GROUP BY i.product_id, i.name ORDER BY qty DESC LIMIT 5`
    ),
  });
});

// ---------- 全站搜尋 ----------
router.get('/search', (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.redirect('/admin');
  const L = like(q);
  const orders = all("SELECT id, name, customer_name, total, status, created_at FROM orders WHERE name LIKE ? ESCAPE '\\' OR customer_name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\' OR tracking_number LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT 20", L, L, L, L, L);
  const products = all("SELECT id, name, sku, price, stock, track_stock FROM products WHERE name LIKE ? ESCAPE '\\' OR sku LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT 20", L, L);
  const customers = all("SELECT id, name, email, phone FROM customers WHERE name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT 20", L, L, L);
  const total = orders.length + products.length + customers.length;
  if (total === 1) {
    if (orders[0]) return res.redirect('/admin/orders/' + orders[0].id);
    if (products[0]) return res.redirect('/admin/products/' + products[0].id);
    return res.redirect('/admin/customers/' + customers[0].id);
  }
  res.render('admin/search', { title: '搜尋結果', q, orders, products, customers });
});

// ---------- 訂單 ----------
// 待開發票：已付款（貨到付款要已出貨）、沒取消、還沒有有效發票
const INVOICE_TODO = "status != 'cancelled' AND total > 0 AND (invoice_status IS NULL OR invoice_status IN ('void', 'failed')) AND (payment_status = 'paid' OR (payment_method = 'cod' AND status IN ('shipped', 'completed')))";
function orderFilter(q) {
  const where = [];
  const params = [];
  if (q.todo === 'ship') where.push("(status = 'paid' OR (status = 'pending' AND payment_method = 'cod'))");
  else if (q.todo === 'refund') where.push("(status = 'cancelled' AND payment_status = 'paid')");
  else if (q.todo === 'invoice') where.push(`(${INVOICE_TODO})`);
  else if (q.todo === 'void') where.push("(status = 'cancelled' AND invoice_status = 'issued')");
  else if (q.todo === 'payment') where.push("status = 'pending' AND payment_status = 'unpaid' AND payment_method != 'cod'");
  else if (q.status) where.push('status = ?'), params.push(q.status);
  if (q.payment) where.push('payment_status = ?'), params.push(q.payment);
  if (q.coupon) where.push('coupon_code = ? COLLATE NOCASE'), params.push(q.coupon);
  if (q.from) where.push('date(created_at) >= ?'), params.push(q.from);
  if (q.to) where.push('date(created_at) <= ?'), params.push(q.to);
  if (q.q) {
    where.push("(name LIKE ? ESCAPE '\\' OR customer_name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\' OR coupon_code = ? COLLATE NOCASE)");
    params.push(like(q.q), like(q.q), like(q.q), like(q.q), String(q.q).trim());
  }
  return { sql: where.length ? 'WHERE ' + where.join(' AND ') : '', params };
}
router.get('/orders', (req, res) => {
  const f = orderFilter(req.query);
  const pg = paginate(req, get(`SELECT COUNT(*) AS n FROM orders ${f.sql}`, ...f.params).n);
  const orders = all(`SELECT o.*, (SELECT SUM(qty) FROM order_items i WHERE i.order_id = o.id) AS item_count FROM orders o ${f.sql} ORDER BY id DESC LIMIT ? OFFSET ?`, ...f.params, pg.per, pg.offset);
  const counts = Object.fromEntries(all('SELECT status, COUNT(*) AS n FROM orders GROUP BY status').map((r) => [r.status, r.n]));
  res.render('admin/orders', { title: '訂單', orders, pg, counts });
});
router.get('/orders.csv', (req, res) => {
  const f = orderFilter(req.query);
  const rows = all(`SELECT * FROM orders ${f.sql} ORDER BY id DESC`, ...f.params);
  const items = all(`SELECT order_id, name, qty FROM order_items WHERE order_id IN (SELECT id FROM orders ${f.sql})`, ...f.params);
  const byOrder = {};
  for (const i of items) (byOrder[i.order_id] ||= []).push(`${i.name}×${i.qty}`);
  const data = [
    ['訂單編號', '日期', '狀態', '付款狀態', '客戶', 'Email', '電話', '配送', '地址／門市', '付款方式', '發票', '統編', '發票號碼', '商品', '小計', '折價券', '折扣', '運費', '總計', '物流單號', '備註'],
    ...rows.map((o) => [
      o.name, o.created_at, ORDER_STATUS[o.status], PAYMENT_STATUS[o.payment_status], o.customer_name, o.email, o.phone,
      SHIPPING[o.shipping_method] || o.shipping_method, o.cvs_store || `${o.zip} ${o.city}${o.street}`, PAYMENTS[o.payment_method] || o.payment_method,
      INVOICES[o.invoice_type] || '', o.vat, o.invoice_no ? `${o.invoice_no}${o.invoice_status === 'void' ? '（已作廢）' : o.invoice_sim ? '（模擬）' : ''}` : '', (byOrder[o.id] || []).join('、'), o.subtotal, o.coupon_code || '', o.discount || 0, o.shipping_fee, o.total, o.tracking_number, o.note,
    ]),
  ];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="orders-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(google.toCsv(data));
});
router.get('/orders/:id', (req, res, next) => {
  let o = get('SELECT * FROM orders WHERE id = ?', Number(req.params.id));
  if (!o) return next();
  o = logistics.syncSimulated(o);
  o.items = all('SELECT * FROM order_items WHERE order_id = ?', o.id);
  const history = all("SELECT * FROM logs WHERE detail LIKE ? ORDER BY id DESC LIMIT 20", o.name + '%');
  const shipForm = req.session.shipForm || null;
  delete req.session.shipForm;
  res.render('admin/order', {
    title: '訂單 ' + o.name,
    o,
    invIssueOn: invoice.issueOn(),
    invSimulate: invoice.isSimulate(),
    invNeeded: o.status !== 'cancelled' && o.total > 0 && (o.payment_status === 'paid' || (o.payment_method === 'cod' && ['shipped', 'completed'].includes(o.status))),
    history,
    lgNeeds: logistics.shipmentNeeds(o),
    lgSim: logistics.isSimulate(),
    lgEvents: o.logistics_id ? logistics.events(o.id) : [],
    lgHint: o.logistics_id ? logistics.dropOffHint(o) : '',
    lgSpec: logistics.suggestSpec(o),
    shipForm,
  });
});
const baseUrl = (req) => `${req.protocol}://${req.get('host')}`;
// 透過綠界物流建立託運單並出貨
router.post('/orders/:id/ecpay-ship', async (req, res, next) => {
  try {
    const o = get('SELECT * FROM orders WHERE id = ?', Number(req.params.id));
    if (!o) return next();
    const ready = o.status === 'paid' || (o.status === 'pending' && (o.payment_method === 'cod' || o.payment_status === 'paid'));
    if (!ready || o.logistics_id) {
      flash(req, 'error', o.logistics_id ? '這筆訂單已經建立過託運單了' : '這筆訂單還不能出貨（尚未付款）');
      return res.redirect('/admin/orders/' + o.id);
    }
    o.items = all('SELECT * FROM order_items WHERE order_id = ?', o.id);
    const r = await logistics.createShipment(o, req.body, baseUrl(req));
    if (r.error) {
      flash(req, 'error', r.error);
      req.session.shipForm = r.receiver ? { ...r.receiver, spec: req.body.tcat_spec } : null;
      return res.redirect('/admin/orders/' + o.id);
    }
    changeOrder(req, o, { status: 'shipped', tracking: r.tracking, carrier: r.carrier });
    const fresh = get('SELECT * FROM orders WHERE id = ?', o.id);
    flash(req, 'success', `已建立${r.sim ? '模擬' : r.stage ? '綠界測試' : '綠界'}託運單（單號 ${r.tracking}）。${logistics.dropOffHint(fresh)}`);
    res.redirect('/admin/orders/' + o.id);
  } catch (e) {
    next(e);
  }
});
// 列印託運單
router.get('/orders/:id/label', (req, res, next) => {
  const o = get('SELECT * FROM orders WHERE id = ?', Number(req.params.id));
  if (!o || !o.logistics_id) return next();
  o.items = all('SELECT * FROM order_items WHERE order_id = ?', o.id);
  res.render('admin/label', { o, form: logistics.printForm(o), hint: logistics.dropOffHint(o), store: settings() });
});
// 變更訂單狀態（處理庫存、時間戳記、操作紀錄）
function changeOrder(req, o, { status = o.status, payment = o.payment_status, tracking, carrier, adminNote, cancelReason }) {
  const changes = [];
  tx(() => {
    if (status === 'cancelled' && o.status !== 'cancelled') {
      restoreOrder(o.id, o.coupon_code);
      run("UPDATE orders SET cancelled_at = datetime('now','localtime'), cancelled_by = 'admin', cancel_reason = ? WHERE id = ?", cancelReason || '商家取消', o.id);
    } else if (o.status === 'cancelled' && status !== 'cancelled') {
      if (!o.imported_at) for (const i of all('SELECT product_id, qty FROM order_items WHERE order_id = ?', o.id)) run('UPDATE products SET stock = stock - CASE WHEN track_stock = 1 THEN ? ELSE 0 END, sold_count = sold_count + ? WHERE id = ?', i.qty, i.qty, i.product_id);
      coupons.reuse(o.coupon_code);
    }
    run(
      `UPDATE orders SET status = ?, payment_status = ?, tracking_number = ?, carrier = ?, admin_note = ?,
        paid_at = CASE WHEN ? = 'paid' AND paid_at IS NULL THEN datetime('now','localtime') ELSE paid_at END,
        shipped_at = CASE WHEN ? IN ('shipped','completed') AND shipped_at IS NULL THEN datetime('now','localtime') ELSE shipped_at END,
        refunded_at = CASE WHEN ? = 'refunded' AND refunded_at IS NULL THEN datetime('now','localtime') ELSE refunded_at END,
        updated_at = datetime('now','localtime') WHERE id = ?`,
      status, payment, tracking ?? o.tracking_number, carrier !== undefined && (carrier === '' || shipping.CARRIERS[carrier]) ? carrier || null : o.carrier, adminNote ?? o.admin_note, payment, status, payment, o.id
    );
  });
  if (status !== o.status) changes.push(`狀態：${ORDER_STATUS[o.status]} → ${ORDER_STATUS[status]}`);
  if (payment !== o.payment_status) changes.push(`付款：${PAYMENT_STATUS[o.payment_status]} → ${PAYMENT_STATUS[payment]}`);
  if (tracking != null && (tracking || '') !== (o.tracking_number || '')) changes.push(`物流單號：${tracking}`);
  if (carrier !== undefined && (carrier || null) !== (o.carrier || null) && (carrier === '' || shipping.CARRIERS[carrier])) changes.push(`貨運：${shipping.CARRIERS[carrier]?.name || '未指定'}`);
  if (changes.length) log(req, '更新訂單', `${o.name} ${changes.join('；')}`);
  // 狀態有變就寄信通知顧客
  if (payment === 'paid' && o.payment_status !== 'paid' && !['cancelled', 'completed'].includes(status)) mailer.notify('order_paid', o.id);
  // LINE 聊天室下的單：在聊天室通知顧客已確認收款
  if (payment === 'paid' && o.payment_status !== 'paid' && status !== 'cancelled' && o.line_user_id) require('./linebot').notifyPaid(o.id).catch(() => {});
  if (status === 'shipped' && !['shipped', 'completed'].includes(o.status)) mailer.notify('order_shipped', o.id);
  if (status === 'cancelled' && o.status !== 'cancelled') mailer.notify('order_cancelled', o.id);
  if (payment === 'refunded' && o.payment_status !== 'refunded') mailer.notify('order_refunded', o.id);
  // 電子發票：依設定在付款／出貨時自動開立，取消時自動作廢
  if (status === 'cancelled' && o.status !== 'cancelled') invoice.onEvent(o.id, 'cancelled');
  else {
    if (payment === 'paid' && o.payment_status !== 'paid') invoice.onEvent(o.id, 'paid');
    if (['shipped', 'completed'].includes(status) && !['shipped', 'completed'].includes(o.status)) invoice.onEvent(o.id, 'shipped');
  }
  return changes;
}

const ACTIONS = {
  confirm_payment: (o) => ({ payment: 'paid', status: o.status === 'pending' ? 'paid' : o.status }),
  ship: (o, b) => ({ status: 'shipped', tracking: b.tracking_number ?? o.tracking_number, carrier: b.carrier ?? undefined }),
  complete: (o) => ({ status: 'completed', payment: o.payment_method === 'cod' ? 'paid' : o.payment_status }),
  cancel: (o, b) => ({ status: 'cancelled', cancelReason: String(b.cancel_reason || '').trim().slice(0, 200) }),
  refund: (o) => (o.status === 'cancelled' && o.payment_status === 'paid' ? { payment: 'refunded' } : {}),
};
router.post('/orders/bulk', (req, res) => {
  const ids = [].concat(req.body.ids || []).map(Number).filter(Boolean);
  if (req.body.action === 'print') return res.redirect('/admin/orders/print?ids=' + ids.join(','));
  const fn = ACTIONS[req.body.action];
  let n = 0;
  if (fn) {
    for (const id of ids) {
      const o = get('SELECT * FROM orders WHERE id = ?', id);
      if (o && o.status !== 'cancelled' && changeOrder(req, o, fn(o, {})).length) n++;
    }
  }
  flash(req, 'success', `已更新 ${n} 筆訂單`);
  res.redirect('/admin/orders' + (req.body.back || ''));
});
router.get('/orders/print', (req, res) => {
  const ids = String(req.query.ids || '').split(',').map(Number).filter(Boolean).slice(0, 100);
  const orders = ids.map((id) => {
    const o = get('SELECT * FROM orders WHERE id = ?', id);
    if (o) o.items = all('SELECT * FROM order_items WHERE order_id = ?', o.id);
    return o;
  }).filter(Boolean);
  res.render('admin/print', { title: '出貨單', orders });
});
router.post('/orders/:id/action', (req, res, next) => {
  const o = get('SELECT * FROM orders WHERE id = ?', Number(req.params.id));
  const fn = ACTIONS[req.body.action];
  if (!o || !fn) return next();
  if (req.body.action === 'ship' && !String(req.body.tracking_number || '').trim() && !o.tracking_number) {
    flash(req, 'error', '請先填寫物流單號再出貨');
    return res.redirect('/admin/orders/' + o.id);
  }
  changeOrder(req, o, fn(o, req.body));
  flash(req, 'success', { confirm_payment: '已確認收款', ship: '已標記出貨', complete: '訂單已完成', cancel: '訂單已取消，庫存已加回', refund: '已標記退款完成' }[req.body.action]);
  res.redirect('/admin/orders/' + o.id);
});
router.post('/orders/:id', (req, res, next) => {
  const o = get('SELECT * FROM orders WHERE id = ?', Number(req.params.id));
  if (!o) return next();
  const status = ORDER_STATUS[req.body.status] ? req.body.status : o.status;
  const payment = PAYMENT_STATUS[req.body.payment_status] ? req.body.payment_status : o.payment_status;
  changeOrder(req, o, { status, payment, tracking: req.body.tracking_number, carrier: req.body.carrier, adminNote: req.body.admin_note });
  flash(req, 'success', '訂單已更新');
  res.redirect('/admin/orders/' + o.id);
});
// ---------- 折價券 ----------
router.get('/coupons', (req, res) => {
  const f = coupons.list(req.query);
  const pg = paginate(req, get(`SELECT COUNT(*) AS n FROM coupons ${f.sql}`, ...f.params).n, 50);
  const rows = all(`SELECT * FROM coupons ${f.sql} ORDER BY id DESC LIMIT ? OFFSET ?`, ...f.params, pg.per, pg.offset);
  const edit = req.query.edit ? get('SELECT * FROM coupons WHERE id = ?', Number(req.query.edit)) : null;
  const stats = get("SELECT COUNT(*) AS n, COALESCE(SUM(discount),0) AS saved FROM orders WHERE coupon_code IS NOT NULL AND status != 'cancelled'");
  const form = req.session.couponForm || null;
  delete req.session.couponForm;
  res.render('admin/coupons', { title: '折價券', rows, pg, edit, batches: coupons.batches(), TYPES: coupons.TYPES, stats, form, suggest: coupons.randomCode(8) });
});
// 新增／編輯單張
router.post('/coupons', (req, res) => {
  const { rules, errors } = coupons.rulesFromForm(req.body);
  const id = Number(req.body.id) || null;
  const code = coupons.normCode(req.body.code);
  if (!id && !/^[A-Z0-9-]{3,30}$/.test(code)) errors.push('代碼只能用英文、數字、減號，3–30 個字');
  if (!id && code && get('SELECT 1 FROM coupons WHERE code = ?', code)) errors.push(`代碼 ${code} 已經存在`);
  if (errors.length) {
    flash(req, 'error', errors.join('；'));
    req.session.couponForm = req.body;
    return res.redirect('/admin/coupons' + (id ? '?edit=' + id : '') + '#form');
  }
  if (id) {
    const cols = Object.keys(rules);
    run(`UPDATE coupons SET ${cols.map((c) => c + ' = ?').join(', ')} WHERE id = ?`, ...cols.map((c) => rules[c]), id);
    const c = get('SELECT code FROM coupons WHERE id = ?', id);
    log(req, '更新折價券', `${c?.code}：${coupons.describe(rules)}`);
    flash(req, 'success', `折價券 ${c?.code} 已更新`);
  } else {
    coupons.insert(code, rules);
    log(req, '新增折價券', `${code}：${coupons.describe(rules)}`);
    flash(req, 'success', `已建立折價券 ${code}`);
  }
  res.redirect('/admin/coupons');
});
// 批次產生
router.post('/coupons/generate', (req, res) => {
  const { rules, errors } = coupons.rulesFromForm({ ...req.body, usage_limit: req.body.usage_limit || '1' });
  const count = Number(req.body.count);
  if (!(count >= 1 && count <= 1000)) errors.push('產生數量要在 1–1000 張之間');
  if (errors.length) {
    flash(req, 'error', errors.join('；'));
    req.session.couponForm = { ...req.body, mode: 'batch' };
    return res.redirect('/admin/coupons#form');
  }
  const r = coupons.generate({ prefix: req.body.prefix, count, rules });
  log(req, '產生折價券', `${r.codes.length} 張（批次 ${r.batch}）：${coupons.describe(rules)}`);
  flash(req, 'success', `已產生 ${r.codes.length} 張折價券，可按「下載 CSV」取得代碼清單`);
  res.redirect('/admin/coupons?batch=' + r.batch);
});
router.get('/coupons.csv', (req, res) => {
  const f = coupons.list(req.query);
  const rows = all(`SELECT * FROM coupons ${f.sql} ORDER BY id`, ...f.params);
  const data = [
    ['代碼', '名稱', '優惠', '開始', '結束', '可用次數', '每人限用', '已使用', '狀態', '批次'],
    ...rows.map((c) => [c.code, c.name || '', coupons.describe(c), c.starts_at || '', c.ends_at || '', c.usage_limit ?? '不限', c.per_customer ?? '不限', c.used_count, c.active ? '啟用' : '停用', c.batch || '']),
  ];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="coupons-${req.query.batch || new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(google.toCsv(data));
});
router.post('/coupons/:id/toggle', (req, res) => {
  const c = get('SELECT * FROM coupons WHERE id = ?', Number(req.params.id));
  if (c) {
    run('UPDATE coupons SET active = ? WHERE id = ?', c.active ? 0 : 1, c.id);
    log(req, c.active ? '停用折價券' : '啟用折價券', c.code);
  }
  res.redirect(req.get('referer') || '/admin/coupons');
});
router.post('/coupons/:id/delete', (req, res) => {
  const c = get('SELECT * FROM coupons WHERE id = ?', Number(req.params.id));
  if (c && c.used_count > 0) flash(req, 'error', `${c.code} 已被使用過，不能刪除（可改成停用）`);
  else if (c) {
    run('DELETE FROM coupons WHERE id = ?', c.id);
    log(req, '刪除折價券', c.code);
    flash(req, 'success', `已刪除 ${c.code}`);
  }
  res.redirect('/admin/coupons');
});
// 整批停用／刪除未使用的
router.post('/coupons/batch/:batch', (req, res) => {
  const b = String(req.params.batch);
  if (req.body.action === 'disable') {
    const n = run('UPDATE coupons SET active = 0 WHERE batch = ? AND active = 1', b).changes;
    log(req, '停用折價券', `批次 ${b}：${n} 張`);
    flash(req, 'success', `已停用 ${n} 張`);
  } else if (req.body.action === 'delete_unused') {
    const n = run('DELETE FROM coupons WHERE batch = ? AND used_count = 0', b).changes;
    log(req, '刪除折價券', `批次 ${b} 未使用的 ${n} 張`);
    flash(req, 'success', `已刪除 ${n} 張未使用的折價券`);
  }
  res.redirect('/admin/coupons');
});

// ---------- 商品 ----------
router.get('/products', (req, res) => {
  const where = [];
  const p = [];
  const q = req.query;
  if (q.q) where.push("(p.name LIKE ? ESCAPE '\\' OR p.sku LIKE ? ESCAPE '\\')"), p.push(like(q.q), like(q.q));
  if (q.category) where.push('EXISTS (SELECT 1 FROM product_categories pc WHERE pc.product_id = p.id AND pc.category_id = ?)'), p.push(Number(q.category));
  if (q.status === 'published') where.push('p.published = 1');
  if (q.status === 'draft') where.push('p.published = 0');
  if (q.status === 'out') where.push('p.track_stock = 1 AND p.stock <= 0');
  if (q.status === 'low') where.push('p.track_stock = 1 AND p.stock <= ?'), p.push(Number(settings().low_stock_threshold || 0));
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const pg = paginate(req, get(`SELECT COUNT(*) AS n FROM products p ${w}`, ...p).n, 50);
  const SORT = { name: 'p.name', price: 'p.price', stock: 'p.stock', sold: 'p.sold_count', updated: 'p.updated_at' };
  const sortCol = SORT[q.sort] || 'p.sequence';
  const dir = q.dir === 'desc' ? 'DESC' : 'ASC';
  const products = all(`${PRODUCT_SQL} ${w} ORDER BY ${sortCol} ${dir}, p.id LIMIT ? OFFSET ?`, ...p, pg.per, pg.offset).map((r) => ({ ...toProduct(r), published: Boolean(r.published) }));
  res.render('admin/products', { title: '商品', products, pg, cats: all('SELECT id, name FROM categories ORDER BY sequence, id') });
});
router.post('/products/:id/stock', (req, res) => {
  const id = Number(req.params.id);
  const stock = Math.floor(Number(req.body.stock));
  const p = get('SELECT name, stock FROM products WHERE id = ?', id);
  if (!p || !Number.isFinite(stock)) return res.status(400).json({ error: '數量不正確' });
  run("UPDATE products SET stock = ?, track_stock = 1, updated_at = datetime('now','localtime') WHERE id = ?", stock, id);
  log(req, '調整庫存', `${p.name}：${p.stock} → ${stock}`);
  res.json({ ok: true, stock });
});
router.post('/products/bulk', (req, res) => {
  const ids = [].concat(req.body.ids || []).map(Number).filter(Boolean);
  const act = req.body.action;
  if (ids.length) {
    const ph = ids.map(() => '?').join(',');
    if (act === 'publish') run(`UPDATE products SET published = 1 WHERE id IN (${ph})`, ...ids);
    if (act === 'unpublish') run(`UPDATE products SET published = 0 WHERE id IN (${ph})`, ...ids);
    if (act === 'delete') run(`DELETE FROM products WHERE id IN (${ph})`, ...ids);
    log(req, { publish: '批次上架', unpublish: '批次下架', delete: '批次刪除商品' }[act] || act, `${ids.length} 項商品`);
    flash(req, 'success', `已處理 ${ids.length} 項商品`);
  }
  res.redirect('/admin/products' + (req.body.back || ''));
});
function productForm(res, p, errors = {}) {
  res.render('admin/product-form', {
    title: p.id ? '編輯商品' : '新增商品',
    p,
    errors,
    cats: all('SELECT id, name, parent_id FROM categories ORDER BY sequence, id'),
    brands: all('SELECT id, name FROM brands ORDER BY sequence, id'),
  });
}
const blankProduct = () => ({ meta_description: '', summary: '', faq: '', id: null, name: '', sku: '', price: '', compare_price: '', cost: '', stock: 0, track_stock: 1, brand_id: null, description: '', description_html: '', license_no: '', is_medical: 0, license_holder: '', manufacturer: '', origin: '', spec: '', size_chart: '', precautions: '使用前請詳閱說明書及注意事項。\n如有身體不適，請諮詢醫師或藥師。', images: [], published: 1, featured: 0, sequence: 0, categoryIds: [] });
router.get('/products/new', (req, res) => productForm(res, blankProduct()));
router.get('/products/:id', (req, res, next) => {
  const r = get('SELECT * FROM products WHERE id = ?', Number(req.params.id));
  if (!r) return next();
  const images = JSON.parse(r.images || '[]');
  if (r.image && !images.includes(r.image)) images.unshift(r.image);
  const categoryIds = all('SELECT category_id FROM product_categories WHERE product_id = ?', r.id).map((x) => x.category_id);
  const sales = get("SELECT COALESCE(SUM(qty),0) AS qty FROM order_items i JOIN orders o ON o.id = i.order_id WHERE i.product_id = ? AND o.status != 'cancelled'", r.id).qty;
  productForm(res, { ...r, images, categoryIds, sales, faq: geo.faqToText(geo.parseFaq(r.faq)) });
});
router.post(['/products/new', '/products/:id'], upload.array('image_files', 12), (req, res, next) => {
  const id = req.params.id ? Number(req.params.id) : null;
  if (id && !get('SELECT id FROM products WHERE id = ?', id)) return next();
  const b = req.body;
  const kept = [].concat(b.images || []).filter((u) => !([].concat(b.remove_images || [])).includes(u));
  const urls = String(b.image_urls || '').split(/\s+/).filter((u) => /^(https?:\/\/|\/)/.test(u)).map(google.normalizeImageUrl);
  const images = [...kept, ...urls, ...(req.files || []).map(fileUrl)];
  if (b.main_image && images.includes(b.main_image)) images.unshift(...images.splice(images.indexOf(b.main_image), 1));
  const v = {
    name: String(b.name || '').trim(),
    sku: String(b.sku || '').trim() || null,
    price: Number(b.price),
    compare_price: intOrNull(b.compare_price),
    cost: intOrNull(b.cost),
    stock: Math.floor(Number(b.stock) || 0),
    track_stock: b.track_stock ? 1 : 0,
    ship_size: logistics.TCAT_SPEC[b.ship_size] ? b.ship_size : null,
    brand_id: intOrNull(b.brand_id),
    description: b.description || '',
    description_html: b.description_html || '',
    license_no: b.license_no || '',
    is_medical: b.is_medical ? 1 : 0,
    license_holder: b.license_holder || '',
    manufacturer: b.manufacturer || '',
    origin: b.origin || '',
    spec: b.spec || '',
    size_chart: b.size_chart || '',
    precautions: b.precautions || '',
    meta_description: String(b.meta_description || '').trim().slice(0, 300),
    summary: String(b.summary || '').trim(),
    faq: JSON.stringify(geo.faqFromText(b.faq)),
    image: images[0] || null,
    images: JSON.stringify(images),
    published: b.published ? 1 : 0,
    featured: b.featured ? 1 : 0,
    sequence: Number(b.sequence) || 0,
  };
  const categoryIds = [].concat(b.categories || []).map(Number).filter(Boolean);
  const errors = {};
  if (!v.name) errors.name = '請填寫商品名稱';
  if (!Number.isFinite(v.price) || v.price < 0) errors.price = '請填寫正確的價格';
  if (v.sku && get('SELECT id FROM products WHERE sku = ? AND id IS NOT ?', v.sku, id)) errors.sku = '這個貨號已被其他商品使用';
  if (v.is_medical && !v.license_no) errors.license_no = '醫療器材必須填寫許可證字號（依法須在商品頁揭露）';
  if (Object.keys(errors).length) return productForm(res.status(400), { ...v, faq: b.faq || '', id, images, categoryIds }, errors);
  let pid = id;
  tx(() => {
    const cols = Object.keys(v);
    if (id) run(`UPDATE products SET ${cols.map((c) => c + ' = ?').join(', ')}, updated_at = datetime('now','localtime') WHERE id = ?`, ...Object.values(v), id);
    else pid = Number(run(`INSERT INTO products (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`, ...Object.values(v)).lastInsertRowid);
    run('DELETE FROM product_categories WHERE product_id = ?', pid);
    for (const c of categoryIds) run('INSERT OR IGNORE INTO product_categories (product_id, category_id) VALUES (?, ?)', pid, c);
  });
  geo.autoFillProduct(pid); // 開啟「自動優化」時，補齊空白的搜尋描述、重點摘要、常見問答
  log(req, id ? '編輯商品' : '新增商品', v.name);
  flash(req, 'success', id ? '商品已儲存' : '商品已新增');
  res.redirect(b.save_and_new ? '/admin/products/new' : '/admin/products/' + pid);
});
router.post('/products/:id/delete', (req, res) => {
  const p = get('SELECT name FROM products WHERE id = ?', Number(req.params.id));
  if (p) run('DELETE FROM products WHERE id = ?', Number(req.params.id)), log(req, '刪除商品', p.name);
  flash(req, 'success', '商品已刪除');
  res.redirect('/admin/products');
});
router.post('/products/:id/duplicate', (req, res, next) => {
  const r = get('SELECT * FROM products WHERE id = ?', Number(req.params.id));
  if (!r) return next();
  const nid = tx(() => {
    const n = Number(
      run(
        `INSERT INTO products (name, price, compare_price, cost, stock, track_stock, brand_id, description, description_html, license_no, image, images, published, featured, sequence,
           is_medical, license_holder, manufacturer, origin, spec, size_chart, precautions)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        r.name + '（複製）', r.price, r.compare_price, r.cost, r.track_stock, r.brand_id, r.description, r.description_html, r.license_no, r.image, r.images, r.featured, r.sequence,
        r.is_medical, r.license_holder, r.manufacturer, r.origin, r.spec, r.size_chart, r.precautions
      ).lastInsertRowid
    );
    run('INSERT INTO product_categories (product_id, category_id) SELECT ?, category_id FROM product_categories WHERE product_id = ?', n, r.id);
    return n;
  });
  log(req, '複製商品', r.name);
  flash(req, 'success', '已複製商品（預設為下架，請修改後再上架）');
  res.redirect('/admin/products/' + nid);
});
router.get('/products.csv', (req, res) => {
  const rows = all(`${PRODUCT_SQL} ORDER BY p.sequence, p.id`).map(toProduct);
  const cats = Object.fromEntries(all('SELECT id, name FROM categories').map((c) => [c.id, c.name]));
  const brands = Object.fromEntries(all('SELECT id, name FROM brands').map((c) => [c.id, c.name]));
  const raw = Object.fromEntries(all('SELECT id, compare_price, published, license_holder, manufacturer, origin, spec, precautions FROM products').map((r) => [r.id, r]));
  const data = [
    google.TEMPLATE_HEADER,
    ...rows.map((p) => [
      p.sku, p.name, p.price, raw[p.id].compare_price ?? '', p.trackStock ? p.stock : '', p.categoryIds.map((c) => cats[c]).join('、'),
      brands[p.brandIds[0]] || '', p.description, [p.image, ...p.images].filter((u) => u && !u.endsWith('logo.webp')).map((u) => (u.startsWith('/') ? `${req.protocol}://${req.get('host')}${u}` : u)).join('\n'),
      p.licenseNo, raw[p.id].published ? '是' : '否', p.popular ? '是' : '否', p.sequence,
      raw[p.id].license_holder || '', raw[p.id].manufacturer || '', raw[p.id].origin || '', raw[p.id].spec || '', raw[p.id].precautions || '',
    ]),
  ];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="products-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(google.toCsv(data));
});

// ---------- 分類 / 品牌（共用寫法） ----------
router.get('/categories', (req, res) => {
  const rows = all('SELECT c.*, (SELECT COUNT(*) FROM product_categories pc WHERE pc.category_id = c.id) AS count FROM categories c ORDER BY sequence, id');
  res.render('admin/categories', { title: '商品分類', rows, edit: rows.find((r) => r.id === Number(req.query.edit)) || null });
});
router.post('/categories', upload.single('icon_file'), (req, res) => {
  const b = req.body;
  const id = Number(b.id) || null;
  const name = String(b.name || '').trim();
  if (!name) return flash(req, 'error', '請填寫分類名稱'), res.redirect('/admin/categories');
  if (get('SELECT id FROM categories WHERE name = ? AND id IS NOT ?', name, id)) return flash(req, 'error', '已有相同名稱的分類'), res.redirect('/admin/categories');
  const icon = req.file ? fileUrl(req.file) : b.icon || null;
  const parent = intOrNull(b.parent_id);
  const vals = [name, parent === id ? null : parent, Number(b.sequence) || 0, icon, b.description || '', b.published ? 1 : 0, String(b.seo_intro || '').trim()];
  if (id) run('UPDATE categories SET name = ?, parent_id = ?, sequence = ?, icon = ?, description = ?, published = ?, seo_intro = ? WHERE id = ?', ...vals, id);
  else run('INSERT INTO categories (name, parent_id, sequence, icon, description, published, seo_intro) VALUES (?, ?, ?, ?, ?, ?, ?)', ...vals);
  log(req, id ? '編輯分類' : '新增分類', name);
  flash(req, 'success', '分類已儲存');
  res.redirect('/admin/categories');
});
router.post('/categories/:id/delete', (req, res) => {
  const c = get('SELECT name FROM categories WHERE id = ?', Number(req.params.id));
  if (c) run('DELETE FROM categories WHERE id = ?', Number(req.params.id)), log(req, '刪除分類', c.name);
  flash(req, 'success', '分類已刪除（商品不會被刪除）');
  res.redirect('/admin/categories');
});
router.get('/brands', (req, res) => {
  const rows = all('SELECT b.*, (SELECT COUNT(*) FROM products p WHERE p.brand_id = b.id) AS count FROM brands b ORDER BY sequence, id');
  res.render('admin/brands', { title: '品牌', rows, edit: rows.find((r) => r.id === Number(req.query.edit)) || null });
});
router.post('/brands', upload.single('logo_file'), (req, res) => {
  const b = req.body;
  const id = Number(b.id) || null;
  const name = String(b.name || '').trim();
  if (!name) return flash(req, 'error', '請填寫品牌名稱'), res.redirect('/admin/brands');
  if (get('SELECT id FROM brands WHERE name = ? AND id IS NOT ?', name, id)) return flash(req, 'error', '已有相同名稱的品牌'), res.redirect('/admin/brands');
  const logo = req.file ? fileUrl(req.file) : b.logo || null;
  if (id) run('UPDATE brands SET name = ?, logo = ?, sequence = ? WHERE id = ?', name, logo, Number(b.sequence) || 0, id);
  else run('INSERT INTO brands (name, logo, sequence) VALUES (?, ?, ?)', name, logo, Number(b.sequence) || 0);
  log(req, id ? '編輯品牌' : '新增品牌', name);
  flash(req, 'success', '品牌已儲存');
  res.redirect('/admin/brands');
});
router.post('/brands/:id/delete', (req, res) => {
  const c = get('SELECT name FROM brands WHERE id = ?', Number(req.params.id));
  if (c) run('DELETE FROM brands WHERE id = ?', Number(req.params.id)), log(req, '刪除品牌', c.name);
  flash(req, 'success', '品牌已刪除');
  res.redirect('/admin/brands');
});

// ---------- 客戶 ----------
router.get('/customers', (req, res) => {
  const w = req.query.q ? "WHERE c.name LIKE ? ESCAPE '\\' OR c.email LIKE ? ESCAPE '\\' OR c.phone LIKE ? ESCAPE '\\'" : '';
  const p = req.query.q ? [like(req.query.q), like(req.query.q), like(req.query.q)] : [];
  const pg = paginate(req, get(`SELECT COUNT(*) AS n FROM customers c ${w}`, ...p).n);
  const rows = all(
    `SELECT c.*, (c.password IS NOT NULL) AS member,
      (SELECT COUNT(*) FROM orders o WHERE o.customer_id = c.id AND o.status != 'cancelled') AS orders,
      (SELECT COALESCE(SUM(total),0) FROM orders o WHERE o.customer_id = c.id AND o.status != 'cancelled') AS spent,
      (SELECT MAX(created_at) FROM orders o WHERE o.customer_id = c.id) AS last_order
     FROM customers c ${w} ORDER BY c.id DESC LIMIT ? OFFSET ?`,
    ...p, pg.per, pg.offset
  );
  for (const r of rows) r.lv = r.member ? members.levelOf(r.id) : null;
  res.render('admin/customers', { title: '顧客', rows, pg, tiersOn: members.enabled() });
});
router.get('/customers.csv', (req, res) => {
  const rows = all(`SELECT c.*, (SELECT COUNT(*) FROM orders o WHERE o.customer_id = c.id AND o.status != 'cancelled') AS orders,
    (SELECT COALESCE(SUM(total),0) FROM orders o WHERE o.customer_id = c.id AND o.status != 'cancelled') AS spent FROM customers c ORDER BY c.id`);
  const data = [['姓名', 'Email', '電話', '地址', '會員', '會員等級', '升級累計消費', '訂單數', '累計消費', '建立日期'], ...rows.map((c) => { const lv = c.password ? members.levelOf(c.id) : null; return [c.name, c.email, c.phone, `${c.zip || ''} ${c.city || ''}${c.street || ''}`, c.password ? '是' : '否', lv ? lv.tier.name : '', lv ? lv.spend : '', c.orders, c.spent, c.created_at]; })];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="customers.csv"');
  res.send(google.toCsv(data));
});
// 後台新增顧客（電話訂購、門市客人、VIP 等）
router.get('/customers/new', (req, res) => {
  const form = req.session.customerForm || { member: '1' };
  delete req.session.customerForm;
  res.render('admin/customer-new', { title: '新增顧客', form, tiers: members.tiers(), tiersOn: members.enabled(), discountText: members.discountText });
});
router.post('/customers/new', (req, res) => {
  const b = Object.fromEntries(Object.entries(req.body).map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v]));
  const errors = [];
  if (!b.name) errors.push('請填寫姓名');
  if (!/^\S+@\S+\.\S+$/.test(b.email || '')) errors.push('請填寫正確的 Email（會員用 Email 登入）');
  if (b.phone && !/^[0-9+\-\s()]{8,20}$/.test(b.phone)) errors.push('電話格式不正確');
  const asMember = b.member === '1';
  if (asMember && String(b.password || '').length < 8) errors.push('會員密碼至少 8 個字元（可以按「隨機產生」）');
  const existing = b.email ? get('SELECT id, password FROM customers WHERE email = ?', b.email) : null;
  if (existing && (existing.password || !asMember)) errors.push(`這個 Email 已經是${existing.password ? '會員' : '顧客'}了，請直接到該顧客頁面修改`);
  if (errors.length) {
    flash(req, 'error', errors.join('；'));
    req.session.customerForm = { ...b, password: '' };
    return res.redirect('/admin/customers/new');
  }
  const lvl = asMember && b.level_override ? Math.max(1, Math.min(3, Number(b.level_override) || 0)) || null : null;
  let id;
  if (existing) {
    // 之前以訪客身分下單過：開通成會員，歷史訂單會一起算進累計消費
    run(
      `UPDATE customers SET name = ?, phone = COALESCE(NULLIF(?, ''), phone), zip = COALESCE(NULLIF(?, ''), zip), city = COALESCE(NULLIF(?, ''), city),
        street = COALESCE(NULLIF(?, ''), street), note = ?, password = ?, registered_at = datetime('now','localtime'), level_override = ? WHERE id = ?`,
      b.name, b.phone || '', b.zip || '', b.city || '', b.street || '', b.note || '', hashPassword(b.password), lvl, existing.id
    );
    id = existing.id;
  } else {
    id = Number(
      run(
        `INSERT INTO customers (name, email, phone, zip, city, street, note, password, registered_at, level_override)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${asMember ? "datetime('now','localtime')" : 'NULL'}, ?)`,
        b.name, b.email, b.phone || '', b.zip || '', b.city || '', b.street || '', b.note || '', asMember ? hashPassword(b.password) : null, lvl
      ).lastInsertRowid
    );
  }
  log(req, '新增顧客', `${b.name}（${b.email}）${asMember ? '會員' : '顧客資料'}${existing ? '，由訪客開通' : ''}${lvl ? '，保底 ' + members.tiers()[lvl].name : ''}`);
  flash(
    req,
    'success',
    asMember
      ? `已建立會員「${b.name}」。請告訴顧客：登入 Email ${b.email}，密碼 ${b.password}（密碼只會顯示這一次，請記下來轉告顧客）`
      : `已建立顧客「${b.name}」（未開通會員，不能登入）`
  );
  res.redirect('/admin/customers/' + id);
});
router.get('/customers/:id', (req, res, next) => {
  const c = get('SELECT * FROM customers WHERE id = ?', Number(req.params.id));
  if (!c) return next();
  const orders = all('SELECT * FROM orders WHERE customer_id = ? ORDER BY id DESC', c.id);
  res.render('admin/customer', { title: c.name, c, orders, lv: members.levelOf(c.id), tiersOn: members.enabled(), discountText: members.discountText });
});
router.post('/customers/:id', (req, res) => {
  const b = req.body;
  run('UPDATE customers SET name = ?, phone = ?, zip = ?, city = ?, street = ?, note = ? WHERE id = ?', b.name, b.phone, b.zip, b.city, b.street, b.note, Number(req.params.id));
  if (b.mark_verified) {
    require('./store').markVerified(Number(req.params.id));
    log(req, '手動驗證會員 Email', b.name);
  }
  if ('level_override' in b) {
    const lvl = b.level_override === '' ? null : Math.max(1, Math.min(3, Number(b.level_override) || 0));
    const before = get('SELECT level_override FROM customers WHERE id = ?', Number(req.params.id));
    if ((before?.level_override ?? null) !== lvl) {
      run('UPDATE customers SET level_override = ? WHERE id = ?', lvl, Number(req.params.id));
      log(req, '指定會員等級', `${b.name}：${lvl == null ? '取消保底，依消費自動計算' : '保底 ' + members.tiers()[lvl].name}`);
    }
  }
  if (b.new_password) {
    if (b.new_password.length < 8) return flash(req, 'error', '密碼至少 8 個字元'), res.redirect('/admin/customers/' + req.params.id);
    run('UPDATE customers SET password = ? WHERE id = ?', hashPassword(b.new_password), Number(req.params.id));
    log(req, '重設客戶密碼', b.name);
  }
  log(req, '編輯客戶', b.name);
  flash(req, 'success', '客戶資料已儲存');
  res.redirect('/admin/customers/' + req.params.id);
});

// ---------- 客服訊息 ----------
router.get('/messages', (req, res) => {
  const status = req.query.status === 'done' ? 'done' : req.query.status === 'all' ? null : 'new';
  const rows = all(`SELECT * FROM messages ${status ? 'WHERE status = ?' : ''} ORDER BY id DESC LIMIT 200`, ...(status ? [status] : []));
  res.render('admin/messages', { title: '客服訊息', rows, status: status || 'all' });
});
router.post('/messages/:id', (req, res) => {
  const status = req.body.status === 'done' ? 'done' : 'new';
  run('UPDATE messages SET status = ?, reply_note = COALESCE(?, reply_note) WHERE id = ?', status, req.body.reply_note ?? null, Number(req.params.id));
  log(req, status === 'done' ? '客服訊息已處理' : '客服訊息標為未處理', '#' + req.params.id);
  res.redirect(req.get('referer') || '/admin/messages');
});

// ---------- 匯入（Google 試算表 / CSV） ----------
const previews = new Map(); // token -> { items, source, at }
function planImport(items) {
  return items.map((it) => {
    if (it.errors.length) return { ...it, action: 'error' };
    const ex = (it.sku && get('SELECT id FROM products WHERE sku = ?', it.sku)) || get('SELECT id FROM products WHERE name = ? AND (sku IS NULL OR sku = ?)', it.name, it.sku || '');
    return { ...it, action: ex ? 'update' : 'create', existingId: ex?.id || null };
  });
}
function renderImport(res, extra = {}) {
  const s = settings();
  res.render('admin/import', {
    title: '匯入／匯出',
    plan: null,
    token: null,
    error: null,
    result: null,
    header: google.TEMPLATE_HEADER,
    ...extra,
  });
}
router.get('/import', (req, res) => renderImport(res));
router.get('/import/template.csv', (req, res) => {
  const data = [
    google.TEMPLATE_HEADER,
    ['FS-001', '量子訊息多那之護膝', '2800', '3200', '50', '身體護具與支撐', '愛放鬆 fun song', '商品簡介…', 'https://example.com/a.jpg', '衛部醫器製壹字第000000號', '是', '是', '1'],
  ];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="product-template.csv"');
  res.send(google.toCsv(data));
});
function storePreview(req, res, items, source) {
  const plan = planImport(items);
  const token = crypto.randomBytes(12).toString('hex');
  previews.set(token, { plan, source, at: Date.now(), admin: req.session.admin.id });
  for (const [k, v] of previews) if (Date.now() - v.at > 30 * 60 * 1000) previews.delete(k);
  renderImport(res, { plan, token, source });
}
router.post(
  '/import/google',
  ah(async (req, res) => {
    const sheetUrl = String(req.body.sheet_url || '').trim();
    try {
      const rows = await google.fetchSheet({ sheetUrl });
      saveSettings({ google_sheet_url: sheetUrl }); // 讀得到才記住，下次自動帶入
      storePreview(req, res, google.rowsToProducts(rows), 'Google 試算表');
    } catch (e) {
      renderImport(res.status(400), { error: e.message });
    }
  })
);
router.post('/import/csv', csvUpload.single('file'), (req, res) => {
  try {
    if (!req.file) throw new Error('請選擇 CSV 檔案');
    storePreview(req, res, google.rowsToProducts(google.parseCsv(req.file.buffer.toString('utf8'))), 'CSV 檔案');
  } catch (e) {
    renderImport(res.status(400), { error: e.message });
  }
});
router.post('/import/confirm', (req, res) => {
  const pv = previews.get(req.body.token);
  if (!pv || pv.admin !== req.session.admin.id) return renderImport(res.status(400), { error: '預覽已過期，請重新讀取試算表' });
  previews.delete(req.body.token);
  const unpublishMissing = Boolean(req.body.unpublish_missing);
  const result = { created: 0, updated: 0, skipped: 0, unpublished: 0, newCats: [], newBrands: [] };
  tx(() => {
    const catId = (name) => {
      const c = get('SELECT id FROM categories WHERE name = ?', name);
      if (c) return c.id;
      result.newCats.push(name);
      return Number(run('INSERT INTO categories (name, sequence) VALUES (?, 99)', name).lastInsertRowid);
    };
    const brandId = (name) => {
      const b = get('SELECT id FROM brands WHERE name = ?', name);
      if (b) return b.id;
      result.newBrands.push(name);
      return Number(run('INSERT INTO brands (name) VALUES (?)', name).lastInsertRowid);
    };
    const touched = new Set();
    for (const it of pv.plan) {
      if (it.action === 'error') {
        result.skipped++;
        continue;
      }
      const v = { name: it.name, price: it.price, published: it.published };
      if (it.sku) v.sku = it.sku;
      if (it.compare_price !== undefined) v.compare_price = it.compare_price;
      if (it.cost !== undefined && !Number.isNaN(it.cost)) v.cost = it.cost;
      if (it.stock !== undefined) (v.stock = it.stock), (v.track_stock = 1);
      if (it.brand !== undefined) v.brand_id = it.brand ? brandId(it.brand) : null;
      if (it.description !== undefined) v.description = it.description;
      if (it.license_no !== undefined) (v.license_no = it.license_no), (v.is_medical = it.license_no ? 1 : 0);
      for (const f of ['license_holder', 'manufacturer', 'origin', 'spec', 'precautions']) if (it[f] !== undefined) v[f] = it[f];
      if (it.featured !== undefined) v.featured = it.featured;
      if (it.sequence !== undefined) v.sequence = it.sequence;
      if (it.images !== undefined) (v.images = JSON.stringify(it.images)), (v.image = it.images[0] || null);
      const cols = Object.keys(v);
      let pid = it.existingId;
      const existing = pid ? get('SELECT id FROM products WHERE id = ?', pid) : null;
      if (existing) {
        run(`UPDATE products SET ${cols.map((c) => c + ' = ?').join(', ')}, updated_at = datetime('now','localtime') WHERE id = ?`, ...Object.values(v), pid);
        result.updated++;
      } else {
        pid = Number(run(`INSERT INTO products (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`, ...Object.values(v)).lastInsertRowid);
        result.created++;
      }
      touched.add(pid);
      if (it.categories !== undefined) {
        run('DELETE FROM product_categories WHERE product_id = ?', pid);
        for (const name of it.categories) run('INSERT OR IGNORE INTO product_categories (product_id, category_id) VALUES (?, ?)', pid, catId(name));
      }
    }
    if (unpublishMissing && touched.size) {
      const ids = [...touched];
      result.unpublished = Number(run(`UPDATE products SET published = 0 WHERE published = 1 AND id NOT IN (${ids.map(() => '?').join(',')})`, ...ids).changes);
    }
  });
  log(req, '匯入商品', `${pv.source}：新增 ${result.created}、更新 ${result.updated}、略過 ${result.skipped}${result.unpublished ? `、下架 ${result.unpublished}` : ''}`);
  renderImport(res, { result });
});

// ---------- 匯入歷史訂單 ----------
const orderImport = require('./orderImport');
const renderOrderImport = (res, extra = {}) => res.render('admin/import-orders', { title: '匯入／匯出', plan: null, token: null, error: null, result: null, source: '', header: orderImport.TEMPLATE_HEADER, ...extra });
function orderPreview(req, res, rows, source) {
  const plan = orderImport.plan(rows);
  const token = crypto.randomBytes(12).toString('hex');
  previews.set(token, { orders: plan, source, at: Date.now(), admin: req.session.admin.id });
  renderOrderImport(res, { plan, token, source });
}
router.get('/import/orders', (req, res) => renderOrderImport(res));
router.get('/import/orders/template.csv', (req, res) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="order-template.csv"');
  res.send(google.toCsv([orderImport.TEMPLATE_HEADER, ...orderImport.TEMPLATE_ROWS]));
});
router.post(
  '/import/orders/google',
  ah(async (req, res) => {
    const sheetUrl = String(req.body.sheet_url || '').trim();
    try {
      const rows = await google.fetchSheet({ sheetUrl });
      saveSettings({ order_sheet_url: sheetUrl });
      orderPreview(req, res, rows, 'Google 試算表');
    } catch (e) {
      renderOrderImport(res.status(400), { error: e.message });
    }
  })
);
router.post('/import/orders/csv', csvUpload.single('file'), (req, res) => {
  try {
    if (!req.file) throw new Error('請選擇 CSV 檔案');
    orderPreview(req, res, google.parseCsv(req.file.buffer.toString('utf8')), 'CSV 檔案');
  } catch (e) {
    renderOrderImport(res.status(400), { error: e.message });
  }
});
router.post('/import/orders/confirm', (req, res) => {
  const pv = previews.get(req.body.token);
  if (!pv || !pv.orders || pv.admin !== req.session.admin.id) return renderOrderImport(res.status(400), { error: '預覽已過期，請重新讀取' });
  previews.delete(req.body.token);
  // 預覽到確認之間資料可能變了（例如有新訂單用了同一個編號），重新檢查一次
  const result = orderImport.apply(pv.orders.map((o) => (o.action !== 'error' && !o.existingId && get('SELECT id FROM orders WHERE name = ?', o.order_no) ? { ...o, action: 'error' } : o)));
  log(req, '匯入訂單', `${pv.source}：新增 ${result.created}、更新 ${result.updated}、略過 ${result.skipped}、新顧客 ${result.newCustomers}`);
  renderOrderImport(res, { result });
});

// ---------- 設定 ----------
const SETTING_GROUPS = [
  ['商店資訊', [
    ['store_name', '商店名稱'], ['company_name', '公司全名'], ['founded_year', '成立年份'], ['tax_id', '統一編號'],
    ['license_no', '醫療器材販賣業藥商許可執照字號'], ['address', '公司地址'], ['phone', '客服電話'], ['email', '客服信箱'],
    ['service_hours', '客服時間'], ['reply_days', '客服回覆天數（工作天）'], ['partner_brands_text', '關於我們頁的合作品牌文字'],
  ]],
  ['網站公告', [['announcement', '頁面最上方公告列文字（留空 = 不顯示）'], ['hot_keywords', '熱門搜尋關鍵字（逗號分隔，顯示在搜尋框下方）'], ['fda_lookup_url', '食藥署許可證查詢網址']]],
  ['社群連結', [['line_id', 'LINE 官方帳號 ID'], ['line_url', 'LINE 加好友網址'], ['facebook_url', 'Facebook 網址'], ['instagram_url', 'Instagram 網址']]],
  ['運費與出貨', [
    ['shipping_home', '宅配運費（元）', 'number'], ['shipping_cvs', '超商取貨運費（元）', 'number'], ['free_shipping_threshold', '免運門檻（元）', 'number'],
    ['ship_days', '付款後出貨天數（例：1–3）'], ['auto_complete_days', '出貨後幾天自動完成訂單（顧客沒按「已收到」時；0 = 不自動）', 'number'],
    ['ship_demo', '顧客端貨運模擬演示（出貨後約 1 分鐘跑完貨態；正式營運請關閉）', 'onoff'],
    ['customer_cancel', '顧客可自行取消訂單（出貨前）', 'onoff'], ['refund_days', '退款處理天數（工作天；退換貨政策頁也會用）', 'number'], ['delivery_days', '宅配到貨天數（例：1–2）'], ['low_stock_threshold', '低庫存提醒數量', 'number'],
  ]],
  ['會員快速登入', [
    ['oauth_line_id', 'LINE Login Channel ID'], ['oauth_line_secret', 'LINE Login Channel secret', 'password'],
    ['oauth_google_id', 'Google 用戶端 ID（Client ID）'], ['oauth_google_secret', 'Google 用戶端密鑰（Client secret）', 'password'],
  ]],
];
// 「LINE／Google 登入」在後台選單自成一頁，其他群組留在商店設定
const SOCIAL_GROUP = '會員快速登入';
const siteBaseOf = (req) => (settings().site_url || '').trim().replace(/\/+$/, '') || `${req.protocol}://${req.get('host')}`;
router.get('/settings', ownerOnly, (req, res) => res.render('admin/settings', { title: '商店設定', groups: SETTING_GROUPS.filter(([g]) => g !== SOCIAL_GROUP), s: settings(), siteBase: siteBaseOf(req) }));
router.get('/social-login', ownerOnly, (req, res) => res.render('admin/settings', { title: '登入', groups: SETTING_GROUPS.filter(([g]) => g === SOCIAL_GROUP), s: settings(), siteBase: siteBaseOf(req) }));
router.post(['/settings', '/social-login'], ownerOnly, (req, res) => {
  const back = req.path === '/social-login' ? '/admin/social-login' : '/admin/settings';
  const vals = {};
  for (const [, fields] of SETTING_GROUPS) {
    for (const [key, , type] of fields) {
      if (!(key in req.body)) continue;
      if ((type === 'secret' || type === 'password') && req.body[key] === '__KEEP__') continue;
      vals[key] = req.body[key];
    }
  }
  saveSettings(vals);
  log(req, '更新設定', Object.keys(vals).join(', '));
  flash(req, 'success', '設定已儲存');
  res.redirect(back);
});


// ---------- LINE 官方帳號（聊天室商店） ----------
const linebot = require('./linebot');
const lineMenuUpload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, 'line-richmenu-' + Date.now().toString(36) + IMG_EXT[file.mimetype]),
  }),
  limits: { fileSize: 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => cb(null, ['image/jpeg', 'image/png'].includes(file.mimetype)),
});
// 讀 JPEG／PNG 的寬高（不用另外裝套件）
function imageSize(file) {
  const b = fs.readFileSync(file);
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) };
      i += 2 + b.readUInt16BE(i + 2);
    }
  }
  return null;
}
router.get('/line-bot', ownerOnly, (req, res) => {
  const s = settings();
  res.render('admin/line-bot', {
    title: 'LINE 官方帳號',
    s,
    ready: linebot.ready(),
    siteBase: siteBaseOf(req),
    testers: linebot.testers().filter((t) => !linebot.envTesters().includes(t)),
    envTesters: linebot.envTesters(),
    users: linebot.recentUsers(),
    stats: linebot.stats(),
    items: linebot.MENU_ITEMS,
    menuImage: s.line_richmenu_image || '/img/line-richmenu.jpg',
  });
});
router.post('/line-bot/test', ownerOnly, ah(async (req, res) => {
  try {
    const info = await linebot.botInfo();
    if (info.basicId) saveSettings({ line_basic_id: info.basicId });
    flash(req, 'success', `連線成功：${info.displayName || ''}（${info.basicId || ''}）`);
  } catch (e) {
    flash(req, 'error', '連線失敗：' + e.message + '。請檢查環境變數的金鑰是否正確。');
  }
  res.redirect('/admin/line-bot');
}));
const saveTesters = (list) => saveSettings({ line_testers: [...new Set(list)].join('\n') });
router.post('/line-bot/testers', ownerOnly, (req, res) => {
  const raw = String(req.body.line_testers || '').split(/[\s,，]+/).filter(Boolean);
  const ok = raw.filter((x) => /^U[0-9a-f]{32}$/.test(x));
  saveTesters(ok);
  log(req, '更新 LINE 測試人員', `${ok.length} 人`);
  flash(req, raw.length === ok.length ? 'success' : 'error', raw.length === ok.length ? '測試人員名單已儲存' : `已儲存 ${ok.length} 人；有 ${raw.length - ok.length} 筆格式不對（要 U 開頭共 33 碼），已略過`);
  res.redirect('/admin/line-bot');
});
router.post('/line-bot/testers/add', ownerOnly, (req, res) => {
  const id = String(req.body.user_id || '');
  if (/^U[0-9a-f]{32}$/.test(id)) {
    saveTesters([...linebot.testers(), id]);
    log(req, '加入 LINE 測試人員', id);
    flash(req, 'success', '已加入測試人員。如果圖文選單是「只給測試人員」，請再按一次「套用給測試人員」。');
  }
  res.redirect('/admin/line-bot');
});
router.post('/line-bot/menu', ownerOnly, ah(async (req, res) => {
  const scope = req.body.scope === 'all' ? 'all' : 'testers';
  try {
    const r = await linebot.applyMenu(scope);
    log(req, '套用 LINE 圖文選單', scope === 'all' ? '所有好友' : `測試人員 ${r.count} 人`);
    flash(req, 'success', scope === 'all' ? '圖文選單已套用給所有好友（好友重新打開聊天室就會看到）' : `圖文選單已套用給 ${r.count} 位測試人員`);
  } catch (e) {
    flash(req, 'error', '套用失敗：' + e.message);
  }
  res.redirect('/admin/line-bot');
}));
router.post('/line-bot/menu/remove', ownerOnly, ah(async (req, res) => {
  try {
    await linebot.removeMenu();
    log(req, '移除 LINE 圖文選單');
    flash(req, 'success', '圖文選單已移除');
  } catch (e) {
    flash(req, 'error', '移除失敗：' + e.message);
  }
  res.redirect('/admin/line-bot');
}));
// 新好友歡迎訊息（卡片）
const linewelcome = require('./linewelcome');
router.get('/line-bot/welcome', ownerOnly, (req, res) => {
  res.render('admin/line-welcome', { title: '新好友歡迎訊息', w: linewelcome.current(), ACTIONS: linewelcome.ACTIONS, MAX: linewelcome.MAX_CARDS });
});
router.post('/line-bot/welcome', ownerOnly, (req, res) => {
  upload.any()(req, res, (err) => {
    const files = req.files || [];
    const drop = () => files.forEach((f) => fs.rmSync(f.path, { force: true }));
    if (err) {
      drop();
      flash(req, 'error', err.code === 'LIMIT_FILE_SIZE' ? '圖片不能超過 5MB' : '上傳失敗：' + err.message);
      return res.redirect('/admin/line-bot/welcome');
    }
    if (req.body.reset === '1') {
      drop();
      linewelcome.reset();
      log(req, '還原 LINE 新好友歡迎訊息');
      flash(req, 'success', '已改回預設的歡迎訊息');
      return res.redirect('/admin/line-bot/welcome');
    }
    const b = { ...req.body };
    for (const f of files) {
      const m = /^image_file_(\d)$/.exec(f.fieldname);
      if (m) b['image_' + m[1]] = fileUrl(f);
      else fs.rmSync(f.path, { force: true });
    }
    try {
      linewelcome.save(linewelcome.clean(b));
      log(req, '修改 LINE 新好友歡迎訊息');
      flash(req, 'success', '已儲存。新加入的好友（或封鎖後再加回來）會收到新的歡迎訊息');
    } catch (e) {
      drop();
      flash(req, 'error', e.message);
    }
    res.redirect('/admin/line-bot/welcome');
  });
});
// 其他程式（例如瓦器）留下的圖文選單
router.get('/line-bot/other-menus', ownerOnly, ah(async (req, res) => {
  let data = null, error = '';
  try {
    data = await linebot.listMenus();
  } catch (e) {
    error = e.message;
  }
  res.render('admin/line-bot-menus', { title: '其他程式留下的圖文選單', data, error, ready: linebot.ready() });
}));
router.get('/line-bot/other-menus/:id/image', ownerOnly, ah(async (req, res) => {
  const img = await linebot.menuImage(req.params.id).catch(() => null);
  if (!img) return res.status(404).end();
  res.set('Cache-Control', 'private, max-age=600').type(img.type).send(img.body);
}));
router.post('/line-bot/other-menus/delete', ownerOnly, ah(async (req, res) => {
  const ids = req.body.all === '1' ? (await linebot.listMenus().catch(() => ({ menus: [] }))).menus.filter((m) => !m.isOurs).map((m) => m.id) : [String(req.body.id || '')];
  const done = [], failed = [];
  for (const id of ids) {
    try {
      const m = await linebot.deleteMenu(id);
      done.push(m.name || m.chatBarText || id);
    } catch (e) {
      failed.push(e.message);
    }
  }
  if (done.length) log(req, '刪除其他程式的 LINE 圖文選單', done.join('、'));
  const ok = done.length ? `已刪除 ${done.length} 個選單：${done.join('、')}（好友重新打開聊天室後就不會再看到）` : '';
  if (failed.length) flash(req, 'error', (ok ? ok + '。' : '') + '刪除失敗：' + failed.join('；'));
  else flash(req, 'success', ok || '沒有其他程式留下的選單');
  res.redirect('/admin/line-bot/other-menus');
}));
router.post('/line-bot/menu/image', ownerOnly, (req, res) => {
  lineMenuUpload.single('image')(req, res, (err) => {
    const f = req.file;
    const bad = (msg) => {
      if (f) fs.rmSync(f.path, { force: true });
      flash(req, 'error', msg);
      res.redirect('/admin/line-bot');
    };
    if (err) return bad(err.code === 'LIMIT_FILE_SIZE' ? '圖片超過 1 MB，請壓縮後再上傳' : '上傳失敗：' + err.message);
    if (!f) return bad('請選擇 JPG 或 PNG 圖片');
    const size = imageSize(f.path);
    if (!size || size.w !== 2500 || size.h !== 1686) return bad(`圖片尺寸要剛好 2500 × 1686 像素${size ? `（這張是 ${size.w} × ${size.h}）` : ''}`);
    const old = settings().line_richmenu_image;
    if (old && old.startsWith('/uploads/line-richmenu-')) fs.rmSync(path.join(UPLOAD_DIR, path.basename(old)), { force: true });
    saveSettings({ line_richmenu_image: fileUrl(f) });
    log(req, '更換 LINE 圖文選單圖片');
    flash(req, 'success', '圖片已更新，請按「套用」更新到 LINE');
    res.redirect('/admin/line-bot');
  });
});
router.post('/line-bot/menu/image/reset', ownerOnly, (req, res) => {
  const old = settings().line_richmenu_image;
  if (old && old.startsWith('/uploads/line-richmenu-')) fs.rmSync(path.join(UPLOAD_DIR, path.basename(old)), { force: true });
  saveSettings({ line_richmenu_image: '' });
  flash(req, 'success', '已改回預設圖片，請按「套用」更新到 LINE');
  res.redirect('/admin/line-bot');
});

// ---------- 會員等級 ----------
router.get('/members', (req, res) => {
  const t = members.tiers();
  const counts = [0, 0, 0, 0];
  for (const c of all('SELECT id FROM customers WHERE password IS NOT NULL')) counts[members.levelOf(c.id).index]++;
  res.render('admin/members', { title: '會員等級', tiers: t, counts, on: members.enabled(), discountText: members.discountText });
});
router.post('/members', ownerOnly, (req, res) => {
  const b = req.body;
  const t = [0, 1, 2, 3].map((i) => ({
    name: String(b['name' + i] || '').trim().slice(0, 20),
    min: i === 0 ? 0 : Math.round(Number(b['min' + i])),
    discount: Math.round(Number(b['discount' + i]) * 10) / 10,
  }));
  const errors = [];
  if (t.some((x) => !x.name)) errors.push('每個等級都要有名稱');
  if (t.some((x) => !(x.min >= 0))) errors.push('門檻要是 0 以上的數字');
  for (let i = 1; i < 4; i++) if (!(t[i].min > t[i - 1].min)) errors.push('升級門檻要一級比一級高');
  if (t.some((x) => !(x.discount >= 0 && x.discount <= 50))) errors.push('折扣 % 要在 0–50 之間（0 = 不打折）');
  if (errors.length) {
    flash(req, 'error', [...new Set(errors)].join('；'));
    return res.redirect('/admin/members');
  }
  saveSettings({ member_tiers: JSON.stringify(t), member_tiers_on: b.on ? '1' : '0' });
  log(req, '更新會員等級', (b.on ? '' : '［已關閉］') + t.map((x) => `${x.name} ${x.min}+ ${x.discount}%`).join('；'));
  flash(req, 'success', '會員等級已儲存，所有會員的等級會依新門檻自動重新計算');
  res.redirect('/admin/members');
});

// ---------- 付款與物流（同一頁，各自有模擬／啟用開關） ----------
const PAY_METHODS = ['card', 'ecpay_atm', 'atm', 'cod'];
const LG_FLAGS = ['lg_unimart', 'lg_fami', 'lg_hilife', 'lg_okmart', 'lg_tcat'];
// ---------- 電子發票 ----------
// 字軌：新增／刪除
router.post('/invoice/tracks', ownerOnly, (req, res) => {
  const r = req.body.delete ? invoice.deleteTrack(req.body.delete) : invoice.addTrack(req.body);
  if (r.ok) log(req, '電子發票字軌', r.ok);
  flash(req, r.ok ? 'success' : 'error', r.ok || r.error);
  res.redirect('/admin/payments#invoice');
});
// 列印電子發票證明聯
router.get('/orders/:id/invoice/print', (req, res, next) => {
  const o = get('SELECT * FROM orders WHERE id = ?', Number(req.params.id));
  if (!o || !o.invoice_no) return next();
  res.render('pages/invoice-print', invoice.printData(o));
});
// 舊網址導到「付款與物流」的發票區塊
router.get('/invoice', ownerOnly, (req, res) => res.redirect('/admin/payments#invoice'));
// 訂單頁：手動開立／作廢
router.post('/orders/:id/invoice', async (req, res, next) => {
  try {
    const o = get('SELECT * FROM orders WHERE id = ?', Number(req.params.id));
    if (!o) return next();
    if (req.body.do === 'void') {
      const r = await invoice.voidInvoice(o.id, String(req.body.reason || '').trim() || '訂單資料錯誤');
      if (r.ok) log(req, '作廢發票', `${o.name} ${o.invoice_no}`);
      flash(req, r.ok ? 'success' : 'error', r.ok ? `已作廢發票 ${o.invoice_no}` : `作廢失敗：${r.error}`);
    } else {
      const r = await invoice.issue(o.id);
      if (r.ok) log(req, '開立發票', `${o.name} ${r.order.invoice_no}`);
      flash(req, r.ok ? 'success' : 'error', r.ok ? `已開立發票 ${r.order.invoice_no}${r.order.invoice_sim ? '（模擬）' : ''}` : `開立失敗：${r.error}`);
    }
    res.redirect('/admin/orders/' + o.id);
  } catch (e) {
    next(e);
  }
});

// ---------- Email 通知 ----------
router.get('/email', ownerOnly, (req, res) => {
  mailer.prune();
  res.render('admin/email', {
    title: 'Email 通知',
    s: settings(),
    mode: mailer.mailMode(),
    smtpReady: Boolean(mailer.mailVia()),
    brevo: Boolean(mailer.brevoKey()),
    smtpEnv: mailer.envSmtp(),
    EVENTS: mailer.EVENTS,
    adminEmail: mailer.adminEmail(),
    base: mailer.baseUrl(),
    logs: all('SELECT id, kind, to_addr, subject, status, error, created_at FROM mail_log ORDER BY id DESC LIMIT 100'),
  });
});
router.post('/email', ownerOnly, (req, res) => {
  const b = req.body;
  const vals = {};
  for (const k of ['smtp_host', 'smtp_user', 'mail_from_name', 'mail_from', 'notify_email', 'site_url']) vals[k] = String(b[k] || '').trim();
  vals.smtp_port = b.smtp_port === '587' ? '587' : '465';
  vals.site_url = vals.site_url.replace(/\/+$/, '');
  if (vals.site_url && !/^https?:\/\//.test(vals.site_url)) vals.site_url = 'https://' + vals.site_url;
  if (b.smtp_pass !== '__KEEP__') vals.smtp_pass = String(b.smtp_pass || '').replace(/\s+/g, ''); // Gmail 應用程式密碼常被複製成「abcd efgh …」
  if (mailer.envSmtp() || mailer.brevoKey()) for (const k of ['smtp_host', 'smtp_user', 'smtp_port', 'smtp_pass']) delete vals[k]; // 由主機環境變數設定，表單不覆蓋
  for (const k of Object.keys(mailer.EVENTS)) vals['mail_' + k] = b['mail_' + k] ? '1' : '0';
  const problems = [];
  for (const k of ['notify_email', 'mail_from']) if (vals[k] && !mailer.validEmail(vals[k])) problems.push(k === 'notify_email' ? '店家收通知的信箱格式不對' : '寄件信箱格式不對');
  vals.mail_mode = b.mail_mode === 'live' ? 'live' : 'simulate';
  if (vals.mail_mode === 'live' && !mailer.mailVia({ ...settings(), ...vals })) problems.push(mailer.brevoKey() ? '還沒填寄件信箱' : '還沒填好寄信帳號（伺服器、帳號、密碼）');
  if (problems.length) {
    vals.mail_mode = 'simulate';
    for (const k of ['notify_email', 'mail_from']) if (vals[k] && !mailer.validEmail(vals[k])) delete vals[k];
  }
  const was = mailer.mailMode();
  saveSettings(vals);
  log(req, '更新 Email 通知', `${vals.mail_mode === 'live' ? '啟用（真的寄信）' : '模擬'}；關閉：${Object.entries(mailer.EVENTS).filter(([k]) => vals['mail_' + k] === '0').map(([, e]) => e.label).join('、') || '無'}`);
  if (problems.length) flash(req, 'error', `其他設定已儲存。${problems.join('、')}，所以仍維持「模擬」。`);
  else flash(req, 'success', was !== vals.mail_mode ? (vals.mail_mode === 'live' ? '已啟用 Email 通知：顧客會真的收到信' : '已切換為模擬：信不會真的寄出') : '已儲存');
  res.redirect('/admin/email');
});
router.post('/email/test', ownerOnly, async (req, res, next) => {
  try {
    const to = String(req.body.to || '').trim();
    if (!mailer.validEmail(to)) flash(req, 'error', '請填寫正確的收件信箱');
    else {
      const r = await mailer.sendTest(to);
      if (r.status === 'sent') flash(req, 'success', `測試信已寄到 ${to}，請到信箱確認（沒看到的話看一下垃圾郵件匣）。`);
      else {
        const gmail = mailer.mailVia() === 'smtp' && /gmail/i.test(mailer.smtpConfig()?.host || '');
        const auth = /auth|535|534|Invalid login|Username and Password/i.test(r.error || '');
        const timeout = mailer.mailVia() === 'smtp' && /timeout|ETIMEDOUT|ECONNREFUSED|ENETUNREACH/i.test(r.error || '');
        flash(req, 'error', `寄送失敗：${r.error}${auth && gmail ? '。Gmail 要用「應用程式密碼」（16 碼），不是登入密碼，而且要先開啟兩步驟驗證。' : ''}${timeout ? '。連不到寄信伺服器：主機可能擋了寄信連接埠（Render 免費方案會擋），請改用 Brevo 寄信 API（見說明文件）。' : ''}`);
      }
    }
    res.redirect('/admin/email');
  } catch (e) {
    next(e);
  }
});
// 預覽信件內容（sandbox：信裡的內容不能執行程式）
const mailPage = (res, html) => res.set('Content-Security-Policy', 'sandbox allow-popups allow-popups-to-escape-sandbox').type('html').send(html || '<p>找不到這封信</p>');
router.get('/email/log/:id', ownerOnly, (req, res) => mailPage(res, get('SELECT html FROM mail_log WHERE id = ?', Number(req.params.id))?.html));
router.get('/email/preview/:event', ownerOnly, (req, res) => mailPage(res, mailer.preview(req.params.event)));

router.get('/payments', ownerOnly, (req, res) => {
  const counts = Object.fromEntries(all("SELECT payment_method AS m, COUNT(*) AS n FROM orders WHERE status != 'cancelled' GROUP BY payment_method").map((r) => [r.m, r.n]));
  const lgCounts = Object.fromEntries(all("SELECT cvs_brand AS b, COUNT(*) AS n FROM orders WHERE cvs_brand IS NOT NULL GROUP BY cvs_brand").map((r) => ['lg_' + String(r.b).toLowerCase(), r.n]));
  lgCounts.lg_tcat = get("SELECT COUNT(*) AS n FROM orders WHERE logistics_sub = 'TCAT'").n;
  const cfg = logistics.config();
  res.render('admin/payments', {
    ecpayEnv: ecpayFromEnv(),
    title: '付款與物流',
    s: settings(),
    methods: PAY_METHODS,
    counts,
    mode: payments.payMode(),
    lgMode: logistics.lgMode(),
    lgStage: Boolean(cfg && cfg.stage),
    lgCounts,
    TCAT_SPEC: logistics.TCAT_SPEC,
    TCAT_TEMP: logistics.TCAT_TEMP,
    TEST: logistics.TEST_ACCOUNTS,
    base: baseUrl(req),
    invMode: invoice.mode(),
    invSelf: invoice.isSelf(),
    invTracks: invoice.listTracks(),
    invLeft: invoice.numbersLeft(new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)),
    invPeriodNow: invoice.periodOf(new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)),
    invPeriodLabel: invoice.periodLabel,
    invPendingUpload: get("SELECT COUNT(*) AS n FROM orders WHERE invoice_upload IS NOT NULL AND invoice_sim = 0").n,
    tk: turnkey.summary(),
    TK_KINDS: turnkey.KINDS,
    TK_STATUS: turnkey.STATUS,
    invReady: invoice.hasAccount(),
    invStage: !invoice.isSelf() && Boolean(invoice.config()?.stage),
    invIssueOn: invoice.issueOn(),
    ISSUE_ON: invoice.ISSUE_ON,
    invRecent: all('SELECT id, name, total, invoice_status, invoice_no, invoice_date, invoice_sim, invoice_error FROM orders WHERE invoice_status IS NOT NULL ORDER BY COALESCE(invoice_date, updated_at) DESC LIMIT 20'),
  });
});
// 舊網址導到同一頁的物流區塊
router.get('/logistics', ownerOnly, (req, res) => res.redirect('/admin/payments#logistics'));

function savePayments(req, b) {
  const vals = {};
  for (const m of PAY_METHODS) vals['pay_' + m] = b['pay_' + m] ? '1' : '0';
  if (!ecpayFromEnv()) {
    vals.ecpay_merchant_id = String(b.ecpay_merchant_id || '').trim();
    for (const k of ['ecpay_hash_key', 'ecpay_hash_iv']) if (b[k] !== '__KEEP__') vals[k] = String(b[k] || '').trim();
  }
  vals.bank_info = String(b.bank_info || '');
  vals.payment_deadline_days = String(Math.max(1, Math.min(60, Number(b.payment_deadline_days) || 3)));
  vals.pay_mode = b.pay_mode === 'live' ? 'live' : 'simulate';
  const next = { ...settings(), ...vals };
  if (vals.pay_mode === 'live' && !(next.ecpay_merchant_id && next.ecpay_hash_key && next.ecpay_hash_iv)) {
    vals.pay_mode = 'simulate';
    saveSettings(vals);
    return { error: '付款：還沒在最上方填綠界的特店編號、HashKey、HashIV，所以仍維持「模擬」，填好後再切到「啟用」。' };
  }
  if (vals.pay_mode === 'live' && logistics.isTestId(next.ecpay_merchant_id)) {
    vals.pay_mode = 'simulate';
    saveSettings(vals);
    return { error: '付款：目前填的是綠界「物流」測試帳號，不能用來收款，所以付款仍維持「模擬」。' };
  }
  const was = payments.payMode();
  saveSettings(vals);
  log(req, '更新付款方式', `${vals.pay_mode === 'live' ? '啟用（真的收款）' : '模擬'}；開啟：${PAY_METHODS.filter((m) => vals['pay_' + m] === '1').map((m) => PAYMENTS[m].split('（')[0]).join('、')}`);
  return { ok: was !== vals.pay_mode ? (vals.pay_mode === 'live' ? '已啟用付款：顧客付款會透過綠界真的收款' : '已切換為模擬付款') : '' };
}
function saveLogistics(req, b) {
  const vals = {};
  for (const k of LG_FLAGS) vals[k] = b[k] ? '1' : '0';
  vals.lg_cvs_type = b.lg_cvs_type === 'B2C' ? 'B2C' : 'C2C';
  vals.lg_tcat_spec = logistics.TCAT_SPEC[b.lg_tcat_spec] ? b.lg_tcat_spec : '0001';
  vals.lg_tcat_temp = logistics.TCAT_TEMP[b.lg_tcat_temp] ? b.lg_tcat_temp : '0001';
  for (const k of ['lg_sender_name', 'lg_sender_phone', 'lg_sender_tel', 'lg_sender_zip', 'lg_sender_address']) vals[k] = String(b[k] || '').trim();
  vals.lg_sender_phone = vals.lg_sender_phone.replace(/[\s-]/g, '');
  vals.lg_mode = b.lg_mode === 'live' ? 'live' : 'simulate';
  const next = { ...settings(), ...vals };
  const problems = [];
  if (vals.lg_mode === 'live') {
    if (!logistics.hasAccount(next)) problems.push('還沒在最上方填綠界的特店編號、HashKey、HashIV');
    if (!/^([一-鿿]{2,5}|[A-Za-z][A-Za-z ]{3,9})$/.test(next.lg_sender_name)) problems.push('寄件人姓名要是 2–5 個中文字或 4–10 個英文字母');
    if (!/^09\d{8}$/.test(next.lg_sender_phone)) problems.push('寄件人手機要是 09 開頭的 10 碼');
    if (next.lg_tcat === '1' && (!/^\d{3,5}$/.test(next.lg_sender_zip) || next.lg_sender_address.length < 6)) problems.push('開啟黑貓宅配要填寄件人郵遞區號與地址');
  }
  if (problems.length) {
    vals.lg_mode = 'simulate';
    saveSettings(vals);
    return { error: `物流：${problems.join('、')}，所以仍維持「模擬」，填好後再切到「啟用」。` };
  }
  const was = logistics.lgMode();
  saveSettings(vals);
  const stage = logistics.config()?.stage;
  log(req, '更新物流設定', `${vals.lg_mode === 'live' ? (stage ? '啟用（綠界測試環境）' : '啟用') : '模擬'}；${vals.lg_cvs_type}；${LG_FLAGS.filter((k) => vals[k] === '1').join(', ')}`);
  return { ok: was !== vals.lg_mode ? (vals.lg_mode === 'live' ? (stage ? '已啟用綠界物流（測試環境，不會真的出貨）' : '已啟用綠界物流：出貨會建立真的託運單') : '已切換為模擬物流') : '' };
}
function saveInvoice(req, b) {
  const vals = {};
  const problems0 = [];
  for (const k of ['invoice_hash_key', 'invoice_hash_iv']) if (k in b && b[k] !== '__KEEP__') vals[k] = String(b[k] || '').trim();
  vals.invoice_issue_on = invoice.ISSUE_ON[b.invoice_issue_on] ? b.invoice_issue_on : 'paid';
  vals.invoice_love_name = String(b.invoice_love_name || '').trim().slice(0, 40);
  if ('invoice_member_carrier' in b) {
    const mc = String(b.invoice_member_carrier || '').trim().toUpperCase();
    if (mc && !/^[A-Z0-9]{6}$/.test(mc)) problems0.push('會員載具類別號碼是 6 碼英數字');
    else vals.invoice_member_carrier = mc;
  }
  const love = String(b.invoice_love_code || '').trim();
  const problems = problems0;
  if (love && !/^\d{3,7}$/.test(love)) problems.push('捐贈碼為 3–7 位數字');
  else vals.invoice_love_code = love;
  vals.invoice_mode = b.invoice_mode === 'live' ? 'live' : 'simulate';
  const next = { ...settings(), ...vals };
  let blocked = false;
  if (vals.invoice_mode === 'live' && invoice.isSelf() && !invoice.numbersLeft(new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10))) {
    problems.push('本期還沒有登記字軌（財政部配給的發票號碼）');
    vals.invoice_mode = 'simulate';
    blocked = true;
  } else if (vals.invoice_mode === 'live' && !invoice.isSelf() && !invoice.hasAccount(next)) {
    problems.push('還沒在最上方填綠界特店編號與電子發票的 HashKey、HashIV');
    vals.invoice_mode = 'simulate';
    blocked = true;
  }
  const was = invoice.mode();
  saveSettings(vals);
  log(req, '更新電子發票設定', `${vals.invoice_mode === 'live' ? (!invoice.isSelf() && invoice.config()?.stage ? '啟用（綠界測試環境）' : '啟用') : '模擬'}；${invoice.ISSUE_ON[vals.invoice_issue_on]}`);
  if (problems.length) return { error: `電子發票：${problems.join('、')}${blocked ? '，所以仍維持「模擬」，填好後再切到「啟用」' : ''}。` };
  return { ok: was !== vals.invoice_mode ? (vals.invoice_mode === 'live' ? (invoice.isSelf() ? '已啟用電子發票：之後會用登記的字軌開立正式發票' : invoice.config()?.stage ? '已啟用電子發票（綠界測試環境，不是正式發票）' : '已啟用電子發票：之後會透過綠界開立') : '已切換為模擬發票') : '' };
}
// ---------- Turnkey 同步程式 ----------
const turnkey = require('./turnkey');
// 下載同步程式：每次下載都產生新金鑰（舊的同步程式就不能用了）
router.get('/turnkey/kangban-turnkey.ps1', ownerOnly, (req, res) => {
  const script = turnkey.agentScript(siteBaseOf(req), turnkey.newToken());
  log(req, '下載 Turnkey 同步程式', '產生新的連線金鑰');
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="kangban-turnkey.ps1"');
  res.send(script);
});
router.get('/turnkey/install.cmd', ownerOnly, (req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="install.cmd"');
  res.send(turnkey.installCmd());
});
router.get('/turnkey/:id.xml', ownerOnly, (req, res, next) => {
  const q = get('SELECT * FROM turnkey_queue WHERE id = ?', Number(req.params.id));
  if (!q || !q.xml) return next();
  res.type('application/xml').send(q.xml);
});
router.post('/turnkey/:id/retry', ownerOnly, (req, res) => {
  const r = turnkey.retry(req.params.id);
  if (r.ok) log(req, '重送 Turnkey', r.ok);
  flash(req, r.ok ? 'success' : 'error', r.ok || r.error);
  res.redirect('/admin/payments#turnkey');
});
router.post('/payments', ownerOnly, (req, res) => {
  const results = [savePayments(req, req.body), saveLogistics(req, req.body), saveInvoice(req, req.body)];
  const errors = results.map((r) => r.error).filter(Boolean);
  const oks = results.map((r) => r.ok).filter(Boolean);
  if (errors.length) flash(req, 'error', `其他設定已儲存。${errors.join(' ')}`);
  else flash(req, 'success', oks.length ? oks.join('；') : '付款、物流與發票設定已儲存');
  res.redirect('/admin/payments');
});

// ---------- 管理員 ----------
router.get('/admins', ownerOnly, (req, res) => res.render('admin/admins', { title: '帳號與權限', rows: all('SELECT id, name, email, role, active, last_login, created_at FROM admins ORDER BY id') }));
router.post('/admins', ownerOnly, (req, res) => {
  const { name, email, password, role } = req.body;
  if (!name || !email || !password || password.length < 8) return flash(req, 'error', '請填寫姓名、Email，密碼至少 8 個字元'), res.redirect('/admin/admins');
  if (get('SELECT id FROM admins WHERE email = ?', email.trim())) return flash(req, 'error', '這個 Email 已經是管理員'), res.redirect('/admin/admins');
  run('INSERT INTO admins (name, email, password, role) VALUES (?, ?, ?, ?)', name.trim(), email.trim(), hashPassword(password), role === 'owner' ? 'owner' : 'staff');
  log(req, '新增管理員', email);
  flash(req, 'success', '已新增管理員');
  res.redirect('/admin/admins');
});
router.post('/admins/:id', ownerOnly, (req, res) => {
  const id = Number(req.params.id);
  const target = get('SELECT * FROM admins WHERE id = ?', id);
  if (!target) return res.redirect('/admin/admins');
  const owners = get("SELECT COUNT(*) AS n FROM admins WHERE role = 'owner' AND active = 1").n;
  if (req.body.action === 'toggle') {
    if (id === req.session.admin.id) return flash(req, 'error', '不能停用自己的帳號'), res.redirect('/admin/admins');
    if (target.role === 'owner' && target.active && owners <= 1) return flash(req, 'error', '至少要保留一位啟用中的擁有者'), res.redirect('/admin/admins');
    run('UPDATE admins SET active = 1 - active WHERE id = ?', id);
    log(req, target.active ? '停用管理員' : '啟用管理員', target.email);
  } else if (req.body.action === 'role') {
    const role = req.body.role === 'owner' ? 'owner' : 'staff';
    if (target.role === 'owner' && role === 'staff' && owners <= 1) return flash(req, 'error', '至少要保留一位擁有者'), res.redirect('/admin/admins');
    run('UPDATE admins SET role = ? WHERE id = ?', role, id);
    log(req, '變更管理員權限', `${target.email} → ${role}`);
  } else if (req.body.action === 'password' && req.body.password?.length >= 8) {
    run('UPDATE admins SET password = ? WHERE id = ?', hashPassword(req.body.password), id);
    log(req, '重設管理員密碼', target.email);
  } else {
    return flash(req, 'error', '密碼至少 8 個字元'), res.redirect('/admin/admins');
  }
  flash(req, 'success', '已更新');
  res.redirect('/admin/admins');
});
router.get('/profile', (req, res) => res.render('admin/profile', { title: '我的帳號', me: get('SELECT name, email FROM admins WHERE id = ?', req.session.admin.id) }));
router.post('/profile', (req, res) => {
  const me = get('SELECT * FROM admins WHERE id = ?', req.session.admin.id);
  const { name, current, password, confirm } = req.body;
  if (password) {
    if (!checkPassword(current || '', me.password)) return flash(req, 'error', '目前密碼錯誤'), res.redirect('/admin/profile');
    if (password.length < 8 || password !== confirm) return flash(req, 'error', '新密碼至少 8 個字元，且兩次輸入要相同'), res.redirect('/admin/profile');
    run('UPDATE admins SET password = ? WHERE id = ?', hashPassword(password), me.id);
    log(req, '變更自己的密碼');
  }
  if (name && name !== me.name) run('UPDATE admins SET name = ? WHERE id = ?', name.trim(), me.id), (req.session.admin.name = name.trim());
  flash(req, 'success', '已儲存');
  res.redirect('/admin/profile');
});

// ---------- 操作紀錄 ----------
router.get('/logs', ownerOnly, (req, res) => {
  const pg = paginate(req, get('SELECT COUNT(*) AS n FROM logs').n, 50);
  res.render('admin/logs', { title: '操作紀錄', rows: all('SELECT * FROM logs ORDER BY id DESC LIMIT ? OFFSET ?', pg.per, pg.offset), pg });
});

// ---------- AI 搜尋優化（GEO／AEO／AIO） ----------
const track = require('./track');
router.get('/geo', (req, res) => {
  if (req.query.tab === 'track') {
    const days = [7, 30, 90].includes(Number(req.query.range)) ? Number(req.query.range) : 30;
    return res.render('admin/geo-track', {
      title: 'AI 搜尋優化', tab: 'track', t: track.report(days), checks: track.listChecks(),
      tools: track.CHECK_TOOLS, results: track.CHECK_RESULTS, today: new Date(Date.now() - new Date().getTimezoneOffset() * 6e4).toISOString().slice(0, 10),
    });
  }
  const report = geo.audit();
  const tab = geo.CATS[req.query.tab] ? req.query.tab : 'overview';
  if (tab === 'overview') return res.render('admin/geo', { title: 'AI 搜尋優化', tab, report });
  const cat = report.cats[tab];
  const filter = req.query.f || 'issues';
  const items = filter === 'all' ? cat.items : cat.items.filter((i) => i.issues.length);
  res.render('admin/geo-cat', {
    title: 'AI 搜尋優化', tab, cat, items, filter, s: settings(),
    answerBots: geo.ANSWER_BOTS, trainBots: geo.TRAIN_BOTS, summary: geo.siteSummary(), FIX: GEO_FIX[tab],
  });
});
// 每一類可以自動補齊的項目
const GEO_FIX = {
  geo: [['category', '分類介紹段落']],
  aeo: [['summary', '商品重點摘要'], ['faq', '商品常見問答']],
  aio: [['meta', '商品搜尋描述'], ['pages', '頁面搜尋描述']],
};
// 每一類可以調整的設定
const GEO_SETTINGS = {
  geo: (b) => ({ geo_bots_answer: b.geo_bots_answer === 'block' ? 'block' : 'allow', geo_bots_train: b.geo_bots_train === 'block' ? 'block' : 'allow', geo_llms: b.geo_llms ? '1' : '0', llms_summary: String(b.llms_summary || '').trim().slice(0, 1000) }),
  aeo: (b) => ({ aeo_show_summary: b.aeo_show_summary ? '1' : '0', aeo_show_faq: b.aeo_show_faq ? '1' : '0', aeo_faq_ld: b.aeo_faq_ld ? '1' : '0', aeo_faq_max: String(Math.max(3, Math.min(10, Number(b.aeo_faq_max) || 6))), aeo_auto: b.aeo_auto ? '1' : '0' }),
  aio: (b) => ({ aio_ld: b.aio_ld ? '1' : '0', aio_meta_len: String([120, 150, 160].includes(Number(b.aio_meta_len)) ? Number(b.aio_meta_len) : 150), aio_auto: b.aio_auto ? '1' : '0' }),
};
router.post('/geo/checks', (req, res) => {
  const b = req.body;
  if (!String(b.question || '').trim() || !track.CHECK_TOOLS.includes(b.tool) || !track.CHECK_RESULTS[b.result]) {
    flash(req, 'error', '請填寫問題，並選擇 AI 工具和結果');
  } else {
    track.addCheck({ day: /^\d{4}-\d{2}-\d{2}$/.test(b.day) ? b.day : new Date().toISOString().slice(0, 10), tool: b.tool, question: String(b.question).trim().slice(0, 300), result: b.result, note: String(b.note || '').slice(0, 500), admin: req.session.admin.name });
    log(req, '新增 AI 搜尋檢查紀錄', `${b.tool}：${String(b.question).slice(0, 40)} → ${track.CHECK_RESULTS[b.result]}`);
    flash(req, 'success', '已記錄');
  }
  res.redirect('/admin/geo?tab=track#checks');
});
router.post('/geo/checks/:id/delete', (req, res) => {
  track.deleteCheck(req.params.id);
  res.redirect('/admin/geo?tab=track#checks');
});
router.post('/geo/fix', (req, res) => {
  const cat = geo.CATS[req.body.cat] ? req.body.cat : null;
  const allowed = cat ? GEO_FIX[cat].map(([k]) => k) : Object.values(GEO_FIX).flat().map(([k]) => k);
  const targets = [].concat(req.body.targets || []).filter((t) => allowed.includes(t));
  const back = '/admin/geo' + (cat ? '?tab=' + cat : '');
  if (!targets.length) return flash(req, 'error', '請至少勾選一個項目'), res.redirect(back);
  const score = () => (cat ? geo.audit().cats[cat].score : geo.audit().score);
  const before = score();
  const n = geo.autoFix({ targets, overwrite: req.body.overwrite === '1' });
  const after = score();
  const parts = [n.meta && `商品搜尋描述 ${n.meta}`, n.summary && `重點摘要 ${n.summary}`, n.faq && `常見問答 ${n.faq}`, n.category && `分類介紹 ${n.category}`, n.pages && `頁面描述 ${n.pages}`].filter(Boolean);
  const label = cat ? geo.CATS[cat].name + ' ' : '';
  log(req, `AI 搜尋自動優化 ${label}`.trim(), `${parts.join('、') || '沒有需要補的項目'}；${label}分數 ${before} → ${after}`);
  flash(req, 'success', parts.length ? `已自動補齊：${parts.join('、')}。${label}分數 ${before} → ${after}` : '目前沒有需要自動補齊的空白欄位');
  res.redirect(back);
});
router.post('/geo/settings', ownerOnly, (req, res) => {
  const cat = GEO_SETTINGS[req.body.cat] ? req.body.cat : null;
  if (!cat) return res.redirect('/admin/geo');
  const vals = GEO_SETTINGS[cat](req.body);
  saveSettings(vals);
  log(req, `更新 ${geo.CATS[cat].name} 設定`, Object.entries(vals).filter(([k]) => k !== 'llms_summary').map(([k, v]) => `${k}=${v}`).join('、'));
  flash(req, 'success', `${geo.CATS[cat].name} 設定已儲存`);
  res.redirect('/admin/geo?tab=' + cat + '#settings');
});
// ---------- 各類專屬編輯：GEO／AEO／AIO 只顯示、只儲存自己負責的欄位 ----------
const GEO_EDIT = {
  product: { geo: ['description', 'spec', 'medical', 'categories'], aeo: ['summary', 'faq'], aio: ['meta_description'] },
  category: { geo: ['cat_description', 'seo_intro'] },
  page: { aio: ['page_meta'] },
};
function geoEditTarget(req) {
  const kind = req.params.kind;
  const cat = req.query.cat || req.body.cat;
  const fields = GEO_EDIT[kind] && GEO_EDIT[kind][cat];
  if (!fields) return null;
  const table = { product: 'products', category: 'categories', page: 'pages' }[kind];
  const row = get(`SELECT * FROM ${table} WHERE id = ?`, Number(req.params.id));
  return row ? { kind, cat, fields, row } : null;
}
function geoEditView(res, t, form = {}, errors = {}) {
  const r = t.row;
  const v = {
    description: r.description, spec: r.spec, is_medical: r.is_medical || (r.license_no ? 1 : 0), license_no: r.license_no, license_holder: r.license_holder, manufacturer: r.manufacturer,
    summary: r.summary, faq: t.kind === 'product' ? geo.faqToText(geo.parseFaq(r.faq)) : '', meta_description: r.meta_description, seo_intro: r.seo_intro,
    categoryIds: t.kind === 'product' ? all('SELECT category_id FROM product_categories WHERE product_id = ?', r.id).map((x) => x.category_id) : [],
    ...form,
  };
  const audit = geo.audit().cats[t.cat];
  const item = audit.items.find((i) => i.kind === t.kind && i.id === r.id);
  res.render('admin/geo-edit', {
    title: 'AI 搜尋優化', tab: t.cat, t, v, errors, item, catInfo: geo.CATS[t.cat],
    cats: t.fields.includes('categories') ? all('SELECT * FROM categories ORDER BY sequence, id') : [],
    name: r.name || r.title, publicUrl: item ? item.url : '#',
  });
}
router.get('/geo/edit/:kind/:id', (req, res, next) => {
  const t = geoEditTarget(req);
  if (!t) return next();
  geoEditView(res, t);
});
router.post('/geo/edit/:kind/:id', (req, res, next) => {
  const t = geoEditTarget(req);
  if (!t) return next();
  const b = req.body;
  const has = (f) => t.fields.includes(f);
  const set = {};
  const errors = {};
  if (has('description')) set.description = String(b.description || '');
  if (has('spec')) set.spec = String(b.spec || '');
  if (has('medical')) {
    Object.assign(set, { is_medical: b.is_medical ? 1 : 0, license_no: String(b.license_no || '').trim(), license_holder: String(b.license_holder || ''), manufacturer: String(b.manufacturer || '') });
    if (set.is_medical && !set.license_no) errors.license_no = '醫療器材必須填寫許可證字號（依法須在商品頁揭露）';
  }
  if (has('summary')) set.summary = String(b.summary || '').trim();
  if (has('faq')) set.faq = JSON.stringify(geo.faqFromText(b.faq));
  if (has('meta_description') || has('page_meta')) set.meta_description = String(b.meta_description || '').trim().slice(0, 300);
  if (has('cat_description')) set.description = String(b.description || '');
  if (has('seo_intro')) set.seo_intro = String(b.seo_intro || '').trim();
  const categoryIds = has('categories') ? [].concat(b.categories || []).map(Number).filter(Boolean) : null;
  if (Object.keys(errors).length) return geoEditView(res.status(400), t, { ...set, faq: b.faq || '', categoryIds: categoryIds || [] }, errors);
  const table = { product: 'products', category: 'categories', page: 'pages' }[t.kind];
  const stamp = t.kind === 'category' ? '' : ", updated_at = datetime('now','localtime')";
  tx(() => {
    const cols = Object.keys(set);
    if (cols.length) run(`UPDATE ${table} SET ${cols.map((c) => c + ' = ?').join(', ')}${stamp} WHERE id = ?`, ...Object.values(set), t.row.id);
    if (categoryIds) {
      run('DELETE FROM product_categories WHERE product_id = ?', t.row.id);
      for (const c of categoryIds) run('INSERT OR IGNORE INTO product_categories (product_id, category_id) VALUES (?, ?)', t.row.id, c);
    }
  });
  const name = t.row.name || t.row.title;
  log(req, `AI 搜尋優化：編輯 ${geo.CATS[t.cat].name}`, name);
  flash(req, 'success', `「${name}」的 ${geo.CATS[t.cat].name} 內容已儲存`);
  res.redirect(b.next === 'list' ? `/admin/geo?tab=${t.cat}` : `/admin/geo/edit/${t.kind}/${t.row.id}?cat=${t.cat}`);
});
router.get('/geo/suggest/:id', (req, res) => {
  const sug = geo.suggestForProduct(Number(req.params.id));
  if (!sug) return res.status(404).json({ error: '找不到商品' });
  res.json(sug);
});

// ---------- 網站編輯（類似 Odoo） ----------
const cms = require('./cms');
const safeBack = (b) => (typeof b === 'string' && b.startsWith('/') && !b.startsWith('//') && !b.startsWith('/admin') ? b : '/');
router.get('/cms/edit', (req, res) => {
  req.session.editMode = req.query.on === '1';
  if (req.session.editMode) log(req, '進入網站編輯模式');
  res.redirect(safeBack(req.query.back));
});
router.post('/cms/save', (req, res) => {
  const changes = req.body && typeof req.body.changes === 'object' ? req.body.changes : null;
  if (!changes) return res.status(400).json({ error: '沒有要儲存的內容' });
  const contentChanges = {};
  const blockChanges = {};
  const settingChanges = {};
  const menuChanges = [];
  for (const [k, v] of Object.entries(changes)) {
    if (k.startsWith('pg:')) blockChanges[k] = v;
    // 頂部公告列：直接存回「商店設定 → 網站公告」，兩邊永遠一致
    else if (k === 'set:announcement') settingChanges.announcement = String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
    // 選單連結（例如頂部服務列）：直接改選單資料，和「選單」管理頁一致
    else if (/^menu:\d+$/.test(k)) menuChanges.push([Number(k.slice(5)), v]);
    else contentChanges[k] = v;
  }
  cms.saveContent(contentChanges);
  cms.applyBlockChanges(blockChanges);
  if (Object.keys(settingChanges).length) saveSettings(settingChanges);
  for (const [id, v] of menuChanges) {
    if (!v || typeof v !== 'object') continue;
    const label = String(v.text || '').trim().slice(0, 60);
    const url = cms.safeUrl(v.href);
    const blocked = url === '#' && String(v.href || '').trim() !== '#'; // 不安全的網址：保留原本的連結
    if (label && url && !blocked) run('UPDATE menus SET label = ?, url = ?, new_tab = ? WHERE id = ?', label, url, v.newTab ? 1 : 0, id);
  }
  log(req, '編輯網站內容', `${Object.keys(changes).length} 項：${Object.keys(changes).slice(0, 5).join('、')}`);
  res.json({ ok: true });
});
router.post('/cms/block', (req, res) => {
  try {
    const b = req.body || {};
    cms.blockOp(Number(b.pageId), b);
    const pg = cms.getPageById(b.pageId);
    log(req, '編輯頁面區塊', `${pg ? pg.title : b.pageId}：${b.op}${b.type ? ' ' + (cms.BLOCKS[b.type] || {}).label : ''}`);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
router.post('/cms/upload', (req, res) => {
  upload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? '圖片不能超過 5MB' : '上傳失敗' });
    if (!req.file) return res.status(400).json({ error: '請選擇 JPG、PNG、WebP 或 GIF 圖片' });
    res.json({ url: fileUrl(req.file) });
  });
});
router.get('/cms/targets', (req, res) => {
  const catUrl = (c) => `/shop/category/${encodeURIComponent(c.name)}-${c.id}`;
  const prodUrl = (p) => `/shop/${encodeURIComponent(p.name.replace(/[\s/?#]+/g, '-').toLowerCase())}-${p.id}`;
  res.json({
    基本頁面: [
      { title: '首頁', url: '/' }, { title: '所有商品', url: '/shop' }, { title: '聯絡我們', url: '/contactus' },
      { title: '訂單查詢', url: '/order-lookup' }, { title: '會員中心', url: '/my' }, { title: '購物車', url: '/shop/cart' },
    ],
    網站頁面: cms.listPages().filter((p) => p.slug !== 'home').map((p) => ({ title: p.title, url: p.system ? '/' + p.slug : '/p/' + p.slug })),
    商品分類: all('SELECT id, name FROM categories ORDER BY sequence, id').map((c) => ({ title: c.name, url: catUrl(c) })),
    商品: all('SELECT id, name FROM products WHERE published = 1 ORDER BY sequence, id LIMIT 300').map((p) => ({ title: p.name, url: prodUrl(p) })),
  });
});

// 頁面管理
const pageUrl = (p) => (p.slug === 'home' ? '/' : p.system ? '/' + p.slug : '/p/' + p.slug);
router.get('/pages', (req, res) => {
  const rows = cms.listPages().map((p) => ({ ...p, url: pageUrl(p) }));
  res.render('admin/pages', { title: '頁面', rows });
});
const slugOk = (v) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(v);
router.post('/pages', (req, res) => {
  const title = String(req.body.title || '').trim();
  const slug = String(req.body.slug || '').trim().toLowerCase();
  if (!title) return flash(req, 'error', '請填寫頁面名稱'), res.redirect('/admin/pages');
  if (!slugOk(slug)) return flash(req, 'error', '網址只能用小寫英文、數字和「-」，例如 summer-sale'), res.redirect('/admin/pages');
  if (get('SELECT id FROM pages WHERE slug = ?', slug)) return flash(req, 'error', '這個網址已經被使用'), res.redirect('/admin/pages');
  const tpl = req.body.template;
  const blocks = tpl === 'blank' ? [] : tpl === 'landing'
    ? [{ type: 'banner', data: cms.BLOCKS.banner.data() }, { type: 'cards', data: cms.BLOCKS.cards.data() }, { type: 'products', data: cms.BLOCKS.products.data() }, { type: 'buttons', data: cms.BLOCKS.buttons.data() }]
    : [{ type: 'pagehead', data: { title, text: '' } }, { type: 'richtext', data: cms.BLOCKS.richtext.data() }];
  run('INSERT INTO pages (slug, title, blocks, published) VALUES (?, ?, ?, 0)', slug, title, JSON.stringify(blocks));
  log(req, '新增頁面', `${title}（/p/${slug}）`);
  req.session.editMode = true;
  res.redirect('/p/' + slug);
});
router.post('/pages/:id', (req, res) => {
  const p = cms.getPageById(req.params.id);
  if (!p) return res.redirect('/admin/pages');
  const title = String(req.body.title || p.title).trim();
  let slug = p.slug;
  if (!p.system && req.body.slug !== undefined) {
    const ns = String(req.body.slug).trim().toLowerCase();
    if (!slugOk(ns)) return flash(req, 'error', '網址只能用小寫英文、數字和「-」'), res.redirect('/admin/pages');
    if (ns !== p.slug && get('SELECT id FROM pages WHERE slug = ?', ns)) return flash(req, 'error', '這個網址已經被使用'), res.redirect('/admin/pages');
    slug = ns;
  }
  const published = p.slug === 'home' ? 1 : req.body.published ? 1 : 0;
  run("UPDATE pages SET title = ?, slug = ?, meta_description = ?, published = ?, updated_at = datetime('now','localtime') WHERE id = ?", title, slug, String(req.body.meta_description || ''), published, p.id);
  log(req, '更新頁面設定', title);
  flash(req, 'success', '頁面設定已儲存');
  res.redirect('/admin/pages');
});
router.post('/pages/:id/delete', (req, res) => {
  const p = cms.getPageById(req.params.id);
  if (p && !p.system) {
    run('DELETE FROM pages WHERE id = ?', p.id);
    run('DELETE FROM menus WHERE url = ?', '/p/' + p.slug);
    log(req, '刪除頁面', p.title);
    flash(req, 'success', '頁面已刪除（選單中指向這頁的連結也一併移除）');
  }
  res.redirect('/admin/pages');
});
router.post('/pages/:id/menu', (req, res) => {
  const p = cms.getPageById(req.params.id);
  if (p) {
    const loc = cms.MENU_LOCATIONS[req.body.location] ? req.body.location : 'header';
    const seq = (get('SELECT MAX(sequence) AS m FROM menus WHERE location = ? AND parent_id IS NULL', loc).m || 0) + 1;
    run('INSERT INTO menus (location, label, url, sequence) VALUES (?, ?, ?, ?)', loc, p.title, pageUrl(p), seq);
    log(req, '加入選單', `${p.title} → ${cms.MENU_LOCATIONS[loc]}`);
    flash(req, 'success', `已把「${p.title}」加入${cms.MENU_LOCATIONS[loc]}`);
  }
  res.redirect('/admin/pages');
});

// 選單管理
router.get('/menus', (req, res) => {
  const groups = Object.entries(cms.MENU_LOCATIONS).map(([loc, label]) => ({ loc, label, items: cms.menu(loc) }));
  res.render('admin/menus', { title: '選單', groups, pages: cms.listPages().filter((p) => p.slug !== 'home').map((p) => ({ title: p.title, url: pageUrl(p) })) });
});
router.post('/menus', (req, res) => {
  const loc = cms.MENU_LOCATIONS[req.body.location] ? req.body.location : 'header';
  const label = String(req.body.label || '').trim();
  const url = cms.safeUrl(req.body.url, '');
  if (!label || !url) return flash(req, 'error', '請填寫選單名稱和連結（站內以 / 開頭，或 https:// 開頭）'), res.redirect('/admin/menus#' + loc);
  const parent = Number(req.body.parent_id) || null;
  const seq = (get('SELECT MAX(sequence) AS m FROM menus WHERE location = ? AND parent_id IS ?', loc, parent).m || 0) + 1;
  run('INSERT INTO menus (location, parent_id, label, url, sequence, new_tab) VALUES (?, ?, ?, ?, ?, ?)', loc, parent, label, url, seq, req.body.new_tab ? 1 : 0);
  log(req, '新增選單項目', `${label} → ${url}`);
  flash(req, 'success', '已新增選單項目');
  res.redirect('/admin/menus#' + loc);
});
router.post('/menus/:id', (req, res) => {
  const m = get('SELECT * FROM menus WHERE id = ?', Number(req.params.id));
  if (!m) return res.redirect('/admin/menus');
  if (req.body.action === 'delete') {
    run('DELETE FROM menus WHERE id = ?', m.id);
    log(req, '刪除選單項目', m.label);
  } else if (req.body.action === 'up' || req.body.action === 'down') {
    const sibs = all('SELECT id, sequence FROM menus WHERE location = ? AND parent_id IS ? ORDER BY sequence, id', m.location, m.parent_id);
    const i = sibs.findIndex((x) => x.id === m.id);
    const j = req.body.action === 'up' ? i - 1 : i + 1;
    if (sibs[j]) {
      [sibs[i], sibs[j]] = [sibs[j], sibs[i]];
      tx(() => sibs.forEach((x, k) => run('UPDATE menus SET sequence = ? WHERE id = ?', k + 1, x.id)));
    }
  } else {
    const label = String(req.body.label || '').trim();
    const url = cms.safeUrl(req.body.url, '');
    if (!label || !url) return flash(req, 'error', '名稱和連結不能空白'), res.redirect('/admin/menus#' + m.location);
    run('UPDATE menus SET label = ?, url = ?, new_tab = ? WHERE id = ?', label, url, req.body.new_tab ? 1 : 0, m.id);
    log(req, '修改選單項目', `${label} → ${url}`);
  }
  flash(req, 'success', '選單已更新');
  res.redirect('/admin/menus#' + m.location);
});

// ---------- 銷售報表 ----------
router.get('/reports', (req, res) => {
  const reports = require('./reports');
  const { PAYMENTS, SHIPPING } = require('./constants');
  res.render('admin/reports', { title: '銷售報表', d: reports.build(req.query), PRESETS: reports.PRESETS, PAYMENTS, SHIPPING });
});
router.get('/reports.csv', (req, res) => {
  const reports = require('./reports');
  const d = reports.build(req.query);
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`銷售報表_${d.range.from}_${d.range.to}.csv`)}`);
  res.send(reports.csv(d));
});

// ---------- 商品評價 ----------
router.get('/reviews', (req, res) => {
  const reviews = require('./reviews');
  const status = ['pending', 'published', 'hidden', 'all'].includes(req.query.status) ? req.query.status : reviews.pendingCount() ? 'pending' : 'all';
  const page = Math.max(1, Number(req.query.page) || 1);
  const q = String(req.query.q || '').trim();
  const { rows, total } = reviews.adminList({ status, q, limit: 30, offset: (page - 1) * 30 });
  res.render('admin/reviews', { title: '商品評價', rows, total, page, pages: Math.ceil(total / 30), status, q, STATUS: reviews.STATUS, needApproval: reviews.needApproval(), counts: Object.fromEntries(['pending', 'published', 'hidden'].map((s) => [s, get('SELECT COUNT(*) AS n FROM reviews WHERE status = ?', s).n])) });
});
router.post('/reviews/settings', ownerOnly, (req, res) => {
  saveSettings({ review_moderation: req.body.review_moderation ? '1' : '0' });
  log(req, '商品評價設定', req.body.review_moderation ? '需要審核' : '直接公開');
  flash(req, 'success', req.body.review_moderation ? '之後的新評價要審核後才公開' : '之後的新評價會直接公開');
  res.redirect('/admin/reviews');
});
router.post('/reviews/:id', (req, res) => {
  const reviews = require('./reviews');
  const id = Number(req.params.id);
  const r = get('SELECT r.*, p.name AS product_name FROM reviews r LEFT JOIN products p ON p.id = r.product_id WHERE r.id = ?', id);
  const back = req.get('referer') && req.get('referer').includes('/admin/reviews') ? req.get('referer') : '/admin/reviews';
  if (!r) return res.redirect(back);
  const b = req.body;
  if (b.do === 'delete') {
    reviews.remove(id);
    log(req, '刪除商品評價', `${r.product_name}・${r.customer_name}`);
    flash(req, 'success', '已刪除評價');
  } else {
    if ('reply' in b && String(b.reply || '').trim() !== String(r.reply || '')) reviews.reply(id, b.reply);
    if (reviews.STATUS[b.do]) reviews.setStatus(id, b.do);
    log(req, '處理商品評價', `${r.product_name}・${r.customer_name}・${reviews.STATUS[b.do] || '回覆'}`);
    flash(req, 'success', b.do === 'published' ? '已公開評價' : b.do === 'hidden' ? '已隱藏評價' : '已儲存');
  }
  res.redirect(back);
});

router.use((req, res) => res.status(404).render('admin/denied', { title: '找不到頁面', notFound: true }));

module.exports = router;
