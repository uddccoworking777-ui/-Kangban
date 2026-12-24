// 綠界物流：超商取貨（7-11、全家、萊爾富、OK）＋黑貓宅配
// 一個開關：simulate（模擬，不會真的建立託運單）／live（啟用，透過綠界建立託運單、接收貨態）
const crypto = require('crypto');
const express = require('express');
const { all, get, run, settings } = require('./db');
const shipping = require('./shipping');

const BRANDS = {
  UNIMART: { name: '7-ELEVEN', carrier: 'seven', print: 'PrintUniMartC2COrderInfo' },
  FAMI: { name: '全家', carrier: 'family', print: 'PrintFAMIC2COrderInfo' },
  HILIFE: { name: '萊爾富', carrier: 'hilife', print: 'PrintHILIFEC2COrderInfo' },
  OKMART: { name: 'OK超商', carrier: 'ok', print: 'PrintOKMARTC2COrderInfo', c2cOnly: true },
};
const BRAND_SETTING = { UNIMART: 'lg_unimart', FAMI: 'lg_fami', HILIFE: 'lg_hilife', OKMART: 'lg_okmart' };
// 綠界公開的測試帳號：填這組會自動改用綠界測試環境（不會真的出貨）
const TEST_ACCOUNTS = {
  C2C: { merchantId: '2000933', hashKey: 'XBERn1YOvpM9nfZc', hashIV: 'h1ONHk4P4yqbl5LK' },
  B2C: { merchantId: '2000132', hashKey: '5294y06JbISpM5x9', hashIV: 'v77hoKGq4kWxNNIS' },
};
const TEST_IDS = new Set(Object.values(TEST_ACCOUNTS).map((a) => a.merchantId));
const TCAT_SPEC = { '0001': '60 公分', '0002': '90 公分', '0003': '120 公分', '0004': '150 公分' };
const TCAT_TEMP = { '0001': '常溫', '0002': '冷藏', '0003': '冷凍' };

const lgMode = () => (settings().lg_mode === 'live' ? 'live' : 'simulate');
const isSimulate = () => lgMode() === 'simulate';
const cvsType = () => (settings().lg_cvs_type === 'B2C' ? 'B2C' : 'C2C');

