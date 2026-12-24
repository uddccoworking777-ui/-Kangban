// LINE 聊天室商店：訂單查詢、匯款回報、確認收款通知（第 4 步）
// - 只看得到自己的訂單：在 LINE 下的單（line_user_id），或連結的網站會員的訂單
// - 確認收款通知：後台把 LINE 訂單改成「已付款」時，主動推播一則訊息（只推一次）
const crypto = require("crypto");
const { db, get, all, run, settings } = require("./db");
const store = require("./store");
const shipping = require("./shipping");
const mailer = require("./mailer");
const { PAYMENTS } = require("./constants");

db.exec("CREATE TABLE IF NOT EXISTS line_report_draft (user_id TEXT PRIMARY KEY, order_id INTEGER NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL)");
if (!db.prepare("PRAGMA table_info(orders)").all().some((c) => c.name === "line_paid_push")) db.exec("ALTER TABLE orders ADD COLUMN line_paid_push TEXT");

const BRAND = "#2f6b55";
const PRICE = "#c8402a";
const money = (n) => "NT$" + Math.round(Number(n) || 0).toLocaleString("en-US");
const cut = (s, n) => {
  const a = [...String(s || "")];
  return a.length > n ? a.slice(0, n - 1).join("") + "…" : a.join("");
};
const pb = (label, data, style = "primary") => ({ type: "button", style, height: "sm", ...(style === "primary" ? { color: BRAND } : {}), action: { type: "postback", label: cut(label, 20), data } });
const uriBtn = (label, uri) => ({ type: "button", style: "secondary", height: "sm", action: { type: "uri", label: cut(label, 20), uri } });
const qPb = (label, data) => ({ type: "action", action: { type: "postback", label: cut(label, 20), data } });
const quick = (items) => ({ items: items.filter(Boolean).slice(0, 13) });
const text = (t, q) => ({ type: "text", text: cut(t, 4900), ...(q ? { quickReply: quick(q) } : {}) });
const row = (label, value, opt = {}) => ({
  type: "box",
  layout: "baseline",
  spacing: "sm",
  contents: [
    { type: "text", text: label, size: "xs", color: "#888888", flex: 3 },
    { type: "text", text: String(value || "—"), size: "xs", color: opt.color || "#333333", wrap: true, flex: 7, ...(opt.bold ? { weight: "bold" } : {}) },
  ],
});

// ---------- 權限 ----------
function owns(u, o) {
  if (!o || o.imported_at) return false;
  return o.line_user_id === u.user_id || (Boolean(u.customer_id) && o.customer_id === u.customer_id);
}
function myOrders(u, limit = 10) {
  return all(
    `SELECT * FROM orders WHERE imported_at IS NULL AND (line_user_id = ? OR (? IS NOT NULL AND customer_id = ?)) ORDER BY id DESC LIMIT ?`,
    u.user_id,
    u.customer_id || null,
    u.customer_id || null,
    limit
  );
}
const canReport = (o) => o.payment_method === "atm" && o.payment_status === "unpaid" && o.status !== "cancelled";
const reportOf = (o) => {
  try {
    return JSON.parse(o.transfer_report || "null");
  } catch {
    return null;
  }
};

// 顧客看得懂的狀態
function statusText(o) {
  if (o.status === "cancelled") return { t: "已取消", c: "#999999" };
  if (o.status === "completed") return { t: "已完成", c: BRAND };
  if (o.status === "shipped") return { t: "已出貨", c: BRAND };
  if (o.payment_status === "paid" || o.status === "paid") return { t: "已付款・準備出貨", c: BRAND };
  if (o.payment_method === "cod") return { t: "準備出貨（取貨付款）", c: BRAND };
  if (o.payment_method === "atm") return reportOf(o) ? { t: "已回報匯款・確認中", c: "#e8a33d" } : { t: "等待匯款", c: PRICE };
  return { t: "等待付款", c: PRICE };
}
const shipText = (o) => (o.shipping_method === "cvs" ? `超商取貨：${o.cvs_store || ""}` : `宅配：${[o.zip, o.city, o.street].filter(Boolean).join(" ")}`);

