// 折價券：檢查、計算折扣、批次產生
const crypto = require('crypto');
const { all, get, run } = require('./db');

function discountText(pct) {
  const v = Math.round((100 - Number(pct)) * 10) / 10;
  return (v % 10 === 0 ? String(v / 10) : String(v).replace('.', '')) + ' 折';
}

const TYPES = { amount: '折抵金額', percent: '打折', free_ship: '免運費' };
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉容易看錯的 0/O、1/I
const normCode = (s) => String(s || '').trim().toUpperCase().replace(/\s+/g, '');
const money = (n) => 'NT$' + Math.round(Number(n) || 0).toLocaleString('en-US');

function randomCode(len = 8) {
  const bytes = crypto.randomBytes(len);
  let s = '';
  for (const b of bytes) s += CODE_CHARS[b % CODE_CHARS.length];
  return s;
}

// 折扣說明（例：打 9 折、折 NT$100、免運費；滿 NT$1,000 可用）
function describe(c) {
  let s;
  if (c.type === 'percent') {
    s = '打 ' + discountText(c.value);
    if (c.max_discount) s += `（最多折 ${money(c.max_discount)}）`;
  } else if (c.type === 'free_ship') s = '免運費';
  else s = `折 ${money(c.value)}`;
  if (c.min_spend > 0) s = `滿 ${money(c.min_spend)} ${s}`;
  return s;
}

// 完整使用條件（給顧客與後台看），例如：滿 NT$500 折 NT$100・限新會員註冊 7 天內・每人限用 1 次・2026-12-31 到期
function conditions(c) {
  const out = [describe(c)];
  if (c.new_member_days) out.push(`限新會員註冊後 ${c.new_member_days} 天內使用`);
  if (c.per_customer) out.push(`每人限用 ${c.per_customer} 次`);
  if (c.starts_at) out.push(`${c.starts_at} 起`);
  if (c.ends_at) out.push(`${c.ends_at} 到期`);
  if (c.usage_limit != null) out.push(`限量 ${c.usage_limit} 次`);
  return out;
}

// 新會員折價券：這位會員的使用期限（註冊時間 + N 天）；回傳 { deadline, daysLeft, expired }
function newMemberWindow(c, customerId) {
  if (!c.new_member_days || !customerId) return null;
  const r = get(
    `SELECT datetime(COALESCE(registered_at, created_at), '+' || ? || ' days') AS deadline,
       (julianday(datetime(COALESCE(registered_at, created_at), '+' || ? || ' days')) - julianday(datetime('now','localtime'))) AS left_days,
       password IS NOT NULL AS member
     FROM customers WHERE id = ?`,
    c.new_member_days, c.new_member_days, customerId
  );
  if (!r || !r.member) return null;
  return { deadline: r.deadline.slice(0, 16), daysLeft: Math.max(0, Math.ceil(r.left_days)), expired: r.left_days <= 0 };
}

const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei' }).format(new Date()); // YYYY-MM-DD

