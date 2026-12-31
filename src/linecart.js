// LINE 聊天室商店：購物車、填收件資料、選門市、發票、下單（第 3 步）
// - 金額一律由後端用資料庫的價格重新計算，不相信按鈕帶來的數字
// - 付款方式：銀行匯款（atm）
// - 超商門市：用 LINE 內建瀏覽器打開綠界電子地圖，選完回到聊天室按「選好了，下一步」
const crypto = require("crypto");
const express = require("express");
const { db, get, all, run, settings } = require("./db");
const store = require("./store");
const members = require("./members");
const logistics = require("./logistics");
const invoice = require("./invoice");
const mailer = require("./mailer");
const payments = require("./payments");
const { shipOptions, freeShip, shippingFee } = require("./shipfee");
const { imgUrl } = require("./linecatalog");

db.exec(`
CREATE TABLE IF NOT EXISTS line_carts (
  user_id TEXT NOT NULL, product_id INTEGER NOT NULL, qty INTEGER NOT NULL, added_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, product_id)
);
CREATE TABLE IF NOT EXISTS line_checkout (user_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS line_cvs_tokens (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER NOT NULL);
`);
if (!db.prepare("PRAGMA table_info(orders)").all().some((c) => c.name === "line_user_id")) db.exec("ALTER TABLE orders ADD COLUMN line_user_id TEXT");

let siteBase = () => "";
const init = (o) => (siteBase = o.siteBase);
const BRAND = "#2f6b55";
const PRICE = "#c8402a";
const MAX_LINES = 10; // 購物車是一張卡片（LINE 限制一張 30 KB 以內），最多 10 種商品
const MAX_QTY = 99;
const PAY = "atm";
const INV = { member: "會員載具（寄到 Email）", mobile: "手機條碼載具", company: "公司統編", donate: "捐贈發票" };
const money = (n) => "NT$" + Math.round(Number(n) || 0).toLocaleString("en-US");
const cut = (s, n) => {
  const a = [...String(s || "")];
  return a.length > n ? a.slice(0, n - 1).join("") + "…" : a.join("");
};

// ---------- 按鈕 ----------
const pb = (label, data, style = "primary") => ({ type: "button", style, height: "sm", ...(style === "primary" ? { color: BRAND } : {}), action: { type: "postback", label: cut(label, 20), data } });
const uriBtn = (label, uri, style = "primary") => ({ type: "button", style, height: "sm", ...(style === "primary" ? { color: BRAND } : {}), action: { type: "uri", label: cut(label, 20), uri } });
const qPb = (label, data) => ({ type: "action", action: { type: "postback", label: cut(label, 20), data } });
const quick = (items) => ({ items: items.filter(Boolean).slice(0, 13) });
const text = (t, q) => require("./lineui").say(t, q);
const row = (label, value, opt = {}) => ({
  type: "box",
  layout: "baseline",
  spacing: "sm",
  contents: [
    { type: "text", text: label, size: "sm", color: "#888888", flex: 3 },
    { type: "text", text: String(value), size: "sm", color: opt.color || "#333333", wrap: true, flex: 6, align: opt.align || "start", ...(opt.bold ? { weight: "bold" } : {}) },
  ],
});
const amountRow = (label, value, opt = {}) => ({
  type: "box",
  layout: "horizontal",
  contents: [
    { type: "text", text: label, size: "sm", color: opt.bold ? "#333333" : "#666666", ...(opt.bold ? { weight: "bold" } : {}) },
    { type: "text", text: value, size: opt.bold ? "md" : "sm", align: "end", color: opt.color || "#333333", ...(opt.bold ? { weight: "bold" } : {}) },
  ],
});

// ---------- 購物車 ----------
const cartRows = (uid) => all("SELECT product_id, qty FROM line_carts WHERE user_id = ? ORDER BY added_at, product_id", uid);
async function cartLines(uid) {
  const rows = cartRows(uid);
  const products = await store.getProducts(rows.map((r) => r.product_id));
  const map = new Map(products.map((p) => [p.id, p]));
  const lines = [];
  for (const r of rows) {
    const p = map.get(r.product_id);
    if (!p) {
      run("DELETE FROM line_carts WHERE user_id = ? AND product_id = ?", uid, r.product_id); // 已下架
      continue;
    }
    lines.push({ product: p, qty: r.qty, subtotal: p.price * r.qty });
  }
  return { lines, subtotal: lines.reduce((s, l) => s + l.subtotal, 0), count: lines.reduce((s, l) => s + l.qty, 0) };
}
const maxQty = (p) => (p.trackStock ? Math.max(0, Math.min(MAX_QTY, p.stock)) : MAX_QTY);

const cartQuick = () => [qPb("看購物車", "a=cart"), qPb("結帳", "a=co"), qPb("繼續逛", "a=cat")];

