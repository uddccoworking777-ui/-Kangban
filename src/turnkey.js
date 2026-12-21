// Turnkey 上傳：網站自行開立的正式發票，產生 MIG 4.1 XML（F0401 開立、F0501 作廢），
// 由放在公司電腦上的同步程式（PowerShell）定時來拿，放進 Turnkey 的資料夾上傳財政部，再回報結果。
// 電腦主動連網站，網站不用連進公司電腦。
//
// 注意：XML 欄位依 MIG 4.1 公開的結構撰寫，正式上線前要在財政部測試平台做 Turnkey 自行檢測確認。
const crypto = require('crypto');
const express = require('express');
const { get, all, run, settings, saveSettings } = require('./db');

const VERSION = '1.0';
const KINDS = { F0401: '開立', F0501: '作廢' };
const STATUS = { queued: '等待電腦來拿', sent: '已交給 Turnkey', done: '已上傳', error: '上傳失敗' };
// 載具類別號碼（財政部公告）
const CARRIER = { mobile: '3J0002', cert: 'CQ0001' };

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
// 去掉 XML 不允許的控制字元，再截長度
const clean = (v, n) => [...String(v ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim()].slice(0, n).join('');
const tag = (name, v) => `<${name}>${esc(v)}</${name}>`;
const ymd = (d) => String(d).slice(0, 10).replace(/-/g, '');
const hms = (d) => String(d).slice(11, 19) || '00:00:00';
const amt = (n) => String(Math.round(Number(n) || 0));

// 賣方資料（商店設定）
function seller() {
  const s = settings();
  const real = (v) => (v && !String(v).startsWith('【') ? String(v).trim() : '');
  return { vat: real(s.tax_id), name: real(s.company_name) || s.store_name || '', addr: real(s.address) };
}
// 檢查開立前必要資料；回傳錯誤訊息或 null
function problem(o) {
  const sel = seller();
  if (!/^\d{8}$/.test(sel.vat)) return '「商店設定」還沒填公司統一編號（8 碼）';
  if (!sel.name) return '「商店設定」還沒填公司名稱';
  if (o.invoice_type === 'member' && !/^[A-Z0-9]{6}$/.test(String(settings().invoice_member_carrier || ''))) return '會員載具要先向財政部申請「載具類別號碼」，填在「付款與物流 → 電子發票 → 上傳財政部」';
  if (o.invoice_type === 'company' && !/^\d{8}$/.test(String(o.vat || ''))) return '買方統一編號不是 8 碼';
  return null;
}

// F0401 存證發票開立
function f0401(o) {
  const inv = require('./invoice');
  const p = inv.printData(o);
  const sel = seller();
  const b2b = o.invoice_type === 'company';
  const donate = o.invoice_type === 'donate';
  const love = donate ? String(o.invoice_detail || '').trim() || String(settings().invoice_love_code || '') : '';
  let carrier = null;
  if (!b2b && !donate) {
    if (o.invoice_type === 'mobile') carrier = { type: CARRIER.mobile, id: String(o.invoice_detail || '').trim().toUpperCase() };
    else if (o.invoice_type === 'cert') carrier = { type: CARRIER.cert, id: String(o.invoice_detail || '').trim().toUpperCase() };
    else carrier = { type: String(settings().invoice_member_carrier || '').trim().toUpperCase(), id: String(o.email || '').trim().toLowerCase() };
  }
  // 有統編：列印證明聯（PrintMark Y）；沒統編：存載具或捐贈，不列印
  const printMark = b2b ? 'Y' : 'N';
  const items = p.items.map(
    (i, n) =>
      `<ProductItem>${tag('Description', clean(i.name, 256) || '商品')}${tag('Quantity', i.qty)}${tag('UnitPrice', amt(i.price))}${tag('Amount', amt(i.amount))}${tag('SequenceNumber', n + 1)}${tag('TaxType', 1)}</ProductItem>`
  );
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Invoice xmlns="urn:GEINV:eInvoiceMessage:F0401:4.1">',
    '<Main>',
    tag('InvoiceNumber', o.invoice_no),
    tag('InvoiceDate', ymd(o.invoice_date)),
    tag('InvoiceTime', hms(o.invoice_date)),
    `<Seller>${tag('Identifier', sel.vat)}${tag('Name', clean(sel.name, 60))}${sel.addr ? tag('Address', clean(sel.addr, 100)) : ''}</Seller>`,
    `<Buyer>${tag('Identifier', b2b ? o.vat : '0000000000')}${tag('Name', clean(b2b ? o.company_name || o.customer_name : o.customer_name, 60) || '消費者')}</Buyer>`,
    tag('InvoiceType', '07'),
    tag('DonateMark', donate ? 1 : 0),
    carrier ? tag('CarrierType', carrier.type) + tag('CarrierId1', clean(carrier.id, 64)) + tag('CarrierId2', clean(carrier.id, 64)) : '',
    tag('PrintMark', printMark),
    donate ? tag('NPOBAN', love) : '',
    tag('RandomNumber', o.invoice_random),
    '</Main>',
    `<Details>${items.join('')}</Details>`,
    '<Amount>',
    tag('SalesAmount', amt(p.sales)),
    tag('FreeTaxSalesAmount', 0),
    tag('ZeroTaxSalesAmount', 0),
    tag('TaxType', 1),
    tag('TaxRate', '0.05'),
    tag('TaxAmount', amt(p.tax)),
    tag('TotalAmount', amt(p.total)),
    '</Amount>',
    '</Invoice>',
  ]
    .filter(Boolean)
    .join('\n');
}
// F0501 存證發票作廢
function f0501(o) {
  const sel = seller();
  const at = o.invoice_void_at || new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 19).replace('T', ' ');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<CancelInvoice xmlns="urn:GEINV:eInvoiceMessage:F0501:4.1">',
    tag('CancelInvoiceNumber', o.invoice_no),
    tag('InvoiceDate', ymd(o.invoice_date)),
    tag('BuyerId', o.invoice_type === 'company' ? o.vat : '0000000000'),
    tag('SellerId', sel.vat),
    tag('CancelDate', ymd(at)),
    tag('CancelTime', hms(at)),
    tag('CancelReason', clean(o.invoice_void_reason || '訂單取消', 20)),
    '</CancelInvoice>',
  ].join('\n');
}