// 綠界一個商家只有一組特店編號與金鑰，付款和物流共用（後台「付款與物流」最上方的綠界帳號）
function account(s = settings()) {
  return { merchantId: (s.ecpay_merchant_id || '').trim(), hashKey: (s.ecpay_hash_key || '').trim(), hashIV: (s.ecpay_hash_iv || '').trim() };
}
const isTestId = (id) => TEST_IDS.has(String(id || '').trim());
const hasAccount = (s) => { const c = account(s); return Boolean(c.merchantId && c.hashKey && c.hashIV); };
function config() {
  const c = account();
  if (lgMode() !== 'live' || !c.merchantId || !c.hashKey || !c.hashIV) return null;
  const stage = TEST_IDS.has(c.merchantId);
  return { ...c, stage, base: stage ? 'https://logistics-stage.ecpay.com.tw' : 'https://logistics.ecpay.com.tw' };
}
// 建議的黑貓包裹尺寸（一起買的商品合併裝一箱）
// 每種尺寸的箱子大約裝得下多少體積：長寬高合計 S 公分，當成正方體約 (S/3)^3 立方公分
const SPEC_CM = { '0001': 60, '0002': 90, '0003': 120, '0004': 150 };
const SPEC_VOL = Object.fromEntries(Object.entries(SPEC_CM).map(([k, cm]) => [k, (cm / 3) ** 3]));
// 一件商品設定「X 公分」，表示它自己要用 X 公分的箱子；估計商品本身約佔那個箱子的一半（其餘是緩衝材和空隙）
const ITEM_FILL = 0.5;
function suggestSpec(order) {
  const def = TCAT_SPEC[settings().lg_tcat_spec] ? settings().lg_tcat_spec : '0001';
  const items = order.items || all('SELECT * FROM order_items WHERE order_id = ?', order.id);
  let biggest = { spec: '0001', name: '' };
  let vol = 0;
  let count = 0;
  let unset = 0;
  for (const i of items) {
    const p = get('SELECT ship_size FROM products WHERE id = ?', i.product_id);
    const own = TCAT_SPEC[p && p.ship_size] ? p.ship_size : null;
    const spec = own || def;
    if (!own) unset += 1;
    const qty = Math.max(1, Number(i.qty) || 1);
    count += qty;
    vol += SPEC_VOL[spec] * ITEM_FILL * qty;
    if (!biggest.name || spec > biggest.spec) biggest = { spec, name: i.name || '' };
  }
  // 至少要放得下最大的那件，再依合計體積往上加
  let spec = Object.keys(SPEC_VOL).find((k) => k >= biggest.spec && SPEC_VOL[k] >= vol);
  const over = !spec; // 150 公分也裝不下：建議分箱
  if (over) spec = '0004';
  const parts = [];
  if (count <= 1) parts.push(unset ? `商品沒設定尺寸，先用預設 ${TCAT_SPEC[spec]}` : `依商品設定建議 ${TCAT_SPEC[spec]}（${biggest.name}）`);
  else {
    parts.push(`共 ${count} 件一起裝箱，估計要 ${TCAT_SPEC[spec]}`);
    if (spec !== biggest.spec) parts.push(`最大的一件是 ${TCAT_SPEC[biggest.spec]}（${biggest.name}），合併後往上加`);
    if (unset) parts.push(`有 ${unset} 項商品沒設定尺寸，以預設 ${TCAT_SPEC[def]} 估算`);
  }
  if (over) parts.push('估計超過 150 公分，可能要分成兩箱寄（第二箱請改用「其他貨運」自己填單號）');
  // 超商店到店材積上限約長寬高合計 105 公分（最長邊 45 公分）
  const cvsTooBig = spec > '0002';
  return { spec, from: biggest.name, count, over, cvsTooBig, note: parts.join('；') };
}
// 黑貓測試：綠界的 C2C 測試帳號不能建宅配單，改用 B2C 測試帳號
function homeConfig() {
  const c = config();
  if (c && c.stage && c.merchantId === TEST_ACCOUNTS.C2C.merchantId) return { ...c, ...TEST_ACCOUNTS.B2C };
  return c;
}

// 結帳頁可選的超商
function brands() {
  const s = settings();
  return Object.entries(BRANDS)
    .filter(([code, b]) => s[BRAND_SETTING[code]] !== '0' && (!b.c2cOnly || cvsType() === 'C2C'))
    .map(([code, b]) => ({ code, name: b.name }));
}
const tcatOn = () => settings().lg_tcat !== '0';
const subType = (brand) => (cvsType() === 'C2C' ? brand + 'C2C' : brand);
const brandOf = (sub) => String(sub || '').replace(/C2C$/, '');

// ---------- 檢查碼（物流用 MD5） ----------
function dotnetUrlEncode(s) {
  return encodeURIComponent(s).replace(/%20/g, '+').replace(/~/g, '%7e').replace(/'/g, '%27').toLowerCase();
}
function checkMac(params, cfg) {
  const body = Object.keys(params)
    .filter((k) => k !== 'CheckMacValue')
    .sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0))
    .map((k) => `${k}=${params[k]}`)
    .join('&');
  return crypto.createHash('md5').update(dotnetUrlEncode(`HashKey=${cfg.hashKey}&${body}&HashIV=${cfg.hashIV}`)).digest('hex').toUpperCase();
}
function verify(params, cfg) {
  const got = String(params.CheckMacValue || '');
  const want = checkMac(params, cfg);
  return got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

function twTime(d = new Date()) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
      .formatToParts(d)
      .map((x) => [x.type, x.value])
  );
  return `${p.year}/${p.month}/${p.day} ${p.hour === '24' ? '00' : p.hour}:${p.minute}:${p.second}`;
}