async function addToCart(u, id) {
  const p = await store.getProduct(id);
  if (!p) return [text("這個商品已下架或不存在。", [qPb("商品分類", "a=cat")])];
  if (p.soldOut) return [text(`「${p.name}」已售完。`, [qPb("商品分類", "a=cat"), qPb("看購物車", "a=cart")])];
  const cur = get("SELECT qty FROM line_carts WHERE user_id = ? AND product_id = ?", u.user_id, p.id);
  if (!cur && cartRows(u.user_id).length >= MAX_LINES) return [text(`購物車最多放 ${MAX_LINES} 種商品，請先結帳或移除部分商品。`, cartQuick())];
  const want = (cur?.qty || 0) + 1;
  const qty = Math.min(want, maxQty(p));
  if (qty < want) return [text(`「${p.name}」庫存只剩 ${p.stock} 件，購物車已經有 ${cur?.qty || 0} 件。`, cartQuick())];
  if (cur) run("UPDATE line_carts SET qty = ? WHERE user_id = ? AND product_id = ?", qty, u.user_id, p.id);
  else run("INSERT INTO line_carts (user_id, product_id, qty, added_at) VALUES (?, ?, ?, ?)", u.user_id, p.id, qty, Date.now());
  const c = await cartLines(u.user_id);
  return [text(`已加入購物車：${p.name}${qty > 1 ? `（共 ${qty} 件）` : ""}\n購物車共 ${c.count} 件，小計 ${money(c.subtotal)}`, cartQuick())];
}

async function setQty(u, id, delta) {
  const p = await store.getProduct(id);
  const cur = get("SELECT qty FROM line_carts WHERE user_id = ? AND product_id = ?", u.user_id, Number(id));
  if (!cur) return cartView(u);
  let note = "";
  let qty = delta === 0 ? 0 : cur.qty + delta;
  if (p && qty > maxQty(p)) (qty = maxQty(p)), (note = `「${p.name}」庫存只剩 ${p.stock} 件`);
  if (qty <= 0) run("DELETE FROM line_carts WHERE user_id = ? AND product_id = ?", u.user_id, Number(id));
  else run("UPDATE line_carts SET qty = ? WHERE user_id = ? AND product_id = ?", qty, u.user_id, Number(id));
  return cartView(u, note);
}

function memberOf(u, subtotal) {
  const md = members.memberDiscount(u.customer_id || null, subtotal);
  return md.discount > 0 ? { discount: md.discount, name: md.level.tier.name, label: md.label } : null;
}

async function cartView(u, note = "") {
  const base = siteBase();
  const c = await cartLines(u.user_id);
  if (!c.lines.length) return [text((note ? note + "\n" : "") + "購物車是空的，去逛逛吧！", [qPb("商品分類", "a=cat"), qPb("商品搜尋", "a=search")])];
  // 一張卡片列出所有商品：小圖、名稱、單價 × 數量、金額，下面是 －數量＋ 和「移除」
  const qtyBtn = (label, data) => ({ type: "box", layout: "vertical", width: "34px", height: "30px", justifyContent: "center", action: { type: "postback", label, data }, contents: [{ type: "text", text: label, align: "center", size: "md", color: "#333333" }] });
  const items = [];
  c.lines.slice(0, MAX_LINES).forEach((l) => {
    const id = l.product.id;
    items.push(
      {
        type: "box",
        layout: "horizontal",
        spacing: "md",
        margin: "lg",
        contents: [
          { type: "box", layout: "vertical", width: "60px", height: "60px", cornerRadius: "8px", flex: 0, contents: [{ type: "image", url: imgUrl(base, l.product.image), size: "full", aspectMode: "cover", aspectRatio: "1:1" }] },
          {
            type: "box",
            layout: "vertical",
            flex: 1,
            contents: [
              { type: "text", text: l.product.name, size: "sm", weight: "bold", wrap: true, maxLines: 2, color: "#222222" },
              { type: "text", text: `${money(l.product.price)} × ${l.qty}`, size: "xs", color: "#888888", margin: "xs" },
            ],
          },
          { type: "text", text: money(l.subtotal), size: "sm", weight: "bold", color: "#222222", flex: 0, align: "end" },
        ],
      },
      {
        type: "box",
        layout: "horizontal",
        margin: "md",
        alignItems: "center",
        paddingStart: "72px",
        contents: [
          {
            type: "box",
            layout: "horizontal",
            flex: 0,
            borderWidth: "1px",
            borderColor: "#d6d6d6",
            cornerRadius: "8px",
            contents: [
              qtyBtn("－", `a=qty&id=${id}&d=-1`),
              { type: "box", layout: "vertical", width: "30px", height: "30px", justifyContent: "center", borderWidth: "1px", borderColor: "#d6d6d6", contents: [{ type: "text", text: String(l.qty), align: "center", size: "sm", weight: "bold" }] },
              qtyBtn("＋", `a=qty&id=${id}&d=1`),
            ],
          },
          { type: "box", layout: "vertical", flex: 1, alignItems: "flex-end", paddingAll: "6px", action: { type: "postback", label: "移除", data: `a=qty&id=${id}&d=0` }, contents: [{ type: "text", text: "移除", size: "sm", color: "#c0392b" }] },
        ],
      },
      { type: "separator", margin: "lg" }
    );
  });
  const m = memberOf(u, c.subtotal);
  const after = c.subtotal - (m?.discount || 0);
  const ship = shipOptions();
  const free = freeShip();
  const feeText = shippingFee("cvs", after) === 0 && shippingFee("home", after) === 0 ? "免運費" : `超商 ${money(ship.cvs.fee)}／宅配 ${money(ship.home.fee)}`;
  const contents = [
    { type: "text", text: "購物車", weight: "bold", size: "lg", color: "#222222" },
    { type: "text", text: `${c.lines.length} 項商品・共 ${c.count} 件`, size: "xs", color: "#888888", margin: "xs" },
    { type: "separator", margin: "md" },
    ...items,
    { type: "box", layout: "vertical", spacing: "xs", margin: "lg", contents: [amountRow("小計", money(c.subtotal), { bold: true }), ...(m ? [amountRow(`${m.name}折扣`, "-" + money(m.discount), { color: BRAND })] : []), amountRow("運費", feeText)] },
  ];
  if (free > 0 && feeText !== "免運費") contents.push({ type: "text", text: `滿 ${money(free)} 免運（還差 ${money(free - after)}）`, size: "xs", color: "#888888", wrap: true, margin: "sm" });
  if (!u.customer_id && members.enabled()) contents.push({ type: "text", text: "連結網站會員可享會員折扣（點選單「會員中心」）", size: "xs", color: "#888888", wrap: true, margin: "sm" });
  const bubble = {
    type: "bubble",
    body: { type: "box", layout: "vertical", contents },
    footer: { type: "box", layout: "vertical", spacing: "sm", contents: [pb("結帳", "a=co"), pb("繼續購物", "a=cat", "secondary")] },
  };
  const out = [];
  if (note) out.push(text(note));
  out.push({ type: "flex", altText: `購物車：${c.count} 件，小計 ${money(c.subtotal)}`, contents: bubble, quickReply: quick([qPb("結帳", "a=co"), qPb("繼續逛", "a=cat")]) });
  return out;
}

