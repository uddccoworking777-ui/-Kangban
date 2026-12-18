// 歷史訂單匯入：試算表／CSV 每一列是一個商品，用「訂單編號」把同一張訂單的列合在一起。
// 匯入的訂單不扣庫存、不寄信、不開發票（orders.imported_at 有值）。
const crypto = require('crypto');
const { get, run, tx } = require('./db');

const COLUMNS = {
  order_no: ['訂單編號', '訂單號碼', '訂單號', '單號', '訂單', 'order', 'order_no', 'order number', 'order id'],
  date: ['訂單日期', '下單日期', '下單時間', '訂單時間', '訂購日期', '訂購時間', '成立時間', '建立時間', '日期', 'date', 'created_at', 'order date'],
  name: ['顧客姓名', '訂購人', '訂購人姓名', '購買人', '顧客', '客戶', '客戶名稱', '會員姓名', '姓名', 'customer', 'name'],
  email: ['email', 'e-mail', '電子郵件', '電子信箱', '電郵', '信箱', '顧客email', '訂購人email', '會員email'],
  phone: ['電話', '手機', '手機號碼', '聯絡電話', '顧客電話', '訂購人電話', '收件人電話', 'phone'],
  receiver: ['收件人', '收件人姓名'],
  zip: ['郵遞區號', '郵遞區號'],
  city: ['縣市', '城市', '收件縣市'],
  address: ['地址', '收件地址', '收件人地址', '送貨地址', '配送地址', 'address'],
  product: ['商品名稱', '商品', '品名', '品項', '產品名稱', 'product', 'item'],
  sku: ['貨號', '商品貨號', '商品編號', '料號', 'sku'],
  qty: ['數量', '購買數量', '商品數量', 'qty', 'quantity'],
  price: ['單價', '商品單價', '售價', '價格', 'price'],
  line_total: ['小計', '商品小計', '商品金額'],
  shipping_fee: ['運費', 'shipping'],
  discount: ['折扣', '折扣金額', '優惠', '優惠金額', '折價', 'discount'],
  total: ['訂單金額', '訂單總額', '總金額', '總計', '合計', '實付金額', '付款金額', '應付金額', 'total'],
  payment: ['付款方式', '支付方式', 'payment'],
  pay_status: ['付款狀態', '支付狀態', 'payment status'],
  status: ['訂單狀態', '狀態', 'status'],
  shipping: ['物流方式', '運送方式', '配送方式', '送貨方式'],
  tracking: ['物流單號', '貨運單號', '配送單號', '追蹤碼', '追蹤號碼', 'tracking'],
  note: ['備註', '訂單備註', '顧客備註', 'note'],
  vat: ['統編', '統一編號'],
  company: ['公司抬頭', '抬頭', '公司名稱'],
  invoice_no: ['發票號碼', '發票', 'invoice'],
};
const TEMPLATE_HEADER = ['訂單編號', '訂單日期', '顧客姓名', 'Email', '電話', '地址', '商品名稱', '貨號', '數量', '單價', '運費', '折扣', '訂單金額', '付款方式', '訂單狀態', '物流方式', '物流單號', '發票號碼', '備註'];
const TEMPLATE_ROWS = [
  ['A1001', '2025/03/05 14:20', '王小明', 'ming@example.com', '0912345678', '台北市大安區復興南路一段100號', '量子訊息多那之護膝', 'FS-001', '1', '2800', '0', '0', '2950', '信用卡', '已完成', '宅配', '123456789012', 'AB12345678', ''],
  ['A1001', '2025/03/05 14:20', '王小明', 'ming@example.com', '0912345678', '台北市大安區復興南路一段100號', '運動襪', '', '1', '150', '', '', '', '', '', '', '', '', ''],
  ['A1002', '2025/03/06', '陳小華', 'hua@example.com', '0922333444', '', '電子血壓計', '', '1', '1980', '60', '100', '1940', '超商取貨付款', '已取消', '超商取貨', '', '', '顧客改買別款'],
];