// ---------- 上傳佇列 ----------
// 訂單的 invoice_upload 欄位跟著佇列更新：issue／void／both 還沒上傳完，NULL 都上傳了
function syncOrder(orderId) {
  const kinds = new Set(all("SELECT kind FROM turnkey_queue WHERE order_id = ? AND status != 'done'", orderId).map((r) => r.kind));
  run('UPDATE orders SET invoice_upload = ? WHERE id = ?', kinds.has('F0401') && kinds.has('F0501') ? 'both' : kinds.has('F0401') ? 'issue' : kinds.has('F0501') ? 'void' : null, orderId);
}
function enqueue(orderId, kind) {
  const o = get('SELECT * FROM orders WHERE id = ?', orderId);
  if (!o || !o.invoice_no) return;
  const err = problem(o);
  const xml = err ? '' : kind === 'F0401' ? f0401(o) : f0501(o);
  run(
    "INSERT INTO turnkey_queue (order_id, kind, invoice_no, filename, xml, status, error) VALUES (?, ?, ?, ?, ?, ?, ?)",
    o.id, kind, o.invoice_no, `${kind}_${o.invoice_no}.xml`, xml, err ? 'error' : 'queued', err
  );
  syncOrder(o.id);
}
// 重新產生 XML 再排一次（例如補填統編後）
function retry(id) {
  const q = get('SELECT * FROM turnkey_queue WHERE id = ?', Number(id));
  if (!q || q.status === 'done') return { error: '找不到要重送的資料' };
  const o = get('SELECT * FROM orders WHERE id = ?', q.order_id);
  const err = o && problem(o);
  if (!o || err) return { error: err || '找不到訂單' };
  run("UPDATE turnkey_queue SET xml = ?, status = 'queued', error = NULL, sent_at = NULL WHERE id = ?", q.kind === 'F0401' ? f0401(o) : f0501(o), q.id);
  syncOrder(o.id);
  return { ok: `已重新排入 ${q.invoice_no} ${KINDS[q.kind]}` };
}
// 電腦來拿的資料：作廢要等開立上傳完才給，避免財政部先收到作廢
function pending() {
  return all(
    `SELECT q.id, q.kind, q.invoice_no, q.filename, q.xml FROM turnkey_queue q
     WHERE q.status = 'queued' AND (q.kind = 'F0401' OR NOT EXISTS (
       SELECT 1 FROM turnkey_queue p WHERE p.kind = 'F0401' AND p.invoice_no = q.invoice_no AND p.status != 'done'))
     ORDER BY q.id LIMIT 100`
  );
}
function ack(id, status, error) {
  const q = get('SELECT * FROM turnkey_queue WHERE id = ?', Number(id));
  if (!q || !['sent', 'done', 'error'].includes(status)) return false;
  if (q.status === 'done') return true;
  run(
    `UPDATE turnkey_queue SET status = ?, error = ?, sent_at = CASE WHEN ? = 'sent' THEN datetime('now','localtime') ELSE sent_at END,
       done_at = CASE WHEN ? = 'done' THEN datetime('now','localtime') ELSE done_at END WHERE id = ?`,
    status, status === 'error' ? clean(error || 'Turnkey 處理失敗', 500) : null, status, status, q.id
  );
  syncOrder(q.order_id);
  if (status === 'error') run("INSERT INTO logs (admin_id, admin_name, action, detail) VALUES (NULL, '系統（Turnkey）', '電子發票', ?)", `${q.invoice_no} ${KINDS[q.kind]}上傳失敗：${clean(error, 300)}`);
  return true;
}
function summary() {
  const s = settings();
  const counts = Object.fromEntries(all('SELECT status, COUNT(*) AS n FROM turnkey_queue GROUP BY status').map((r) => [r.status, r.n]));
  // 開立超過 36 小時還沒上傳：快到 48 小時期限了
  const late = get("SELECT COUNT(*) AS n FROM turnkey_queue WHERE status != 'done' AND created_at < datetime('now','localtime','-36 hours')").n;
  return {
    counts,
    late,
    lastSeen: s.turnkey_last_seen || '',
    agent: s.turnkey_agent || '',
    hasToken: Boolean(s.turnkey_token_hash),
    recent: all("SELECT q.*, o.name AS order_name FROM turnkey_queue q LEFT JOIN orders o ON o.id = q.order_id ORDER BY (q.status = 'error') DESC, q.id DESC LIMIT 30"),
  };
}