// ---------- 訂單列表 ----------
function orderBubble(o) {
  const items = all("SELECT name, qty FROM order_items WHERE order_id = ? ORDER BY id", o.id);
  const st = statusText(o);
  const body = [
    { type: "box", layout: "horizontal", contents: [{ type: "text", text: o.name, weight: "bold", size: "md" }, { type: "text", text: String(o.created_at || "").slice(0, 10), size: "xs", color: "#888888", align: "end", gravity: "center" }] },
    { type: "text", text: st.t, size: "sm", weight: "bold", color: st.c },
    { type: "separator", margin: "sm" },
    ...items.slice(0, 3).map((i) => ({ type: "text", text: `${i.name} ×${i.qty}`, size: "xs", color: "#555555", wrap: true, maxLines: 2 })),
    ...(items.length > 3 ? [{ type: "text", text: `…等 ${items.length} 項商品`, size: "xs", color: "#888888" }] : []),
    { type: "separator", margin: "sm" },
    { type: "box", layout: "horizontal", margin: "sm", contents: [{ type: "text", text: "合計", size: "sm", color: "#666666" }, { type: "text", text: money(o.total), size: "sm", weight: "bold", color: PRICE, align: "end" }] },
  ];
  const footer = [pb("訂單明細", `a=od&id=${o.id}`, "secondary")];
  if (canReport(o)) footer.unshift(pb(reportOf(o) ? "修改匯款回報" : "回報匯款", `a=rep&id=${o.id}`));
  const tr = shipping.trackInfo(o);
  if (tr && tr.url && ["shipped", "completed"].includes(o.status)) footer.push(uriBtn("查詢物流", tr.url));
  return { type: "bubble", size: "kilo", body: { type: "box", layout: "vertical", spacing: "xs", contents: body }, footer: { type: "box", layout: "vertical", spacing: "sm", contents: footer } };
}
function orderList(u) {
  const list = myOrders(u, 10);
  if (!list.length) {
    const hint = u.customer_id ? "" : "\n在網站下的訂單，連結網站帳號後也能在這裡查詢（點選單「會員中心」）。";
    return [text("目前沒有訂單。" + hint, [qPb("商品分類", "a=cat"), qPb("會員中心", "a=member")])];
  }
  return [
    { type: "text", text: `最近 ${list.length} 筆訂單${list.length === 10 ? "（只顯示最近 10 筆）" : ""}` },
    { type: "flex", altText: `我的訂單（${list.length} 筆）`, contents: { type: "carousel", contents: list.map(orderBubble) }, quickReply: quick([qPb("商品分類", "a=cat"), qPb("客服中心", "a=cs")]) },
  ];
}

