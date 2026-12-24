// 時間一律用台灣時間（訂單時間、新會員折價券期限等；Render 等主機預設是 UTC）
process.env.TZ ||= 'Asia/Taipei';
require('dotenv').config();
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const compression = require('compression');
const SqliteStore = require('./session-store');
const store = require('./store');
const geo = require('./geo');
const cms = require('./cms');
cms.init(path.join(__dirname, '..', 'views'));
const { settings, get, run, hashPassword } = require('./db');
const reviews = require('./reviews');
const oauth = require('./oauth');

const app = express();

// 靜態檔版本號：檔案一改，網址就跟著變，瀏覽器會自動抓新版（不用手動清快取）
const fs = require('fs');
const PUBLIC = path.join(__dirname, '..', 'public');
const assetCache = {};
function asset(file) {
  try {
    const m = fs.statSync(path.join(PUBLIC, file)).mtimeMs;
    if (!assetCache[file] || assetCache[file].m !== m) assetCache[file] = { m, url: `/${file}?v=${Math.round(m).toString(36)}` };
    return assetCache[file].url;
  } catch {
    return '/' + file;
  }
}
const PORT = Number(process.env.PORT || 3000);

const { PAYMENTS, PAYMENT_HINTS, INVOICES, SHIPPING } = require('./constants');
const payments = require('./payments');
const coupons = require('./coupons');
const members = require('./members');
const shipping = require('./shipping');
const logistics = require('./logistics');
const mailer = require('./mailer');
const invoice = require('./invoice');
function shipOptions() {
  const s = settings();
  return {
    home: { code: 'home', label: SHIPPING.home, fee: Number(s.shipping_home || 0) },
    cvs: { code: 'cvs', label: SHIPPING.cvs, fee: Number(s.shipping_cvs || 0) },
  };
}
const freeShip = () => Number(settings().free_shipping_threshold || 0);

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(compression());
// 預覽站（NOINDEX=true）：不讓搜尋引擎和 AI 收錄，避免和正式網站重複
if (process.env.NOINDEX === 'true') {
  app.use((req, res, next) => {
    res.set('X-Robots-Tag', 'noindex, nofollow');
    if (req.path === '/robots.txt') return res.type('text/plain').send('User-agent: *\nDisallow: /\n');
    next();
  });
}
app.use(
  express.static(PUBLIC, {
    setHeaders(res, file) {
      // CSS／JS 每次確認是否有新版；圖片可以快取 7 天
      res.setHeader('Cache-Control', /\.(css|js)$/.test(file) ? 'no-cache' : 'public, max-age=604800');
    },
  })
);
// LINE 官方帳號 Webhook：要拿原始內容驗證簽章，所以放在 body parser 之前
const linebot = require('./linebot');
app.use(linebot.router);
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(express.json({ limit: '2mb' }));
// 綠界金流回呼（不經過 CSRF 檢查，改用 CheckMacValue 驗證）
app.use(payments.router);
// 綠界物流：電子地圖回傳、貨態通知（不經過 CSRF，用 token／CheckMacValue 驗證）
app.use(logistics.router);
// Turnkey 同步程式（公司電腦）來拿發票 XML、回報結果；用金鑰驗證，不建 session
app.use('/api/turnkey', require('./turnkey').router);
app.use(
  session({
    store: new SqliteStore(),
    secret: process.env.SESSION_SECRET || 'dev-secret-change-me',
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.COOKIE_SECURE === 'true', maxAge: 1000 * 60 * 60 * 24 * 30 },
  })
);

// ---------- 共用工具 ----------
const money = (n) => 'NT$ ' + Math.round(Number(n) || 0).toLocaleString('en-US');
const slug = (p) => `/shop/${encodeURIComponent(p.name.replace(/[\s/?#]+/g, '-').toLowerCase())}-${p.id}`;
const catUrl = (c) => `/shop/category/${encodeURIComponent(c.name)}-${c.id}`;
const wantsJson = (req) => req.xhr || (req.get('accept') || '').includes('application/json');
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// CSRF 與共用變數（前台、後台都會用）
app.use((req, res, next) => {
  const s = req.session;
  s.csrf ||= crypto.randomBytes(16).toString('hex');
  if (req.method === 'POST') {
    const token = req.body?._csrf || req.query._csrf || req.get('x-csrf-token');
    if (token !== s.csrf) return res.status(403).send('表單已過期，請重新整理頁面後再試一次。');
  }
  res.locals.csrf = s.csrf;
  res.locals.asset = asset;
  res.locals.money = money;
  res.locals.settings = settings();
  res.locals.payInfo = payments.paymentInfo;
  res.locals.mailLive = mailer.mailMode() === 'live';
  mailer.rememberBase(`${req.protocol}://${req.get('host')}`);
  res.locals.trackInfo = shipping.trackInfo;
  res.locals.autoCompleteAt = shipping.autoCompleteAt;
  res.locals.shipDemo = shipping.demo;
  res.locals.shipEvents = logistics.events;
  res.locals.LG_BRANDS = logistics.BRANDS;
  res.locals.storeLabel = logistics.storeLabel;
  res.locals.canCancel = store.canCustomerCancel;
  res.locals.needsRefundAccount = store.needsRefundAccount;
  res.locals.CANCEL_REASONS = store.CANCEL_REASONS;
  res.locals.isEcpay = payments.isEcpay;
  res.locals.couponText = coupons.describe;
  next();
});

// AI 搜尋成效追蹤（爬蟲造訪、從 AI 點進來的訪客；不記錄 IP）
app.use(require('./track').middleware);

app.use('/admin', require('./admin'));

app.use(async (req, res, next) => {
  const s = req.session;
  s.cart ||= {};
  s.compare ||= [];
  Object.assign(res.locals, {
    categories: await store.categories(),
    brandMap: Object.fromEntries((await store.brands()).map((b) => [b.id, b.name])),
    siteName: settings().store_name,
    path: req.path,
    query: req.query,
    user: s.user || null,
    adminUser: store.activeAdmin(s),
    editing: Boolean(store.activeAdmin(s) && s.editMode),
    currentUrl: req.originalUrl,
    BLOCKS: cms.BLOCKS,
    SYS_SECTIONS: cms.SYS_SECTIONS,
    blockEditor: cms.blockEditor,
    menus: { header: cms.menu('header'), util: cms.menu('util'), footer1: cms.menu('footer1'), footer2: cms.menu('footer2') },
    cartCount: Object.values(s.cart).reduce((a, b) => a + b, 0),
    compare: s.compare,
    flash: s.flash || null,
    slug,
    catUrl,
    socialLogin: oauth.enabled(),
    ratingOf: (() => {
      let m;
      return (id) => (m ||= reviews.allSummaries())[id];
    })(),
    year: new Date().getFullYear(),
    freeShip: freeShip(),
    ship: shipOptions(),
    siteUrl: `${req.protocol}://${req.get('host')}`,
    canonical: `${req.protocol}://${req.get('host')}${req.path}`,
  });
  delete s.flash;
  res.locals.E = cms.editor(res.locals.editing);
  next();
});

function flash(req, type, text) {
  req.session.flash = { type, text };
}