// ---------- 結帳草稿 ----------
const draftOf = (uid) => {
  const r = get("SELECT data FROM line_checkout WHERE user_id = ?", uid);
  try {
    return r ? JSON.parse(r.data) : null;
  } catch {
    return null;
  }
};
const saveDraft = (uid, d) => run("INSERT INTO line_checkout (user_id, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at", uid, JSON.stringify(d), Date.now());
const setState = (uid, s) => run("UPDATE line_users SET state = ? WHERE user_id = ?", s, uid);
function endCheckout(uid) {
  run("DELETE FROM line_checkout WHERE user_id = ?", uid);
  run("DELETE FROM line_cvs_tokens WHERE user_id = ?", uid);
  setState(uid, null);
}

// 預先帶入：網站會員資料 → 上一次在 LINE 的訂單
function prefill(u) {
  const out = {};
  const last = get("SELECT * FROM orders WHERE line_user_id = ? ORDER BY id DESC LIMIT 1", u.user_id);
  if (last) {
    Object.assign(out, { name: last.customer_name, phone: last.phone, email: last.email });
    if (last.street) Object.assign(out, { zip: last.zip, city: last.city, street: last.street });
    if (INV[last.invoice_type]) {
      out.inv = last.invoice_type;
      if (last.invoice_type === "mobile") out.carrier = last.invoice_detail;
      if (last.invoice_type === "company") Object.assign(out, { vat: last.vat, company: last.company_name });
      if (last.invoice_type === "donate") out.donate = last.invoice_detail;
    }
  }
  const c = u.customer_id ? get("SELECT * FROM customers WHERE id = ?", u.customer_id) : null;
  if (c) {
    for (const [k, v] of Object.entries({ name: c.name, phone: c.phone, email: c.email })) if (v) out[k] = v;
    if (c.street && !out.street) Object.assign(out, { zip: c.zip, city: c.city, street: c.street });
    if (INV[c.inv_type] && !out.inv) {
      out.inv = c.inv_type;
      Object.assign(out, { carrier: c.inv_carrier, vat: c.inv_vat, company: c.inv_company, donate: c.inv_donate });
    }
  }
  return out;
}

// 已有資料（連結的會員、上次在 LINE 下單）就直接帶入，不用再打字；配送方式每次都要選
function autofill(d) {
  const p = d.pre || {};
  if (p.name && [...String(p.name)].length >= 2 && [...String(p.name)].length <= 20) d.name = p.name;
  const ph = String(p.phone || "").replace(/[\s-]/g, "").replace(/^\+886/, "0");
  if (/^09\d{8}$/.test(ph)) d.phone = ph;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.email || "")) d.email = String(p.email).toLowerCase();
  if (INV[p.inv]) {
    const ok = p.inv === "member" || (p.inv === "mobile" && /^\/[0-9A-Z.+-]{7}$/.test(p.carrier || "")) || (p.inv === "company" && /^\d{8}$/.test(p.vat || "") && p.company) || (p.inv === "donate" && /^\d{3,7}$/.test(p.donate || ""));
    if (ok) Object.assign(d, { inv: p.inv, carrier: p.carrier || "", vat: p.vat || "", company: p.company || "", donate: p.donate || "" });
  }
  d.autofilled = Boolean(d.name || d.phone || d.email);
  return d;
}
const FIELDS = ["name", "phone", "email", "ship", "place", "inv", "invd"];
function nextStep(d) {
  if (!d.name) return "name";
  if (!d.phone) return "phone";
  if (!d.email) return "email";
  if (!d.ship) return "ship";
  if (d.ship === "cvs" && !d.cvs) return "cvs";
  if (d.ship === "home" && !d.street) return "addr";
  if (!d.inv) return "inv";
  if (d.inv === "mobile" && !d.carrier) return "carrier";
  if (d.inv === "company" && !d.vat) return "vat";
  if (d.inv === "company" && !d.company) return "company";
  if (d.inv === "donate" && !d.donate) return "donate";
  return "confirm";
}
const cancelQ = () => qPb("取消結帳", "a=co_cancel");
const loveCode = () => (/^\d{3,7}$/.test(settings().invoice_love_code || "") ? settings().invoice_love_code : "");

