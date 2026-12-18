// Google 試算表匯入：貼上網址就能讀（試算表要設成「知道連結的任何人都可以檢視」），不需要金鑰
const DOCS = process.env.GOOGLE_DOCS_BASE || 'https://docs.google.com';

function parseSheetUrl(url) {
  const s = String(url || '').trim();
  const m = /\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/.exec(s);
  const id = m ? m[1] : /^[a-zA-Z0-9-_]{25,}$/.test(s) ? s : null;
  const gid = /[#&?]gid=(\d+)/.exec(s)?.[1] ?? null;
  return { id, gid };
}

// 讀取試算表（網址裡的分頁；沒有就讀第一個分頁），回傳二維陣列
async function fetchSheet({ sheetUrl }) {
  const { id, gid } = parseSheetUrl(sheetUrl);
  if (!id) throw new Error('試算表網址格式不正確，請貼上瀏覽器網址列的完整網址');
  const u = `${DOCS}/spreadsheets/d/${id}/export?format=csv${gid != null ? `&gid=${gid}` : ''}`;
  const notShared = '讀不到這個試算表。請在 Google 試算表右上角按「共用」，把「一般存取權」改成「知道連結的任何人」（檢視者），再試一次。';
  let res;
  try {
    res = await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(20000) });
  } catch {
    throw new Error('連不上 Google，請稍後再試');
  }
  if (res.status === 401 || res.status === 403) throw new Error(notShared);
  if (res.status === 404) throw new Error('找不到這個試算表，請確認網址是否正確');
  if (!res.ok) throw new Error(`Google 回應錯誤（HTTP ${res.status}），請稍後再試`);
  // 沒開放共用時，Google 會轉到登入頁（HTML）而不是 CSV
  if (/text\/html/i.test(res.headers.get('content-type') || '')) throw new Error(notShared);
  return parseCsv(await res.text());
}

// ---- 簡易 CSV 解析（支援引號、換行） ----
function parseCsv(text) {
  text = String(text).replace(/^﻿/, '');
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') cell += '"', i++;
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') row.push(cell), (cell = '');
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell), rows.push(row), (row = []), (cell = '');
    } else cell += ch;
  }
  if (cell !== '' || row.length) row.push(cell), rows.push(row);
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}
const csvCell = (v) => {
  const s = v == null ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const toCsv = (rows) => '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n');

// ---- 欄位對應 ----
const COLUMNS = {
  sku: ['sku', '貨號', '商品編號', '料號', '編號'],
  name: ['name', '名稱', '商品名稱', '品名'],
  price: ['price', '價格', '售價'],
  compare_price: ['compare_price', '原價', '定價', '市價'],
  cost: ['cost', '成本'],
  stock: ['stock', '庫存', '數量', '庫存數量'],
  categories: ['category', 'categories', '分類', '商品分類'],
  brand: ['brand', '品牌'],
  description: ['description', '簡介', '說明', '商品說明', '描述'],
  images: ['image', 'images', '圖片', '圖片網址', '圖片連結'],
  license_no: ['license', 'license_no', '許可證字號', '許可證'],
  published: ['published', '上架', '是否上架'],
  featured: ['featured', '熱門', '精選'],
  sequence: ['sequence', '排序'],
  license_holder: ['license_holder', '許可證所有人'],
  manufacturer: ['manufacturer', '製造業者', '製造商'],
  origin: ['origin', '產地'],
  spec: ['spec', '規格'],
  precautions: ['precautions', '注意事項', '使用注意事項', '警語'],
};
const TEMPLATE_HEADER = ['貨號', '名稱', '價格', '原價', '庫存', '分類', '品牌', '簡介', '圖片網址', '許可證字號', '上架', '熱門', '排序', '許可證所有人', '製造業者', '產地', '規格', '注意事項'];

function mapHeader(header) {
  const map = {};
  header.forEach((h, i) => {
    const key = String(h || '').trim().toLowerCase();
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
const bool = (v, dflt) => {
  const s = String(v ?? '').trim().toLowerCase();
  if (s === '') return dflt;
  if (['是', 'y', 'yes', 'true', '1', 'v', '✓', '✔', 'o', '上架'].includes(s)) return 1;
  if (['否', 'n', 'no', 'false', '0', 'x', '下架'].includes(s)) return 0;
  return dflt;
};
const splitList = (v) =>
  String(v ?? '')
    .split(/[、,，;；\n|]/)
    .map((s) => s.trim())
    .filter(Boolean);

// Google 雲端硬碟分享連結 → 可直接顯示的圖片網址
function normalizeImageUrl(u) {
  const s = u.trim();
  const m = /drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:export=\w+&)?id=)([a-zA-Z0-9_-]+)/.exec(s);
  if (m) return `https://lh3.googleusercontent.com/d/${m[1]}`;
  return s;
}

// 把試算表的列轉成商品資料，並驗證
function rowsToProducts(rows) {
  if (!rows.length) throw new Error('試算表是空的');
  const header = rows[0];
  const map = mapHeader(header);
  if (map.name == null) throw new Error(`找不到「名稱」欄位。第一列必須是標題列，可用的欄位：${TEMPLATE_HEADER.join('、')}`);
  if (map.price == null) throw new Error('找不到「價格」欄位');
  const col = (r, f) => (map[f] == null ? undefined : r[map[f]]);
  return rows.slice(1).map((r, i) => {
    const errors = [];
    const name = String(col(r, 'name') ?? '').trim();
    const price = num(col(r, 'price'));
    if (!name) errors.push('缺少名稱');
    if (price == null || Number.isNaN(price) || price < 0) errors.push('價格不正確');
    const stock = num(col(r, 'stock'));
    if (Number.isNaN(stock)) errors.push('庫存不是數字');
    const compare = num(col(r, 'compare_price'));
    const seq = num(col(r, 'sequence'));
    const has = (f) => map[f] != null && String(col(r, f) ?? '').trim() !== '';
    return {
      row: i + 2,
      errors,
      sku: String(col(r, 'sku') ?? '').trim() || null,
      name,
      price,
      compare_price: Number.isNaN(compare) ? null : compare,
      cost: has('cost') ? num(col(r, 'cost')) : undefined,
      stock: stock == null || Number.isNaN(stock) ? undefined : Math.floor(stock),
      categories: has('categories') ? splitList(col(r, 'categories')) : undefined,
      brand: has('brand') ? String(col(r, 'brand')).trim() : undefined,
      description: has('description') ? String(col(r, 'description')).trim() : undefined,
      images: has('images') ? splitList(String(col(r, 'images')).replace(/\s+(?=https?:)/g, '\n')).map(normalizeImageUrl) : undefined,
      license_no: has('license_no') ? String(col(r, 'license_no')).trim() : undefined,
      license_holder: has('license_holder') ? String(col(r, 'license_holder')).trim() : undefined,
      manufacturer: has('manufacturer') ? String(col(r, 'manufacturer')).trim() : undefined,
      origin: has('origin') ? String(col(r, 'origin')).trim() : undefined,
      spec: has('spec') ? String(col(r, 'spec')).trim() : undefined,
      precautions: has('precautions') ? String(col(r, 'precautions')).trim() : undefined,
      published: bool(col(r, 'published'), 1),
      featured: map.featured != null ? bool(col(r, 'featured'), 0) : undefined,
      sequence: seq == null || Number.isNaN(seq) ? undefined : seq,
    };
  });
}

module.exports = { parseSheetUrl, fetchSheet, parseCsv, toCsv, rowsToProducts, TEMPLATE_HEADER, normalizeImageUrl };
