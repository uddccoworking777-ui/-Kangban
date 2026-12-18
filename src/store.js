// 前台資料層（SQLite）
const crypto = require('crypto');
const { all, get, run, tx, hashPassword, checkPassword, settings } = require('./db');
const geo = require('./geo');
const coupons = require('./coupons');

const ORDER_STATUS = {
  pending: '待處理',
  paid: '已付款・待出貨',
  shipped: '已出貨',
  completed: '已完成',
  cancelled: '已取消',
};
const PAYMENT_STATUS = { unpaid: '未付款', paid: '已付款', refunded: '已退款' };

const SORTS = {
  featured: { label: '精選', fn: (a, b) => a.sequence - b.sequence || a.id - b.id },
  newest: { label: '最新到貨', fn: (a, b) => String(b.createDate).localeCompare(String(a.createDate)) || b.id - a.id },
  name: { label: '名稱 (A-Z)', fn: (a, b) => a.name.localeCompare(b.name, 'zh-Hant') },
  price_asc: { label: '價格 － 低至高', fn: (a, b) => a.price - b.price },
  price_desc: { label: '價格 － 高至低', fn: (a, b) => b.price - a.price },
};

function toProduct(r) {
  const images = JSON.parse(r.images || '[]');
  return {
    id: r.id,
    sku: r.sku,
    name: r.name,
    price: r.price,
    comparePrice: r.compare_price && r.compare_price > r.price ? r.compare_price : null,
    stock: r.stock,
    trackStock: Boolean(r.track_stock),
    soldOut: Boolean(r.track_stock) && r.stock <= 0,
    brandIds: r.brand_id ? [r.brand_id] : [],
    categoryIds: r.cat_ids ? String(r.cat_ids).split(',').map(Number) : [],
    description: r.description || '',
    descriptionHtml: r.description_html || '',
    licenseNo: r.license_no || '',
    metaDescription: r.meta_description || '',
    summary: String(r.summary || '').split('\n').map((s) => s.trim()).filter(Boolean),
    faq: geo.parseFaq(r.faq),
    updatedAt: r.updated_at,
    isMedical: Boolean(r.is_medical) || Boolean(r.license_no),
    licenseHolder: r.license_holder || '',
    manufacturer: r.manufacturer || '',
    origin: r.origin || '',
    spec: r.spec || '',
    sizeChart: r.size_chart || '',
    precautions: r.precautions || '',
    soldCount: r.sold_count || 0,
    image: r.image || images[0] || '/img/logo.webp',
    images: images.filter((x) => x !== r.image),
    published: Boolean(r.published),
    popular: Boolean(r.featured),
    sequence: r.sequence,
    createDate: r.created_at,
  };
}

const PRODUCT_SQL = `SELECT p.*, (SELECT group_concat(category_id) FROM product_categories pc WHERE pc.product_id = p.id) AS cat_ids FROM products p`;

function publishedProducts() {
  return all(`${PRODUCT_SQL} WHERE p.published = 1`).map(toProduct);
}

async function categories() {
  return all('SELECT id, name, parent_id AS parentId, sequence, icon, description, seo_intro AS seoIntro FROM categories WHERE published = 1 ORDER BY sequence, id').map((c) => ({
    ...c,
    icon: c.icon || '/img/logo.webp',
  }));
}
async function brands() {
  return all('SELECT id, name, logo FROM brands ORDER BY sequence, id');
}

function descendants(cats, id) {
  const out = new Set([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const c of cats) if (c.parentId && out.has(c.parentId) && !out.has(c.id)) out.add(c.id), (grew = true);
  }
  return out;
}

async function listProducts({ categoryId, brandIds = [], q = '', sort = 'featured', minPrice, maxPrice, page = 1, perPage = 20 } = {}) {
  let list = publishedProducts();
  if (categoryId) {
    const ids = descendants(await categories(), Number(categoryId));
    list = list.filter((p) => p.categoryIds.some((c) => ids.has(c)));
  }
  if (brandIds.length) list = list.filter((p) => p.brandIds.some((b) => brandIds.includes(b)));
  if (q) {
    const s = q.toLowerCase();
    list = list.filter((p) => p.name.toLowerCase().includes(s) || p.description.toLowerCase().includes(s) || (p.sku || '').toLowerCase() === s);
  }
  if (minPrice != null && minPrice !== '') list = list.filter((p) => p.price >= Number(minPrice));
  if (maxPrice != null && maxPrice !== '') list = list.filter((p) => p.price <= Number(maxPrice));
  list.sort((SORTS[sort] || SORTS.featured).fn);
  const total = list.length;
  const pages = Math.max(1, Math.ceil(total / perPage));
  page = Math.min(Math.max(1, Number(page) || 1), pages);
  return { items: list.slice((page - 1) * perPage, page * perPage), total, page, pages };
}