// 地址：「100 台北市中正區重慶南路一段122號」→ 郵遞區號、縣市、其餘地址
function parseAddress(s) {
  const t = String(s || "").replace(/\s+/g, "").replace(/^台灣|^臺灣/, "");
  const m = t.match(/^(\d{3,6})?([\u4e00-\u9fff]{2}[縣市])(.{4,})$/);
  if (!m) return null;
  return { zip: m[1] || "", city: m[2].replace(/^台/, "臺"), street: m[3] };
}
const addrText = (d) => `${d.zip ? d.zip + " " : ""}${d.city || ""}${d.street || ""}`;

// 問題卡片：選項做成卡片裡的按鈕（電腦版 LINE 不會顯示快速回覆按鈕，卡片按鈕手機、電腦都看得到）
function ask(body, buttons = [], title = "") {
  const contents = [];
  if (title) contents.push({ type: "text", text: title, weight: "bold", size: "md", wrap: true });
  contents.push({ type: "text", text: cut(body, 1800), size: "sm", color: "#333333", wrap: true });
  const btns = buttons.filter(Boolean);
  return {
    type: "flex",
    altText: cut((title ? title + "：" : "") + body, 400),
    contents: { type: "bubble", body: { type: "box", layout: "vertical", spacing: "sm", contents }, ...(btns.length ? { footer: { type: "box", layout: "vertical", spacing: "sm", contents: btns } } : {}) },
  };
}
const cancelBtn = () => pb("取消結帳", "a=co_cancel", "secondary");
const filledText = (d) => [d.name && `收件人：${d.name}`, d.phone && `手機：${d.phone}`, d.email && `Email：${d.email}`].filter(Boolean).join("\n");

async function prompt(base, u, d, note = "") {
  const step = nextStep(d);
  const pre = d.pre || {};
  const head = note ? note + "\n\n" : "";
  setState(u.user_id, step === "confirm" ? null : "co");
  saveDraft(u.user_id, { ...d, step });
  const usePre = (f, label) => (pre[f] && !d["skip_" + f] ? pb("使用 " + cut(label || pre[f], 16), `a=co_use&f=${f}`) : null);
  if (step === "name") return [ask(head + "請輸入收件人姓名（要和證件相同，取貨時會核對）。", [usePre("name"), cancelBtn()], "結帳 1/5")];
  if (step === "phone") return [ask(head + "請輸入收件人手機號碼，例如 0912345678。", [usePre("phone"), cancelBtn()], "結帳 2/5")];
  if (step === "email") return [ask(head + "請輸入 Email，訂單確認、收款和出貨通知會寄到這裡。", [usePre("email"), cancelBtn()], "結帳 3/5")];
  if (step === "ship") {
    const ship = shipOptions();
    const c = await cartLines(u.user_id);
    const after = c.subtotal - (memberOf(u, c.subtotal)?.discount || 0);
    const fee = (m) => (shippingFee(m, after) ? money(ship[m].fee) : "免運");
    const items = logistics.brands().map((b) => pb(`${b.name}（${fee("cvs")}）`, `a=co_ship&m=cvs&b=${b.code}`));
    if (logistics.tcatOn() || !items.length) items.push(pb(`宅配到府（${fee("home")}）`, "a=co_ship&m=home"));
    const filled = d.autofilled ? `已帶入您的資料：\n${filledText(d)}\n（要修改請按下方「修改資料」）\n\n` : "";
    return [ask(head + filled + "請選擇配送方式。", [...items, d.autofilled ? pb("修改資料", "a=co_editmenu", "secondary") : null, cancelBtn()], "結帳 4/5")];
  }
  if (step === "cvs") {
    const brand = logistics.BRANDS[d.brand]?.name || "超商";
    run("DELETE FROM line_cvs_tokens WHERE created_at < ?", Date.now() - 3000e3);
    // 同一次結帳沿用同一個連結，之前傳出去的「開啟門市地圖」按鈕也能用
    let token = get("SELECT token FROM line_cvs_tokens WHERE user_id = ? ORDER BY created_at DESC LIMIT 1", u.user_id)?.token;
    if (!token) {
      token = crypto.randomBytes(10).toString("hex");
      run("INSERT INTO line_cvs_tokens (token, user_id, created_at) VALUES (?, ?, ?)", token, u.user_id, Date.now());
    }
    const msg = ask(head + "1. 按「開啟門市地圖」選門市\n2. 選好後關閉地圖頁面\n3. 回到這裡按「選好了，下一步」", [uriBtn("開啟門市地圖", `${base}/line/cvs?t=${token}`), pb("選好了，下一步", "a=co_cvs"), pb("換配送方式", "a=co_edit&f=ship", "secondary"), cancelBtn()], `選擇${brand}取貨門市`);
    return [msg];
  }
  if (step === "addr") return [ask(head + "請輸入收件地址（要有縣市），例如：\n100 臺北市中正區重慶南路一段122號", [pre.street && !d.skip_addr ? pb("使用 " + cut(addrText(pre), 16), "a=co_use&f=addr") : null, pb("換配送方式", "a=co_edit&f=ship", "secondary"), cancelBtn()], "宅配地址")];
  if (step === "inv") {
    const lc = loveCode();
    const label = (k) => (k === "donate" && lc ? `捐贈發票（${cut(settings().invoice_love_name || lc, 8)}）` : INV[k]);
    return [ask(head + "請選擇發票開立方式。", [pre.inv && !d.skip_inv ? pb("使用 " + cut(INV[pre.inv] + (pre.inv === "mobile" ? " " + pre.carrier : pre.inv === "company" ? " " + pre.vat : ""), 16), "a=co_use&f=inv") : null, ...Object.keys(INV).map((k) => pb(cut(label(k), 20), `a=co_inv&t=${k}`, pre.inv && !d.skip_inv ? "secondary" : "primary")), cancelBtn()], "結帳 5/5")];
  }
  const backInv = () => pb("改其他發票方式", "a=co_edit&f=inv", "secondary");
  if (step === "carrier") return [ask(head + "請輸入手機條碼：/ 加上 7 個英數字，共 8 碼，例如 /ABC1234。", [backInv(), cancelBtn()], "手機條碼載具")];
  if (step === "vat") return [ask(head + "請輸入統一編號（8 位數字）。", [backInv(), cancelBtn()], "公司統編")];
  if (step === "company") return [ask(head + "請輸入公司抬頭。", [backInv(), cancelBtn()], "公司統編")];
  if (step === "donate") return [ask(head + "請輸入捐贈碼（3～7 位數字）。", [backInv(), cancelBtn()], "捐贈發票")];
  return confirmCard(base, u, d, note);
}

