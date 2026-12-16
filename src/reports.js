// 銷售報表：依期間統計營業額、訂單、熱銷商品、付款與配送方式
const { get, all } = require('./db');

// 有效訂單：沒取消、沒退款（含尚未付款的訂單）
const VALID = "o.status != 'cancelled' AND o.payment_status != 'refunded'";
const day = (d) => d.toISOString().slice(0, 10);
const twToday = () => day(new Date(Date.now() + 8 * 3600e3));
const addDays = (s, n) => day(new Date(Date.parse(s + 'T00:00:00Z') + n * 86400e3));
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400e3) + 1;

const PRESETS = { 7: '近 7 天', 30: '近 30 天', 90: '近 90 天', month: '本月', last_month: '上個月', year: '今年' };

// 解析期間：回傳 { from, to, label, preset }（日期含頭尾，台灣時間）
function range(q = {}) {
  const today = twToday();
  const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(s));
  if (isDate(q.from) && isDate(q.to)) {
    let [from, to] = [q.from, q.to].sort();
    if (daysBetween(from, to) > 3660) from = addDays(to, -3659);
    return { from, to, preset: 'custom', label: `${from} – ${to}` };
  }
  const p = PRESETS[q.preset] ? q.preset : '30';
  if (p === 'month') return { from: today.slice(0, 8) + '01', to: today, preset: p, label: PRESETS[p] };
  if (p === 'last_month') {
    const first = today.slice(0, 8) + '01';
    const lastEnd = addDays(first, -1);
    return { from: lastEnd.slice(0, 8) + '01', to: lastEnd, preset: p, label: PRESETS[p] };
  }
  if (p === 'year') return { from: today.slice(0, 5) + '01-01', to: today, preset: p, label: PRESETS[p] };
  return { from: addDays(today, -(Number(p) - 1)), to: today, preset: p, label: PRESETS[p] };
}

const inRange = "date(o.created_at) BETWEEN ? AND ?";

function totals(from, to) {
  const t = get(
    `SELECT COUNT(*) AS orders, COALESCE(SUM(o.total),0) AS revenue, COALESCE(SUM(o.shipping_fee),0) AS shipping,
            COALESCE(SUM(COALESCE(o.discount,0) + COALESCE(o.member_discount,0)),0) AS discount,
            COALESCE(SUM(CASE WHEN o.payment_status = 'paid' THEN o.total ELSE 0 END),0) AS paid,
            COUNT(DISTINCT COALESCE(CAST(o.customer_id AS TEXT), lower(o.email))) AS buyers
       FROM orders o WHERE ${VALID} AND ${inRange}`,
    from, to
  );
  t.items = get(`SELECT COALESCE(SUM(i.qty),0) AS n FROM order_items i JOIN orders o ON o.id = i.order_id WHERE ${VALID} AND ${inRange}`, from, to).n;
  t.aov = t.orders ? Math.round(t.revenue / t.orders) : 0;
  const lost = get(`SELECT COUNT(*) AS n, COALESCE(SUM(o.total),0) AS v FROM orders o WHERE (o.status = 'cancelled' OR o.payment_status = 'refunded') AND ${inRange}`, from, to);
  t.cancelled = lost.n;
  t.cancelledValue = lost.v;
  t.newMembers = get("SELECT COUNT(*) AS n FROM customers WHERE password IS NOT NULL AND date(registered_at) BETWEEN ? AND ?", from, to).n;
  // 回購：這段期間下單、而且在期間開始前就買過的顧客
  t.returning = get(
    `SELECT COUNT(DISTINCT COALESCE(CAST(o.customer_id AS TEXT), lower(o.email))) AS n FROM orders o
      WHERE ${VALID} AND ${inRange} AND EXISTS (SELECT 1 FROM orders p WHERE p.status != 'cancelled' AND date(p.created_at) < ?
        AND ((o.customer_id IS NOT NULL AND p.customer_id = o.customer_id) OR lower(p.email) = lower(o.email)))`,
    from, to, from
  ).n;
  return t;
}