async function getProduct(id) {
  const r = get(`${PRODUCT_SQL} WHERE p.id = ? AND p.published = 1`, Number(id));
  return r ? toProduct(r) : null;
}
async function getProducts(ids) {
  const map = new Map(publishedProducts().map((p) => [p.id, p]));
  return ids.map((id) => map.get(Number(id))).filter(Boolean);
}
// 最受歡迎：依實際銷量排序；銷量相同時，後台勾選「熱門」的優先，再依排序值
async function popularProducts(n = 8) {
  return publishedProducts()
    .filter((p) => !p.soldOut)
    .sort((a, b) => b.soldCount - a.soldCount || Number(b.popular) - Number(a.popular) || a.sequence - b.sequence)
    .slice(0, n);
}
async function categoryCounts() {
  return Object.fromEntries(all('SELECT pc.category_id AS id, COUNT(*) AS n FROM product_categories pc JOIN products p ON p.id = pc.product_id AND p.published = 1 GROUP BY pc.category_id').map((r) => [r.id, r.n]));
}
async function newestProducts(n = 8) {
  return publishedProducts().sort(SORTS.newest.fn).slice(0, n);
}
async function relatedProducts(product, n = 4) {
  return publishedProducts()
    .filter((p) => p.id !== product.id && p.categoryIds.some((c) => product.categoryIds.includes(c)))
    .slice(0, n);
}

// ---------------- 會員 ----------------
const publicUser = (c) => ({ userId: c.id, customerId: c.id, name: c.name, email: c.email });

// verify = true：要先點 Email 驗證連結才能登入（Email 通知「啟用」時）
async function signup({ name, email, password, verify = false }) {
  const existing = get('SELECT * FROM customers WHERE email = ?', email);
  if (existing?.password && !existing.email_unverified) throw new Error('此 Email 已註冊，請直接登入');
  const pending = verify ? 1 : 0;
  if (existing) {
    // 之前以訪客身分下單過（或註冊了還沒驗證）：開通帳號，驗證後歷史訂單會自動帶入
    // 還沒驗證的帳號被重新註冊：拿掉之前連結的 LINE／Google，避免填錯 Email 的人保留登入權
    const clearSocial = existing.password && existing.email_unverified ? ', google_sub = NULL, line_sub = NULL' : '';
    run(`UPDATE customers SET name = ?, password = ?, email_unverified = ?, registered_at = datetime('now','localtime')${clearSocial} WHERE id = ?`, name, hashPassword(password), pending, existing.id);
    return publicUser({ ...existing, name });
  }
  const r = run("INSERT INTO customers (name, email, password, email_unverified, registered_at) VALUES (?, ?, ?, ?, datetime('now','localtime'))", name, email, hashPassword(password), pending);
  return publicUser({ id: Number(r.lastInsertRowid), name, email });
}
// 還沒完成 Email 驗證的會員
const isUnverified = (email) => Boolean(get('SELECT email_unverified FROM customers WHERE email = ? AND password IS NOT NULL', email)?.email_unverified);
function markVerified(customerId) {
  run("UPDATE customers SET email_unverified = 0, email_verified_at = datetime('now','localtime') WHERE id = ?", customerId);
}

async function login(email, password) {
  const c = get('SELECT * FROM customers WHERE email = ?', email);
  if (!c || !checkPassword(password, c.password)) return null;
  return publicUser(c);
}

