// 電子發票：預設由網站自行開立（向財政部領字軌、自己配號、列印證明聯，再交給 Turnkey 上傳）；
// 另保留綠界 B2C 電子發票 API v3（invoice_provider = ecpay）
const crypto = require('crypto');
const { get, all, run, tx, settings } = require('./db');

// 綠界電子發票測試帳號（官方文件公開的測試資料）
const TEST = { merchantId: '2000132', hashKey: 'ejCk326UnaZWKisg', hashIV: 'q9jcZX8Ib9LM8wYk' };
// 綠界測試帳號（2000132、2000933）一律改用電子發票測試帳號，走綠界測試環境
const TEST_IDS = new Set(['2000132', '2000933']);
const isTestId = (id) => TEST_IDS.has(String(id || '').trim());

const STATUS = { issued: '已開立', void: '已作廢', failed: '開立失敗' };
const ISSUE_ON = { paid: '付款完成後自動開立', shipped: '出貨時自動開立', manual: '不自動開立（在訂單頁手動開立）' };

// 開立方式：self 網站自行開立（預設）；ecpay 透過綠界 API
const provider = () => (settings().invoice_provider === 'ecpay' ? 'ecpay' : 'self');
const isSelf = () => provider() === 'self';
const mode = () => (settings().invoice_mode === 'live' ? 'live' : 'simulate');
const isSimulate = () => mode() === 'simulate';

// ---------- 字軌（財政部配給的發票號碼） ----------
// 期別用該期第一個月表示：202611 = 民國 115 年 11–12 月
const periodOf = (date) => {
  const [y, m] = String(date).slice(0, 7).split('-').map(Number);
  return `${y}${String(m % 2 ? m : m - 1).padStart(2, '0')}`;
};
const periodLabel = (p) => {
  const y = Number(String(p).slice(0, 4)) - 1911;
  const m = Number(String(p).slice(4, 6));
  return `${y} 年 ${m}–${m + 1} 月`;
};
const pad8 = (n) => String(n).padStart(8, '0');
function listTracks() {
  return all('SELECT * FROM invoice_tracks ORDER BY period DESC, track, start_no').map((r) => ({
    ...r,
    label: periodLabel(r.period),
    used: r.next_no - r.start_no,
    total: r.end_no - r.start_no + 1,
    left: Math.max(0, r.end_no - r.next_no + 1),
    range: `${r.track}${pad8(r.start_no)} – ${r.track}${pad8(r.end_no)}`,
  }));
}
function addTrack(b) {
  const period = String(b.period || '').trim();
  const track = String(b.track || '').toUpperCase().trim();
  const start = Number(String(b.start_no || '').trim());
  const end = Number(String(b.end_no || '').trim());
  if (!/^\d{6}$/.test(period) || Number(period.slice(4)) % 2 !== 1 || Number(period.slice(4)) > 11) return { error: '請選擇期別' };
  if (!/^[A-Z]{2}$/.test(track)) return { error: '字軌是 2 個英文字母，例如 AB' };
  if (!/^\d{8}$/.test(String(b.start_no || '').trim()) || !/^\d{8}$/.test(String(b.end_no || '').trim())) return { error: '起訖號碼是 8 位數字，例如 00000000、00000999' };
  if (end < start) return { error: '迄號要大於或等於起號' };
  const overlap = get('SELECT id FROM invoice_tracks WHERE period = ? AND track = ? AND NOT (end_no < ? OR start_no > ?)', period, track, start, end);
  if (overlap) return { error: '這段號碼和已登記的字軌重疊' };
  run('INSERT INTO invoice_tracks (period, track, start_no, end_no, next_no) VALUES (?, ?, ?, ?, ?)', period, track, start, end, start);
  return { ok: `已新增 ${periodLabel(period)} 字軌 ${track}${pad8(start)}–${track}${pad8(end)}（${end - start + 1} 個號碼）` };
}
function deleteTrack(id) {
  const r = get('SELECT * FROM invoice_tracks WHERE id = ?', Number(id));
  if (!r) return { error: '找不到字軌' };
  if (r.next_no !== r.start_no) return { error: '這段字軌已經用過，不能刪除' };
  run('DELETE FROM invoice_tracks WHERE id = ?', r.id);
  return { ok: '已刪除字軌' };
}
// 取下一個號碼（同一期內依登記順序用完一段再用下一段）
function takeNumber(date) {
  const period = periodOf(date);
  return tx(() => {
    const r = get('SELECT * FROM invoice_tracks WHERE period = ? AND next_no <= end_no ORDER BY id LIMIT 1', period);
    if (!r) return null;
    run('UPDATE invoice_tracks SET next_no = next_no + 1 WHERE id = ?', r.id);
    return r.track + pad8(r.next_no);
  });
}
const numbersLeft = (date) => get('SELECT COALESCE(SUM(end_no - next_no + 1), 0) AS n FROM invoice_tracks WHERE period = ? AND next_no <= end_no', periodOf(date)).n;
const issueOn = () => (ISSUE_ON[settings().invoice_issue_on] ? settings().invoice_issue_on : 'paid');

