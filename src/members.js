// 會員等級：依「累計消費金額」自動升級（共 4 級，後台可改名稱、門檻、折扣）
const { get, settings } = require('./db');

const DEFAULT_TIERS = [
  { name: '一般會員', min: 0, discount: 0 },
  { name: '銀卡會員', min: 3000, discount: 3 },
  { name: '金卡會員', min: 10000, discount: 5 },
  { name: '白金會員', min: 30000, discount: 8 },
];
const money = (n) => 'NT$' + Math.round(Number(n) || 0).toLocaleString('en-US');

function tiers() {
  try {
    const t = JSON.parse(settings().member_tiers || '');
    if (Array.isArray(t) && t.length === 4) return t.map((x, i) => ({ name: String(x.name || DEFAULT_TIERS[i].name), min: i === 0 ? 0 : Math.max(0, Number(x.min) || 0), discount: Math.max(0, Math.min(50, Number(x.discount) || 0)) }));
  } catch {}
  return DEFAULT_TIERS.map((t) => ({ ...t }));
}
const enabled = () => settings().member_tiers_on !== '0';

// 折扣說明：5 → 95 折、3 → 97 折、10 → 9 折
function discountText(pct) {
  pct = Number(pct) || 0;
  if (!pct) return '';
  const v = Math.round((100 - pct) * 10) / 10; // 95、90、85.5
  return (v % 10 === 0 ? String(v / 10) : String(v).replace('.', '')) + ' 折';
}

// 累計消費：已付款、未取消訂單的「商品實付金額」（不含運費）
function spendOf(customerId) {
  if (!customerId) return 0;
  return get(
    "SELECT COALESCE(SUM(total - shipping_fee), 0) AS v FROM orders WHERE customer_id = ? AND payment_status = 'paid' AND status != 'cancelled'",
    customerId
  ).v;
}

// 目前等級（後台可手動指定「保底等級」，取兩者較高）
function levelOf(customerId) {
  const t = tiers();
  const spend = spendOf(customerId);
  let idx = 0;
  t.forEach((x, i) => spend >= x.min && (idx = i));
  const c = customerId ? get('SELECT level_override FROM customers WHERE id = ?', customerId) : null;
  const override = c && c.level_override != null ? Math.max(0, Math.min(3, c.level_override)) : null;
  if (override != null && override > idx) idx = override;
  const next = t[idx + 1] || null;
  const prevMin = t[idx].min;
  return {
    index: idx,
    level: idx + 1,
    tier: t[idx],
    spend,
    override,
    next,
    toNext: next ? Math.max(0, next.min - spend) : 0,
    progress: next ? Math.min(100, Math.round(((spend - prevMin) / Math.max(1, next.min - prevMin)) * 100)) : 100,
    tiers: t,
  };
}

// 結帳時的會員折扣（只有登入會員才有）
function memberDiscount(customerId, subtotal) {
  if (!customerId || !enabled()) return { discount: 0, level: null };
  const lv = levelOf(customerId);
  const discount = lv.tier.discount ? Math.floor((subtotal * lv.tier.discount) / 100) : 0;
  return { discount, level: lv, label: lv.tier.discount ? `${lv.tier.name} ${discountText(lv.tier.discount)}` : '' };
}

function describeTier(t) {
  return t.discount ? `全館 ${discountText(t.discount)}` : '基本會員權益';
}

module.exports = { DEFAULT_TIERS, tiers, enabled, spendOf, levelOf, memberDiscount, discountText, describeTier, money };