// ---------- 確認訂單 ----------
async function quote(u, d) {
  const c = await cartLines(u.user_id);
  const m = memberOf(u, c.subtotal);
  const memberDisc = Math.min(m?.discount || 0, c.subtotal);
  const fee = shippingFee(d.ship, c.subtotal - memberDisc);
  return { ...c, member: m, memberDisc, fee, total: Math.max(0, c.subtotal - memberDisc) + fee };
}
const shipText = (d) => (d.ship === "cvs" ? `${logistics.BRANDS[d.cvs?.brand]?.name || "超商"}取貨：${d.cvs?.name || ""}` : `宅配：${addrText(d)}`);
const invText = (d) => (d.inv === "mobile" ? `手機條碼 ${d.carrier}` : d.inv === "company" ? `統編 ${d.vat} ${d.company}` : d.inv === "donate" ? `捐贈（${d.donate}）` : INV.member);

async function confirmCard(base, u, d, note = "") {
  const q = await quote(u, d);
  if (!q.lines.length) {
    endCheckout(u.user_id);
    return [text("購物車是空的，去逛逛吧！", [qPb("商品分類", "a=cat")])];
  }
  const items = q.lines.map((l) => ({
    type: "box",
    layout: "horizontal",
    spacing: "sm",
    contents: [
      { type: "text", text: `${l.product.name} ×${l.qty}`, size: "xs", color: "#555555", wrap: true, flex: 7 },
      { type: "text", text: money(l.subtotal), size: "xs", align: "end", flex: 3 },
    ],
  }));
  const body = [
    { type: "text", text: "確認訂單", weight: "bold", size: "lg" },
    { type: "box", layout: "vertical", spacing: "xs", margin: "md", contents: items },
    { type: "separator", margin: "md" },
    {
      type: "box",
      layout: "vertical",
      spacing: "xs",
      margin: "md",
      contents: [amountRow("小計", money(q.subtotal)), ...(q.memberDisc ? [amountRow(`${q.member.name}折扣`, "-" + money(q.memberDisc), { color: BRAND })] : []), amountRow("運費", q.fee ? money(q.fee) : "免運"), amountRow("應付金額", money(q.total), { bold: true, color: PRICE })],
    },
    { type: "separator", margin: "md" },
    {
      type: "box",
      layout: "vertical",
      spacing: "xs",
      margin: "md",
      contents: [row("收件人", `${d.name}　${d.phone}`), row("Email", d.email), row("配送", shipText(d)), row("發票", invText(d)), row("付款", "銀行匯款（下單後顯示帳號）")],
    },
    { type: "text", text: "按「確認下單」表示您已閱讀並同意購物須知與退換貨政策。", size: "xxs", color: "#888888", wrap: true, margin: "md" },
  ];
  const out = [];
  if (note) out.push(text(note));
  out.push({
    type: "flex",
    altText: `確認訂單：應付 ${money(q.total)}`,
    contents: {
      type: "bubble",
      size: "mega",
      body: { type: "box", layout: "vertical", contents: body },
      footer: {
        type: "box",
        layout: "vertical",
        spacing: "sm",
        contents: [
          pb("確認下單", `a=co_place&t=${q.total}`),
          { type: "box", layout: "horizontal", spacing: "sm", contents: [pb("修改資料", "a=co_editmenu", "secondary"), pb("取消", "a=co_cancel", "secondary")] },
          { type: "box", layout: "horizontal", spacing: "sm", contents: [uriBtn("購物須知", `${base}/shopping-guide`, "link"), uriBtn("退換貨政策", `${base}/return-policy`, "link")] },
        ],
      },
    },
  });
  return out;
}