// 特店編號和付款、物流共用（後台「付款與物流」最上方的綠界帳號）；電子發票的 HashKey、HashIV 是另外一組
function account(s = settings()) {
  const merchantId = (s.ecpay_merchant_id || '').trim();
  if (isTestId(merchantId)) return { ...TEST, test: true };
  return { merchantId, hashKey: (s.invoice_hash_key || '').trim(), hashIV: (s.invoice_hash_iv || '').trim() };
}
const hasAccount = (s = settings()) => {
  const a = account(s);
  return Boolean(a.merchantId && a.hashKey.length === 16 && a.hashIV.length === 16);
};
function config() {
  const a = account();
  if (!hasAccount()) return null;
  return { ...a, stage: Boolean(a.test), base: a.test ? 'https://einvoice-stage.ecpay.com.tw/B2CInvoice/' : 'https://einvoice.ecpay.com.tw/B2CInvoice/' };
}

// 加密：JSON → 網址編碼 → AES-128-CBC → Base64
const phpUrlEncode = (s) => encodeURIComponent(s).replace(/%20/g, '+').replace(/[!'()*~]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
function encrypt(obj, cfg) {
  const c = crypto.createCipheriv('aes-128-cbc', Buffer.from(cfg.hashKey), Buffer.from(cfg.hashIV));
  return Buffer.concat([c.update(phpUrlEncode(JSON.stringify(obj)), 'utf8'), c.final()]).toString('base64');
}
function decrypt(b64, cfg) {
  const d = crypto.createDecipheriv('aes-128-cbc', Buffer.from(cfg.hashKey), Buffer.from(cfg.hashIV));
  const txt = Buffer.concat([d.update(String(b64), 'base64'), d.final()]).toString('utf8');
  return JSON.parse(decodeURIComponent(txt.replace(/\+/g, ' ')));
}
async function call(endpoint, data, cfg = config()) {
  if (!cfg) throw new Error('還沒設定電子發票帳號');
  const res = await fetch(cfg.base + endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ MerchantID: cfg.merchantId, RqHeader: { Timestamp: Math.floor(Date.now() / 1000) }, Data: encrypt({ MerchantID: cfg.merchantId, ...data }, cfg) }),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`綠界回應 HTTP ${res.status}`);
  const j = await res.json();
  if (Number(j.TransCode) !== 1) throw new Error(`綠界：${j.TransMsg || '傳輸失敗'}（${j.TransCode}）`);
  return decrypt(j.Data, cfg);
}

// 自訂編號：訂單編號＋下單時間＋第幾次開立（作廢後重開要換新的）。
// 加下單時間是因為資料庫重建後訂單編號會從頭開始，綠界不允許自訂編號重複
const relateNumber = (o) => (String(o.name).replace(/[^A-Za-z0-9]/g, '') + 'D' + String(o.created_at || '').replace(/\D/g, '').slice(2, 14) + (o.invoice_seq ? 'R' + o.invoice_seq : '')).slice(0, 30);
const clip = (s, n) => String(s || '').replace(/[\r\n|]/g, ' ').trim().slice(0, n);