async function cartDetails(cart) {
  const products = await store.getProducts(Object.keys(cart));
  const lines = products.map((p) => ({ product: p, qty: cart[p.id], subtotal: p.price * cart[p.id] }));
  // 已下架的商品自動移出購物車
  for (const id of Object.keys(cart)) if (!products.some((p) => p.id === Number(id))) delete cart[id];
  const subtotal = lines.reduce((s, l) => s + l.subtotal, 0);
  return { lines, subtotal };
}
function shippingFee(method, subtotal) {
  const m = shipOptions()[method] || shipOptions().home;
  return subtotal >= freeShip() || subtotal === 0 ? 0 : m.fee;
}
// 顧客能不能看這筆訂單（剛下單、查詢過、或是自己的會員訂單）
function canViewOrder(req, o) {
  return Boolean(o) && ((req.session.myOrders || []).includes(o.id) || (req.session.user && req.session.user.customerId === o.customer_id));
}

// 電子發票證明聯（顧客自己的訂單才看得到）
app.get('/invoice/:id', (req, res, next) => {
  const o = get('SELECT * FROM orders WHERE id = ?', Number(req.params.id));
  if (!canViewOrder(req, o) || !o.invoice_no || o.invoice_status === 'failed') return next();
  res.render('pages/invoice-print', require('./invoice').printData(o));
});

// ---------- 首頁 ----------
app.get(
  '/',
  ah(async (req, res) => {
    const [newest, popular, brands, counts] = await Promise.all([store.newestProducts(12), store.popularProducts(10), store.brands(), store.categoryCounts()]);
    const homePage = await withProducts(cms.getPage('home', true));
    const present = new Set(homePage.blocks.filter((b) => b.type === 'sys').map((b) => b.data.id));
    const homeMissing = Object.entries(cms.SYS_SECTIONS).filter(([id]) => !present.has(id));
    res.render('pages/home', { title: '首頁', newest, popular, brands, counts, homePage, page: homePage, homeMissing });
  })
);

// ---------- 商店 ----------
async function renderShop(req, res, category) {
  const brandIds = [].concat(req.query.brand || []).map(Number).filter(Boolean);
  const sort = store.SORTS[req.query.sort] ? req.query.sort : 'featured';
  const result = await store.listProducts({
    categoryId: category?.id,
    brandIds,
    q: String(req.query.search || '').trim(),
    sort,
    minPrice: req.query.min_price,
    maxPrice: req.query.max_price,
    page: req.query.page,
  });
  res.render('pages/shop', {
    title: category ? category.name : '商店',
    metaDescription: category ? geo.clip(category.seoIntro || category.description || '', 155) || undefined : undefined,
    category,
    result,
    brands: await store.brands(),
    brandIds,
    sort,
    sorts: store.SORTS,
    search: String(req.query.search || ''),
  });
}
app.get('/shop', ah((req, res) => renderShop(req, res, null)));
app.get(
  '/shop/category/:slug',
  ah(async (req, res, next) => {
    const id = Number(String(req.params.slug).split('-').pop());
    const category = res.locals.categories.find((c) => c.id === id);
    if (!category) return next();
    return renderShop(req, res, category);
  })
);

// ---------- 購物車 ----------
app.get(
  '/shop/cart',
  ah(async (req, res) => {
    const { lines, subtotal } = await cartDetails(req.session.cart);
    const fee = shippingFee('home', subtotal);
    res.render('pages/cart', { title: '購物車', lines, subtotal, fee, suggestions: await store.popularProducts(4) });
  })
);
app.post(
  '/shop/cart/update',
  ah(async (req, res) => {
    const id = Number(req.body.product_id);
    const p = await store.getProduct(id);
    if (!p) return wantsJson(req) ? res.status(404).json({ error: '找不到商品' }) : res.redirect('/shop');
    const cart = req.session.cart;
    const setQty = req.body.set_qty != null && req.body.set_qty !== '' ? Number(req.body.set_qty) : null;
    const add = Number(req.body.add_qty || 1);
    let qty = setQty != null ? setQty : (cart[id] || 0) + add;
    qty = Math.max(0, Math.min(999, Math.floor(qty) || 0));
    let warning = null;
    if (p.trackStock && qty > p.stock) {
      qty = Math.max(0, p.stock);
      warning = p.stock > 0 ? `「${p.name}」庫存只剩 ${p.stock} 件` : `「${p.name}」已售完`;
    }
    if (qty) cart[id] = qty;
    else delete cart[id];
    const count = Object.values(cart).reduce((a, b) => a + b, 0);
    if (wantsJson(req)) {
      const { subtotal, lines } = await cartDetails(cart);
      const fee = shippingFee('home', subtotal);
      const line = lines.find((l) => l.product.id === id);
      return res.json({
        count,
        qty,
        warning,
        lineSubtotal: money(line ? line.subtotal : 0),
        subtotal: money(subtotal),
        subtotalRaw: subtotal,
        fee: fee ? money(fee) : '免運',
        total: money(subtotal + fee),
        name: p.name,
      });
    }
    if (warning) {
      flash(req, 'error', warning);
      return res.redirect(req.get('referer') || '/shop/cart');
    }
    if (req.body.express) return res.redirect('/shop/checkout');
    flash(req, 'success', `已將「${p.name}」加入購物車`);
    res.redirect(req.get('referer') || '/shop/cart');
  })
);

// ---------- 比較 ----------
function toggleList(key, max) {
  return ah(async (req, res) => {
    const id = Number(req.body.product_id);
    const list = req.session[key];
    const i = list.indexOf(id);
    let active;
    if (i >= 0) list.splice(i, 1), (active = false);
    else {
      if (!(await store.getProduct(id))) return res.status(404).json({ error: '找不到商品' });
      if (max && list.length >= max) list.shift();
      list.push(id);
      active = true;
    }
    if (wantsJson(req)) return res.json({ active, count: list.length });
    res.redirect(req.get('referer') || '/shop');
  });
}
app.post('/shop/compare/toggle', toggleList('compare', 4));
// 舊的收藏網址導回商品列表
app.get('/shop/wishlist', (req, res) => res.redirect(301, '/shop'));
app.get(
  '/shop/compare',
  ah(async (req, res) => {
    const products = await store.getProducts(req.session.compare);
    res.render('pages/compare', { title: '比較商品', products, brands: await store.brands() });
  })
);