async function getCustomer(id) {
  return get('SELECT id, name, email, phone, zip, city, street, inv_type, inv_carrier, inv_cert, inv_vat, inv_company, inv_donate, google_sub, line_sub FROM customers WHERE id = ?', id) || null;
}
// 發票載具格式檢查；回傳 { vals, errors }（vals 只含填了且格式正確的欄位）
const INV_TYPES = ['member', 'mobile', 'cert', 'company', 'donate'];
function checkInvoiceFields(b) {
  const vals = {};
  const errors = {};
  const carrier = String(b.carrier || '').toUpperCase().replace(/\s+/g, '');
  const cert = String(b.cert || '').toUpperCase().replace(/\s+/g, '');
  const vat = String(b.vat || '').trim();
  const donate = String(b.donate_code || '').trim();
  if (carrier) /^\/[0-9A-Z.+-]{7}$/.test(carrier) ? (vals.inv_carrier = carrier) : (errors.carrier = '手機條碼格式為 / 開頭共 8 碼');
  if (cert) /^[A-Z]{2}\d{14}$/.test(cert) ? (vals.inv_cert = cert) : (errors.cert = '自然人憑證條碼為 2 個英文字母加 14 個數字');
  if (vat) /^\d{8}$/.test(vat) ? (vals.inv_vat = vat) : (errors.vat = '統一編號為 8 位數字');
  if (donate) /^\d{3,7}$/.test(donate) ? (vals.inv_donate = donate) : (errors.donate_code = '捐贈碼為 3–7 位數字');
  if (b.company_name !== undefined) vals.inv_company = String(b.company_name || '').trim().slice(0, 60);
  if (INV_TYPES.includes(b.invoice)) vals.inv_type = b.invoice;
  return { vals, errors };
}
// 結帳後記住這次的發票設定：只更新這次有填的欄位，其他載具保留
function rememberInvoice(id, f) {
  const { vals } = checkInvoiceFields({ invoice: f.invoice, ...(f.invoice === 'mobile' ? { carrier: f.carrier } : {}), ...(f.invoice === 'cert' ? { cert: f.cert } : {}), ...(f.invoice === 'company' ? { vat: f.vat, company_name: f.company_name } : {}), ...(f.invoice === 'donate' ? { donate_code: f.donate_code } : {}) });
  const keys = Object.keys(vals);
  if (keys.length) run(`UPDATE customers SET ${keys.map((k) => k + ' = ?').join(', ')} WHERE id = ?`, ...keys.map((k) => vals[k]), id);
}
// 會員資料頁：整組覆蓋（清空的欄位就刪掉）
function saveInvoiceProfile(id, b) {
  const { vals, errors } = checkInvoiceFields(b);
  const need = { mobile: ['inv_carrier', '預設是手機條碼，請填手機條碼'], cert: ['inv_cert', '預設是自然人憑證，請填憑證條碼'], company: ['inv_vat', '預設是公司統編，請填統一編號'] }[vals.inv_type];
  if (need && !vals[need[0]] && !Object.keys(errors).length) errors.invoice = need[1];
  if (vals.inv_type === 'company' && !vals.inv_company && !errors.invoice) errors.company_name = '預設是公司統編，請填公司抬頭';
  if (Object.keys(errors).length) return { errors };
  run(
    'UPDATE customers SET inv_type = ?, inv_carrier = ?, inv_cert = ?, inv_vat = ?, inv_company = ?, inv_donate = ? WHERE id = ?',
    vals.inv_type || 'member', vals.inv_carrier || null, vals.inv_cert || null, vals.inv_vat || null, vals.inv_company || null, vals.inv_donate || null, id
  );
  return { errors: {} };
}
// 會員記住的發票設定 → 結帳表單欄位
const invoiceForm = (c) =>
  c ? Object.fromEntries(Object.entries({ invoice: c.inv_type, carrier: c.inv_carrier, cert: c.inv_cert, vat: c.inv_vat, company_name: c.inv_company, donate_code: c.inv_donate }).filter(([, v]) => v)) : {};
async function updateCustomer(id, { name, phone, zip, city, street }) {
  run('UPDATE customers SET name = COALESCE(NULLIF(?, \'\'), name), phone = ?, zip = ?, city = ?, street = ? WHERE id = ?', name || '', phone || '', zip || '', city || '', street || '', id);
}

// ---------------- 管理員（前台登入時一併登入後台） ----------------
function adminLogin(email, password) {
  const a = get('SELECT * FROM admins WHERE email = ? AND active = 1', email);
  if (!a || !checkPassword(password, a.password)) return null;
  run("UPDATE admins SET last_login = datetime('now','localtime') WHERE id = ?", a.id);
  return { id: a.id, name: a.name, role: a.role };
}
// 前台判斷是否顯示「管理後台」入口：必須是目前仍為啟用狀態的管理員
function activeAdmin(session) {
  if (!session.admin) return null;
  const a = get('SELECT id, name, role FROM admins WHERE id = ? AND active = 1', session.admin.id);
  if (!a) delete session.admin;
  return a || null;
}
function logAdmin(admin, action, detail = '') {
  run('INSERT INTO logs (admin_id, admin_name, action, detail) VALUES (?, ?, ?, ?)', admin.id, admin.name, action, detail);
}

