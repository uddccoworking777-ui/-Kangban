// Email 通知：訂單成立、付款、出貨、到店、取消、退款、重設密碼，以及給店家的新訂單／客服訊息提醒
// 模式：simulate（模擬：不真的寄出，只記在「寄信紀錄」可預覽）／live（啟用：用 SMTP 寄出）
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { all, get, run, settings } = require('./db');
const { PAYMENTS, SHIPPING } = require('./constants');

const SECRET = process.env.SESSION_SECRET || 'dev-secret-change-me';

// 每一種信：給誰、名稱、什麼時候寄（後台可個別關閉）
const EVENTS = {
  order_created: { to: 'customer', label: '訂單成立', when: '顧客下單後' },
  atm_account: { to: 'customer', label: 'ATM 轉帳帳號', when: '綠界 ATM 虛擬帳號取號後' },
  order_paid: { to: 'customer', label: '付款成功', when: '綠界付款成功，或後台確認收款' },
  order_shipped: { to: 'customer', label: '已出貨', when: '後台標記出貨或建立託運單' },
  order_at_store: { to: 'customer', label: '包裹已到門市', when: '超商取貨的包裹到店（綠界貨態）' },
  order_cancelled: { to: 'customer', label: '訂單取消', when: '顧客自行取消或後台取消' },
  order_refunded: { to: 'customer', label: '退款完成', when: '後台按「已完成退款」' },
  invoice_issued: { to: 'customer', label: '電子發票開立', when: '電子發票開立後' },
  admin_new_order: { to: 'admin', label: '新訂單', when: '有人下單' },
  admin_cancelled: { to: 'admin', label: '顧客取消訂單', when: '顧客在訂單頁取消' },
  admin_transfer: { to: 'admin', label: '顧客回報匯款', when: '顧客回報匯款後五碼' },
  admin_message: { to: 'admin', label: '新客服訊息', when: '顧客從「聯絡我們」留言' },
};

const mailMode = () => (settings().mail_mode === 'live' ? 'live' : 'simulate');
const isOn = (event, s = settings()) => s['mail_' + event] !== '0';
const validEmail = (e) => /^[^\s@【】]+@[^\s@【】]+\.[^\s@【】]+$/.test(String(e || '').trim());

// 信裡連結要用的網址：後台設定的網站網址；沒填就用最近一次有人連進來的網址
let seenBase = '';
const rememberBase = (url) => {
  if (!seenBase && url && !/localhost|127\.0\.0\.1/.test(url)) seenBase = url;
  if (!seenBase) seenBase = url;
};
const baseUrl = () => (settings().site_url || '').trim().replace(/\/+$/, '') || seenBase || 'http://localhost:3000';