// ---------- 結帳 ----------
function renderCheckout(res, data, status = 200) {
  const f = data.form || {};
  let coupon = null;
  if (f.coupon) {
    const q = coupons.quote(f.coupon, { subtotal: data.subtotal, email: f.email, customerId: res.locals.user?.customerId });
    coupon = q.error ? { code: coupons.normCode(f.coupon), error: q.error } : { code: q.coupon.code, discount: q.discount, freeShip: q.freeShip, label: q.label };
  }
  const md = members.memberDiscount(res.locals.user?.customerId, data.subtotal);
  const member = md.level ? { discount: md.discount, label: md.label, name: md.level.tier.name } : null;
  const offers = coupons.newMemberOffers(res.locals.user?.customerId);
  const cvsBrands = logistics.brands();
  const cvsPick = res.req.session.cvsPick || null;
  res.status(status).render('pages/checkout', { title: '結帳', cvsBrands, cvsPick, lgSimulate: logistics.isSimulate(), member, offers, tiersOn: members.enabled(), bestTier: members.discountText(Math.max(...members.tiers().map((t) => t.discount))), payments: payments.paymentOptions(), paySimulate: payments.isSimulate(), hints: PAYMENT_HINTS, invoices: INVOICES, invSimulate: invoice.isSimulate(), loveCode: /^\d{3,7}$/.test(settings().invoice_love_code || '') ? settings().invoice_love_code : '', loveName: settings().invoice_love_name || '', errors: {}, coupon, ...data });
}
// 結帳頁「套用折價券」（只試算，下單時才真的使用）
app.post(
  '/shop/coupon',
  ah(async (req, res) => {
    const { subtotal } = await cartDetails(req.session.cart);
    const q = coupons.quote(req.body.code, { subtotal, email: String(req.body.email || '').trim(), customerId: req.session.user?.customerId });
    if (q.error) return res.status(400).json({ error: q.error });
    res.json({ code: q.coupon.code, discount: q.discount, freeShip: q.freeShip, label: q.label });
  })
);
app.get(
  '/shop/checkout',
  ah(async (req, res) => {
    const { lines, subtotal } = await cartDetails(req.session.cart);
    if (!lines.length) return res.redirect('/shop/cart');
    // 從電子地圖選完門市回來
    if (req.query.cvs !== undefined) {
      const pick = req.query.cvs && req.query.cvs === req.session.cvsToken ? logistics.takePick(req.query.cvs) : null;
      if (pick) {
        req.session.cvsPick = pick;
        req.session.checkoutForm = { ...(req.session.checkoutForm || {}), shipping: 'cvs' };
      } else flash(req, 'error', '沒有選到門市，請再選一次。');
      delete req.session.cvsToken;
      return res.redirect('/shop/checkout');
    }
    const customer = req.session.user ? await store.getCustomer(req.session.user.customerId) : null;
    const form = { ...(customer || {}), ...store.invoiceForm(customer), ...(req.session.checkoutForm || {}) };
    renderCheckout(res, { lines, subtotal, form, invSaved: Boolean(customer && customer.inv_type) });
  })
);
app.post(
  '/shop/checkout',
  ah(async (req, res) => {
    const { lines, subtotal } = await cartDetails(req.session.cart);
    if (!lines.length) return res.redirect('/shop/cart');
    const f = Object.fromEntries(Object.entries(req.body).map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v]));
    const SHIP = shipOptions();
    const errors = {};
    if (!f.name) errors.name = '請填寫收件人姓名';
    if (!/^\S+@\S+\.\S+$/.test(f.email || '')) errors.email = '請填寫正確的 Email';
    if (!/^[0-9+\-\s()]{8,20}$/.test(f.phone || '')) errors.phone = '請填寫正確的手機號碼';
    if (!SHIP[f.shipping]) errors.shipping = '請選擇配送方式';
    if (f.shipping === 'home' && (!f.city || !f.street)) errors.street = '宅配請填寫完整地址';
    const cvsBrands = logistics.brands();
    const pick = req.session.cvsPick;
    if (f.shipping === 'cvs') {
      if (cvsBrands.length) {
        if (!pick || !cvsBrands.some((b) => b.code === pick.brand)) errors.cvs_store = '請按「選擇門市」挑選取貨門市';
        else f.cvs_store = logistics.storeLabel(pick.brand, pick.name);
      } else if (!f.cvs_store) errors.cvs_store = '請填寫取貨門市';
    }
    if (!payments.paymentOptions()[f.payment]) errors.payment = '請選擇付款方式';
    if (f.payment === 'cod' && f.shipping !== 'cvs') errors.payment = '超商取貨付款需選擇超商取貨';
    if (!INVOICES[f.invoice]) errors.invoice = '請選擇發票類型';
    if (f.invoice === 'company' && !/^\d{8}$/.test(f.vat || '')) errors.vat = '統一編號為 8 位數字';
    f.carrier = String(f.carrier || '').toUpperCase().replace(/\s+/g, '');
    f.cert = String(f.cert || '').toUpperCase().replace(/\s+/g, '');
    if (f.invoice === 'mobile' && !/^\/[0-9A-Z.+-]{7}$/.test(f.carrier)) errors.carrier = '手機條碼格式為 / 開頭共 8 碼';
    if (f.invoice === 'cert' && !/^[A-Z]{2}\d{14}$/.test(f.cert)) errors.cert = '自然人憑證條碼為 2 個英文字母加 14 個數字';
    if (f.invoice === 'company' && !f.company_name) errors.company_name = '請填寫公司抬頭';
    if (f.invoice === 'donate' && f.donate_code && !/^\d{3,7}$/.test(f.donate_code)) errors.donate_code = '捐贈碼為 3–7 位數字';
    if (f.invoice === 'donate' && !f.donate_code && !/^\d{3,7}$/.test(settings().invoice_love_code || '')) errors.donate_code = '請填寫捐贈碼';
    // 正式開發票時，向綠界確認手機條碼／捐贈碼存在
    if (f.invoice === 'mobile' && !errors.carrier) {
      const c = await invoice.checkCarrier('mobile', f.carrier);
      if (!c.ok) errors.carrier = c.error;
    }
    if (f.invoice === 'donate' && f.donate_code && !errors.donate_code) {
      const c = await invoice.checkCarrier('donate', f.donate_code);
      if (!c.ok) errors.donate_code = c.error;
    }
    if (!f.agree) errors.agree = '請閱讀並同意購物須知與退換貨政策';
    let cq = null;
    if (f.coupon) {
      cq = coupons.quote(f.coupon, { subtotal, email: f.email, customerId: req.session.user?.customerId });
      if (cq.error) errors.coupon = cq.error;
    }
    if (Object.keys(errors).length) return renderCheckout(res, { lines, subtotal, form: f, errors }, 400);

    const discount = cq ? cq.discount : 0;
    const md = members.memberDiscount(req.session.user?.customerId, subtotal);
    const memberDisc = Math.min(md.discount, Math.max(0, subtotal - discount));
    const fee = cq?.freeShip ? 0 : shippingFee(f.shipping, subtotal - discount - memberDisc);
    const invoiceDetail = f.invoice === 'mobile' ? f.carrier : f.invoice === 'cert' ? f.cert : f.invoice === 'donate' ? f.donate_code || '' : '';
    let order;
    try {
      order = store.createOrder({
        customer: { name: f.name, email: f.email, phone: f.phone, zip: f.zip, city: f.city, street: f.shipping === 'home' ? f.street : '', cvsStore: f.shipping === 'cvs' ? f.cvs_store : '' },
        lines,
        shipping: { code: f.shipping, fee },
        payment: { code: f.payment },
        invoice: { code: f.invoice, detail: invoiceDetail, vat: f.invoice === 'company' ? f.vat : '', companyName: f.invoice === 'company' ? f.company_name : '' },
        note: f.note,
        customerId: req.session.user?.customerId,
        source: req.session.aiSource || null, // 從哪個 AI 點進來（成效追蹤用）
        coupon: cq ? { code: cq.coupon.code, discount: cq.discount, freeShip: cq.freeShip } : null,
        member: md.level ? { discount: memberDisc, level: md.level.tier.name } : null,
      });
    } catch (e) {
      if (e instanceof store.StockError) return renderCheckout(res, { lines, subtotal, form: f, errors: { stock: e.message } }, 409);
      if (e instanceof store.CouponError) return renderCheckout(res, { lines, subtotal, form: f, errors: { coupon: e.message } }, 409);
      throw e;
    }
    if (f.shipping === 'cvs' && cvsBrands.length && pick) {
      run('UPDATE orders SET cvs_brand = ?, cvs_store_id = ?, cvs_address = ?, carrier = ? WHERE id = ?', pick.brand, pick.id, pick.address, logistics.BRANDS[pick.brand].carrier, order.id);
      delete req.session.cvsPick;
    }
    req.session.cart = {};
    req.session.myOrders = [...(req.session.myOrders || []), order.id];
    mailer.notify('order_created', order.id);
    mailer.notify('admin_new_order', order.id);
    req.session.checkoutForm = { name: f.name, email: f.email, phone: f.phone, zip: f.zip, city: f.city, street: f.street };
    // 記住發票設定：會員存進會員資料，訪客只留在這次瀏覽
    if (req.session.user && f.remember_invoice) store.rememberInvoice(req.session.user.customerId, f);
    else if (!req.session.user) Object.assign(req.session.checkoutForm, { invoice: f.invoice, carrier: f.carrier, cert: f.cert, vat: f.vat, company_name: f.company_name, donate_code: f.donate_code });
    // 綠界付款：直接帶到綠界付款頁
    if (payments.isEcpay(order.payment_method) && order.total > 0) return res.redirect(`/shop/pay/${order.id}`);
    res.redirect(`/shop/confirmation/${order.id}`);
  })
);