// 依顧客選的發票類型，組出要送給綠界的資料
function issueData(o) {
  const s = settings();
  const items = all('SELECT name, price, qty, subtotal FROM order_items WHERE order_id = ?', o.id);
  const total = Math.round(o.total);
  const lines = items.map((i) => ({ name: i.name, count: i.qty, word: '件', price: Math.round(i.price), amount: Math.round(i.subtotal) }));
  if (Math.round(o.shipping_fee) > 0) lines.push({ name: '運費', count: 1, word: '式', price: Math.round(o.shipping_fee), amount: Math.round(o.shipping_fee) });
  if (Math.round(o.discount || 0) > 0) lines.push({ name: `折扣${o.coupon_code ? '（' + o.coupon_code + '）' : ''}`, count: 1, word: '式', price: -Math.round(o.discount), amount: -Math.round(o.discount) });
  if (Math.round(o.member_discount || 0) > 0) lines.push({ name: `${o.member_level || '會員'}折扣`, count: 1, word: '式', price: -Math.round(o.member_discount), amount: -Math.round(o.member_discount) });
  const diff = total - lines.reduce((n, l) => n + l.amount, 0);
  if (diff) lines.push({ name: '金額調整', count: 1, word: '式', price: diff, amount: diff });

  const d = {
    RelateNumber: relateNumber(o),
    CustomerID: '',
    CustomerIdentifier: '',
    CustomerName: clip(o.customer_name, 60),
    CustomerAddr: '',
    CustomerPhone: '',
    CustomerEmail: clip(o.email, 80),
    ClearanceMark: '',
    Print: '0',
    Donation: '0',
    LoveCode: '',
    CarrierType: '1', // 綠界會員載具：發票寄到顧客 Email
    CarrierNum: '',
    TaxType: '1',
    SalesAmount: total,
    InvoiceRemark: clip(`訂單 ${o.name}`, 200),
    InvType: '07',
    vat: '1',
    Items: lines.map((l, i) => ({ ItemSeq: i + 1, ItemName: clip(l.name, 100) || '商品', ItemCount: l.count, ItemWord: l.word, ItemPrice: l.price, ItemTaxType: '1', ItemAmount: l.amount, ItemRemark: '' })),
  };
  const type = o.invoice_type;
  if (type === 'mobile') Object.assign(d, { CarrierType: '3', CarrierNum: String(o.invoice_detail || '').trim().toUpperCase() });
  else if (type === 'cert') Object.assign(d, { CarrierType: '2', CarrierNum: String(o.invoice_detail || '').trim().toUpperCase() });
  else if (type === 'company') Object.assign(d, { CustomerIdentifier: String(o.vat || '').trim(), CustomerName: clip(o.company_name || o.customer_name, 60) });
  else if (type === 'donate') Object.assign(d, { Donation: '1', CarrierType: '', LoveCode: String(o.invoice_detail || s.invoice_love_code || '').trim() });
  return d;
}

// 金額轉中文大寫（證明聯「總計新臺幣」用）：6888 → 陸仟捌佰捌拾捌元整
function chineseAmount(n) {
  n = Math.round(Math.abs(Number(n) || 0));
  if (!n) return '零元整';
  const D = '零壹貳參肆伍陸柒捌玖', U = ['', '拾', '佰', '仟'], B = ['', '萬', '億'];
  let out = '', zero = false;
  const groups = [];
  while (n > 0) { groups.push(n % 10000); n = Math.floor(n / 10000); }
  for (let g = groups.length - 1; g >= 0; g--) {
    const v = groups[g];
    if (!v) { zero = out !== ''; continue; }
    if (out && (zero || v < 1000)) out += '零';
    zero = false;
    let part = '', z = false;
    for (let i = 3; i >= 0; i--) {
      const d = Math.floor(v / 10 ** i) % 10;
      if (!d) { z = part !== ''; continue; }
      if (z) part += '零';
      z = false;
      part += D[d] + U[i];
    }
    out += part + B[g];
  }
  return out + '元整';
}
// 電子發票證明聯（A4，格式 25）要顯示的資料
function printData(o) {
  const s = settings();
  const d = issueData(o);
  const total = Math.round(o.total);
  const b2b = o.invoice_type === 'company';
  // 有統編：未稅銷售額＋5% 營業稅；沒統編：含稅總額
  const sales = b2b ? Math.round(total / 1.05) : total;
  const tax = b2b ? total - sales : 0;
  let items = d.Items.map((i) => ({ name: i.ItemName, qty: i.ItemCount, price: i.ItemPrice, amount: i.ItemAmount }));
  if (b2b) {
    items = items.map((i) => ({ ...i, price: Math.round(i.price / 1.05), amount: Math.round(i.amount / 1.05) }));
    const diff = sales - items.reduce((n, i) => n + i.amount, 0);
    if (diff && items.length) { const last = items[items.length - 1]; last.amount += diff; if (last.qty === 1) last.price = last.amount; }
  }
  const pend = (v) => (v && !String(v).startsWith('【') ? v : '');
  return {
    o, items, sales, tax, total, b2b,
    words: chineseAmount(total),
    period: periodLabel(periodOf(String(o.invoice_date || '').slice(0, 10))),
    buyer: b2b ? (o.company_name || o.customer_name) : o.customer_name,
    buyerVat: b2b ? o.vat : '',
    buyerAddr: b2b ? `${o.zip || ''} ${o.city || ''}${o.street || ''}`.trim() : '',
    seller: { name: pend(s.company_name) || s.store_name, vat: pend(s.tax_id), addr: pend(s.address) },
    sim: Boolean(o.invoice_sim),
    voided: o.invoice_status === 'void',
    remark: `訂單 ${o.name}`,
    carrier: (() => {
      const det = String(o.invoice_detail || '').trim();
      if (o.invoice_type === 'mobile') return `手機條碼載具 ${det}`;
      if (o.invoice_type === 'cert') return `自然人憑證載具 ${det}`;
      if (o.invoice_type === 'donate') { const code = det || s.invoice_love_code || ''; return `捐贈 ${code}${!det && s.invoice_love_name ? '（' + s.invoice_love_name + '）' : ''}`; }
      return `${s.store_name || ''}會員載具（${o.email}）`;
    })(),
    donated: o.invoice_type === 'donate',
  };
}