// ---------- 選擇門市（電子地圖） ----------
const picks = new Map(); // token → 選好的門市（地圖導回時還拿不到 session）
function savePick(token, pick) {
  const now = Date.now();
  for (const [k, v] of picks) if (now - v.at > 3600e3) picks.delete(k);
  picks.set(token, { ...pick, at: now });
}
function takePick(token) {
  const p = picks.get(token);
  picks.delete(token);
  return p || null;
}
function mapForm({ brand, token, baseUrl, mobile }) {
  const cfg = config();
  if (!cfg) return null;
  return {
    url: cfg.base + '/Express/map',
    fields: {
      MerchantID: cfg.merchantId,
      MerchantTradeNo: ('MAP' + token).slice(0, 20),
      LogisticsType: 'CVS',
      LogisticsSubType: subType(brand),
      IsCollection: settings().pay_cod === '0' ? 'N' : 'Y',
      ServerReplyURL: `${baseUrl}/shop/cvs-map/reply`,
      ExtraData: token,
      Device: mobile ? '1' : '0',
    },
  };
}
// 模擬地圖用的示範門市
const SAMPLE_STORES = {
  UNIMART: [['131386', '建新門市', '台北市中正區重慶南路一段122號'], ['991182', '板橋站前門市', '新北市板橋區縣民大道二段7號'], ['178273', '中友門市', '台中市北區三民路三段161號'], ['130615', '高醫門市', '高雄市三民區自由一路100號']],
  FAMI: [['006598', '全家台北站前店', '台北市中正區館前路8號'], ['013456', '全家板橋府中店', '新北市板橋區府中路15號'], ['018870', '全家台中一中店', '台中市北區一中街88號'], ['002233', '全家高雄中正店', '高雄市苓雅區中正一路120號']],
  HILIFE: [['4126', '萊爾富台北博愛店', '台北市中正區博愛路80號'], ['3398', '萊爾富板橋文化店', '新北市板橋區文化路一段200號'], ['2876', '萊爾富台中精武店', '台中市東區精武路291號']],
  OKMART: [['1128', 'OK超商台北南昌店', '台北市中正區南昌路一段60號'], ['2385', 'OK超商板橋四川店', '新北市板橋區四川路一段30號'], ['3367', 'OK超商台南成大店', '台南市東區大學路18號']],
};