// 計算折扣：subtotal = 商品小計；回傳 { coupon, discount, freeShip } 或 { error }
function quote(code, { subtotal, email, customerId } = {}) {
  code = normCode(code);
  if (!code) return { error: '請輸入折價券代碼' };
  const c = get('SELECT * FROM coupons WHERE code = ?', code);
  if (!c || !c.active) return { error: '折價券代碼不正確或已停用' };
  const d = today();
  if (c.starts_at && d < c.starts_at) return { error: `此折價券 ${c.starts_at} 起才能使用` };
  if (c.ends_at && d > c.ends_at) return { error: '此折價券已過期' };
  if (c.usage_limit != null && c.used_count >= c.usage_limit) return { error: '此折價券已被使用完畢' };
  if (c.new_member_days) {
    // 新會員專屬：要登入，且在註冊後 N 天內（每位會員各自計算）
    if (!customerId) return { error: `此折價券為新會員專屬，請先登入或註冊會員（註冊後 ${c.new_member_days} 天內可用）` };
    const w = newMemberWindow(c, customerId);
    if (!w) return { error: '此折價券為新會員專屬，請先註冊會員' };
    if (w.expired) return { error: `此折價券限註冊後 ${c.new_member_days} 天內使用，您的使用期限已於 ${w.deadline} 結束` };
  }
  if (c.min_spend > 0 && subtotal < c.min_spend) return { error: `商品金額滿 ${money(c.min_spend)} 才能使用此折價券（還差 ${money(c.min_spend - subtotal)}）` };
  if (email && c.per_customer != null) {
    const used = get("SELECT COUNT(*) AS n FROM orders WHERE coupon_code = ? AND lower(email) = lower(?) AND status != 'cancelled'", c.code, email).n;
    if (used >= c.per_customer) return { error: '您已使用過此折價券' };
  }
  let discount = 0;
  if (c.type === 'amount') discount = Math.min(Number(c.value), subtotal);
  else if (c.type === 'percent') {
    discount = Math.floor((subtotal * Number(c.value)) / 100);
    if (c.max_discount) discount = Math.min(discount, Number(c.max_discount));
  }
  const w = newMemberWindow(c, customerId);
  return { coupon: c, discount: Math.max(0, Math.round(discount)), freeShip: c.type === 'free_ship', label: describe(c) + (w ? `（新會員禮，${w.deadline} 前有效）` : '') };
}

// 下單時（在交易內）佔用一次；取消訂單時歸還
function consume(code) {
  const r = run('UPDATE coupons SET used_count = used_count + 1 WHERE code = ? AND active = 1 AND (usage_limit IS NULL OR used_count < usage_limit)', code);
  return r.changes > 0;
}
function release(code) {
  if (code) run('UPDATE coupons SET used_count = MAX(0, used_count - 1) WHERE code = ?', code);
}
function reuse(code) {
  if (code) run('UPDATE coupons SET used_count = used_count + 1 WHERE code = ?', code);
}

// 後台表單 → 欄位（共用於單張建立與批次產生）
function rulesFromForm(b) {
  const type = TYPES[b.type] ? b.type : 'amount';
  const num = (v) => (v === '' || v == null ? null : Number(v));
  const r = {
    name: String(b.name || '').trim().slice(0, 60),
    type,
    value: type === 'free_ship' ? 0 : Number(b.value) || 0,
    min_spend: Math.max(0, Number(b.min_spend) || 0),
    max_discount: type === 'percent' ? num(b.max_discount) : null,
    starts_at: /^\d{4}-\d{2}-\d{2}$/.test(b.starts_at || '') ? b.starts_at : null,
    ends_at: /^\d{4}-\d{2}-\d{2}$/.test(b.ends_at || '') ? b.ends_at : null,
    usage_limit: num(b.usage_limit),
    per_customer: num(b.per_customer),
    new_member_days: b.new_member === '1' ? num(b.new_member_days) : null,
    description: String(b.description || '').trim().slice(0, 200),
  };
  const errors = [];
  if (type === 'amount' && !(r.value > 0)) errors.push('折抵金額要大於 0');
  if (type === 'percent' && !(r.value > 0 && r.value < 100)) errors.push('折扣 % 要在 1–99 之間（例：10 = 打 9 折）');
  if (r.starts_at && r.ends_at && r.ends_at < r.starts_at) errors.push('結束日期不能早於開始日期');
  for (const k of ['usage_limit', 'per_customer', 'max_discount']) if (r[k] != null && !(r[k] >= 1)) errors.push('次數與上限要是 1 以上的數字（不限制請留空）');
  if (b.new_member === '1' && !(r.new_member_days >= 1 && r.new_member_days <= 365)) errors.push('新會員可用天數要在 1–365 天之間');
  return { rules: r, errors: [...new Set(errors)] };
}

const COLS = ['code', 'name', 'type', 'value', 'min_spend', 'max_discount', 'starts_at', 'ends_at', 'usage_limit', 'per_customer', 'new_member_days', 'description', 'batch'];
function insert(code, rules, batch = null) {
  const v = { ...rules, code, batch };
  return run(`INSERT INTO coupons (${COLS.join(',')}) VALUES (${COLS.map(() => '?').join(',')})`, ...COLS.map((k) => v[k] ?? null));
}