// ---------- 下單 ----------
async function place(base, u, shownTotal) {
  const d = draftOf(u.user_id);
  if (!d) {
    const o = get("SELECT name FROM orders WHERE line_user_id = ? AND created_at >= datetime('now','localtime','-10 minutes') ORDER BY id DESC LIMIT 1", u.user_id);
    return [text(o ? `訂單 ${o.name} 已經成立，不用再按一次。` : "沒有進行中的結帳，請從購物車重新結帳。", [qPb("看購物車", "a=cart")])];
  }
  if (nextStep(d) !== "confirm") return prompt(base, u, d);
  if (!payments.paymentOptions()[PAY]) return [text("目前聊天室暫時無法下單，請聯絡客服。", [qPb("客服中心", "a=cs")])];
  if (d.ship === "cvs" && !logistics.brands().some((b) => b.code === d.cvs?.brand)) return prompt(base, u, { ...d, ship: null, cvs: null }, "這個超商目前不能取貨，請重新選擇配送方式。");
  const q = await quote(u, d);
  if (!q.lines.length) return confirmCard(base, u, d);
  // 價格、運費或會員折扣在確認後有變：重新確認，不直接用舊金額下單
  if (Number(shownTotal) !== q.total) return confirmCard(base, u, d, "商品價格或運費有更新，請再確認一次金額。");
  // 以下到建立訂單之前沒有 await：同一位客人連按兩次時，第二次會找不到草稿
  if (!draftOf(u.user_id)) return [text("訂單處理中，請稍候。")];
  run("DELETE FROM line_checkout WHERE user_id = ?", u.user_id);
  let order;
  try {
    order = store.createOrder({
      customer: { name: d.name, email: d.email, phone: d.phone, zip: d.ship === "home" ? d.zip : "", city: d.ship === "home" ? d.city : "", street: d.ship === "home" ? d.street : "", cvsStore: d.ship === "cvs" ? logistics.storeLabel(d.cvs.brand, d.cvs.name) : "" },
      lines: q.lines,
      shipping: { code: d.ship, fee: q.fee },
      payment: { code: PAY },
      invoice: { code: d.inv, detail: d.inv === "mobile" ? d.carrier : d.inv === "donate" ? d.donate : "", vat: d.inv === "company" ? d.vat : "", companyName: d.inv === "company" ? d.company : "" },
      note: "",
      customerId: u.customer_id || null,
      source: null,
      coupon: null,
      member: q.member ? { discount: q.memberDisc, level: q.member.name } : null,
    });
  } catch (e) {
    saveDraft(u.user_id, d);
    if (e instanceof store.StockError) return [text(e.message + "，請調整購物車後再結帳。", [qPb("看購物車", "a=cart")])];
    throw e;
  }
  run("UPDATE orders SET line_user_id = ? WHERE id = ?", u.user_id, order.id);
  if (d.ship === "cvs") run("UPDATE orders SET cvs_brand = ?, cvs_store_id = ?, cvs_address = ?, carrier = ? WHERE id = ?", d.cvs.brand, d.cvs.id, d.cvs.address || "", logistics.BRANDS[d.cvs.brand].carrier, order.id);
  run("DELETE FROM line_carts WHERE user_id = ?", u.user_id);
  endCheckout(u.user_id);
  mailer.notify("order_created", order.id);
  mailer.notify("admin_new_order", order.id);
  return doneCard(store.getOrder(order.id));
}

function doneCard(o) {
  const s = settings();
  return [
    {
      type: "flex",
      altText: `訂單 ${o.name} 已成立，應付 ${money(o.total)}`,
      contents: {
        type: "bubble",
        size: "mega",
        body: {
          type: "box",
          layout: "vertical",
          spacing: "sm",
          contents: [
            { type: "text", text: "✓ 訂單已成立", weight: "bold", size: "lg", color: BRAND },
            row("訂單編號", o.name, { bold: true }),
            row("應付金額", money(o.total), { bold: true, color: PRICE }),
            { type: "separator", margin: "md" },
            { type: "text", text: "匯款資訊", weight: "bold", size: "sm", margin: "md" },
            { type: "text", text: String(s.bank_info || "請聯絡客服取得匯款帳號"), size: "sm", wrap: true, color: "#333333" },
            { type: "text", text: `請在 ${s.payment_deadline_days || 3} 天內匯款 ${money(o.total)}，匯款後請按下方「匯款後按這裡回報」，我們確認入帳後就會出貨，並在這裡通知您。逾期未付款的訂單將會取消。`, size: "xs", color: "#666666", wrap: true, margin: "md" },
            { type: "text", text: `訂單明細已寄到 ${o.email}。`, size: "xs", color: "#666666", wrap: true },
          ],
        },
        footer: { type: "box", layout: "vertical", spacing: "sm", contents: [pb("匯款後按這裡回報", `a=rep&id=${o.id}`), pb("訂單明細", `a=od&id=${o.id}`, "secondary")] },
      },
      quickReply: quick([qPb("訂單查詢", "a=orders"), qPb("繼續逛", "a=cat"), qPb("客服中心", "a=cs")]),
    },
  ];
}