// ---------- 建立託運單 ----------
const cleanGoods = (s) => String(s || '').replace(/[\^'`!@#%&*+\\"<>|_[\]]/g, ' ').replace(/\s+/g, ' ').trim();
function goodsName(order) {
  const first = cleanGoods(order.items?.[0]?.name || settings().store_name || '商品');
  const more = (order.items?.length || 1) > 1 ? ' 等' : '';
  return (first.slice(0, 40) + more).slice(0, 50);
}
const NAME_RULE = /^([一-鿿]{2,5}|[A-Za-z][A-Za-z ]{3,9})$/;
const cell = (p) => String(p || '').replace(/[\s-]/g, '');

function shipmentNeeds(order) {
  if (order.shipping_method === 'cvs') return order.cvs_store_id && BRANDS[order.cvs_brand] ? 'cvs' : null;
  if (order.shipping_method === 'home') return tcatOn() ? 'home' : null;
  return null;
}

function senderInfo() {
  const s = settings();
  return { name: (s.lg_sender_name || '').trim(), cell: cell(s.lg_sender_phone), tel: (s.lg_sender_tel || '').trim(), zip: (s.lg_sender_zip || '').trim(), address: (s.lg_sender_address || '').trim() };
}

// input：後台出貨表單可以修正收件人資料（姓名、手機、郵遞區號、地址）
async function createShipment(order, input, baseUrl) {
  const kind = shipmentNeeds(order);
  if (!kind) return { error: '這筆訂單不能用綠界物流出貨（沒有選綠界門市，或黑貓宅配已關閉），請改用手動輸入單號。' };
  const r = {
    name: String(input.receiver_name || order.customer_name || '').trim(),
    cell: cell(input.receiver_phone || order.phone),
    zip: String(input.receiver_zip ?? order.zip ?? '').trim(),
    address: String(input.receiver_address ?? `${order.city || ''}${order.street || ''}`).trim(),
  };
  const errs = [];
  if (!NAME_RULE.test(r.name)) errs.push('收件人姓名要是 2–5 個中文字或 4–10 個英文字母（取貨時要和證件相符）');
  if (!/^09\d{8}$/.test(r.cell)) errs.push('收件人手機要是 09 開頭的 10 碼（物流會傳簡訊通知）');
  if (kind === 'home') {
    if (!/^\d{3,5}$/.test(r.zip)) errs.push('請填收件人郵遞區號（3 或 5 碼）');
    if (r.address.length < 6) errs.push('請填完整的收件地址');
  }
  const sender = senderInfo();
  const sim = isSimulate();
  if (!sim) {
    if (!NAME_RULE.test(sender.name)) errs.push('寄件人姓名要是 2–5 個中文字或 4–10 個英文字母（到「付款與物流」修改）');
    if (!/^09\d{8}$/.test(sender.cell)) errs.push('寄件人手機要是 09 開頭的 10 碼（到「付款與物流」修改）');
    if (kind === 'home' && (!/^\d{3,5}$/.test(sender.zip) || sender.address.length < 6)) errs.push('黑貓宅配要填寄件人郵遞區號與地址（到「付款與物流」修改）');
  }
  const amount = Math.max(1, Math.round(order.total));
  if (kind === 'cvs' && amount > 20000) errs.push('超商取貨金額上限是 NT$ 20,000');
  if (errs.length) return { error: errs.join('；'), receiver: r };

  const cod = order.payment_method === 'cod' && order.payment_status !== 'paid';
  // 黑貓包裹尺寸：出貨時選的，沒選就用建議值
  // 箱子大小：出貨時選的，沒選就用系統建議（每筆訂單重新估算）
  const spec = TCAT_SPEC[input.tcat_spec] ? input.tcat_spec : suggestSpec(order).spec;
  const tradeNo = (order.name + 'L' + Date.now().toString(36).toUpperCase()).replace(/[^A-Za-z0-9]/g, '').slice(0, 20);
  const sub = kind === 'cvs' ? subType(order.cvs_brand) : 'TCAT';
  let res;
  if (sim) {
    const n = (len) => Array.from(crypto.randomBytes(len), (x) => x % 10).join('');
    res = {
      AllPayLogisticsID: 'SIM' + n(7),
      CVSPaymentNo: kind === 'cvs' ? (order.cvs_brand === 'UNIMART' ? 'S' + n(7) : n(11)) : '',
      CVSValidationNo: kind === 'cvs' && order.cvs_brand === 'UNIMART' ? n(4) : '',
      BookingNote: kind === 'home' ? n(12) : '',
      RtnCode: '300',
      RtnMsg: '訂單處理中',
      UpdateStatusDate: twTime(),
    };
  } else {
    const cfg = kind === 'home' ? homeConfig() : config();
    const p = {
      MerchantID: cfg.merchantId,
      MerchantTradeNo: tradeNo,
      MerchantTradeDate: twTime(),
      LogisticsType: kind === 'cvs' ? 'CVS' : 'HOME',
      LogisticsSubType: sub,
      GoodsAmount: String(amount),
      CollectionAmount: cod ? String(amount) : '0',
      IsCollection: cod ? 'Y' : 'N',
      GoodsName: goodsName(order),
      SenderName: sender.name,
      SenderCellPhone: sender.cell,
      ReceiverName: r.name,
      ReceiverCellPhone: r.cell,
      ReceiverEmail: order.email || '',
      ServerReplyURL: `${baseUrl}/logistics/ecpay/notify`,
      Remark: order.name,
    };
    if (sender.tel) p.SenderPhone = sender.tel;
    if (kind === 'cvs') {
      p.ReceiverStoreID = order.cvs_store_id;
      if (cvsType() === 'C2C') p.LogisticsC2CReplyURL = `${baseUrl}/logistics/ecpay/c2c`;
    } else {
      const s = settings();
      Object.assign(p, {
        SenderZipCode: sender.zip,
        SenderAddress: sender.address,
        ReceiverZipCode: r.zip,
        ReceiverAddress: r.address,
        Temperature: TCAT_TEMP[s.lg_tcat_temp] ? s.lg_tcat_temp : '0001',
        Distance: distance(sender.address, r.address),
        Specification: spec,
        ScheduledPickupTime: '4',
        ScheduledDeliveryTime: '4',
      });
    }
    p.CheckMacValue = checkMac(p, cfg);
    let text;
    try {
      const resp = await fetch(cfg.base + '/Express/Create', { method: 'POST', body: new URLSearchParams(p), signal: AbortSignal.timeout(20000) });
      text = (await resp.text()).trim();
    } catch (e) {
      return { error: '連不上綠界物流，請稍後再試（' + (e.cause?.code || e.message) + '）', receiver: r };
    }
    if (!text.startsWith('1|')) return { error: '綠界回覆：' + (text.split('|').slice(1).join('|') || text).slice(0, 200), receiver: r };
    res = Object.fromEntries(new URLSearchParams(text.slice(2).replace(/\+/g, '%2B')));
    if (!verify(res, cfg)) logLine(order, '建立託運單', '注意：綠界回覆的檢查碼不符');
  }
  const brand = kind === 'cvs' ? BRANDS[order.cvs_brand] : null;
  const tracking =
    kind === 'home' ? res.BookingNote || res.AllPayLogisticsID : `${res.CVSPaymentNo || ''}${order.cvs_brand === 'UNIMART' ? res.CVSValidationNo || '' : ''}` || res.AllPayLogisticsID;
  const lgMode = sim ? 'simulate' : config().stage ? 'stage' : 'live';
  run(
    `UPDATE orders SET logistics_id = ?, logistics_trade_no = ?, logistics_sub = ?, logistics_payno = ?, logistics_valno = ?, logistics_mode = ?, logistics_spec = ?,
       customer_name = ?, phone = ?, zip = CASE WHEN ? = 'home' THEN ? ELSE zip END WHERE id = ?`,
    res.AllPayLogisticsID, tradeNo, sub, res.CVSPaymentNo || res.BookingNote || '', res.CVSValidationNo || '', lgMode, spec, r.name, r.cell, kind, r.zip, order.id
  );
  recordEvent({ ...order, logistics_mode: lgMode }, { code: String(res.RtnCode || '300'), msg: res.RtnMsg || '訂單處理中', at: res.UpdateStatusDate, source: sim ? 'simulate' : 'ecpay' });
  return { tracking, carrier: brand ? brand.carrier : 'tcat', kind, sim, stage: lgMode === 'stage', payNo: res.CVSPaymentNo, valNo: res.CVSValidationNo };
}

// 黑貓距離：00 同縣市、01 外縣市、02 離島
function distance(a, b) {
  const city = (s) => (String(s).match(/^(.{2}[縣市])/) || [])[1]?.replace('臺', '台');
  if (/澎湖|金門|連江|馬祖|綠島|蘭嶼|小琉球/.test(b)) return '02';
  return city(a) && city(a) === city(b) ? '00' : '01';
}

// ---------- 貨態 ----------
function classify(code, msg) {
  const m = String(msg || '');
  if (/退回|退貨|未取|逾期|拒收|遺失|異常|無法配送|取消|破損/.test(m)) return 'problem';
  if (/成功取件|已取貨|已取件|取貨完成|買家已取|配完|順利送達|完成簽收|簽收完成/.test(m) && !/物流中心|轉運/.test(m)) return 'done';
  if (/到店|門市配達|配達.*門市|已至.*門市/.test(m)) return 'store';
  return 'transit';
}
const STATE_LABEL = { transit: '運送中', store: '已到店', done: '已送達', problem: '物流異常' };

function logLine(order, action, detail, who = '系統（綠界物流）') {
  run('INSERT INTO logs (admin_id, admin_name, action, detail) VALUES (NULL, ?, ?, ?)', who, action, `${order.name} ${detail}`.slice(0, 500));
}

// 記錄一筆貨態；送達／取件會自動完成訂單
function recordEvent(order, { code, msg, at, source, state }) {
  const when = String(at || twTime()).replace(/\//g, '-');
  if (get('SELECT id FROM shipment_events WHERE order_id = ? AND code = ? AND msg = ?', order.id, String(code), String(msg))) return false;
  const st = state || classify(code, msg);
  const prevState = get('SELECT logistics_state FROM orders WHERE id = ?', order.id)?.logistics_state;
  run('INSERT INTO shipment_events (order_id, code, msg, state, status_at, source) VALUES (?, ?, ?, ?, ?, ?)', order.id, String(code), String(msg), st, when, source || '');
  run('UPDATE orders SET logistics_status = ?, logistics_state = ? WHERE id = ?', String(msg), st, order.id);
  const fresh = get('SELECT * FROM orders WHERE id = ?', order.id);
  if (source !== 'simulate') logLine(fresh, '貨態更新', `${msg}${code ? `（${code}）` : ''}`);
  if (st === 'done' && fresh.status === 'shipped') {
    run(
      `UPDATE orders SET status = 'completed',
         payment_status = CASE WHEN payment_method = 'cod' THEN 'paid' ELSE payment_status END,
         paid_at = CASE WHEN payment_method = 'cod' AND paid_at IS NULL THEN datetime('now','localtime') ELSE paid_at END,
         updated_at = datetime('now','localtime') WHERE id = ?`,
      order.id
    );
    logLine(fresh, '自動完成', `${fresh.shipping_method === 'cvs' ? '顧客已取件' : '已送達'}，訂單完成${fresh.payment_method === 'cod' ? '（貨到付款已收款）' : ''}`, source === 'simulate' ? '系統（模擬物流）' : '系統（綠界物流）');
  } else if (st === 'problem') {
    logLine(fresh, '物流異常', msg);
  }
  // 超商包裹到店：寄信請顧客取貨（模擬物流在「啟用」寄信時不寄，免得寄出假的到店通知）
  if (st === 'store' && prevState !== 'store' && fresh.shipping_method === 'cvs') {
    const mailer = require('./mailer');
    if (fresh.logistics_mode !== 'simulate' || mailer.mailMode() !== 'live') mailer.notify('order_at_store', fresh.id);
  }
  return true;
}

const events = (orderId) => all('SELECT * FROM shipment_events WHERE order_id = ? ORDER BY id DESC', orderId);

// 模擬物流：依出貨後經過的時間補上貨態，最後一步自動完成訂單
function syncSimulated(order) {
  if (!order || order.logistics_mode !== 'simulate' || order.status !== 'shipped') return order;
  const d = shipping.demo(order);
  if (!d) return order;
  for (const e of d.events) {
    if (e.at > d.elapsed || e.at === 0) continue;
    recordEvent(order, { code: 'SIM' + e.at, msg: `${e.title}：${e.text}`, at: e.time, source: 'simulate', state: e.at >= d.total ? 'done' : /到店/.test(e.title) ? 'store' : 'transit' });
  }
  return get('SELECT * FROM orders WHERE id = ?', order.id);
}
function syncAllSimulated() {
  const rows = all("SELECT * FROM orders WHERE logistics_mode = 'simulate' AND status = 'shipped'");
  rows.forEach(syncSimulated);
  return rows.length;
}

// 綠界貨態通知
function handleNotify(b) {
  const order = get('SELECT * FROM orders WHERE (logistics_id = ? AND logistics_id != \'\') OR logistics_trade_no = ?', String(b.AllPayLogisticsID || ''), String(b.MerchantTradeNo || ''));
  if (!order) return '0|OrderNotFound';
  const cfg = order.logistics_sub === 'TCAT' ? homeConfig() : config();
  if (!cfg || !verify(b, cfg)) return '0|CheckMacValueError';
  recordEvent(order, { code: String(b.RtnCode || ''), msg: String(b.RtnMsg || '貨態更新'), at: b.UpdateStatusDate, source: 'ecpay' });
  return '1|OK';
}

// 列印託運單：回傳要送到綠界的表單（模擬模式回傳 null，用自己的頁面）
function printForm(order) {
  if (!order.logistics_id || order.logistics_mode === 'simulate') return null;
  const home = order.logistics_sub === 'TCAT';
  const cfg = home ? homeConfig() : config();
  if (!cfg) return null;
  const brand = BRANDS[brandOf(order.logistics_sub)];
  const c2c = /C2C$/.test(order.logistics_sub || '');
  const p = { MerchantID: cfg.merchantId, AllPayLogisticsID: order.logistics_id };
  let path = '/helper/printTradeDocument';
  if (c2c && brand) {
    path = '/Express/' + brand.print;
    p.CVSPaymentNo = order.logistics_payno || '';
    if (brand.print === 'PrintUniMartC2COrderInfo') p.CVSValidationNo = order.logistics_valno || '';
  }
  p.CheckMacValue = checkMac(p, cfg);
  return { url: cfg.base + path, fields: p };
}

// 寄件說明（後台）
function dropOffHint(order) {
  if (order.logistics_sub === 'TCAT') return '黑貓會到寄件地址收件；也可以自己拿到黑貓營業所或便利商店寄件。';
  const brand = BRANDS[brandOf(order.logistics_sub)];
  if (!brand) return '';
  if (/C2C$/.test(order.logistics_sub)) return `請在 7 天內把包裹拿到任一間 ${brand.name} 寄件（店到店）。可以先列印託運單貼在包裹上，或到門市機台輸入寄件代碼。`;
  return `大宗寄倉：請依綠界合約把包裹送到 ${brand.name} 物流中心。`;
}

// 其他地方（例如 LINE 聊天室）選門市時，選完導回自己的頁面
const pickRedirects = [];
const onPickRedirect = (fn) => pickRedirects.push(fn);

const router = express.Router();
// 電子地圖選好門市後，綠界會用顧客的瀏覽器 POST 回來（跨站 POST 沒有 session，先暫存再導回結帳頁）
router.post('/shop/cvs-map/reply', (req, res) => {
  const b = req.body || {};
  const token = String(b.ExtraData || b.token || '').replace(/[^a-f0-9]/g, '').slice(0, 20);
  const brand = brandOf(b.LogisticsSubType || b.brand);
  const id = String(b.CVSStoreID || '').trim();
  if (token && BRANDS[brand] && /^[A-Za-z0-9]{1,10}$/.test(id)) {
    savePick(token, { brand, id, name: String(b.CVSStoreName || '').trim().slice(0, 60), address: String(b.CVSAddress || '').trim().slice(0, 120), outside: b.CVSOutSide === '1' });
  }
  res.redirect(303, pickRedirects.map((f) => f(token)).find(Boolean) || '/shop/checkout?cvs=' + token);
});
router.post('/logistics/ecpay/notify', (req, res) => res.type('text/plain').send(handleNotify(req.body || {})));
// 店到店門市關轉等異動通知：記下來給後台看
router.post('/logistics/ecpay/c2c', (req, res) => {
  const b = req.body || {};
  const order = get('SELECT * FROM orders WHERE logistics_id = ? OR logistics_trade_no = ?', String(b.AllPayLogisticsID || ''), String(b.MerchantTradeNo || ''));
  const cfg = config();
  if (order && cfg && verify(b, cfg)) {
    recordEvent(order, { code: String(b.RtnCode || 'C2C'), msg: `門市異動：${b.RtnMsg || ''}${b.CVSStoreName ? `（新門市：${b.CVSStoreName}）` : ''}`, at: b.UpdateStatusDate, source: 'ecpay', state: 'problem' });
  }
  res.type('text/plain').send('1|OK');
});

// 門市名稱前面加超商名稱（名稱本身已經有就不重複）
const storeLabel = (brand, name) => {
  const b = BRANDS[brand]?.name || '';
  const n = String(name || '');
  return n.startsWith(b) || (brand === 'OKMART' && n.startsWith('OK')) ? n : `${b} ${n}`.trim();
};

module.exports = {
  onPickRedirect,
  storeLabel,
  BRANDS,
  TEST_ACCOUNTS,
  suggestSpec,
  account,
  hasAccount,
  isTestId,
  TCAT_SPEC,
  TCAT_TEMP,
  STATE_LABEL,
  lgMode,
  isSimulate,
  cvsType,
  config,
  brands,
  tcatOn,
  shipmentNeeds,
  senderInfo,
  mapForm,
  SAMPLE_STORES,
  savePick,
  takePick,
  createShipment,
  recordEvent,
  events,
  syncSimulated,
  syncAllSimulated,
  handleNotify,
  printForm,
  dropOffHint,
  classify,
  checkMac,
  verify,
  router,
};