function sysLog(o, detail) {
  run("INSERT INTO logs (admin_id, admin_name, action, detail) VALUES (NULL, ?, '電子發票', ?)", isSimulate() ? '系統（模擬發票）' : isSelf() ? '系統（電子發票）' : '系統（綠界發票）', `${o.name} ${detail}`.slice(0, 500));
}
const loadOrder = (id) => get('SELECT * FROM orders WHERE id = ?', Number(id));
const twNow = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 19).replace('T', ' ');

function saveIssued(o, r, sim) {
  run(
    "UPDATE orders SET invoice_status = 'issued', invoice_no = ?, invoice_date = ?, invoice_random = ?, invoice_sim = ?, invoice_error = NULL, invoice_void_reason = NULL, invoice_upload = ? WHERE id = ?",
    r.InvoiceNo, r.InvoiceDate, r.RandomNumber || '', sim ? 1 : 0, !sim && isSelf() ? 'issue' : null, o.id
  );
  sysLog(o, `開立發票 ${r.InvoiceNo}${sim ? '（模擬，不是真的發票）' : ''}`);
  if (!sim && isSelf()) require('./turnkey').enqueue(o.id, 'F0401');
  require('./mailer').notify('invoice_issued', o.id);
}

// 開立發票；回傳 { ok, error, order }
async function issue(orderId) {
  const o = loadOrder(orderId);
  if (!o) return { ok: false, error: '找不到訂單' };
  if (o.imported_at) return { ok: false, error: '匯入的歷史訂單不在這裡開發票' };
  if (o.invoice_status === 'issued') return { ok: true, order: o };
  if (o.status === 'cancelled') return { ok: false, error: '訂單已取消，不開立發票' };
  if (!(o.total > 0)) return { ok: false, error: '訂單金額為 0，不需開立發票' };
  const data = issueData(o);
  if (data.Donation === '1' && !/^\d{3,7}$/.test(data.LoveCode)) return fail(o, '捐贈發票沒有捐贈碼，請到「電子發票」設定預設捐贈碼');
  if (isSimulate()) {
    const no = 'ZZ' + String(o.id * 7919 + (o.invoice_seq || 0)).padStart(8, '0').slice(-8);
    saveIssued(o, { InvoiceNo: no, InvoiceDate: twNow(), RandomNumber: String(1000 + ((o.id * 37) % 9000)) }, true);
    return { ok: true, order: loadOrder(o.id) };
  }
  if (isSelf()) {
    // 網站自行開立：從字軌取號、產生 4 位隨機碼
    const date = twNow();
    const no = takeNumber(date);
    if (!no) return fail(o, `${periodLabel(periodOf(date))}沒有可用的發票號碼，請到「付款與物流 → 電子發票」新增字軌`);
    saveIssued(o, { InvoiceNo: no, InvoiceDate: date, RandomNumber: String(crypto.randomInt(0, 10000)).padStart(4, '0') }, false);
    return { ok: true, order: loadOrder(o.id) };
  }
  try {
    let r = await call('Issue', data);
    if (r.RtnCode === 5070357) {
      // 自訂編號重複：上次其實開成功了（例如連線逾時），查回來就好
      const q = await call('GetIssue', { RelateNumber: data.RelateNumber });
      if (q.RtnCode === 1 && q.IIS_Number && q.IIS_Invalid_Status !== '1') r = { RtnCode: 1, InvoiceNo: q.IIS_Number, InvoiceDate: q.IIS_Create_Date, RandomNumber: q.IIS_Random_Number };
    }
    if (r.RtnCode !== 1) return fail(o, `${r.RtnMsg || '開立失敗'}（${r.RtnCode}）`);
    saveIssued(o, r, false);
    return { ok: true, order: loadOrder(o.id) };
  } catch (e) {
    return fail(o, String(e.message || e));
  }
}
function fail(o, error) {
  run("UPDATE orders SET invoice_status = 'failed', invoice_error = ? WHERE id = ?", error.slice(0, 300), o.id);
  sysLog(o, `開立發票失敗：${error}`);
  return { ok: false, error, order: loadOrder(o.id) };
}