// ---------- 按鈕事件 ----------
async function onPostback(base, u, a, p) {
  if (a === "add") return addToCart(u, p.get("id"));
  if (a === "cart") return cartView(u);
  if (a === "qty") return setQty(u, p.get("id"), Math.max(-1, Math.min(1, Number(p.get("d")) || 0)));
  if (a === "co") {
    const c = await cartLines(u.user_id);
    if (!c.lines.length) return [text("購物車是空的，去逛逛吧！", [qPb("商品分類", "a=cat")])];
    const old = draftOf(u.user_id);
    if (old && old.pre) return prompt(base, u, old);
    return prompt(base, u, autofill({ pre: prefill(u) }));
  }
  const d = draftOf(u.user_id);
  if (a === "co_place") return place(base, u, p.get("t"));
  if (!d) return [text("結帳已經結束或逾時，請從購物車重新結帳。", [qPb("看購物車", "a=cart")])];
  if (a === "co_cancel") {
    endCheckout(u.user_id);
    return [text("已取消結帳，購物車的商品還在。", [qPb("看購物車", "a=cart"), qPb("繼續逛", "a=cat")])];
  }
  if (a === "co_use") {
    const f = p.get("f");
    const pre = d.pre || {};
    if (f === "addr" && pre.street) Object.assign(d, { zip: pre.zip || "", city: pre.city || "", street: pre.street });
    else if (f === "inv" && pre.inv) Object.assign(d, { inv: pre.inv, carrier: pre.carrier || "", vat: pre.vat || "", company: pre.company || "", donate: pre.donate || "" });
    else if (["name", "phone", "email"].includes(f) && pre[f]) d[f] = pre[f];
    return prompt(base, u, d);
  }
  if (a === "co_ship") {
    const m = p.get("m");
    if (m === "cvs") {
      const b = p.get("b");
      if (!logistics.brands().some((x) => x.code === b)) return prompt(base, u, d);
      Object.assign(d, { ship: "cvs", brand: b, cvs: null });
    } else if (m === "home") {
      Object.assign(d, { ship: "home", brand: null, cvs: null });
      const pre = d.pre || {};
      if (pre.street && pre.city && !d.skip_addr && !d.street) Object.assign(d, { zip: pre.zip || "", city: pre.city, street: pre.street });
    }
    return prompt(base, u, d);
  }
  if (a === "co_cvs") {
    if (!d.cvs) return [text("還沒有選到門市。請按「開啟門市地圖」選好門市，再按「選好了，下一步」。", [qPb("換配送方式", "a=co_edit&f=ship"), cancelQ()])];
    return prompt(base, u, d, `已選擇門市：${logistics.storeLabel(d.cvs.brand, d.cvs.name)}`);
  }
  if (a === "co_inv") {
    const t = p.get("t");
    if (!INV[t]) return prompt(base, u, d);
    Object.assign(d, { inv: t, carrier: "", vat: "", company: "", donate: "" });
    // 捐贈：直接捐給後台設定的單位，不用客人輸入
    if (t === "donate" && loveCode()) d.donate = loveCode();
    return prompt(base, u, d);
  }
  if (a === "co_love") {
    if (d.inv === "donate" && loveCode()) d.donate = loveCode();
    return prompt(base, u, d);
  }
  if (a === "co_editmenu") {
    return [
      text("要修改哪一項？", [
        qPb("收件人姓名", "a=co_edit&f=name"),
        qPb("手機", "a=co_edit&f=phone"),
        qPb("Email", "a=co_edit&f=email"),
        qPb("配送方式", "a=co_edit&f=ship"),
        qPb("發票", "a=co_edit&f=inv"),
        qPb(nextStep(d) === "confirm" ? "回到確認訂單" : "繼續結帳", "a=co_back"),
      ]),
    ];
  }
  if (a === "co_back") return prompt(base, u, d);
  if (a === "co_edit") {
    const f = p.get("f");
    if (f === "ship") Object.assign(d, { ship: null, brand: null, cvs: null, street: "", zip: "", city: "", skip_addr: true });
    else if (f === "inv") Object.assign(d, { inv: null, carrier: "", vat: "", company: "", donate: "", skip_inv: true });
    else if (["name", "phone", "email"].includes(f)) Object.assign(d, { [f]: "", ["skip_" + f]: true });
    return prompt(base, u, d);
  }
  return null;
}