// ---------- 選擇超商門市（綠界電子地圖／模擬地圖） ----------
app.get('/shop/cvs-map', (req, res, next) => {
  const brand = String(req.query.brand || '');
  if (!logistics.brands().some((b) => b.code === brand)) return next();
  const token = crypto.randomBytes(8).toString('hex');
  req.session.cvsToken = token;
  const form = logistics.mapForm({ brand, token, baseUrl: baseUrl(req), mobile: /Mobi|Android|iPhone/i.test(req.get('user-agent') || '') });
  if (form) return res.render('pages/cvs-map', { title: '選擇取貨門市', form, brand: logistics.BRANDS[brand], token, stores: null });
  res.render('pages/cvs-map', { title: '選擇取貨門市（模擬）', form: null, brand: { code: brand, ...logistics.BRANDS[brand] }, token, stores: logistics.SAMPLE_STORES[brand] || [] });
});

// 模擬物流：看訂單時補上到期的貨態
app.use(['/shop/confirmation/:id', '/my/orders/:id'], (req, res, next) => {
  const o = get('SELECT * FROM orders WHERE id = ?', Number(req.params.id));
  if (o) logistics.syncSimulated(o);
  next();
});

// ---------- 綠界付款 ----------
app.get('/shop/pay/:id', (req, res, next) => {
  const order = store.getOrder(req.params.id);
  if (!canViewOrder(req, order)) return next();
  const back = (req.session.myOrders || []).includes(order.id) ? `/shop/confirmation/${order.id}` : `/my/orders/${order.id}`;
  if (order.payment_status === 'paid' || order.status === 'cancelled' || !payments.isEcpay(order.payment_method)) return res.redirect(back);
  if (payments.isSimulate()) return res.render('pages/pay', { title: '模擬付款', order, form: null, simulate: true, payments: PAYMENTS, back });
  const form = payments.ecpayForm(order, `${req.protocol}://${req.get('host')}`);
  if (!form) {
    flash(req, 'error', '線上付款暫時無法使用，請聯絡客服或改用其他付款方式');
    return res.redirect(back);
  }
  res.render('pages/pay', { title: '前往付款', order, form, simulate: false, payments: PAYMENTS, back });
});
// 模擬付款成功（只有「模擬」模式可用）
app.post('/shop/pay/:id/simulate', (req, res, next) => {
  const order = store.getOrder(req.params.id);
  if (!canViewOrder(req, order) || !payments.isSimulate()) return next();
  if (payments.simulatePaid(order)) flash(req, 'success', '模擬付款成功（沒有真的扣款），訂單已變成「已付款」');
  res.redirect((req.session.myOrders || []).includes(order.id) ? `/shop/confirmation/${order.id}` : `/my/orders/${order.id}`);
});
// 從綠界回到網站
app.get('/pay/back/:id', (req, res) => {
  const order = store.getOrder(req.params.id);
  if (!order) return res.redirect('/order-lookup');
  if ((req.session.myOrders || []).includes(order.id)) return res.redirect(`/shop/confirmation/${order.id}`);
  if (req.session.user && req.session.user.customerId === order.customer_id) return res.redirect(`/my/orders/${order.id}`);
  flash(req, 'success', `訂單 ${order.name} 已回到商店，請輸入訂單編號與 Email 查看付款狀態`);
  res.redirect('/order-lookup');
});

// ---------- 顧客取消訂單 ----------
app.post('/orders/:id/cancel', (req, res, next) => {
  const order = store.getOrder(req.params.id);
  if (!canViewOrder(req, order)) return next();
  const back = req.get('referer') || '/order-lookup';
  if (!store.canCustomerCancel(order)) {
    flash(req, 'error', '這筆訂單已出貨或已處理，無法線上取消，請聯絡客服。');
    return res.redirect(back);
  }
  const b = req.body;
  let refund = null;
  if (store.needsRefundAccount(order)) {
    refund = { bank: String(b.refund_bank || '').trim().slice(0, 40), account: String(b.refund_account || '').replace(/[\s-]/g, '').slice(0, 20), holder: String(b.refund_holder || '').trim().slice(0, 40) };
    if (!refund.bank || !/^\d{6,16}$/.test(refund.account) || !refund.holder) {
      flash(req, 'error', '請填寫完整的退款帳戶（銀行、帳號、戶名），我們才能把款項退給您。');
      return res.redirect(back);
    }
  }
  if (store.cancelByCustomer(order, { reason: b.reason, note: b.note, refund })) {
    const paid = order.payment_status === 'paid';
    flash(req, 'success', paid ? `訂單已取消。我們會在 ${settings().refund_days || '7'} 個工作天內完成退款。` : '訂單已取消。');
    mailer.notify('order_cancelled', order.id);
    mailer.notify('admin_cancelled', order.id);
    invoice.onEvent(order.id, 'cancelled');
  }
  res.redirect(back);
});

// ---------- 顧客確認收貨 ----------
app.post('/orders/:id/received', (req, res, next) => {
  const order = store.getOrder(req.params.id);
  if (!canViewOrder(req, order)) return next();
  if (shipping.markReceived(order)) flash(req, 'success', '感謝您確認收貨！訂單已完成，有任何問題歡迎聯絡我們。');
  res.redirect(req.get('referer') || '/order-lookup');
});