// ---------- 訂單明細 ----------
function orderDetail(u, id) {
  const o = store.getOrder(Number(id));
  if (!owns(u, o)) return [text("找不到這筆訂單。", [qPb("訂單查詢", "a=orders")])];
  const st = statusText(o);
  const s = settings();
  const items = o.items.map((i) => ({
    type: "box",
    layout: "horizontal",
    spacing: "sm",
    contents: [
      { type: "text", text: `${i.name} ×${i.qty}`, size: "xs", color: "#555555", wrap: true, flex: 7 },
      { type: "text", text: money(i.subtotal), size: "xs", align: "end", flex: 3 },
    ],
  }));
  const amt = (l, v, opt = {}) => ({ type: "box", layout: "horizontal", contents: [{ type: "text", text: l, size: "xs", color: "#666666" }, { type: "text", text: v, size: "xs", align: "end", ...opt }] });
  const body = [
    { type: "text", text: `訂單 ${o.name}`, weight: "bold", size: "lg" },
    { type: "text", text: st.t, size: "sm", weight: "bold", color: st.c },
    { type: "text", text: `下單時間 ${String(o.created_at || "").slice(0, 16)}`, size: "xxs", color: "#888888" },
    { type: "separator", margin: "md" },
    { type: "box", layout: "vertical", spacing: "xs", margin: "md", contents: items },
    { type: "separator", margin: "md" },
    {
      type: "box",
      layout: "vertical",
      spacing: "xs",
      margin: "md",
      contents: [
        amt("小計", money(o.subtotal)),
        ...(o.member_discount ? [amt(`${o.member_level || "會員"}折扣`, "-" + money(o.member_discount), { color: BRAND })] : []),
        ...(o.discount ? [amt(`折價券 ${o.coupon_code || ""}`, "-" + money(o.discount), { color: BRAND })] : []),
        amt("運費", o.shipping_fee ? money(o.shipping_fee) : "免運"),
        { type: "box", layout: "horizontal", contents: [{ type: "text", text: "合計", size: "sm", weight: "bold" }, { type: "text", text: money(o.total), size: "sm", weight: "bold", color: PRICE, align: "end" }] },
      ],
    },
    { type: "separator", margin: "md" },
    {
      type: "box",
      layout: "vertical",
      spacing: "xs",
      margin: "md",
      contents: [
        row("收件人", `${o.customer_name}　${o.phone || ""}`),
        row("配送", shipText(o)),
        row("付款", PAYMENTS[o.payment_method] ? PAYMENTS[o.payment_method].replace(/（.*）/, "") : o.payment_method),
        ...(o.tracking_number ? [row("物流單號", o.tracking_number)] : []),
        ...(o.invoice_no && o.invoice_status === "issued" ? [row("發票", `${o.invoice_no}${o.invoice_sim ? "（模擬）" : ""}`)] : []),
      ],
    },
  ];
  const rep = reportOf(o);
  if (canReport(o)) {
    body.push(
      { type: "separator", margin: "md" },
      { type: "text", text: "匯款資訊", weight: "bold", size: "sm", margin: "md" },
      { type: "text", text: String(s.bank_info || "請聯絡客服取得匯款帳號"), size: "xs", wrap: true },
      { type: "text", text: rep ? `已回報：後五碼 ${rep.last5}，金額 ${money(rep.amount)}${rep.date ? "，" + rep.date : ""}，等待確認入帳。` : `請在 ${s.payment_deadline_days || 3} 天內匯款 ${money(o.total)}，匯款後按「回報匯款」。`, size: "xs", color: rep ? "#e8a33d" : "#666666", wrap: true, margin: "sm" }
    );
  }
  if (o.status === "cancelled" && o.cancel_reason) body.push({ type: "text", text: `取消原因：${o.cancel_reason}`, size: "xs", color: "#999999", wrap: true, margin: "md" });
  const footer = [];
  if (canReport(o)) footer.push(pb(rep ? "修改匯款回報" : "回報匯款", `a=rep&id=${o.id}`));
  const tr = shipping.trackInfo(o);
  if (tr && tr.url && ["shipped", "completed"].includes(o.status)) footer.push(uriBtn("查詢物流", tr.url));
  footer.push(pb("回訂單列表", "a=orders", "secondary"));
  const out = [{ type: "flex", altText: `訂單 ${o.name}：${st.t}`, contents: { type: "bubble", size: "mega", body: { type: "box", layout: "vertical", contents: body }, footer: { type: "box", layout: "vertical", spacing: "sm", contents: footer } } }];
  if (tr && !tr.direct && ["shipped", "completed"].includes(o.status)) out.push(text(`物流單號：${tr.no}\n（${tr.carrier} 查詢頁要自己貼上單號，長按這則訊息可以複製）`));
  return out;
}

// ---------- 匯款回報（一問一答） ----------
const repDraft = (uid) => {
  const r = get("SELECT * FROM line_report_draft WHERE user_id = ?", uid);
  if (!r) return null;
  try {
    return { orderId: r.order_id, ...JSON.parse(r.data) };
  } catch {
    return null;
  }
};
const saveRep = (uid, d) => run("INSERT INTO line_report_draft (user_id, order_id, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET order_id = excluded.order_id, data = excluded.data, updated_at = excluded.updated_at", uid, d.orderId, JSON.stringify({ last5: d.last5 || "", amount: d.amount || 0 }), Date.now());
const endRep = (uid) => {
  run("DELETE FROM line_report_draft WHERE user_id = ?", uid);
  run("UPDATE line_users SET state = NULL WHERE user_id = ?", uid);
};
const twDate = (offsetDays = 0) => new Date(Date.now() + 8 * 3600e3 - offsetDays * 86400e3).toISOString().slice(0, 10);
const cancelRep = () => qPb("取消回報", "a=rep_cancel");