const norm = (s) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
function mapHeader(header) {
  const map = {};
  header.forEach((h, i) => {
    const key = norm(h);
    for (const [field, aliases] of Object.entries(COLUMNS)) if (aliases.includes(key) && map[field] == null) map[field] = i;
  });
  return map;
}
const num = (v) => {
  const s = String(v ?? '').replace(/NT\$|\$|元|,|\s/gi, '');
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
};
// 2025/3/5 14:20、2025-03-05T14:20:00、2025年3月5日 → 2025-03-05 14:20:00
function parseDate(v) {
  const s = String(v ?? '').trim();
  const m = /^(\d{4})[/\-.年](\d{1,2})[/\-.月](\d{1,2})日?(?:[ T]+(?:(上午|下午)\s*)?(\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(s);
  if (!m) return null;
  let [, y, mo, d, ap, h = '0', mi = '0', se = '0'] = m;
  h = Number(h);
  if (ap === '下午' && h < 12) h += 12;
  if (ap === '上午' && h === 12) h = 0;
  const dt = new Date(Number(y), Number(mo) - 1, Number(d), h, Number(mi), Number(se));
  if (dt.getMonth() !== Number(mo) - 1 || h > 23) return null;
  const p = (n) => String(n).padStart(2, '0');
  return `${y}-${p(mo)}-${p(d)} ${p(h)}:${p(mi)}:${p(se)}`;
}
function mapStatus(v) {
  const s = norm(v);
  if (!s) return 'completed';
  if (/取消|cancel|作廢|退貨|退款|refund/.test(s)) return 'cancelled';
  if (/完成|已取貨|已收貨|已送達|complete|deliver|fulfilled/.test(s)) return 'completed';
  if (/出貨|配送|運送|寄出|ship/.test(s)) return 'shipped';
  if (/已付|待出貨|備貨|paid/.test(s)) return 'paid';
  if (/待付|未付|處理|新訂單|pending|待確認/.test(s)) return 'pending';
  return null;
}
function mapPayStatus(v, status, statusText) {
  const s = norm(v);
  if (/退款|refund/.test(s) || /退款|refund/.test(norm(statusText))) return 'refunded';
  if (/未付|待付|unpaid|pending|失敗/.test(s)) return 'unpaid';
  if (/已付|付款完成|成功|paid|完成/.test(s)) return 'paid';
  return ['paid', 'shipped', 'completed'].includes(status) ? 'paid' : 'unpaid';
}
function mapPayment(v) {
  const s = norm(v);
  if (!s) return null;
  if (/貨到|取貨付款|cod/.test(s)) return 'cod';
  if (/信用卡|刷卡|card|credit/.test(s)) return 'card';
  if (/虛擬帳號/.test(s)) return 'ecpay_atm';
  if (/atm|轉帳|匯款|transfer/.test(s)) return 'atm';
  return null;
}
function mapShipping(v) {
  const s = norm(v);
  if (!s) return null;
  if (/超商|7-11|7-eleven|全家|萊爾富|ok|cvs/.test(s)) return 'cvs';
  if (/宅配|黑貓|郵局|新竹|快遞|到府|home|宅急便/.test(s)) return 'home';
  return null;
}

// 列 → 訂單計畫
function plan(rows) {
  if (!rows.length) throw new Error('試算表是空的');
  const map = mapHeader(rows[0]);
  if (map.order_no == null) throw new Error(`找不到「訂單編號」欄位。第一列必須是標題列，可用的欄位：${TEMPLATE_HEADER.join('、')}`);
  if (map.product == null) throw new Error('找不到「商品名稱」欄位');
  const col = (r, f) => (map[f] == null ? '' : String(r[map[f]] ?? '').trim());
  const orders = new Map();
  rows.slice(1).forEach((r, i) => {
    const no = col(r, 'order_no');
    const row = i + 2;
    if (!no) {
      orders.set(`__row${row}`, { order_no: '', rows: [row], items: [], errors: ['缺少訂單編號'], warnings: [] });
      return;
    }
    let o = orders.get(no);
    if (!o) {
      o = { order_no: no, rows: [], items: [], errors: [], warnings: [], first: r };
      orders.set(no, o);
    }
    o.rows.push(row);
    // 訂單層級的欄位：用這張訂單第一個有填的值
    for (const f of ['date', 'name', 'email', 'phone', 'receiver', 'zip', 'city', 'address', 'shipping_fee', 'discount', 'total', 'payment', 'pay_status', 'status', 'shipping', 'tracking', 'note', 'vat', 'company', 'invoice_no']) if (o[f] == null && col(r, f) !== '') o[f] = col(r, f);
    const name = col(r, 'product');
    if (!name) return;
    const qty = num(col(r, 'qty'));
    let price = num(col(r, 'price'));
    const lineTotal = num(col(r, 'line_total'));
    const q = qty == null ? 1 : qty;
    if (Number.isNaN(q) || q <= 0 || !Number.isInteger(q)) o.errors.push(`第 ${row} 列數量不正確`);
    if (price == null && lineTotal != null && !Number.isNaN(lineTotal) && q > 0) price = lineTotal / q;
    if (price == null || Number.isNaN(price) || price < 0) o.errors.push(`第 ${row} 列單價不正確`);
    o.items.push({ name, sku: col(r, 'sku') || null, qty: q, price, subtotal: lineTotal != null && !Number.isNaN(lineTotal) ? lineTotal : price * q });
  });

  return [...orders.values()].map((o) => {
    const out = { order_no: o.order_no, rows: o.rows, errors: o.errors, warnings: o.warnings, items: o.items };
    if (!o.order_no) return { ...out, action: 'error' };
    if (!o.items.length) out.errors.push('沒有商品');
    out.date = parseDate(o.date);
    if (!out.date) out.errors.push(o.date ? `日期看不懂（${o.date}）` : '缺少訂單日期');
    out.customer_name = o.name || o.receiver || '';
    if (!out.customer_name) out.errors.push('缺少顧客姓名');
    out.email = String(o.email || '').toLowerCase();
    if (out.email && !/^\S+@\S+\.\S+$/.test(out.email)) out.errors.push('Email 格式不正確');
    if (!out.email) out.warnings.push('沒有 Email，不會連到會員');
    Object.assign(out, { phone: o.phone || '', zip: o.zip || '', city: o.city || '', street: o.address || '', tracking: o.tracking || '', note: o.note || '', vat: o.vat || '', company: o.company || '', invoice_no: o.invoice_no || '' });
    out.status = mapStatus(o.status);
    if (!out.status) {
      out.status = 'completed';
      out.warnings.push(`狀態「${o.status}」看不懂，當作已完成`);
    }
    out.statusText = o.status || '';
    out.payment_status = mapPayStatus(o.pay_status, out.status, o.status);
    out.payment_method = mapPayment(o.payment);
    out.paymentText = o.payment || '';
    out.shipping_method = mapShipping(o.shipping);
    out.shippingText = o.shipping || '';
    const fee = num(o.shipping_fee);
    const disc = num(o.discount);
    const total = num(o.total);
    if ([fee, disc, total].some((n) => Number.isNaN(n))) out.errors.push('運費、折扣或訂單金額不是數字');
    out.shipping_fee = fee || 0;
    out.discount = Math.abs(disc || 0);
    out.subtotal = out.items.reduce((n, i) => n + (Number.isFinite(i.subtotal) ? i.subtotal : 0), 0);
    out.total = total != null && !Number.isNaN(total) ? total : Math.max(0, out.subtotal + out.shipping_fee - out.discount);
    if (total != null && !Number.isNaN(total) && Math.abs(total - (out.subtotal + out.shipping_fee - out.discount)) >= 1) out.warnings.push('訂單金額和商品加總不一樣，以訂單金額為準');
    // 對應網站上的商品（貨號優先，再用名稱）
    for (const it of out.items) it.productId = (it.sku && get('SELECT id FROM products WHERE sku = ?', it.sku)?.id) || get('SELECT id FROM products WHERE name = ?', it.name)?.id || null;
    const ex = get('SELECT id, imported_at FROM orders WHERE name = ?', out.order_no);
    if (ex && !ex.imported_at) out.errors.push('和網站上的訂單編號重複');
    out.existingId = ex?.id || null;
    out.customerId = out.email ? get('SELECT id FROM customers WHERE email = ?', out.email)?.id || null : null;
    out.action = out.errors.length ? 'error' : ex ? 'update' : 'create';
    return out;
  });
}

// 寫進資料庫
function apply(orders) {
  const result = { created: 0, updated: 0, skipped: 0, newCustomers: 0 };
  tx(() => {
    for (const o of orders) {
      if (o.action === 'error') {
        result.skipped++;
        continue;
      }
      let cid = o.email ? get('SELECT id FROM customers WHERE email = ?', o.email)?.id : null;
      if (o.email && !cid) {
        // 還不是會員：先建成訪客，顧客之後用這個 Email 註冊或 LINE／Google 登入就看得到訂單
        cid = Number(run('INSERT INTO customers (name, email, phone, zip, city, street, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', o.customer_name, o.email, o.phone, o.zip, o.city, o.street, o.date).lastInsertRowid);
        result.newCustomers++;
      }
      const extra = [o.paymentText && !o.payment_method ? `付款方式：${o.paymentText}` : '', o.shippingText && !o.shipping_method ? `物流方式：${o.shippingText}` : '', o.statusText ? `原平台狀態：${o.statusText}` : ''].filter(Boolean).join('\n');
      const done = ['shipped', 'completed'].includes(o.status);
      const v = {
        name: o.order_no, customer_id: cid || null, customer_name: o.customer_name, email: o.email, phone: o.phone, zip: o.zip, city: o.city, street: o.street,
        shipping_method: o.shipping_method, shipping_fee: o.shipping_fee, payment_method: o.payment_method, payment_status: o.payment_status, status: o.status,
        vat: o.vat, company_name: o.company, invoice_type: o.vat ? 'company' : null, invoice_detail: o.invoice_no ? `發票號碼 ${o.invoice_no}（原平台開立）` : '',
        note: o.note, admin_note: ['匯入的歷史訂單', extra].filter(Boolean).join('\n'), tracking_number: o.tracking, subtotal: o.subtotal, discount: o.discount, total: o.total,
        created_at: o.date, updated_at: o.date, paid_at: o.payment_status !== 'unpaid' ? o.date : null, shipped_at: done ? o.date : null,
        cancelled_at: o.status === 'cancelled' ? o.date : null, cancelled_by: o.status === 'cancelled' ? 'admin' : null, refunded_at: o.payment_status === 'refunded' ? o.date : null,
      };
      let id = o.existingId;
      if (id) {
        run(`UPDATE orders SET ${Object.keys(v).map((k) => k + ' = ?').join(', ')}, imported_at = datetime('now','localtime') WHERE id = ? AND imported_at IS NOT NULL`, ...Object.values(v), id);
        run('DELETE FROM order_items WHERE order_id = ?', id);
        result.updated++;
      } else {
        const cols = [...Object.keys(v), 'access_token', 'imported_at'];
        id = Number(run(`INSERT INTO orders (${cols.join(',')}) VALUES (${Object.keys(v).map(() => '?').join(',')}, ?, datetime('now','localtime'))`, ...Object.values(v), crypto.randomBytes(16).toString('hex')).lastInsertRowid);
        result.created++;
      }
      for (const it of o.items) run('INSERT INTO order_items (order_id, product_id, name, sku, price, qty, subtotal) VALUES (?, ?, ?, ?, ?, ?, ?)', id, it.productId, it.name, it.sku, it.price, it.qty, it.subtotal);
    }
  });
  return result;
}

module.exports = { plan, apply, parseDate, mapStatus, TEMPLATE_HEADER, TEMPLATE_ROWS, COLUMNS };