// ---------- 匯款回報 ----------
app.post('/orders/:id/transfer-report', (req, res, next) => {
  const order = store.getOrder(req.params.id);
  if (!canViewOrder(req, order)) return next();
  const back = req.get('referer') || '/order-lookup';
  const last5 = String(req.body.last5 || '').trim();
  if (order.payment_method !== 'atm' || order.payment_status !== 'unpaid' || order.status === 'cancelled') return res.redirect(back);
  if (!/^\d{5}$/.test(last5)) {
    flash(req, 'error', '請填寫匯款帳號後五碼（5 位數字）');
    return res.redirect(back);
  }
  const report = {
    last5,
    amount: Math.round(Number(req.body.amount) || order.total),
    date: /^\d{4}-\d{2}-\d{2}$/.test(req.body.date || '') ? req.body.date : '',
    note: String(req.body.note || '').trim().slice(0, 200),
    at: new Date().toISOString(),
  };
  store.saveTransferReport(order, report);
  mailer.notify('admin_transfer', order.id, { report });
  flash(req, 'success', '已收到您的匯款回報，我們確認入帳後會盡快出貨');
  res.redirect(back);
});
app.get('/shop/confirmation/:id', (req, res, next) => {
  const id = Number(req.params.id);
  if (!(req.session.myOrders || []).includes(id)) return next();
  const order = store.getOrder(id);
  if (!order) return next();
  res.render('pages/confirmation', { title: '訂單已成立', order, payments: PAYMENTS, invoices: INVOICES, ship: shipOptions(), canOnlinePay: payments.onlineReady() });
});

// ---------- 搜尋 API ----------
app.get(
  '/api/search',
  ah(async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q) return res.json({ total: 0, items: [] });
    const r = await store.listProducts({ q, perPage: 6 });
    res.json({ total: r.total, items: r.items.map((p) => ({ name: p.name, price: money(p.price), url: slug(p), image: p.image })) });
  })
);