// 主機環境變數 SMTP_USER + SMTP_PASS 有設定時，優先使用（密碼不必存進資料庫或程式碼）
function envSmtp() {
  const user = String(process.env.SMTP_USER || '').trim();
  const pass = String(process.env.SMTP_PASS || '').replace(/\s+/g, '');
  if (!user || !pass) return null;
  return { smtp_host: String(process.env.SMTP_HOST || 'smtp.gmail.com').trim(), smtp_port: String(process.env.SMTP_PORT || '465').trim(), smtp_user: user, smtp_pass: pass };
}
const withEnv = (s) => {
  const e = envSmtp();
  return e ? { ...s, ...e } : s;
};
function smtpConfig(s = settings()) {
  s = withEnv(s);
  const host = (s.smtp_host || '').trim();
  const user = (s.smtp_user || '').trim();
  const pass = (s.smtp_pass || '').trim();
  if (!host || !user || !pass) return null;
  const port = Number(s.smtp_port) || 465;
  return { host, port, secure: port === 465, auth: { user, pass } };
}
let transport = null;
let transportKey = '';
function getTransport(cfg) {
  const key = JSON.stringify(cfg);
  if (!transport || key !== transportKey) {
    transport = nodemailer.createTransport({ ...cfg, connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 20000 });
    transportKey = key;
  }
  return transport;
}
// Brevo 寄信 API（走 HTTPS 443）：主機擋 SMTP 連接埠時用（例如 Render 免費方案）
const brevoKey = () => String(process.env.BREVO_API_KEY || '').trim();
function senderEmail(s = settings()) {
  s = withEnv(s);
  return validEmail(s.mail_from) ? s.mail_from.trim() : (s.smtp_user || '').trim();
}
const senderName = (s = settings()) => (s.mail_from_name || s.store_name || '').replace(/["<>]/g, '');
// 寄信方式：brevo / smtp / null（還沒設定）
function mailVia(s = settings()) {
  if (brevoKey()) return validEmail(senderEmail(s)) ? 'brevo' : null;
  return smtpConfig(s) ? 'smtp' : null;
}
async function sendBrevo({ from, to, subject, html, text, replyTo }) {
  const res = await fetch(process.env.BREVO_API_URL || 'https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': brevoKey(), 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ sender: from, to: [{ email: to }], subject, htmlContent: html, textContent: text, ...(replyTo ? { replyTo: { email: replyTo } } : {}) }),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(`Brevo ${res.status}：${body.message || res.statusText}`);
  }
}
function fromAddress(s = settings()) {
  s = withEnv(s);
  const name = (s.mail_from_name || s.store_name || '').replace(/["<>]/g, '');
  const addr = validEmail(s.mail_from) ? s.mail_from.trim() : (s.smtp_user || '').trim();
  return name ? `"${name}" <${addr}>` : addr;
}

// 寄出（或模擬）一封信，結果記在 mail_log
async function deliver({ to, subject, html, text, kind = 'other', orderId = null, force = false }) {
  if (!validEmail(to)) return { status: 'skipped' };
  const s = settings();
  const id = Number(run('INSERT INTO mail_log (kind, to_addr, subject, html, status, order_id) VALUES (?, ?, ?, ?, ?, ?)', kind, to, subject, html, 'pending', orderId).lastInsertRowid);
  const done = (status, error = '') => {
    run('UPDATE mail_log SET status = ?, error = ? WHERE id = ?', status, error, id);
    return { id, status, error };
  };
  if (mailMode() !== 'live' && !force) return done('simulate');
  const via = mailVia(s);
  if (!via) return done('failed', brevoKey() ? '還沒設定寄件信箱' : '還沒設定寄信帳號（SMTP）');
  const replyTo = validEmail(s.email) ? s.email.trim() : undefined;
  try {
    if (via === 'brevo') {
      await sendBrevo({ from: { name: senderName(s) || undefined, email: senderEmail(s) }, to, subject, html, text, replyTo });
      return done('sent');
    }
    await getTransport(smtpConfig(s)).sendMail({ from: fromAddress(s), to, subject, html, text, replyTo: validEmail(s.email) ? s.email : undefined });
    return done('sent');
  } catch (e) {
    return done('failed', String(e.message || e).slice(0, 300));
  }
}
// 背景寄送：不讓顧客等寄信
const pending = new Set();
function queue(msg) {
  const p = deliver(msg)
    .catch((e) => console.error('寄信失敗', e))
    .finally(() => pending.delete(p));
  pending.add(p);
  return p;
}
const flush = () => Promise.all([...pending]);

// ---------- 版型 ----------
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const money = (n) => 'NT$ ' + Math.round(Number(n) || 0).toLocaleString('en-US');
const BRAND = '#2f6b4f';
const button = (href, label) =>
  `<p style="margin:24px 0"><a href="${esc(href)}" style="display:inline-block;background:${BRAND};color:#fff;text-decoration:none;padding:12px 24px;border-radius:6px;font-weight:600">${esc(label)}</a></p>`;
const p = (html) => `<p style="margin:0 0 12px;line-height:1.7">${html}</p>`;
const box = (html) => `<div style="background:#f4f6f4;border-radius:8px;padding:14px 16px;margin:0 0 16px;line-height:1.8">${html}</div>`;
const kv = (rows) =>
  `<table role="presentation" style="width:100%;border-collapse:collapse;margin:0 0 16px">${rows
    .filter(([, v]) => v !== '' && v != null)
    .map(([k, v]) => `<tr><td style="padding:6px 0;color:#666;width:96px;vertical-align:top">${esc(k)}</td><td style="padding:6px 0">${v}</td></tr>`)
    .join('')}</table>`;

function layout(title, body, s = settings()) {
  const contact = [
    s.phone && !s.phone.includes('【') ? `電話 ${esc(s.phone)}` : '',
    validEmail(s.email) ? `Email ${esc(s.email)}` : '',
    s.line_url ? `<a href="${esc(s.line_url)}" style="color:${BRAND}">LINE 客服</a>` : '',
  ].filter(Boolean).join('　');
  return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>
<body style="margin:0;background:#eef1ee;font-family:-apple-system,'PingFang TC','Microsoft JhengHei','Noto Sans TC',sans-serif;color:#1f2a24">
<div style="max-width:600px;margin:0 auto;padding:24px 12px">
  <div style="background:${BRAND};color:#fff;border-radius:10px 10px 0 0;padding:16px 24px;font-size:20px;font-weight:700">${esc(s.store_name || '')}</div>
  <div style="background:#fff;border-radius:0 0 10px 10px;padding:24px;font-size:15px">
    <h1 style="font-size:20px;margin:0 0 16px">${esc(title)}</h1>
    ${body}
  </div>
  <p style="color:#888;font-size:12px;line-height:1.7;text-align:center;margin:16px 0 0">這封信由系統自動寄出，請勿直接回覆。${contact ? '<br>有任何問題歡迎聯絡我們：' + contact : ''}</p>
</div></body></html>`;
}
const toText = (html) =>
  html
    .replace(/<style[\s\S]*?<\/style>|<title[\s\S]*?<\/title>/g, '')
    .replace(/<a [^>]*href="([^"]+)"[^>]*>([^<]*)<\/a>/g, '$2（$1）')
    .replace(/<br\s*\/?>|<\/(p|div|tr|h1|li)>/g, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

// ---------- 訂單內容 ----------
// 顧客不用登入就能開訂單頁的連結（帶簽章）
const orderToken = (o) => crypto.createHmac('sha256', SECRET).update(`order:${o.id}:${String(o.email || '').toLowerCase()}`).digest('hex').slice(0, 24);
function checkOrderToken(o, t) {
  if (!o || typeof t !== 'string' || !/^[0-9a-f]{24}$/.test(t)) return false;
  return crypto.timingSafeEqual(Buffer.from(orderToken(o)), Buffer.from(t));
}
const orderUrl = (o) => `${baseUrl()}/order-lookup/${o.id}?t=${orderToken(o)}`;

function loadOrder(orderOrId) {
  const id = typeof orderOrId === 'object' ? orderOrId.id : Number(orderOrId);
  const o = get('SELECT * FROM orders WHERE id = ?', id);
  if (o) o.items = all('SELECT * FROM order_items WHERE order_id = ?', id);
  return o;
}
function itemsTable(o) {
  const row = (l, r, style = '') => `<tr><td style="padding:6px 0;${style}">${l}</td><td style="padding:6px 0;text-align:right;white-space:nowrap;${style}">${r}</td></tr>`;
  const rows = o.items.map((i) => row(`${esc(i.name)} × ${i.qty}`, money(i.subtotal)));
  rows.push(row('小計', money(o.subtotal), 'border-top:1px solid #e5e5e5;color:#666'));
  if (o.member_discount) rows.push(row(`會員折扣（${esc(o.member_level)}）`, '−' + money(o.member_discount), 'color:#666'));
  if (o.coupon_code) rows.push(row(`折價券 ${esc(o.coupon_code)}`, o.discount ? '−' + money(o.discount) : '免運', 'color:#666'));
  rows.push(row('運費', o.shipping_fee ? money(o.shipping_fee) : '免運', 'color:#666'));
  rows.push(row('<b>總計</b>', `<b style="color:#b3261e">${money(o.total)}</b>`, 'border-top:1px solid #e5e5e5'));
  return `<table role="presentation" style="width:100%;border-collapse:collapse;margin:0 0 16px">${rows.join('')}</table>`;
}
const shipLine = (o) =>
  o.shipping_method === 'cvs'
    ? `${esc(SHIPPING.cvs)}・${esc(o.cvs_store || '')}${o.cvs_address ? `<br><span style="color:#666">${esc(o.cvs_address)}</span>` : ''}`
    : `${esc(SHIPPING[o.shipping_method] || o.shipping_method)}・${esc(`${o.zip || ''} ${o.city || ''}${o.street || ''}`.trim())}`;
const paymentInfo = (o) => {
  try {
    return JSON.parse(o.payment_info || '{}') || {};
  } catch {
    return {};
  }
};
// 付款方式對應的說明（訂單成立信用）
function payHint(o, s) {
  if (o.payment_status === 'paid') return box('✓ 已付款，我們會盡快為您出貨。');
  if (o.payment_method === 'cod') return box(`取貨時付款：請在取貨時付 <b>${money(o.total)}</b>。`);
  if (o.payment_method === 'atm')
    return box(
      `<b>請在 ${esc(s.payment_deadline_days || 3)} 天內匯款 ${money(o.total)}</b><br>${esc(s.bank_info || '').replace(/\n/g, '<br>')}<br><span style="color:#666">匯款後請到訂單頁回報帳號後五碼，我們確認入帳後就會出貨。</span>`
    );
  const pi = paymentInfo(o);
  if (o.payment_method === 'ecpay_atm' && pi.v_account) return atmBox(o, pi);
  if (o.payment_method === 'ecpay_atm') return box('請到訂單頁按「取得轉帳帳號」，轉帳後系統會自動對帳。');
  return box('如果還沒完成刷卡，可以到訂單頁按「前往刷卡付款」。');
}
const atmBox = (o, pi) =>
  box(`銀行代碼 <b>${esc(pi.bank_code)}</b><br>轉帳帳號 <b style="font-size:18px;letter-spacing:1px">${esc(pi.v_account)}</b><br>金額 <b>${money(o.total)}</b>${pi.expire ? `<br>繳費期限 ${esc(pi.expire)}` : ''}`);

// ---------- 各種信的內容 ----------
const BUILD = {
  order_created(o, s) {
    return {
      subject: `【${s.store_name}】訂單成立通知 ${o.name}`,
      body:
        p(`${esc(o.customer_name)} 您好，感謝您的訂購！我們已收到您的訂單 <b>${esc(o.name)}</b>。`) +
        payHint(o, s) +
        itemsTable(o) +
        kv([['配送', shipLine(o)], ['付款方式', esc(PAYMENTS[o.payment_method] || o.payment_method)], ['訂購時間', esc(String(o.created_at).slice(0, 16))]]) +
        button(orderUrl(o), '查看訂單') +
        p(`<span style="color:#666">付款完成後 ${esc(s.ship_days || '1–3')} 個工作天內出貨，出貨後會再寄信通知您。</span>`),
    };
  },
  atm_account(o, s) {
    const pi = paymentInfo(o);
    if (!pi.v_account) return null;
    return {
      subject: `【${s.store_name}】ATM 轉帳帳號 ${o.name}`,
      body: p(`${esc(o.customer_name)} 您好，這是訂單 <b>${esc(o.name)}</b> 的專屬轉帳帳號，轉帳後系統會自動對帳，不用另外回報。`) + atmBox(o, pi) + button(orderUrl(o), '查看訂單'),
    };
  },
  order_paid(o, s) {
    return {
      subject: `【${s.store_name}】付款成功 ${o.name}`,
      body:
        p(`${esc(o.customer_name)} 您好，我們已收到訂單 <b>${esc(o.name)}</b> 的付款 <b>${money(o.total)}</b>，謝謝！`) +
        p(`我們會在 ${esc(s.ship_days || '1–3')} 個工作天內出貨，出貨後會再寄信通知您物流單號。`) +
        button(orderUrl(o), '查看訂單'),
    };
  },
  order_shipped(o, s) {
    const tk = require('./shipping').trackInfo(o);
    const cvs = o.shipping_method === 'cvs';
    const cod = o.payment_method === 'cod' && o.payment_status !== 'paid';
    return {
      subject: `【${s.store_name}】您的訂單已出貨 ${o.name}`,
      body:
        p(`${esc(o.customer_name)} 您好，訂單 <b>${esc(o.name)}</b> 已經出貨了！`) +
        kv([
          ['貨運', esc(tk?.carrier || '')],
          ['物流單號', tk ? `<b>${esc(tk.no)}</b>${tk.url ? `　<a href="${esc(tk.url)}" style="color:${BRAND}">查詢貨態</a>` : ''}` : ''],
          ['配送', shipLine(o)],
        ]) +
        p(cvs ? `包裹到店後會再寄信通知您，請在 7 天內攜帶證件到門市取貨${cod ? `，取貨時付款 <b>${money(o.total)}</b>` : ''}。` : '宅配人員送達前可能會先來電，請留意電話。') +
        button(orderUrl(o), '查看貨態') +
        p('<span style="color:#666">收到商品後，可以在訂單頁按「我已收到商品」。</span>'),
    };
  },
  order_at_store(o, s) {
    if (o.shipping_method !== 'cvs') return null;
    const cod = o.payment_method === 'cod' && o.payment_status !== 'paid';
    return {
      subject: `【${s.store_name}】包裹已到門市，請取貨 ${o.name}`,
      body:
        p(`${esc(o.customer_name)} 您好，訂單 <b>${esc(o.name)}</b> 的包裹已送達門市：`) +
        box(`<b>${esc(o.cvs_store || '')}</b>${o.cvs_address ? `<br>${esc(o.cvs_address)}` : ''}`) +
        p(`請在 <b>7 天內</b>攜帶身分證件取貨${cod ? `，取貨時付款 <b>${money(o.total)}</b>` : ''}。逾期未取包裹會退回。`) +
        button(orderUrl(o), '查看訂單'),
    };
  },
  order_cancelled(o, s) {
    const paid = o.payment_status === 'paid';
    const by = o.cancelled_by === 'customer' ? '您已取消' : '很抱歉，我們已取消';
    return {
      subject: `【${s.store_name}】訂單已取消 ${o.name}`,
      body:
        p(`${esc(o.customer_name)} 您好，${by}訂單 <b>${esc(o.name)}</b>。`) +
        (o.cancel_reason ? kv([['取消原因', esc(o.cancel_reason)]]) : '') +
        (paid ? box(`您已付款 <b>${money(o.total)}</b>，我們會在 ${esc(s.refund_days || '7')} 個工作天內退款，退款完成後會再寄信通知您。`) : '') +
        button(orderUrl(o), '查看訂單') +
        p('<span style="color:#666">如果不是您本人操作，或有任何問題，請盡快聯絡我們。</span>'),
    };
  },
  order_refunded(o, s) {
    let how = '';
    if (o.payment_method === 'card') how = '信用卡刷退後，依發卡銀行作業時間，約 1–2 期帳單內退回。';
    else {
      try {
        const r = JSON.parse(o.refund_info || 'null');
        if (r && r.account) how = `已退到您提供的帳戶：${esc(r.bank)} ****${esc(String(r.account).slice(-4))}（${esc(r.holder)}）。`;
      } catch {}
    }
    return {
      subject: `【${s.store_name}】退款完成 ${o.name}`,
      body: p(`${esc(o.customer_name)} 您好，訂單 <b>${esc(o.name)}</b> 的退款 <b>${money(o.total)}</b> 已處理完成。`) + (how ? p(how) : '') + button(orderUrl(o), '查看訂單'),
    };
  },
  invoice_issued(o, s) {
    if (!o.invoice_no) return null;
    const carrier = {
      member: s.invoice_provider === 'ecpay' ? '綠界會員載具（中獎時以 Email 通知）' : '會員載具（中獎時以 Email 通知）',
      mobile: `手機條碼 ${esc(o.invoice_detail)}`,
      cert: `自然人憑證 ${esc(o.invoice_detail)}`,
      company: `統一編號 ${esc(o.vat)}${o.company_name ? '（' + esc(o.company_name) + '）' : ''}`,
      donate: `捐贈（捐贈碼 ${esc(o.invoice_detail || s.invoice_love_code)}${!o.invoice_detail && s.invoice_love_name ? ' ' + esc(s.invoice_love_name) : ''}）`,
    }[o.invoice_type] || '';
    return {
      subject: `【${s.store_name}】電子發票開立通知 ${o.name}`,
      body:
        p(`${esc(o.customer_name)} 您好，訂單 <b>${esc(o.name)}</b> 的電子發票已開立：`) +
        (o.invoice_sim ? p('<span style="color:#b42318">※ 這是測試用的模擬發票，不是正式發票。</span>') : '') +
        kv([['發票號碼', `<b>${esc(o.invoice_no)}</b>`], ['開立日期', esc(String(o.invoice_date || '').slice(0, 10))], ['隨機碼', esc(o.invoice_random)], ['金額', money(o.total)], ['發票存放', carrier]]) +
        button(orderUrl(o), '查看訂單'),
    };
  },
  // ---- 給店家 ----
  admin_new_order(o, s) {
    return {
      subject: `【新訂單】${o.name}・${o.customer_name}・${money(o.total)}`,
      body:
        p(`有一筆新訂單 <b>${esc(o.name)}</b>。`) +
        kv([
          ['顧客', `${esc(o.customer_name)}（${esc(o.phone)}）<br>${esc(o.email)}`],
          ['付款', `${esc(PAYMENTS[o.payment_method] || o.payment_method)}・${o.payment_status === 'paid' ? '已付款' : '未付款'}`],
          ['配送', shipLine(o)],
          ['備註', esc(o.note || '')],
        ]) +
        itemsTable(o) +
        button(`${baseUrl()}/admin/orders/${o.id}`, '到後台處理'),
    };
  },
  admin_cancelled(o, s) {
    const paid = o.payment_status === 'paid';
    return {
      subject: `【顧客取消】${o.name}・${o.customer_name}${paid ? '・需要退款' : ''}`,
      body:
        p(`顧客取消了訂單 <b>${esc(o.name)}</b>，庫存已自動加回。`) +
        kv([['原因', esc(o.cancel_reason || '')], ['金額', money(o.total)], ['付款', paid ? '<b style="color:#b3261e">已付款，需要退款</b>' : '未付款']]) +
        button(`${baseUrl()}/admin/orders/${o.id}`, '到後台查看'),
    };
  },
  admin_transfer(o, s, extra = {}) {
    const r = extra.report || {};
    return {
      subject: `【匯款回報】${o.name}・後五碼 ${r.last5 || ''}`,
      body:
        p(`顧客回報了訂單 <b>${esc(o.name)}</b> 的匯款，請到銀行確認入帳後，在後台按「確認已收款」。`) +
        kv([['帳號後五碼', `<b>${esc(r.last5)}</b>`], ['金額', money(r.amount)], ['匯款日期', esc(r.date || '')], ['備註', esc(r.note || '')], ['應付', money(o.total)]]) +
        button(`${baseUrl()}/admin/orders/${o.id}`, '到後台確認'),
    };
  },
};

// 訂單相關的通知（下單、付款、出貨…）
function notify(event, orderOrId, extra = {}) {
  try {
    const ev = EVENTS[event];
    const s = settings();
    if (!ev || !isOn(event, s)) return null;
    const o = loadOrder(orderOrId);
    if (!o || o.imported_at) return null; // 匯入的歷史訂單不寄信
    const to = ev.to === 'admin' ? adminEmail(s) : o.email;
    if (!validEmail(to)) return null;
    const m = BUILD[event](o, s, extra);
    if (!m) return null;
    const html = layout(m.subject.replace(/^【[^】]*】/, ''), m.body, s);
    return queue({ to, subject: m.subject, html, text: toText(html), kind: event, orderId: o.id });
  } catch (e) {
    console.error('產生通知信失敗', event, e);
    return null;
  }
}
const adminEmail = (s = settings()) => (validEmail(s.notify_email) ? s.notify_email.trim() : validEmail(s.email) ? s.email.trim() : '');

// 新客服訊息（不是訂單）
function notifyMessage(msg) {
  const s = settings();
  if (!isOn('admin_message', s) || !validEmail(adminEmail(s))) return null;
  const subject = `【客服訊息】${msg.name}${msg.order_ref ? '・訂單 ' + msg.order_ref : ''}`;
  const html = layout(
    '新客服訊息',
    kv([['姓名', esc(msg.name)], ['Email', esc(msg.email)], ['電話', esc(msg.phone || '')], ['訂單編號', esc(msg.order_ref || '')]]) +
      box(esc(msg.message).replace(/\n/g, '<br>')) +
      button(`${baseUrl()}/admin/messages/${msg.id}`, '到後台回覆'),
    s
  );
  return queue({ to: adminEmail(s), subject, html, text: toText(html), kind: 'admin_message' });
}

// 重設密碼：一定寄（不能關），連結 1 小時內有效
function sendPasswordReset(customer, token) {
  const s = settings();
  const url = `${baseUrl()}/web/reset/${token}`;
  const html = layout(
    '重設密碼',
    p(`${esc(customer.name)} 您好，我們收到重設密碼的申請。請在 <b>1 小時內</b>按下方按鈕設定新密碼：`) +
      button(url, '設定新密碼') +
      p('<span style="color:#666">如果不是您本人申請，請忽略這封信，您的密碼不會改變。</span>'),
    s
  );
  return queue({ to: customer.email, subject: `【${s.store_name}】重設密碼`, html, text: toText(html), kind: 'password_reset' });
}

function sendEmailVerify(customer, token) {
  const s = settings();
  const url = `${baseUrl()}/web/verify/${token}`;
  const html = layout(
    '驗證您的 Email',
    p(`${esc(customer.name)} 您好，感謝註冊${esc(s.store_name)}會員！請在 <b>24 小時內</b>按下方按鈕完成 Email 驗證，驗證後就能登入：`) +
      button(url, '驗證 Email') +
      p('<span style="color:#666">如果不是您本人註冊，請忽略這封信，帳號不會被開通。</span>'),
    s
  );
  return queue({ to: customer.email, subject: `【${s.store_name}】請驗證您的 Email`, html, text: toText(html), kind: 'email_verify' });
}

// 後台「寄測試信」：不管模式都真的用 SMTP 寄
async function sendTest(to) {
  const s = settings();
  const html = layout('測試信', p('這是一封測試信。收到這封信，表示網站的寄信設定正確，顧客會收到訂單通知。') + p(`<span style="color:#666">寄件人：${esc(fromAddress(s))}</span>`), s);
  return deliver({ to, subject: `【${s.store_name}】Email 通知測試`, html, text: toText(html), kind: 'test', force: true });
}

// 示範內容：後台預覽每一種信長什麼樣子
function preview(event) {
  const s = settings();
  if (event === 'email_verify') {
    return layout('驗證您的 Email', p(`王小明 您好，感謝註冊${esc(s.store_name)}會員！請在 <b>24 小時內</b>按下方按鈕完成 Email 驗證，驗證後就能登入：`) + button(`${baseUrl()}/web/verify/範例`, '驗證 Email'), s);
  }
  if (event === 'password_reset') {
    return layout('重設密碼', p('王小明 您好，我們收到重設密碼的申請。請在 <b>1 小時內</b>按下方按鈕設定新密碼：') + button(`${baseUrl()}/web/reset/範例`, '設定新密碼'), s);
  }
  if (event === 'admin_message') {
    return layout('新客服訊息', kv([['姓名', '王小明'], ['Email', 'ming@example.com'], ['訂單編號', 'S00012']]) + box('請問護膝的尺寸要怎麼選？') + button(`${baseUrl()}/admin/messages`, '到後台回覆'), s);
  }
  const o = get('SELECT * FROM orders ORDER BY id DESC LIMIT 1');
  const sample = o
    ? loadOrder(o)
    : { id: 0, name: 'S00012', customer_name: '王小明', email: 'ming@example.com', phone: '0912345678', created_at: '2026-01-01 10:00', subtotal: 1580, shipping_fee: 0, total: 1580, payment_method: 'card', payment_status: 'paid', shipping_method: 'cvs', cvs_store: '7-ELEVEN 建新門市', cvs_address: '台北市中正區重慶南路一段122號', items: [{ name: '範例商品', qty: 1, subtotal: 1580 }] };
  const demo = {
    ...sample,
    tracking_number: sample.tracking_number || 'S12345678',
    carrier: sample.carrier || 'seven',
    cancel_reason: sample.cancel_reason || '不想買了',
    payment_info: event === 'atm_account' ? JSON.stringify({ bank_code: '822', v_account: '9103522175887271', expire: '2026/01/04' }) : sample.payment_info,
    shipping_method: event === 'order_at_store' ? 'cvs' : sample.shipping_method,
    cvs_store: sample.cvs_store || '7-ELEVEN 建新門市',
    invoice_no: sample.invoice_no || 'AB12345678',
    invoice_date: sample.invoice_date || '2026-01-02 10:00:00',
    invoice_random: sample.invoice_random || '1234',
    invoice_type: sample.invoice_type || 'member',
  };
  const m = BUILD[event] && BUILD[event](demo, s, { report: { last5: '54321', amount: demo.total, date: '2026-01-02' } });
  return m ? layout(m.subject.replace(/^【[^】]*】/, ''), m.body, s) : '';
}

// 寄信紀錄只留最近 2000 筆
function prune() {
  run('DELETE FROM mail_log WHERE id <= (SELECT id FROM mail_log ORDER BY id DESC LIMIT 1 OFFSET 2000)');
}

module.exports = {
  EVENTS,
  mailMode,
  smtpConfig,
  mailVia,
  brevoKey,
  envSmtp,
  validEmail,
  adminEmail,
  rememberBase,
  baseUrl,
  notify,
  notifyMessage,
  sendPasswordReset,
  sendEmailVerify,
  sendTest,
  preview,
  prune,
  flush,
  orderToken,
  checkOrderToken,
  orderUrl,
};
