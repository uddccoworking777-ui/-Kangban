// 付款：綠界 ECPay（信用卡、ATM 虛擬帳號、超商代碼）＋ 銀行匯款回報
const crypto = require('crypto');
const express = require('express');
const { get, run, settings } = require('./db');
const { PAYMENTS } = require('./constants');

const ENDPOINT = 'https://payment.ecpay.com.tw/Cashier/AioCheckOut/V5';
// 我們的付款代碼 → 綠界 ChoosePayment
const ECPAY_METHOD = { card: 'Credit', ecpay_atm: 'ATM', ecpay_cvs: 'CVS' };
const isEcpay = (code) => Boolean(ECPAY_METHOD[code]);

// 付款模式只有一個開關：simulate（模擬，不會真的扣款）／live（啟用，真的透過綠界收款）
const payMode = () => (settings().pay_mode === 'live' ? 'live' : 'simulate');
const isSimulate = () => payMode() === 'simulate';

function ecpayConfig() {
  const s = settings();
  const c = { merchantId: (s.ecpay_merchant_id || '').trim(), hashKey: (s.ecpay_hash_key || '').trim(), hashIV: (s.ecpay_hash_iv || '').trim() };
  if (payMode() !== 'live' || !c.merchantId || !c.hashKey || !c.hashIV) return null;
  return { mode: 'live', url: ENDPOINT, ...c };
}
// 線上付款（信用卡／ATM／超商代碼）目前能不能用
const onlineReady = () => isSimulate() || Boolean(ecpayConfig());

// 結帳頁可選的付款方式（後台可個別開關）
function paymentOptions() {
  const s = settings();
  const ready = onlineReady();
  const out = {};
  for (const [code, label] of Object.entries(PAYMENTS)) {
    if (s['pay_' + code] === '0') continue;
    if (isEcpay(code) && !ready) continue;
    out[code] = label;
  }
  return out;
}

// 綠界檢查碼：參數依名稱排序 → 前後加 HashKey/HashIV → .NET 風格網址編碼 → 轉小寫 → SHA256 → 大寫
function dotnetUrlEncode(s) {
  return encodeURIComponent(s)
    .replace(/%20/g, '+')
    .replace(/~/g, '%7e')
    .replace(/'/g, '%27')
    .toLowerCase();
}
function checkMac(params, cfg) {
  const body = Object.keys(params)
    .filter((k) => k !== 'CheckMacValue')
    .sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0))
    .map((k) => `${k}=${params[k]}`)
    .join('&');
  return crypto.createHash('sha256').update(dotnetUrlEncode(`HashKey=${cfg.hashKey}&${body}&HashIV=${cfg.hashIV}`)).digest('hex').toUpperCase();
}
function verify(params, cfg) {
  const got = String(params.CheckMacValue || '');
  const want = checkMac(params, cfg);
  return got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

// 台灣時間 yyyy/MM/dd HH:mm:ss
function twTime(d = new Date()) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
      .formatToParts(d)
      .map((x) => [x.type, x.value])
  );
  return `${p.year}/${p.month}/${p.day} ${p.hour === '24' ? '00' : p.hour}:${p.minute}:${p.second}`;
}

// 產生送到綠界的表單欄位（每次付款都換一個新的交易編號，綠界不允許重複）
function ecpayForm(order, baseUrl) {
  const cfg = ecpayConfig();
  if (!cfg || !isEcpay(order.payment_method)) return null;
  const s = settings();
  const tradeNo = (order.name + 'T' + Date.now().toString(36).toUpperCase()).replace(/[^A-Za-z0-9]/g, '').slice(0, 20);
  run('UPDATE orders SET payment_ref = ? WHERE id = ?', tradeNo, order.id);
  const items = order.items.map((i) => `${i.name.replace(/[#&=]/g, ' ')} x${i.qty}`);
  const p = {
    MerchantID: cfg.merchantId,
    MerchantTradeNo: tradeNo,
    MerchantTradeDate: twTime(),
    PaymentType: 'aio',
    TotalAmount: String(Math.round(order.total)),
    TradeDesc: (s.store_name || '網路商店').slice(0, 100),
    ItemName: items.join('#').slice(0, 380) || '商品',
    ReturnURL: `${baseUrl}/pay/ecpay/notify`,
    ChoosePayment: ECPAY_METHOD[order.payment_method],
    EncryptType: '1',
    CustomField1: String(order.id),
    ClientBackURL: `${baseUrl}/pay/back/${order.id}`,
  };
  if (p.ChoosePayment === 'Credit') p.OrderResultURL = `${baseUrl}/pay/ecpay/result`;
  else {
    // ATM／超商代碼：取號後綠界通知我們繳費資訊，並把顧客導回網站
    p.PaymentInfoURL = `${baseUrl}/pay/ecpay/info`;
    p.ClientRedirectURL = `${baseUrl}/pay/ecpay/result`;
    const days = Math.max(1, Math.min(60, Number(s.payment_deadline_days) || 3));
    if (p.ChoosePayment === 'ATM') p.ExpireDate = String(days);
    else p.StoreExpireDate = String(days * 1440); // 分鐘
  }
  p.CheckMacValue = checkMac(p, cfg);
  return { url: cfg.url, fields: p };
}