// ---------------- 訂單 ----------------
class StockError extends Error {}
class CouponError extends Error {}

function createOrder({ customer, lines, shipping, payment, invoice, note, customerId, source, coupon, member }) {
  return tx(() => {
    // 檢查並扣庫存
    for (const l of lines) {
      const p = get('SELECT id, name, stock, track_stock, published FROM products WHERE id = ?', l.product.id);
      if (!p || !p.published) throw new StockError(`「${l.product.name}」已下架`);
      if (p.track_stock && p.stock < l.qty) throw new StockError(`「${p.name}」庫存不足（剩 ${Math.max(0, p.stock)} 件）`);
    }
    for (const l of lines) run('UPDATE products SET stock = stock - CASE WHEN track_stock = 1 THEN ? ELSE 0 END, sold_count = sold_count + ? WHERE id = ?', l.qty, l.qty, l.product.id);

    // 客戶：已登入用會員；未登入以 Email 找（或建立）訪客資料
    let cid = customerId;
    if (!cid) {
      const c = get('SELECT id FROM customers WHERE email = ?', customer.email);
      cid = c ? c.id : Number(run('INSERT INTO customers (name, email) VALUES (?, ?)', customer.name, customer.email).lastInsertRowid);
    }
    run(
      'UPDATE customers SET phone = COALESCE(NULLIF(?, \'\'), phone), zip = COALESCE(NULLIF(?, \'\'), zip), city = COALESCE(NULLIF(?, \'\'), city), street = COALESCE(NULLIF(?, \'\'), street) WHERE id = ?',
      customer.phone || '', customer.zip || '', customer.city || '', customer.street || '', cid
    );

    const subtotal = lines.reduce((s, l) => s + l.product.price * l.qty, 0);
    // 折價券：下單當下再檢查一次（避免同時被用完），並佔用一次使用次數
    let discount = 0;
    let couponCode = null;
    if (coupon?.code) {
      const q = coupons.quote(coupon.code, { subtotal, email: customer.email, customerId });
      if (q.error) throw new CouponError(q.error);
      if (q.discount !== (coupon.discount || 0) || q.freeShip !== Boolean(coupon.freeShip)) throw new CouponError('折價券內容已變更，請重新確認金額');
      if (!coupons.consume(q.coupon.code)) throw new CouponError('此折價券已被使用完畢');
      discount = q.discount;
      couponCode = q.coupon.code;
    }
    const memberDiscount = Math.min(Math.max(0, Math.round(member?.discount || 0)), Math.max(0, subtotal - discount));
    const total = Math.max(0, subtotal - discount - memberDiscount) + shipping.fee;
    const r = run(
      `INSERT INTO orders (customer_id, customer_name, email, phone, zip, city, street, cvs_store, shipping_method, shipping_fee,
        payment_method, invoice_type, invoice_detail, vat, company_name, note, subtotal, total, access_token, source, discount, coupon_code, member_discount, member_level)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      cid, customer.name, customer.email, customer.phone, customer.zip || '', customer.city || '', customer.street || '', customer.cvsStore || '',
      shipping.code, shipping.fee, payment.code, invoice.code, invoice.detail || '', invoice.vat || '', invoice.companyName || '',
      note || '', subtotal, total, crypto.randomBytes(16).toString('hex'), source || null, discount, couponCode, memberDiscount, member?.level || null
    );
    const orderId = Number(r.lastInsertRowid);
    run('UPDATE orders SET name = ? WHERE id = ?', 'S' + String(orderId).padStart(5, '0'), orderId);
    for (const l of lines) {
      run(
        'INSERT INTO order_items (order_id, product_id, name, sku, price, qty, subtotal) VALUES (?, ?, ?, ?, ?, ?, ?)',
        orderId, l.product.id, l.product.name, l.product.sku || '', l.product.price, l.qty, l.product.price * l.qty
      );
    }
    return getOrder(orderId);
  });
}

function getOrder(id) {
  const o = get('SELECT * FROM orders WHERE id = ?', Number(id));
  if (!o) return null;
  o.items = all('SELECT * FROM order_items WHERE order_id = ? ORDER BY id', o.id);
  return o;
}

function findOrder(name, email) {
  return get('SELECT id FROM orders WHERE name = ? AND lower(email) = ?', name, email) || null;
}

async function listOrders(customerId) {
  return all('SELECT id, name, created_at, status, payment_status, total FROM orders WHERE customer_id = ? ORDER BY id DESC LIMIT 100', customerId);
}

function saveTransferReport(order, report) {
  run("UPDATE orders SET transfer_report = ?, updated_at = datetime('now','localtime') WHERE id = ?", JSON.stringify(report), order.id);
  run("INSERT INTO logs (admin_id, admin_name, action, detail) VALUES (NULL, '顧客', '匯款回報', ?)", `${order.name} 顧客回報匯款：後五碼 ${report.last5}，金額 ${report.amount}${report.date ? '，日期 ' + report.date : ''}`);
}

// ---------------- 取消訂單 ----------------
const CANCEL_REASONS = ['不想買了', '重複下單', '想更改商品或數量', '想更改付款或配送方式', '找到更合適的商品', '其他'];

// 退款到帳戶的付款方式（信用卡會刷退，不用帳號）
const needsRefundAccount = (o) => ['atm', 'ecpay_atm'].includes(o.payment_method) && (o.payment_status === 'paid' || Boolean(o.transfer_report));

// 顧客可以自己取消：還沒出貨、後台有開放
function canCustomerCancel(o) {
  return Boolean(o) && settings().customer_cancel !== '0' && ['pending', 'paid'].includes(o.status) && !o.shipped_at;
}

// 加回庫存、釋放折價券（後台取消也用這支）
function restoreOrder(orderId, couponCode) {
  // 匯入的歷史訂單當初沒有扣庫存，取消時也不加回
  if (!get('SELECT imported_at FROM orders WHERE id = ?', orderId)?.imported_at)
    for (const i of all('SELECT product_id, qty FROM order_items WHERE order_id = ?', orderId))
    run('UPDATE products SET stock = stock + CASE WHEN track_stock = 1 THEN ? ELSE 0 END, sold_count = MAX(0, sold_count - ?) WHERE id = ?', i.qty, i.qty, i.product_id);
  coupons.release(couponCode);
}

function cancelByCustomer(order, { reason, note, refund }) {
  if (!canCustomerCancel(order)) return false;
  const r = CANCEL_REASONS.includes(reason) ? reason : '其他';
  const text = [r, String(note || '').trim().slice(0, 200)].filter(Boolean).join('：');
  let done = false;
  tx(() => {
    // 用 status 條件避免和後台同時操作時重複加回庫存
    const res = run(
      `UPDATE orders SET status = 'cancelled', cancelled_at = datetime('now','localtime'), cancelled_by = 'customer', cancel_reason = ?, refund_info = ?,
         updated_at = datetime('now','localtime') WHERE id = ? AND status IN ('pending','paid') AND shipped_at IS NULL`,
      text, refund ? JSON.stringify(refund) : null, order.id
    );
    if (!res.changes) return;
    restoreOrder(order.id, order.coupon_code);
    done = true;
  });
  if (done) {
    const paid = order.payment_status === 'paid';
    run("INSERT INTO logs (admin_id, admin_name, action, detail) VALUES (NULL, '顧客', '取消訂單', ?)", `${order.name} 顧客取消訂單（${text}）${paid ? '，已付款，需要退款' : ''}`);
  }
  return done;
}

// ---------------- 聯絡表單 ----------------
async function createContact({ name, email, phone, orderRef, message }) {
  const r = run('INSERT INTO messages (name, email, phone, order_ref, message) VALUES (?, ?, ?, ?, ?)', name, email, phone || '', orderRef || '', message);
  return { id: Number(r.lastInsertRowid), name, email, phone, order_ref: orderRef, message };
}

module.exports = { isUnverified, markVerified,
  checkInvoiceFields,
  rememberInvoice,
  saveInvoiceProfile,
  invoiceForm,
  CANCEL_REASONS,
  needsRefundAccount,
  canCustomerCancel,
  restoreOrder,
  cancelByCustomer,
  SORTS,
  ORDER_STATUS,
  PAYMENT_STATUS,
  StockError,
  CouponError,
  settings,
  categories,
  brands,
  listProducts,
  getProduct,
  getProducts,
  popularProducts,
  categoryCounts,
  newestProducts,
  relatedProducts,
  signup,
  login,
  adminLogin,
  activeAdmin,
  logAdmin,
  getCustomer,
  updateCustomer,
  createOrder,
  getOrder,
  findOrder,
  listOrders,
  createContact,
  saveTransferReport,
  toProduct,
  PRODUCT_SQL,
};