// 每日（超過 92 天改每月）營業額；沒有訂單的日子補 0
function series(from, to) {
  const monthly = daysBetween(from, to) > 92;
  const key = monthly ? "strftime('%Y-%m', o.created_at)" : 'date(o.created_at)';
  const rows = Object.fromEntries(all(`SELECT ${key} AS k, COUNT(*) AS orders, COALESCE(SUM(o.total),0) AS revenue FROM orders o WHERE ${VALID} AND ${inRange} GROUP BY k`, from, to).map((r) => [r.k, r]));
  const out = [];
  if (monthly) {
    for (let m = from.slice(0, 7); m <= to.slice(0, 7); ) {
      out.push({ k: m, orders: rows[m]?.orders || 0, revenue: rows[m]?.revenue || 0 });
      const [y, mm] = m.split('-').map(Number);
      m = mm === 12 ? `${y + 1}-01` : `${y}-${String(mm + 1).padStart(2, '0')}`;
    }
  } else {
    for (let d = from; d <= to; d = addDays(d, 1)) out.push({ k: d, orders: rows[d]?.orders || 0, revenue: rows[d]?.revenue || 0 });
  }
  return { monthly, rows: out };
}

function topProducts(from, to, limit = 10) {
  return all(
    `SELECT COALESCE(i.product_id, 0) AS id, MAX(i.name) AS name, SUM(i.qty) AS qty, SUM(i.subtotal) AS revenue, COUNT(DISTINCT o.id) AS orders
       FROM order_items i JOIN orders o ON o.id = i.order_id WHERE ${VALID} AND ${inRange}
      GROUP BY COALESCE(i.product_id, i.name) ORDER BY revenue DESC, qty DESC LIMIT ?`,
    from, to, limit
  );
}
function byCategory(from, to) {
  return all(
    // 子分類算到最上層分類；同一品項在同一個大分類只算一次（屬於多個大分類時各算一次）
    `SELECT top.name, SUM(i.subtotal) AS revenue, SUM(i.qty) AS qty
       FROM (SELECT DISTINCT i.id AS iid, COALESCE(c.parent_id, c.id) AS tid FROM order_items i
               JOIN product_categories pc ON pc.product_id = i.product_id JOIN categories c ON c.id = pc.category_id) x
       JOIN order_items i ON i.id = x.iid JOIN orders o ON o.id = i.order_id JOIN categories top ON top.id = x.tid
      WHERE ${VALID} AND ${inRange} GROUP BY top.id ORDER BY revenue DESC`,
    from, to
  );
}
const groupBy = (col, from, to) => all(`SELECT o.${col} AS k, COUNT(*) AS orders, COALESCE(SUM(o.total),0) AS revenue FROM orders o WHERE ${VALID} AND ${inRange} GROUP BY o.${col} ORDER BY revenue DESC`, from, to);

// 和前一段同樣長度的期間比較
const change = (now, before) => (before ? Math.round(((now - before) / before) * 1000) / 10 : null);

function build(q) {
  const r = range(q);
  const len = daysBetween(r.from, r.to);
  const prev = { from: addDays(r.from, -len), to: addDays(r.from, -1) };
  const t = totals(r.from, r.to);
  const p = totals(prev.from, prev.to);
  return {
    range: r,
    prev,
    days: len,
    t,
    p,
    delta: { revenue: change(t.revenue, p.revenue), orders: change(t.orders, p.orders), aov: change(t.aov, p.aov), items: change(t.items, p.items), newMembers: change(t.newMembers, p.newMembers) },
    series: series(r.from, r.to),
    top: topProducts(r.from, r.to),
    categories: byCategory(r.from, r.to),
    payments: groupBy('payment_method', r.from, r.to),
    shipping: groupBy('shipping_method', r.from, r.to),
  };
}

// CSV：每日明細＋商品排行
function csv(data) {
  const esc = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const lines = [[`銷售報表 ${data.range.from} – ${data.range.to}`], [], [data.series.monthly ? '月份' : '日期', '訂單數', '營業額']];
  data.series.rows.forEach((r) => lines.push([r.k, r.orders, Math.round(r.revenue)]));
  lines.push([], ['商品', '件數', '訂單數', '營業額']);
  topProducts(data.range.from, data.range.to, 1000).forEach((r) => lines.push([r.name, r.qty, r.orders, Math.round(r.revenue)]));
  return '﻿' + lines.map((l) => l.map(esc).join(',')).join('\n');
}

module.exports = { PRESETS, range, build, csv };