// ---------- 會員 ----------
const safeRedirect = (r) => (typeof r === 'string' && r.startsWith('/') && !r.startsWith('//') ? r : '/my');
app.get('/web/login', (req, res) => res.render('pages/login', { title: '登入', mode: 'login', form: {}, error: null, redirect: safeRedirect(req.query.redirect) }));
app.get('/web/signup', (req, res) => res.render('pages/login', { title: '註冊', mode: 'signup', form: {}, error: null, redirect: safeRedirect(req.query.redirect) }));
// 登入失敗次數限制（同一 IP＋帳號連續錯 5 次，鎖 10 分鐘）
const loginTries = new Map();
app.post(
  '/web/login',
  ah(async (req, res) => {
    const { login, password } = req.body;
    const email = String(login || '').trim();
    const fail = (error, status = 401) =>
      res.status(status).render('pages/login', { title: '登入', mode: 'login', form: req.body, error, redirect: safeRedirect(req.body.redirect) });
    const key = req.ip + '|' + email.toLowerCase();
    const t = loginTries.get(key) || { n: 0, until: 0 };
    if (t.until > Date.now()) return fail('登入失敗次數過多，請 10 分鐘後再試', 429);

    // 同時比對會員帳號與管理員帳號：管理員用同一組帳密登入前台，就不用另外登入後台
    let user = email && password ? await store.login(email, password) : null;
    const admin = email && password ? store.adminLogin(email, password) : null;
    if (user && store.isUnverified(email)) {
      user = null;
      if (!admin) {
        loginTries.delete(key);
        return res.status(403).render('pages/login', { title: '登入', mode: 'login', form: req.body, error: '這個 Email 還沒完成驗證，請到信箱點「驗證 Email」按鈕。', verifyEmail: email, redirect: safeRedirect(req.body.redirect) });
      }
    }
    if (!user && !admin) {
      t.n += 1;
      if (t.n >= 5) (t.until = Date.now() + 10 * 60 * 1000), (t.n = 0);
      loginTries.set(key, t);
      return fail('帳號或密碼錯誤');
    }
    loginTries.delete(key);
    const { cart, compare } = req.session;
    req.session.regenerate((err) => {
      if (err) return res.redirect('/web/login');
      Object.assign(req.session, { cart, compare });
      if (user) req.session.user = user;
      if (admin) {
        req.session.admin = admin;
        store.logAdmin(admin, '從前台登入');
      }
      let to = safeRedirect(req.body.redirect);
      if (!user && to.startsWith('/my')) to = '/'; // 只有管理員身分、沒有會員帳號時，不導到會員中心
      if (admin) flash(req, 'success', `${admin.name} 您好，已同時登入管理後台，可從右上角選單進入。`);
      res.redirect(to);
    });
  })
);
app.post(
  '/web/signup',
  ah(async (req, res) => {
    const { name, login, password, confirm_password } = req.body;
    const render = (error) => res.status(400).render('pages/login', { title: '註冊', mode: 'signup', form: req.body, error, redirect: safeRedirect(req.body.redirect) });
    if (!name || !login || !password) return render('請填寫所有欄位');
    if (!/^\S+@\S+\.\S+$/.test(login)) return render('請填寫正確的 Email');
    if (password.length < 8) return render('密碼至少 8 個字元');
    if (password !== confirm_password) return render('兩次輸入的密碼不一致');
    const verify = mailer.mailMode() === 'live'; // 信寄得出去才要求驗證
    let user;
    try {
      user = await store.signup({ name: name.trim(), email: login.trim(), password, verify });
    } catch (e) {
      return render(e.message);
    }
    if (verify) {
      sendVerify(user, safeRedirect(req.body.redirect));
      return res.redirect(`/web/verify?sent=1&email=${encodeURIComponent(user.email)}`);
    }
    loginAfterSignup(req, res, user, safeRedirect(req.body.redirect), '註冊成功');
  })
);
function loginAfterSignup(req, res, user, to, done) {
  const { cart, compare } = req.session;
  req.session.regenerate(() => {
    Object.assign(req.session, { user, cart, compare });
    const gift = coupons.newMemberOffers(user.customerId)[0];
    flash(req, 'success', gift ? `${done}，歡迎加入！送您新會員禮：結帳輸入「${gift.code}」${coupons.describe(gift)}，${gift.window.deadline} 前有效` : `${done}，歡迎加入！`);
    res.redirect(to);
  });
}
// ---------- Email 驗證（24 小時內有效、只能用一次） ----------
function sendVerify(user, redirect) {
  const token = crypto.randomBytes(32).toString('hex');
  const id = user.customerId || user.id;
  run('DELETE FROM email_verifications WHERE customer_id = ? OR expires_at < ?', id, Date.now());
  run('INSERT INTO email_verifications (token_hash, customer_id, expires_at, redirect) VALUES (?, ?, ?, ?)', resetHash(token), id, Date.now() + 24 * 3600 * 1000, redirect || '/my');
  mailer.sendEmailVerify({ name: user.name, email: user.email }, token);
}
const verifyTries = new Map();
app.get('/web/verify', (req, res) => res.render('pages/verify', { title: '驗證 Email', mode: req.query.sent ? 'sent' : 'resend', email: String(req.query.email || '').slice(0, 120), error: null }));
app.post('/web/verify/resend', (req, res) => {
  const email = String(req.body.email || '').trim();
  const page = (o) => res.render('pages/verify', { title: '驗證 Email', email, error: null, ...o });
  if (!/^\S+@\S+\.\S+$/.test(email)) return page({ mode: 'resend', error: '請填寫正確的 Email' });
  const t = verifyTries.get(req.ip) || { n: 0, at: Date.now() };
  if (Date.now() - t.at > 15 * 60 * 1000) (t.n = 0), (t.at = Date.now());
  t.n += 1;
  verifyTries.set(req.ip, t);
  if (t.n > 5) return res.status(429).render('pages/verify', { title: '驗證 Email', mode: 'resend', email, error: '申請次數過多，請 15 分鐘後再試' });
  const c = get('SELECT id, name, email FROM customers WHERE email = ? AND password IS NOT NULL AND email_unverified = 1', email);
  if (c) sendVerify({ customerId: c.id, name: c.name, email: c.email }, get('SELECT redirect FROM email_verifications WHERE customer_id = ?', c.id)?.redirect);
  page({ mode: 'sent' }); // 不論帳號存不存在都顯示一樣的訊息
});
app.get('/web/verify/:token', (req, res) => {
  const tok = /^[0-9a-f]{64}$/.test(req.params.token) ? get('SELECT * FROM email_verifications WHERE token_hash = ? AND used = 0 AND expires_at > ?', resetHash(req.params.token), Date.now()) : null;
  const c = tok && get('SELECT id, name, email FROM customers WHERE id = ?', tok.customer_id);
  if (!c) return res.status(400).render('pages/verify', { title: '驗證 Email', mode: 'invalid', email: '', error: null });
  store.markVerified(c.id);
  run('UPDATE email_verifications SET used = 1 WHERE customer_id = ?', c.id);
  // 驗證連結常在別的瀏覽器（信箱 App）打開，購物車是空的就不要導去結帳
  const cart = req.session.cart;
  let to = safeRedirect(tok.redirect);
  if (to.startsWith('/shop/checkout') && !(Array.isArray(cart) ? cart.length : Object.keys(cart || {}).length)) to = '/my';
  loginAfterSignup(req, res, { userId: c.id, customerId: c.id, name: c.name, email: c.email }, to, 'Email 驗證完成');
});
// ---------- LINE／Google 快速登入 ----------
const siteBase = (req) => (settings().site_url || '').trim().replace(/\/+$/, '') || `${req.protocol}://${req.get('host')}`;
function loginAs(req, res, user, to, msg) {
  const { cart, compare } = req.session;
  req.session.regenerate((err) => {
    if (err) return res.redirect('/web/login');
    Object.assign(req.session, { user, cart, compare });
    if (msg) flash(req, 'success', msg);
    res.redirect(to);
  });
}
app.get('/auth/:p', (req, res, next) => {
  const p = req.params.p;
  if (!oauth.PROVIDERS[p]) return next();
  if (!oauth.config(p)) {
    flash(req, 'error', `${oauth.PROVIDERS[p].name} 登入尚未開放`);
    return res.redirect('/web/login');
  }
  const linking = Boolean(req.query.link && req.session.user);
  const state = crypto.randomBytes(16).toString('hex');
  const nonce = crypto.randomBytes(16).toString('hex');
  req.session.oauth = { p, state, nonce, link: linking, redirect: linking ? '/my#social' : safeRedirect(req.query.redirect), at: Date.now() };
  res.redirect(oauth.authorizeUrl(p, siteBase(req), state, nonce));
});
app.get(
  '/auth/:p/callback',
  ah(async (req, res, next) => {
    const p = req.params.p;
    if (!oauth.PROVIDERS[p]) return next();
    const name = oauth.PROVIDERS[p].name;
    const st = req.session.oauth;
    delete req.session.oauth;
    const fail = (msg) => {
      flash(req, 'error', msg);
      res.redirect(st?.link ? '/my#social' : '/web/login');
    };
    if (req.query.error) return fail(`已取消 ${name} 登入`);
    if (!st || st.p !== p || !req.query.state || req.query.state !== st.state || Date.now() - st.at > 10 * 60 * 1000) return fail('登入逾時或連結無效，請再按一次登入');
    let prof;
    try {
      prof = await oauth.exchange(p, siteBase(req), String(req.query.code || ''), st.nonce);
    } catch (e) {
      console.error(`${name} 登入失敗`, e.message);
      return fail(`${name} 登入失敗：${e.message}`);
    }
    if (st.link) {
      if (!req.session.user) return fail('請先登入');
      const r = oauth.link(p, req.session.user.customerId, prof);
      flash(req, r.ok ? 'success' : 'error', r.ok || r.error);
      return res.redirect('/my#social');
    }
    const r = oauth.resolve(p, prof);
    if (r.error) return fail(r.error);
    if (r.needEmail) {
      req.session.oauthPending = { p, sub: prof.sub, name: prof.name, redirect: st.redirect };
      return res.redirect('/auth/complete');
    }
    const gift = r.created && coupons.newMemberOffers(r.user.customerId)[0];
    loginAs(req, res, r.user, st.redirect, r.created ? (gift ? `歡迎加入！送您新會員禮：結帳輸入「${gift.code}」${coupons.describe(gift)}，${gift.window.deadline} 前有效` : '歡迎加入！') : `${r.user.name} 您好，已用 ${name} 登入`);
  })
);
// LINE 沒有提供 Email 時，請顧客補填
app.get('/auth/complete', (req, res) => {
  const pd = req.session.oauthPending;
  if (!pd) return res.redirect('/web/login');
  res.render('pages/social-email', { title: '補填 Email', provider: oauth.PROVIDERS[pd.p].name, name: pd.name, email: '', error: null });
});
app.post('/auth/complete', (req, res) => {
  const pd = req.session.oauthPending;
  if (!pd) return res.redirect('/web/login');
  const r = oauth.completeWithEmail(pd.p, pd, req.body.email);
  if (r.error) return res.status(400).render('pages/social-email', { title: '補填 Email', provider: oauth.PROVIDERS[pd.p].name, name: pd.name, email: req.body.email, error: r.error, exists: r.exists });
  delete req.session.oauthPending;
  const gift = r.created && coupons.newMemberOffers(r.user.customerId)[0];
  loginAs(req, res, r.user, pd.redirect || '/my', gift ? `歡迎加入！送您新會員禮：結帳輸入「${gift.code}」${coupons.describe(gift)}，${gift.window.deadline} 前有效` : '歡迎加入！');
});
app.post('/my/social/:p/unlink', (req, res, next) => {
  if (!req.session.user || !oauth.PROVIDERS[req.params.p]) return next();
  flash(req, 'success', oauth.unlink(req.params.p, req.session.user.customerId).ok);
  res.redirect('/my#social');
});