// 作廢發票（訂單取消、資料開錯）；作廢後可以重新開立
async function voidInvoice(orderId, reason = '訂單取消') {
  const o = loadOrder(orderId);
  if (!o || o.invoice_status !== 'issued') return { ok: false, error: '這筆訂單沒有已開立的發票' };
  reason = clip(reason, 20) || '訂單取消';
  if (!o.invoice_sim && !isSelf()) {
    if (isSimulate()) return { ok: false, error: '這是正式發票，請先把電子發票切到「啟用」再作廢' };
    try {
      const r = await call('Invalid', { InvoiceNo: o.invoice_no, InvoiceDate: String(o.invoice_date).slice(0, 10), Reason: reason });
      if (r.RtnCode !== 1) {
        run('UPDATE orders SET invoice_error = ? WHERE id = ?', `作廢失敗：${r.RtnMsg}（${r.RtnCode}）`, o.id);
        sysLog(o, `作廢發票 ${o.invoice_no} 失敗：${r.RtnMsg}（${r.RtnCode}）`);
        return { ok: false, error: `${r.RtnMsg}（${r.RtnCode}）` };
      }
    } catch (e) {
      return { ok: false, error: String(e.message || e) };
    }
  }
  // 自行開立的正式發票：記下要上傳財政部的作廢訊息
  const upload = !o.invoice_sim && isSelf() ? (o.invoice_upload === 'issue' ? 'both' : 'void') : o.invoice_upload;
  run("UPDATE orders SET invoice_status = 'void', invoice_void_reason = ?, invoice_void_at = ?, invoice_error = NULL, invoice_seq = invoice_seq + 1, invoice_upload = ? WHERE id = ?", reason, twNow(), upload, o.id);
  if (!o.invoice_sim && isSelf()) require('./turnkey').enqueue(o.id, 'F0501');
  sysLog(o, `作廢發票 ${o.invoice_no}（${reason}）`);
  return { ok: true, order: loadOrder(o.id) };
}

// 背景執行：不讓顧客或綠界通知等發票 API
const pending = new Set();
function bg(fn) {
  const p = fn()
    .catch((e) => console.error('電子發票', e))
    .finally(() => pending.delete(p));
  pending.add(p);
  return p;
}
const flush = () => Promise.all([...pending]);

// 訂單狀態變化時自動處理：paid 付款完成／shipped 出貨／cancelled 取消
function onEvent(orderId, event) {
  const o = loadOrder(orderId);
  if (!o) return;
  if (event === 'cancelled') {
    if (o.invoice_status === 'issued' && (o.invoice_sim || !isSimulate())) bg(() => voidInvoice(o.id, '訂單取消'));
    return;
  }
  if (o.imported_at || o.invoice_status === 'issued' || o.invoice_status === 'void' || o.status === 'cancelled') return;
  const on = issueOn();
  // 貨到付款要等出貨才開，付款完成那一刻還沒收到錢
  const want = on === 'paid' ? (o.payment_method === 'cod' ? 'shipped' : 'paid') : on;
  if (want === event) bg(() => issue(o.id));
}

// 驗證手機條碼、捐贈碼（只在啟用時呼叫綠界；連不上就先放行，開立時再擋）
async function checkCarrier(type, value) {
  const cfg = !isSelf() && !isSimulate() && config();
  if (!cfg) return { ok: true };
  try {
    if (type === 'mobile') {
      const r = await call('CheckBarcode', { BarCode: value }, cfg);
      return r.RtnCode === 1 && r.IsExist === 'N' ? { ok: false, error: '查無此手機條碼，請確認後再輸入' } : { ok: true };
    }
    if (type === 'donate') {
      const r = await call('CheckLoveCode', { LoveCode: value }, cfg);
      return r.RtnCode === 1 && r.IsExist === 'N' ? { ok: false, error: '查無此捐贈碼' } : { ok: true, name: r.OrganName };
    }
  } catch {
    /* 連不上綠界就先放行 */
  }
  return { ok: true };
}

module.exports = { chineseAmount, printData, provider, isSelf, periodOf, periodLabel, listTracks, addTrack, deleteTrack, numbersLeft, TEST, STATUS, ISSUE_ON, isTestId, mode, isSimulate, issueOn, account, hasAccount, config, call, encrypt, decrypt, issueData, issue, voidInvoice, onEvent, flush, checkCarrier, relateNumber };