// ---------- 結帳中打字 ----------
async function onText(base, u, input) {
  const d = draftOf(u.user_id);
  if (!d) {
    setState(u.user_id, null);
    return null;
  }
  const t = String(input || "").trim();
  const step = nextStep(d);
  if (/^(取消|取消結帳)$/.test(t)) return onPostback(base, u, "co_cancel", new URLSearchParams());
  if (step === "name") {
    if ([...t].length < 2 || [...t].length > 20 || /[0-9@<>]/.test(t)) return prompt(base, u, d, "姓名請輸入 2～20 個字，不要有數字或符號。");
    d.name = t;
  } else if (step === "phone") {
    const ph = t.replace(/[\s-]/g, "").replace(/^\+886/, "0");
    if (!/^09\d{8}$/.test(ph)) return prompt(base, u, d, "手機號碼格式不對，請輸入 09 開頭共 10 碼。");
    d.phone = ph;
  } else if (step === "email") {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t) || t.length > 120) return prompt(base, u, d, "Email 格式不對，請再輸入一次。");
    d.email = t.toLowerCase();
  } else if (step === "addr") {
    const a = parseAddress(t);
    if (!a) return prompt(base, u, d, "地址要從縣市開始寫，例如「臺北市中正區重慶南路一段122號」。");
    Object.assign(d, a);
  } else if (step === "carrier") {
    const c = t.toUpperCase().replace(/\s+/g, "");
    if (!/^\/[0-9A-Z.+-]{7}$/.test(c)) return prompt(base, u, d, "手機條碼是 / 開頭共 8 碼，請再輸入一次。");
    const chk = await invoice.checkCarrier("mobile", c);
    if (!chk.ok) return prompt(base, u, d, chk.error || "查不到這個手機條碼。");
    d.carrier = c;
  } else if (step === "vat") {
    if (!/^\d{8}$/.test(t)) return prompt(base, u, d, "統一編號是 8 位數字，請再輸入一次。");
    d.vat = t;
  } else if (step === "company") {
    if ([...t].length < 2 || [...t].length > 60) return prompt(base, u, d, "請輸入公司抬頭（2～60 個字）。");
    d.company = t;
  } else if (step === "donate") {
    if (!/^\d{3,7}$/.test(t)) return prompt(base, u, d, "捐贈碼是 3～7 位數字，請再輸入一次。");
    const chk = await invoice.checkCarrier("donate", t);
    if (!chk.ok) return prompt(base, u, d, chk.error || "查不到這個捐贈碼。");
    d.donate = t;
  } else {
    // 選擇題（配送、發票、選門市、確認）：打字就再顯示一次選項
    return prompt(base, u, d, "請點下方的按鈕選擇。");
  }
  return prompt(base, u, d);
}

// ---------- 選門市頁（LINE 內建瀏覽器） ----------
const tokenRow = (t) => (/^[a-f0-9]{20}$/.test(String(t || "")) ? get("SELECT * FROM line_cvs_tokens WHERE token = ? AND created_at > ?", t, Date.now() - 3600e3) : null);
logistics.onPickRedirect((token) => (tokenRow(token) ? `/line/cvs/done?t=${token}` : null));

const pages = express.Router();
pages.get("/line/cvs", (req, res) => {
  const r = tokenRow(req.query.t);
  const d = r && draftOf(r.user_id);
  if (!r || !d || d.ship !== "cvs" || !logistics.BRANDS[d.brand]) return res.status(400).render("pages/line-cvs", { title: "選擇取貨門市", ok: false, pick: null, back: oaLink() });
  const brand = d.brand;
  const base = `${req.protocol}://${req.get("host")}`;
  const back = { url: `/line/cvs/done?t=${r.token}`, label: "不選了，回到 LINE" };
  const form = logistics.mapForm({ brand, token: r.token, baseUrl: base, mobile: true });
  if (form) return res.render("pages/cvs-map", { title: "選擇取貨門市", form, brand: logistics.BRANDS[brand], token: r.token, stores: null, back });
  res.render("pages/cvs-map", { title: "選擇取貨門市（模擬）", form: null, brand: { code: brand, ...logistics.BRANDS[brand] }, token: r.token, stores: logistics.SAMPLE_STORES[brand] || [], back });
});
pages.get("/line/cvs/done", (req, res) => {
  const r = tokenRow(req.query.t);
  const d = r && draftOf(r.user_id);
  if (!r || !d) return res.status(400).render("pages/line-cvs", { title: "選擇取貨門市", ok: false, pick: null, back: oaLink() });
  const pick = logistics.takePick(r.token);
  if (pick && pick.brand === d.brand && logistics.brands().some((b) => b.code === pick.brand)) {
    d.cvs = { brand: pick.brand, id: pick.id, name: pick.name, address: pick.address };
    saveDraft(r.user_id, d);
  }
  res.render("pages/line-cvs", { title: "選擇取貨門市", ok: Boolean(d.cvs), pick: d.cvs ? { label: logistics.storeLabel(d.cvs.brand, d.cvs.name), address: d.cvs.address } : null, back: oaLink() });
});
function oaLink() {
  const id = settings().line_basic_id;
  return id ? `https://line.me/R/oaMessage/${encodeURIComponent(id)}/` : "";
}

function clearCart(uid) {
  run("DELETE FROM line_carts WHERE user_id = ?", uid);
}

module.exports = { init, onPostback, onText, cartView, addToCart, pages, parseAddress, prefill, clearCart, endCheckout, nextStep, FIELDS };