function sysLog(order, detail) {
  run("INSERT INTO logs (admin_id, admin_name, action, detail) VALUES (NULL, '系統（綠界）', '金流通知', ?)", `${order.name} ${detail}`.slice(0, 500));
}

function paymentInfo(order) {
  try {
    return JSON.parse(order.payment_info || '{}');
  } catch {
    return {};
  }
}

// 處理綠界傳回來的資料（伺服器通知、顧客瀏覽器導回 都走這裡）；回傳訂單
function handleEcpay(b) {
  const cfg = ecpayConfig();
  if (!cfg || !verify(b, cfg)) return { error: 'CheckMacValue 驗證失敗' };
  const order = get('SELECT * FROM orders WHERE id = ?', Number(b.CustomField1));
  if (!order || !String(b.MerchantTradeNo || '').startsWith(order.name)) return { error: '找不到訂單' };
  const info = paymentInfo(order);
  const code = String(b.RtnCode);
  if (code === '1') {
    // 付款成功
    if (Number(b.TradeAmt) !== Math.round(order.total)) {
      sysLog(order, `付款金額不符（綠界 ${b.TradeAmt}／訂單 ${Math.round(order.total)}），未自動入帳，請人工確認`);
      return { order };
    }
    if (b.SimulatePaid === '1') {
      sysLog(order, '收到綠界「模擬付款」通知，非真實付款，未入帳');
      return { order };
    }
    Object.assign(info, { trade_no: b.TradeNo, type: b.PaymentType, paid_date: b.PaymentDate, simulate: b.SimulatePaid === '1' || undefined });
    if (order.payment_status !== 'paid') {
      run(
        `UPDATE orders SET payment_status = 'paid', status = CASE WHEN status = 'pending' THEN 'paid' ELSE status END,
          paid_at = COALESCE(paid_at, datetime('now','localtime')), payment_info = ?, updated_at = datetime('now','localtime') WHERE id = ?`,
        JSON.stringify(info), order.id
      );
      sysLog(order, `付款成功（${b.PaymentType || ''}，綠界交易 ${b.TradeNo || ''}）${b.SimulatePaid === '1' ? '［測試模擬］' : ''}`);
    }
  } else if ((code === '2' && b.vAccount) || (code === '10100073' && b.PaymentNo)) {
    // ATM 取號成功／超商代碼取號成功：記下繳費資訊給顧客看
    const fresh = code === '2' ? info.v_account !== b.vAccount : info.payment_no !== b.PaymentNo;
    Object.assign(info, code === '2' ? { bank_code: b.BankCode, v_account: b.vAccount } : { payment_no: b.PaymentNo }, { expire: b.ExpireDate, type: b.PaymentType });
    run('UPDATE orders SET payment_info = ? WHERE id = ?', JSON.stringify(info), order.id);
    if (fresh) sysLog(order, code === '2' ? `ATM 虛擬帳號取號：(${b.BankCode}) ${b.vAccount}，期限 ${b.ExpireDate}` : `超商繳費代碼：${b.PaymentNo}，期限 ${b.ExpireDate}`);
  } else if (code !== '1') {
    sysLog(order, `付款未完成（${code} ${b.RtnMsg || ''}）`);
  }
  return { order: get('SELECT * FROM orders WHERE id = ?', order.id) };
}

// 模擬付款：不經過綠界，直接把訂單記為已付款（只在「模擬」模式可用）
function simulatePaid(order) {
  if (!isSimulate() || order.payment_status === 'paid' || order.status === 'cancelled') return false;
  const info = { ...paymentInfo(order), type: '模擬付款', simulate: true, paid_date: new Date().toISOString() };
  run(
    `UPDATE orders SET payment_status = 'paid', status = CASE WHEN status = 'pending' THEN 'paid' ELSE status END,
      paid_at = COALESCE(paid_at, datetime('now','localtime')), payment_info = ?, updated_at = datetime('now','localtime') WHERE id = ?`,
    JSON.stringify(info), order.id
  );
  run("INSERT INTO logs (admin_id, admin_name, action, detail) VALUES (NULL, '系統（模擬付款）', '金流通知', ?)", `${order.name} 模擬付款成功（${PAYMENTS[order.payment_method] || ''}，未真的扣款）`);
  return true;
}

// 綠界的回呼不帶我們的 CSRF token、也不一定帶 cookie，所以掛在 CSRF 檢查之前
const router = express.Router();
router.post('/pay/ecpay/notify', (req, res) => {
  const r = handleEcpay(req.body || {});
  res.type('text/plain').send(r.error ? '0|' + r.error : '1|OK');
});
router.post('/pay/ecpay/info', (req, res) => {
  const r = handleEcpay(req.body || {});
  res.type('text/plain').send(r.error ? '0|' + r.error : '1|OK');
});
// 顧客付款後由綠界頁面導回（跨站 POST，cookie 不一定會帶），先處理再轉到一般網址
router.post('/pay/ecpay/result', (req, res) => {
  const r = handleEcpay(req.body || {});
  if (!r.order) return res.redirect(303, '/order-lookup');
  res.redirect(303, `/pay/back/${r.order.id}`);
});

module.exports = { router, payMode, isSimulate, onlineReady, ecpayConfig, ecpayForm, paymentOptions, isEcpay, paymentInfo, checkMac, verify, handleEcpay, simulatePaid };