// ---------- 忘記密碼：寄重設連結（1 小時內有效、只能用一次） ----------
const forgotTries = new Map();
const resetHash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
function findReset(token) {
  if (!/^[0-9a-f]{64}$/.test(String(token))) return null;
  const r = get('SELECT * FROM password_resets WHERE token_hash = ? AND used = 0 AND expires_at > ?', resetHash(token), Date.now());
  return r ? get('SELECT id, name, email FROM customers WHERE id = ?', r.customer_id) : null;
}
app.get('/web/forgot', (req, res) => res.render('pages/forgot', { title: '忘記密碼', mode: 'request', form: {}, error: null, sent: false }));
app.post('/web/forgot', (req, res) => {
  const email = String(req.body.email || '').trim();
  const render = (o) => res.render('pages/forgot', { title: '忘記密碼', mode: 'request', form: { email }, error: null, sent: false, ...o });
  if (!/^\S+@\S+\.\S+$/.test(email)) return render({ error: '請填寫正確的 Email' });
  const t = forgotTries.get(req.ip) || { n: 0, at: Date.now() };
  if (Date.now() - t.at > 15 * 60 * 1000) (t.n = 0), (t.at = Date.now());
  t.n += 1;
  forgotTries.set(req.ip, t);
  if (t.n > 5) return res.status(429).render('pages/forgot', { title: '忘記密碼', mode: 'request', form: { email }, error: '申請次數過多，請 15 分鐘後再試', sent: false });
  const c = get('SELECT id, name, email FROM customers WHERE email = ? AND password IS NOT NULL', email);
  if (c) {
    const token = crypto.randomBytes(32).toString('hex');
    run('DELETE FROM password_resets WHERE customer_id = ? OR expires_at < ?', c.id, Date.now());
    run('INSERT INTO password_resets (token_hash, customer_id, expires_at) VALUES (?, ?, ?)', resetHash(token), c.id, Date.now() + 60 * 60 * 1000);
    mailer.sendPasswordReset(c, token);
  }
  render({ sent: true }); // 不論帳號存不存在都顯示一樣的訊息，避免被拿來試 Email
});
app.get('/web/reset/:token', (req, res) => {
  const c = findReset(req.params.token);
  res.render('pages/forgot', { title: '設定新密碼', mode: 'reset', valid: Boolean(c), email: c?.email, error: null });
});
app.post('/web/reset/:token', (req, res) => {
  const c = findReset(req.params.token);
  const render = (error) => res.status(400).render('pages/forgot', { title: '設定新密碼', mode: 'reset', valid: Boolean(c), email: c?.email, error });
  if (!c) return render(null);
  const { password, confirm_password } = req.body;
  if (!password || password.length < 8) return render('密碼至少 8 個字元');
  if (password !== confirm_password) return render('兩次輸入的密碼不一樣');
  run('UPDATE customers SET password = ? WHERE id = ?', hashPassword(password), c.id);
  run('UPDATE password_resets SET used = 1 WHERE customer_id = ?', c.id);
  store.markVerified(c.id); // 收得到重設信，等於驗證過 Email
  flash(req, 'success', '新密碼已設定完成，請用新密碼登入。');
  res.redirect('/web/login');
});

app.get('/web/session/logout', (req, res) => {
  delete req.session.user;
  delete req.session.admin; // 從前台登出時，後台也一併登出
  res.redirect('/');
});

function requireUser(req, res, next) {
  if (!req.session.user) return res.redirect('/web/login?redirect=' + encodeURIComponent(req.originalUrl));
  next();
}
app.get(
  '/my',
  requireUser,
  ah(async (req, res) => {
    const id = req.session.user.customerId;
    const [saved, orders] = await Promise.all([store.getCustomer(id), store.listOrders(id)]);
    // 發票載具沒存成功時，保留剛剛填的內容讓顧客修正
    const invEditing = Boolean(req.session.invoiceDraft);
    const customer = saved && req.session.invoiceDraft ? { ...saved, ...req.session.invoiceDraft } : saved;
    delete req.session.invoiceDraft;
    res.render('pages/account', { title: '我的帳戶', invoices: INVOICES, invEditing, customer, orders, states: store.ORDER_STATUS, lv: members.levelOf(id), tiersOn: members.enabled(), discountText: members.discountText, offers: coupons.newMemberOffers(id) });
  })
);
app.post(
  '/my/account',
  requireUser,
  ah(async (req, res) => {
    await store.updateCustomer(req.session.user.customerId, req.body);
    if (req.body.name) req.session.user.name = req.body.name;
    flash(req, 'success', '資料已更新');
    res.redirect('/my');
  })
);
app.post('/my/invoice', requireUser, (req, res) => {
  const inv = store.saveInvoiceProfile(req.session.user.customerId, req.body);
  const bad = Object.values(inv.errors);
  if (bad.length) req.session.invoiceDraft = { inv_type: req.body.invoice, inv_carrier: req.body.carrier, inv_cert: req.body.cert, inv_vat: req.body.vat, inv_company: req.body.company_name, inv_donate: req.body.donate_code };
  flash(req, bad.length ? 'error' : 'success', bad.length ? `發票載具沒有儲存：${bad.join('、')}` : '發票載具已儲存，下次結帳會自動帶入');
  res.redirect('/my#invoice');
});
app.get('/my/orders/:id', requireUser, (req, res, next) => {
  const order = store.getOrder(req.params.id);
  if (!order || order.customer_id !== req.session.user.customerId) return next();
  res.render('pages/order', { title: `訂單 ${order.name}`, order, states: store.ORDER_STATUS, payments: PAYMENTS, invoices: INVOICES, ship: shipOptions(), canOnlinePay: payments.onlineReady() });
});

// ---------- 聯絡我們 ----------
app.get('/contactus', (req, res) =>
  res.render('pages/contactus', { title: '聯絡我們', form: req.session.user ? { name: req.session.user.name, email: req.session.user.email } : {}, errors: {} })
);
app.post(
  '/contactus',
  ah(async (req, res) => {
    const f = req.body;
    if (f.website) return res.redirect('/contactus-thank-you'); // 防垃圾訊息的隱藏欄位
    const errors = {};
    if (!f.name?.trim()) errors.name = '請填寫姓名';
    if (!/^\S+@\S+\.\S+$/.test(f.email || '')) errors.email = '請填寫正確的 Email';
    if (!f.message?.trim()) errors.message = '請填寫問題內容';
    if (Object.keys(errors).length) return res.status(400).render('pages/contactus', { title: '聯絡我們', form: f, errors });
    const msg = await store.createContact({ name: f.name.trim(), email: f.email.trim(), phone: f.phone, orderRef: f.order_ref, message: f.message.trim().slice(0, 5000) });
    mailer.notifyMessage(msg);
    res.redirect('/contactus-thank-you');
  })
);
app.get('/contactus-thank-you', (req, res) => res.render('pages/thanks', { title: '感謝您的來信' }));

// ---------- 訂單查詢（不用登入） ----------
const lookupTries = new Map();
// LINE 帳號連結頁（從聊天室「會員中心」點進來）
app.use(linebot.pages);

app.get('/order-lookup', (req, res) => res.render('pages/order-lookup', { title: '訂單查詢', form: {}, error: null }));
app.post('/order-lookup', (req, res) => {
  const key = req.ip;
  const t = lookupTries.get(key) || { n: 0, at: Date.now() };
  if (Date.now() - t.at > 15 * 60 * 1000) (t.n = 0), (t.at = Date.now());
  t.n += 1;
  lookupTries.set(key, t);
  const name = String(req.body.order_no || '').trim().toUpperCase();
  const email = String(req.body.email || '').trim().toLowerCase();
  if (t.n > 10) return res.status(429).render('pages/order-lookup', { title: '訂單查詢', form: req.body, error: '查詢次數過多，請 15 分鐘後再試' });
  const found = store.findOrder(name, email);
  if (!found) return res.status(404).render('pages/order-lookup', { title: '訂單查詢', form: req.body, error: '查無此訂單，請確認訂單編號與 Email 是否正確' });
  req.session.myOrders = [...new Set([...(req.session.myOrders || []), found.id])];
  res.redirect('/order-lookup/' + found.id);
});
app.get('/order-lookup/:id', (req, res, next) => {
  const id = Number(req.params.id);
  // 通知信裡的連結帶簽章，點了就能直接看訂單（不用再輸入訂單編號和 Email）
  if (req.query.t && mailer.checkOrderToken(get('SELECT id, email FROM orders WHERE id = ?', id), req.query.t)) {
    if (!(req.session.myOrders || []).includes(id)) req.session.myOrders = [...(req.session.myOrders || []), id];
    return res.redirect(`/order-lookup/${id}`);
  }
  if (!(req.session.myOrders || []).includes(id)) return res.redirect('/order-lookup');
  const order = store.getOrder(id);
  if (!order) return next();
  res.render('pages/order', { title: `訂單 ${order.name}`, order, states: store.ORDER_STATUS, payments: PAYMENTS, invoices: INVOICES, ship: shipOptions(), guest: true, canOnlinePay: payments.onlineReady() });
});

