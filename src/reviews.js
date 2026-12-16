// 商品評價：買過並收到商品的會員可以留星等和心得；後台審核、回覆
const { get, all, run, settings } = require('./db');

const STATUS = { pending: '待審核', published: '已公開', hidden: '已隱藏' };
// 收到商品才能評價：已出貨／已完成的訂單
const DONE = "o.status IN ('shipped','completed')";

const needApproval = () => settings().review_moderation !== '0';
// 顯示名稱：王小明 → 王**
function maskName(n) {
  const s = String(n || '').trim();
  if (!s) return '會員';
  const chars = [...s.split('@')[0]];
  return chars[0] + '*'.repeat(Math.min(Math.max(chars.length - 1, 1), 3));
}

// 這位會員能不能評價這個商品（回傳最近一張符合的訂單 id）
function purchasedOrder(customerId, productId) {
  if (!customerId) return null;
  return get(`SELECT o.id FROM orders o JOIN order_items i ON i.order_id = o.id WHERE o.customer_id = ? AND i.product_id = ? AND ${DONE} ORDER BY o.id DESC LIMIT 1`, customerId, productId)?.id || null;
}
const mine = (customerId, productId) => (customerId ? get('SELECT * FROM reviews WHERE customer_id = ? AND product_id = ?', customerId, productId) : null);

function summary(productId) {
  const r = get("SELECT COUNT(*) AS n, AVG(rating) AS avg FROM reviews WHERE product_id = ? AND status = 'published'", productId);
  const dist = [5, 4, 3, 2, 1].map((s) => ({ star: s, n: get("SELECT COUNT(*) AS n FROM reviews WHERE product_id = ? AND status = 'published' AND rating = ?", productId, s).n }));
  return { count: r.n, avg: r.n ? Math.round(r.avg * 10) / 10 : 0, dist };
}
// 多個商品一次查（商品卡片用）
function summaries(ids) {
  const out = {};
  if (!ids.length) return out;
  all(`SELECT product_id, COUNT(*) AS n, AVG(rating) AS avg FROM reviews WHERE status = 'published' AND product_id IN (${ids.map(() => '?').join(',')}) GROUP BY product_id`, ...ids).forEach((r) => (out[r.product_id] = { count: r.n, avg: Math.round(r.avg * 10) / 10 }));
  return out;
}
// 全部商品的平均星等（商品卡片用，一次查完）
function allSummaries() {
  const out = {};
  all("SELECT product_id, COUNT(*) AS n, AVG(rating) AS avg FROM reviews WHERE status = 'published' GROUP BY product_id").forEach((r) => (out[r.product_id] = { count: r.n, avg: Math.round(r.avg * 10) / 10 }));
  return out;
}
function list(productId, { limit = 20, offset = 0 } = {}) {
  return all("SELECT * FROM reviews WHERE product_id = ? AND status = 'published' ORDER BY COALESCE(published_at, created_at) DESC, id DESC LIMIT ? OFFSET ?", productId, limit, offset).map((r) => ({ ...r, author: r.author || maskName(r.customer_name) }));
}

// 新增或修改自己的評價
function submit(customer, productId, b) {
  const rating = Number(b.rating);
  const body = String(b.body || '').replace(/\r/g, '').trim();
  if (!(rating >= 1 && rating <= 5 && Number.isInteger(rating))) return { error: '請選擇 1–5 顆星' };
  if ([...body].length < 5) return { error: '心得至少 5 個字' };
  if ([...body].length > 1000) return { error: '心得最多 1000 個字' };
  const orderId = purchasedOrder(customer.customerId, productId);
  if (!orderId) return { error: '收到商品後才能評價' };
  const status = needApproval() ? 'pending' : 'published';
  const author = maskName(customer.name);
  const old = mine(customer.customerId, productId);
  if (old) {
    run("UPDATE reviews SET rating = ?, body = ?, author = ?, status = ?, order_id = ?, updated_at = datetime('now','localtime'), published_at = CASE WHEN ? = 'published' THEN datetime('now','localtime') ELSE NULL END WHERE id = ?", rating, body, author, status, orderId, status, old.id);
  } else {
    run("INSERT INTO reviews (product_id, customer_id, order_id, customer_name, author, rating, body, status, published_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? = 'published' THEN datetime('now','localtime') END)", productId, customer.customerId, orderId, customer.name, author, rating, body, status, status);
  }
  return { ok: status === 'published' ? '感謝您的評價，已經公開在商品頁。' : '感謝您的評價！審核通過後會公開在商品頁。', status };
}

// 後台
function adminList({ status = 'pending', q = '', limit = 50, offset = 0 } = {}) {
  const where = [];
  const args = [];
  if (STATUS[status]) where.push('r.status = ?'), args.push(status);
  if (q) where.push('(p.name LIKE ? OR r.body LIKE ? OR r.customer_name LIKE ?)'), args.push(`%${q}%`, `%${q}%`, `%${q}%`);
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const rows = all(`SELECT r.*, p.name AS product_name, o.name AS order_name FROM reviews r LEFT JOIN products p ON p.id = r.product_id LEFT JOIN orders o ON o.id = r.order_id ${w} ORDER BY r.id DESC LIMIT ? OFFSET ?`, ...args, limit, offset);
  const total = get(`SELECT COUNT(*) AS n FROM reviews r LEFT JOIN products p ON p.id = r.product_id ${w}`, ...args).n;
  return { rows, total };
}
const pendingCount = () => get("SELECT COUNT(*) AS n FROM reviews WHERE status = 'pending'").n;
function setStatus(id, status) {
  if (!STATUS[status]) return;
  run("UPDATE reviews SET status = ?, published_at = CASE WHEN ? = 'published' THEN COALESCE(published_at, datetime('now','localtime')) ELSE published_at END WHERE id = ?", status, status, id);
}
function reply(id, text) {
  const t = String(text || '').trim().slice(0, 1000);
  run("UPDATE reviews SET reply = ?, replied_at = CASE WHEN ? = '' THEN NULL ELSE datetime('now','localtime') END WHERE id = ?", t || null, t, id);
}
const remove = (id) => run('DELETE FROM reviews WHERE id = ?', id);

module.exports = { STATUS, needApproval, maskName, purchasedOrder, mine, summary, summaries, allSummaries, list, submit, adminList, pendingCount, setStatus, reply, remove };
