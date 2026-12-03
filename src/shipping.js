// 出貨追蹤：貨運公司、查件連結、顧客確認收貨、出貨後自動完成
const { all, get, run, settings } = require('./db');

// url 有 {no} 的會直接帶入單號；沒有的會開查件頁，並先幫顧客複製單號
const CARRIERS = {
  tcat: { name: '黑貓宅急便', url: 'https://www.t-cat.com.tw/Inquire/TraceDetail.aspx?BillID={no}' },
  hct: { name: '新竹物流', url: 'https://www.hct.com.tw/Search/SearchGoods_n.aspx' },
  post: { name: '中華郵政', url: 'https://postserv.post.gov.tw/pstmail/main_mail.html' },
  kerry: { name: '嘉里大榮', url: 'https://www.kerrytj.com/ZH/search/search_track.aspx' },
  seven: { name: '7-11 交貨便', url: 'https://eservice.7-11.com.tw/e-tracking/search.aspx' },
  family: { name: '全家店到店', url: 'https://fmec.famiport.com.tw/FP_Entrance/QueryBox' },
  hilife: { name: '萊爾富店到店', url: 'https://www.hilife.com.tw/serviceInfo_search.aspx' },
  ok: { name: 'OK超商店到店', url: 'https://ecservice.okmart.com.tw/Tracking/Search' },
  other: { name: '其他', url: '' },
};

function trackInfo(order) {
  if (!order.tracking_number) return null;
  const c = CARRIERS[order.carrier] || null;
  const no = String(order.tracking_number).trim();
  const direct = Boolean(c && c.url.includes('{no}'));
  return {
    no,
    carrier: c ? c.name : '',
    url: c && c.url ? c.url.replace('{no}', encodeURIComponent(no)) : '',
    direct, // true = 連結已帶單號；false = 要在查件頁貼上單號
  };
}

const autoDays = () => Math.max(0, Math.min(60, Number(settings().auto_complete_days ?? 7) || 0));

// 顧客按「我已收到商品」
function markReceived(order) {
  if (order.status !== 'shipped') return false;
  run(
    `UPDATE orders SET status = 'completed', received_at = datetime('now','localtime'),
       payment_status = CASE WHEN payment_method = 'cod' THEN 'paid' ELSE payment_status END,
       paid_at = CASE WHEN payment_method = 'cod' AND paid_at IS NULL THEN datetime('now','localtime') ELSE paid_at END,
       updated_at = datetime('now','localtime') WHERE id = ? AND status = 'shipped'`,
    order.id
  );
  run("INSERT INTO logs (admin_id, admin_name, action, detail) VALUES (NULL, '顧客', '確認收貨', ?)", `${order.name} 顧客確認已收到商品，訂單完成`);
  return true;
}

// 出貨超過 N 天顧客都沒按「已收到」→ 自動完成（N = 0 表示關閉）
function autoComplete() {
  const days = autoDays();
  if (!days) return 0;
  const rows = all(
    "SELECT id, name, payment_method FROM orders WHERE status = 'shipped' AND shipped_at IS NOT NULL AND shipped_at <= datetime('now','localtime', ?)",
    `-${days} days`
  );
  for (const o of rows) {
    run(
      `UPDATE orders SET status = 'completed',
         payment_status = CASE WHEN payment_method = 'cod' THEN 'paid' ELSE payment_status END,
         paid_at = CASE WHEN payment_method = 'cod' AND paid_at IS NULL THEN datetime('now','localtime') ELSE paid_at END,
         updated_at = datetime('now','localtime') WHERE id = ?`,
      o.id
    );
    run("INSERT INTO logs (admin_id, admin_name, action, detail) VALUES (NULL, '系統', '自動完成', ?)", `${o.name} 出貨已滿 ${days} 天，自動標記為已完成`);
  }
  return rows.length;
}

// 出貨後第幾天會自動完成（顯示給顧客／後台）
function autoCompleteAt(order) {
  const days = autoDays();
  if (!days || order.status !== 'shipped' || !order.shipped_at) return null;
  return get("SELECT date(?, ?) AS d", order.shipped_at, `+${days} days`).d;
}

// ---------- 貨運模擬演示 ----------
// 開啟時，出貨後顧客的訂單頁會在約 1 分鐘內跑完整段貨態（還沒串接物流前展示用）
const DEMO_SECONDS = 60;
const demoOn = () => settings().ship_demo !== '0';

function demoEvents(order) {
  const c = CARRIERS[order.carrier]?.name || '物流業者';
  if (order.shipping_method === 'cvs') {
    const store = order.cvs_store || '指定門市';
    return [
      [0, '已出貨', `${settings().store_name || '商店'}已將包裹寄出`],
      [12, '物流中心理貨', `${c}物流中心已收到包裹，理貨中`],
      [26, '配送至門市途中', `包裹正送往 ${store}`],
      [42, '已到店', `包裹已到 ${store}，請於 7 天內攜帶證件取貨${order.payment_method === 'cod' ? '並付款' : ''}`],
      [DEMO_SECONDS, '已取件', '顧客已完成取件'],
    ];
  }
  return [
    [0, '已出貨', `${settings().store_name || '商店'}已將包裹交給${c}`],
    [10, '已收件', `${c}營業所已收件`],
    [24, '轉運中', '包裹已送達轉運中心，分揀中'],
    [38, '配送中', '司機正在配送，請留意來電'],
    [DEMO_SECONDS, '已送達', `包裹已送達${order.city || ''}，完成簽收`],
  ];
}

// 回傳 null 表示不顯示演示；否則 { elapsed, events: [{at, title, text, time}] }
function demo(order) {
  // 綠界物流模擬出貨一定顯示；真的綠界出貨（live／stage）顯示真實貨態，不顯示演示
  const lg = order.logistics_mode;
  if (lg === 'live' || lg === 'stage') return null;
  if ((lg !== 'simulate' && !demoOn()) || !order.shipped_at || !['shipped', 'completed'].includes(order.status)) return null;
  const elapsed = order.received_at
    ? DEMO_SECONDS
    : Math.max(0, get("SELECT CAST((julianday('now','localtime') - julianday(?)) * 86400 AS INTEGER) AS s", order.shipped_at).s || 0);
  const events = demoEvents(order).map(([at, title, text]) => ({
    at,
    title,
    text,
    time: get('SELECT datetime(?, ?) AS t', order.shipped_at, `+${at} seconds`).t,
  }));
  return { elapsed: order.status === 'completed' ? Math.max(elapsed, DEMO_SECONDS) : elapsed, total: DEMO_SECONDS, events };
}

// 後台顯示：目前模擬到哪一步
function demoStatus(order) {
  const d = demo(order);
  if (!d) return null;
  return [...d.events].reverse().find((e) => e.at <= d.elapsed)?.title || null;
}

module.exports = { CARRIERS, trackInfo, markReceived, autoComplete, autoCompleteAt, autoDays, demo, demoStatus, demoOn, DEMO_SECONDS };