// 批次產生 n 組不重複的代碼（每組預設只能用一次）
function generate({ prefix = '', count, length = 8, rules }) {
  prefix = normCode(prefix).replace(/[^A-Z0-9-]/g, '').slice(0, 10);
  count = Math.max(1, Math.min(1000, Math.floor(Number(count) || 0)));
  length = Math.max(6, Math.min(12, Math.floor(Number(length) || 8)));
  const batch = new Date().toISOString().slice(0, 10).replace(/-/g, '') + '-' + crypto.randomBytes(3).toString('hex');
  const codes = [];
  let guard = 0;
  while (codes.length < count && guard++ < count * 20) {
    const code = prefix + randomCode(length);
    if (get('SELECT 1 FROM coupons WHERE code = ?', code)) continue;
    insert(code, rules, batch);
    codes.push(code);
  }
  return { batch, codes };
}

function list({ q, batch, status } = {}) {
  const where = [];
  const p = [];
  if (q) where.push('(code LIKE ? OR name LIKE ?)'), p.push(`%${q}%`, `%${q}%`);
  if (batch) where.push('batch = ?'), p.push(batch);
  if (status === 'active') where.push('active = 1');
  if (status === 'off') where.push('active = 0');
  if (status === 'used') where.push('used_count > 0');
  return { sql: where.length ? 'WHERE ' + where.join(' AND ') : '', params: p };
}

function batches() {
  return all(
    `SELECT batch, MIN(name) AS name, MIN(type) AS type, MIN(value) AS value, MIN(min_spend) AS min_spend, MIN(max_discount) AS max_discount,
       MIN(ends_at) AS ends_at, COUNT(*) AS n, SUM(CASE WHEN used_count > 0 THEN 1 ELSE 0 END) AS used, MIN(created_at) AS created_at
     FROM coupons WHERE batch IS NOT NULL GROUP BY batch ORDER BY created_at DESC`
  );
}

// 這位會員目前可以領的新會員折價券（我的帳戶頁顯示）
function newMemberOffers(customerId) {
  if (!customerId) return [];
  const d = today();
  return all(
    `SELECT * FROM coupons WHERE active = 1 AND new_member_days IS NOT NULL
       AND (starts_at IS NULL OR starts_at <= ?) AND (ends_at IS NULL OR ends_at >= ?)
       AND (usage_limit IS NULL OR used_count < usage_limit) ORDER BY id`,
    d, d
  )
    .map((c) => ({ ...c, window: newMemberWindow(c, customerId), conditions: conditions(c) }))
    .filter((c) => c.window && !c.window.expired)
    .filter((c) => {
      if (c.per_customer == null) return true;
      const used = get("SELECT COUNT(*) AS n FROM orders WHERE coupon_code = ? AND customer_id = ? AND status != 'cancelled'", c.code, customerId).n;
      return used < c.per_customer;
    });
}

// 第一次啟動：建立一張預設的新會員折價券（可在後台修改或停用）
(function seedNewMemberCoupon() {
  if (get("SELECT 1 FROM settings WHERE key = 'seed_new_member_coupon_1'")) return;
  if (!get('SELECT 1 FROM coupons WHERE code = ?', 'NEW100')) {
    insert('NEW100', {
      name: '新會員見面禮', type: 'amount', value: 100, min_spend: 500, max_discount: null, starts_at: null, ends_at: null,
      usage_limit: null, per_customer: 1, new_member_days: 7,
      description: '歡迎加入康伴！註冊後 7 天內首次購物滿 NT$500 現折 NT$100。',
    });
  }
  run("INSERT INTO settings (key, value) VALUES ('seed_new_member_coupon_1', '1')");
})();

module.exports = { TYPES, normCode, randomCode, describe, conditions, newMemberWindow, newMemberOffers, quote, consume, release, reuse, rulesFromForm, insert, generate, list, batches };