// ---------- 給電腦端同步程式的 API（用金鑰驗證，不走 CSRF） ----------
const tokenHash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
function newToken() {
  const t = crypto.randomBytes(24).toString('base64url');
  saveSettings({ turnkey_token_hash: tokenHash(t) });
  return t;
}
function auth(req, res, next) {
  const h = settings().turnkey_token_hash;
  const t = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const ok = h && t && crypto.timingSafeEqual(Buffer.from(tokenHash(t)), Buffer.from(h));
  if (!ok) return res.status(401).json({ error: '金鑰不正確，請到後台重新下載同步程式' });
  saveSettings({ turnkey_last_seen: new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 19).replace('T', ' '), turnkey_agent: clean(req.get('x-agent') || '', 120) });
  next();
}
const router = express.Router();
router.use(express.json({ limit: '1mb' }));
router.get('/pending', auth, (req, res) => res.json({ version: VERSION, items: pending() }));
router.post('/ack', auth, (req, res) => {
  const list = Array.isArray(req.body?.items) ? req.body.items : [req.body || {}];
  res.json({ ok: list.map((a) => ack(a.id, a.status, a.error)).every(Boolean) });
});

// ---------- 同步程式（下載時填入網址和金鑰） ----------
const fs = require('fs');
const path = require('path');
function agentScript(site, token) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'tools', 'turnkey-agent.ps1'), 'utf8');
  // Windows PowerShell 5.1 要有 BOM 才會把中文當 UTF-8 讀
  return '\ufeff' + src.replace('__SITE__', site).replace('__TOKEN__', token).replace(/\r?\n/g, '\r\n');
}
const installCmd = () =>
  [
    '@echo off',
    'chcp 65001 >nul',
    'cd /d "%~dp0"',
    'powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0kangban-turnkey.ps1" -Install',
    'pause',
  ].join('\r\n') + '\r\n';

module.exports = { VERSION, KINDS, STATUS, CARRIER, f0401, f0501, problem, enqueue, retry, pending, ack, summary, newToken, router, agentScript, installCmd };