function repPrompt(u, d, note = "") {
  const o = store.getOrder(d.orderId);
  run("UPDATE line_users SET state = 'rep' WHERE user_id = ?", u.user_id);
  saveRep(u.user_id, d);
  const head = (note ? note + "\n\n" : "") + `回報匯款：訂單 ${o.name}（應付 ${money(o.total)}）\n`;
  if (!d.last5) return [text(head + "1/3 請輸入匯款帳號的後五碼（5 位數字）。", [cancelRep()])];
  if (!d.amount) return [text(head + "2/3 請輸入匯款金額，或按下方按鈕。", [qPb(`${money(o.total)}（訂單金額）`, `a=rep_amt&v=${Math.round(o.total)}`), cancelRep()])];
  return [text(head + "3/3 匯款日期？", [qPb(`今天 ${twDate(0).slice(5)}`, `a=rep_date&v=${twDate(0)}`), qPb(`昨天 ${twDate(1).slice(5)}`, `a=rep_date&v=${twDate(1)}`), qPb(`前天 ${twDate(2).slice(5)}`, `a=rep_date&v=${twDate(2)}`), cancelRep()])];
}
function startReport(u, id) {
  const o = store.getOrder(Number(id));
  if (!owns(u, o)) return [text("找不到這筆訂單。", [qPb("訂單查詢", "a=orders")])];
  if (!canReport(o)) return [text(o.payment_status === "paid" ? `訂單 ${o.name} 已確認收款，不用再回報。` : `訂單 ${o.name} 目前不能回報匯款。`, [qPb("訂單查詢", "a=orders")])];
  return repPrompt(u, { orderId: o.id });
}
function finishReport(u, d, date) {
  const o = store.getOrder(d.orderId);
  endRep(u.user_id);
  if (!owns(u, o) || !canReport(o)) return [text("這筆訂單目前不能回報匯款。", [qPb("訂單查詢", "a=orders")])];
  const report = { last5: d.last5, amount: Math.round(Number(d.amount) || o.total), date: /^\d{4}-\d{2}-\d{2}$/.test(date || "") ? date : "", note: "LINE 聊天室回報", at: new Date().toISOString() };
  store.saveTransferReport(o, report);
  mailer.notify("admin_transfer", o.id, { report });
  const diff = report.amount !== Math.round(o.total) ? `\n⚠ 回報金額和訂單金額 ${money(o.total)} 不同，如有疑問客服會和您聯絡。` : "";
  return [text(`已收到匯款回報 ✓\n訂單 ${o.name}\n後五碼 ${report.last5}・金額 ${money(report.amount)}${report.date ? "・" + report.date : ""}${diff}\n\n我們確認入帳後，會在這裡通知您。`, [qPb("訂單查詢", "a=orders"), qPb("繼續逛", "a=cat")])];
}

async function onPostback(u, a, p) {
  if (a === "orders") return orderList(u);
  if (a === "od") return orderDetail(u, p.get("id"));
  if (a === "rep") return startReport(u, p.get("id"));
  if (!/^rep_/.test(a || "")) return null;
  const d = repDraft(u.user_id);
  if (!d) return [text("匯款回報已結束或逾時，請從「訂單查詢」重新回報。", [qPb("訂單查詢", "a=orders")])];
  if (a === "rep_cancel") {
    endRep(u.user_id);
    return [text("已取消匯款回報。", [qPb("訂單查詢", "a=orders")])];
  }
  if (a === "rep_amt") {
    if (!d.last5) return repPrompt(u, d);
    d.amount = Math.round(Number(p.get("v")) || 0);
    return repPrompt(u, d);
  }
  if (a === "rep_date") {
    if (!d.last5 || !d.amount) return repPrompt(u, d);
    return finishReport(u, d, p.get("v"));
  }
  return null;
}