// ---------- SEO ----------
const baseUrl = (req) => `${req.protocol}://${req.get('host')}`;
app.get('/robots.txt', (req, res) => res.type('text/plain').send(geo.robotsTxt(baseUrl(req))));
// 給 AI 搜尋引擎讀的網站摘要（llmstxt.org 格式）
const llmsOn = (req, res, next) => (settings().geo_llms === '0' ? next() : res.type('text/plain; charset=utf-8').send(geo.llmsTxt(baseUrl(req), req.path === '/llms-full.txt')));
app.get(['/llms.txt', '/llms-full.txt'], llmsOn);
app.get(
  '/sitemap.xml',
  ah(async (req, res) => {
    const base = `${req.protocol}://${req.get('host')}`;
    const urls = ['/', '/shop', ...Object.keys(PAGES).map((p) => '/' + p), '/contactus'];
    for (const pg of cms.listPages()) if (pg.published && !pg.system) urls.push('/p/' + pg.slug);
    for (const c of await store.categories()) urls.push(catUrl(c));
    const lastmod = {};
    for (const p of (await store.listProducts({ perPage: 10000 })).items) urls.push(slug(p)), (lastmod[slug(p)] = String(p.updatedAt || '').slice(0, 10));
    res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map((u) => `<url><loc>${base}${u}</loc>${lastmod[u] ? `<lastmod>${lastmod[u]}</lastmod>` : ''}</url>`).join('')}</urlset>`);
  })
);

// ---------- 內容頁（可在前台編輯） ----------
// 商品列區塊需要先抓商品資料
async function withProducts(page) {
  if (!page) return page;
  for (const b of page.blocks) {
    if (b.type !== 'products') continue;
    const n = Math.max(1, Math.min(20, Number(b.data.count) || 8));
    const src = String(b.data.source || 'popular');
    if (src === 'newest') b._products = await store.newestProducts(n);
    else if (src.startsWith('cat:')) b._products = (await store.listProducts({ categoryId: Number(src.slice(4)), perPage: n })).items;
    else b._products = await store.popularProducts(n);
  }
  return page;
}
async function renderCmsPage(req, res, slug, fallback) {
  const page = await withProducts(cms.getPage(slug, res.locals.editing));
  if (!page) return fallback ? fallback() : null;
  const head = page.blocks.find((b) => b.type === 'pagehead');
  return res.render('pages/page', { title: page.title, page, faqLd: geo.faqFromBlocks(page.blocks), metaDescription: page.meta_description || (head && head.data.text) || undefined });
}
const PAGES = { 'about-us': '關於我們', fqa: '常見問題', 'return-policy': '退換貨政策', 'shopping-guide': '購物須知', terms: '條款及條件', privacy: '私隱政策' };
for (const [p, title] of Object.entries(PAGES)) {
  app.get('/' + p, ah((req, res) => renderCmsPage(req, res, p, () => res.render('pages/' + p, { title }))));
}
app.get('/p/:slug', ah((req, res, next) => renderCmsPage(req, res, req.params.slug, next)));
app.get('/faq', (req, res) => res.redirect(301, '/fqa'));

// ---------- 商品評價 ----------
app.post(
  '/shop/review/:id',
  ah(async (req, res, next) => {
    const product = await store.getProduct(req.params.id);
    if (!product) return next();
    const back = `${slug(product)}#reviews`;
    if (!req.session.user) return res.redirect('/web/login?redirect=' + encodeURIComponent(back.split('#')[0]));
    const r = reviews.submit(req.session.user, product.id, req.body);
    if (r.error) req.session.reviewForm = { rating: req.body.rating, body: req.body.body, error: r.error };
    else flash(req, 'success', r.ok);
    res.redirect(back);
  })
);

// ---------- 商品頁（放最後，避免吃掉 /shop/cart 等路徑） ----------
app.get(
  '/shop/:slug',
  ah(async (req, res, next) => {
    const m = /-(\d+)$/.exec(req.params.slug);
    if (!m) return next();
    const product = await store.getProduct(m[1]);
    if (!product) return next();
    const recentIds = (req.session.recent || []).filter((x) => x !== product.id);
    req.session.recent = [product.id, ...recentIds].slice(0, 9);
    const [related, brands, recent] = await Promise.all([store.relatedProducts(product), store.brands(), store.getProducts(recentIds.slice(0, 4))]);
    const category = res.locals.categories.find((c) => product.categoryIds.includes(c.id));
    const cid = req.session.user?.customerId;
    const reviewForm = req.session.reviewForm;
    delete req.session.reviewForm;
    res.render('pages/product', {
      rv: { summary: reviews.summary(product.id), list: reviews.list(product.id), mine: reviews.mine(cid, product.id), canReview: Boolean(reviews.purchasedOrder(cid, product.id)), form: reviewForm, needApproval: reviews.needApproval() },
      title: product.name,
      product,
      related,
      category,
      productBrands: brands.filter((b) => product.brandIds.includes(b.id)),
      recent,
      metaDescription: product.metaDescription || geo.clip(product.description, 150),
      ogImage: product.image,
    });
  })
);

// ---------- 錯誤處理 ----------
app.use((req, res) => res.status(404).render('pages/error', { title: '找不到頁面', code: 404, message: '您要找的頁面不存在或已移除。' }));
app.use((err, req, res, next) => {
  console.error(err);
  if (req.path.startsWith('/admin')) return res.status(500).send('系統錯誤：' + err.message);
  res.status(500).render('pages/error', { title: '系統忙碌中', code: 500, message: '系統暫時無法處理您的要求，請稍後再試，或透過「聯絡我們」告訴我們。' });
});

if (require.main === module) {
  // 出貨滿 N 天自動完成：啟動時跑一次，之後每小時檢查
  const runAuto = () => {
    try {
      const n = shipping.autoComplete();
      if (n) console.log(`已自動完成 ${n} 筆出貨訂單`);
    } catch (e) {
      console.error('自動完成訂單失敗', e);
    }
  };
  runAuto();
  setInterval(runAuto, 60 * 60 * 1000).unref();
  // 模擬物流的貨態每 15 秒補一次
  setInterval(() => {
    try {
      logistics.syncAllSimulated();
    } catch (e) {
      console.error('模擬物流同步失敗', e);
    }
  }, 15 * 1000).unref();
  app.listen(PORT, () => {
    console.log(`${settings().store_name} 網站已啟動：http://localhost:${PORT}`);
    console.log(`管理後台：http://localhost:${PORT}/admin`);
  });
}
module.exports = { app };