async function onText(u, input) {
  const d = repDraft(u.user_id);
  if (!d) {
    run("UPDATE line_users SET state = NULL WHERE user_id = ?", u.user_id);
    return null;
  }
  const t = String(input || "").trim().replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  if (/^(取消|取消回報)$/.test(t)) return onPostback(u, "rep_cancel", new URLSearchParams());
  if (!d.last5) {
    if (!/^\d{5}$/.test(t)) return repPrompt(u, d, "後五碼是 5 位數字，請再輸入一次。");
    d.last5 = t;
    return repPrompt(u, d);
  }
  if (!d.amount) {
    const n = Number(t.replace(/[,，\sNT$元]/gi, ""));
    if (!Number.isFinite(n) || n < 1 || n > 10000000) return repPrompt(u, d, "金額請輸入數字，例如 1200。");
    d.amount = Math.round(n);
    return repPrompt(u, d);
  }
  const m = t.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/) || t.match(/^(\d{1,2})[-/.](\d{1,2})$/);
  if (!m) return repPrompt(u, d, "請按下方按鈕選日期，或輸入像 12/24 這樣的日期。");
  const [y, mo, da] = m.length === 4 ? [m[1], m[2], m[3]] : [twDate(0).slice(0, 4), m[1], m[2]];
  const date = `${y}-${String(mo).padStart(2, "0")}-${String(da).padStart(2, "0")}`;
  if (Number.isNaN(Date.parse(date))) return repPrompt(u, d, "日期不正確，請再輸入一次。");
  return finishReport(u, d, date);
}

// ---------- 確認收款通知（主動推播，只發給在 LINE 下的單） ----------
let pushFn = null;
const init = (o) => (pushFn = o.push);
// 每筆訂單固定的重試代碼：同一筆訂單重送時 LINE 會回 409，不會重複發。
// 用訂單自己的隨機碼（access_token），資料重置後訂單編號重複也不會撞到舊訂單
const retryKey = (o) => {
  const h = crypto.createHash("sha256").update(`kangban-paid-${o.id}-${o.access_token || o.created_at}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
async function notifyPaid(orderId) {
  const o = store.getOrder(orderId);
  if (!o || !o.line_user_id || o.payment_status !== "paid" || o.line_paid_push || !pushFn) return false;
  // 先佔住，避免同時兩個請求都發
  const claim = run("UPDATE orders SET line_paid_push = 'sending' WHERE id = ? AND line_paid_push IS NULL", o.id);
  if (!claim.changes) return false;
  const s = settings();
  const msg = text(`✓ 已確認收款\n訂單 ${o.name}・${money(o.total)}\n\n我們會在 ${s.ship_days || "1–3"} 個工作天內出貨，出貨時會寄 Email 通知您。\n點「訂單查詢」可以隨時查看訂單進度。`, [qPb("訂單查詢", "a=orders"), qPb("繼續逛", "a=cat")]);
  try {
    await pushFn(o.line_user_id, [msg], retryKey(o));
    run("UPDATE orders SET line_paid_push = datetime('now','localtime') WHERE id = ?", o.id);
    run("INSERT INTO logs (admin_id, admin_name, action, detail) VALUES (NULL, '系統（LINE）', 'LINE 收款通知', ?)", `${o.name} 已在 LINE 聊天室通知顧客：已確認收款`);
    return true;
  } catch (e) {
    if (e.status === 409) {
      run("UPDATE orders SET line_paid_push = datetime('now','localtime') WHERE id = ?", o.id);
      return true;
    }
    run("UPDATE orders SET line_paid_push = NULL WHERE id = ?", o.id);
    run("INSERT INTO logs (admin_id, admin_name, action, detail) VALUES (NULL, '系統（LINE）', 'LINE 收款通知失敗', ?)", `${o.name}：${e.message}`);
    console.error("LINE 收款通知失敗：", e.message);
    return false;
  }
}

module.exports = { init, onPostback, onText, orderList, orderDetail, notifyPaid, owns, retryKey };
