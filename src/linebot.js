// LINE 官方帳號聊天室商店（Messaging API）
// 第 1 步：接收 LINE 訊息（驗證簽章）、圖文選單、網站帳號連結、客服暫停
// 金鑰只放環境變數：LINE_BOT_CHANNEL_SECRET、LINE_BOT_ACCESS_TOKEN
// 規格依 LINE Developers 官方文件：Messaging API reference、User account linking、Rich menus overview
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const express = require("express");
const { db, get, all, run, settings, saveSettings } = require("./db");
const members = require("./members");
const catalog = require("./linecatalog");
const linecart = require("./linecart");
const lineorders = require("./lineorders");
const ui = require("./lineui");

db.exec(`
CREATE TABLE IF NOT EXISTS line_users (
  user_id TEXT PRIMARY KEY, customer_id INTEGER, display_name TEXT,
  mode TEXT NOT NULL DEFAULT 'bot', human_until INTEGER, state TEXT, followed INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')), last_seen TEXT);
CREATE INDEX IF NOT EXISTS idx_line_users_customer ON line_users(customer_id);
CREATE TABLE IF NOT EXISTS line_link_nonces (nonce TEXT PRIMARY KEY, customer_id INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS line_webhook_events (event_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
`);

// 官方 API 網址（測試時可用環境變數換成假的 LINE 伺服器）
const API = () => (process.env.LINE_API_BASE || "https://api.line.me").replace(/\/+$/, "");
const DATA_API = () => (process.env.LINE_API_DATA_BASE || "https://api-data.line.me").replace(/\/+$/, "");
const ACCESS = () => (process.env.LINE_ACCESS_BASE || "https://access.line.me").replace(/\/+$/, "");

const config = () => {
  const secret = String(process.env.LINE_BOT_CHANNEL_SECRET || "").trim();
  const token = String(process.env.LINE_BOT_ACCESS_TOKEN || "").trim();
  return secret && token ? { secret, token } : null;
};
const ready = () => Boolean(config());

const HUMAN_HOURS = 12; // 按「客服中心」後，機器人暫停回覆這位客人的時間
const LINK_MINUTES = 10; // 帳號連結 nonce 有效時間（LINE 的 link token 也是 10 分鐘）

// 圖文選單：6 格（2500×1686），由左到右、由上到下
const MENU_W = 2500;
const MENU_H = 1686;
const MENU_ITEMS = [
  { a: "cat", label: "商品分類" },
  { a: "search", label: "商品搜尋", keyboard: true },
  { a: "cart", label: "購物車" },
  { a: "orders", label: "訂單查詢" },
  { a: "member", label: "會員中心" },
  { a: "cs", label: "客服中心" },
];
const DEFAULT_MENU_IMAGE = path.join(__dirname, "..", "public", "img", "line-richmenu.jpg");

// ---------- 小工具 ----------
let lastBase = "";
const siteBase = () => (settings().site_url || "").trim().replace(/\/+$/, "") || lastBase || "http://localhost:3000";

const parseIds = (v) =>
  String(v || "")
    .split(/[\s,，]+/)
    .map((s) => s.trim())
    .filter((s) => /^U[0-9a-f]{32}$/.test(s));
// 固定的測試人員（LINE userId 不是金鑰，可以寫在程式裡）：資料重置後也還在
const FIXED_TESTERS = [
  "U282fb1abe657859f13f7e36e67762faa", // 李昱緯
  "U2d7ef49c76b84184b10b695cf6ae7b7b",
];
// 注意：有測試名單時，機器人只回覆名單裡的人。所以固定名單只在測試網站（Render 服務 kangban-1）生效，
// 正式網站不會套用，避免正式上線後機器人不理一般客人。本機測試可設 LINE_FIXED_TESTERS=on
const isTestSite = () =>
  process.env.LINE_FIXED_TESTERS === "on" ||
  /^kangban-1$/.test(process.env.RENDER_SERVICE_NAME || "") ||
  /^kangban-1\.onrender\.com$/.test(process.env.RENDER_EXTERNAL_HOSTNAME || "");
// 環境變數 LINE_TESTERS 的名單＋固定名單（只有測試網站）：主機重新啟動、資料重置後也還在
const envTesters = () => [...new Set([...(isTestSite() ? FIXED_TESTERS : []), ...parseIds(process.env.LINE_TESTERS)])];
function testers() {
  return [...new Set([...envTesters(), ...parseIds(settings().line_testers)])];
}
const allowed = (userId) => {
  const t = testers();
  return !t.length || t.includes(userId);
};

function verifySignature(rawBody, signature, secret) {
  if (!signature) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest();
  let got;
  try {
    got = Buffer.from(String(signature), "base64");
  } catch {
    return false;
  }
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

async function api(method, url, body, { contentType = "application/json", raw = false, headers: extra = {} } = {}) {
  const cfg = config();
  if (!cfg) throw new Error("尚未設定 LINE 官方帳號金鑰");
  const headers = { Authorization: `Bearer ${cfg.token}`, ...extra };
  if (body !== undefined) headers["Content-Type"] = contentType;
  const res = await fetch(url, { method, headers, body: body === undefined ? undefined : raw ? body : JSON.stringify(body) });
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { message: text };
  }
  if (!res.ok) {
    const err = new Error(`LINE API ${res.status}：${data.message || "錯誤"}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

async function reply(replyToken, messages) {
  if (!replyToken) return;
  const list = (Array.isArray(messages) ? messages : [messages]).slice(0, 5).map((m) => (typeof m === "string" ? { type: "text", text: m.slice(0, 5000) } : m));
  try {
    await api("POST", `${API()}/v2/bot/message/reply`, { replyToken, messages: list });
  } catch (e) {
    console.error("LINE 回覆失敗：", e.message);
  }
}

// ---------- 使用者 ----------
function userRow(userId) {
  let u = get("SELECT * FROM line_users WHERE user_id = ?", userId);
  if (!u) {
    run("INSERT INTO line_users (user_id) VALUES (?)", userId);
    u = get("SELECT * FROM line_users WHERE user_id = ?", userId);
  }
  // 同一個 Provider 下，網站「LINE 快速登入」拿到的 ID 跟官方帳號的一樣，可以直接認出會員
  if (!u.customer_id) {
    const c = get("SELECT id FROM customers WHERE line_sub = ?", userId);
    if (c) {
      linkCustomer(userId, c.id);
      u.customer_id = c.id;
    }
  }
  return u;
}
function touch(userId) {
  run("UPDATE line_users SET last_seen = datetime('now','localtime'), followed = 1 WHERE user_id = ?", userId);
}
async function fetchName(userId) {
  try {
    const p = await api("GET", `${API()}/v2/bot/profile/${encodeURIComponent(userId)}`);
    if (p.displayName) run("UPDATE line_users SET display_name = ? WHERE user_id = ?", String(p.displayName).slice(0, 80), userId);
  } catch (e) {
    console.error("取得 LINE 名稱失敗：", e.message);
  }
}
function linkCustomer(userId, customerId) {
  // 一個網站帳號只連一個 LINE；一個 LINE 只連一個網站帳號
  run("UPDATE line_users SET customer_id = NULL WHERE customer_id = ? AND user_id != ?", customerId, userId);
  run("UPDATE line_users SET customer_id = ? WHERE user_id = ?", customerId, userId);
}
function unlinkCustomer(userId) {
  run("UPDATE line_users SET customer_id = NULL WHERE user_id = ?", userId);
}
const customerOf = (u) => (u && u.customer_id ? get("SELECT id, name, email, line_sub FROM customers WHERE id = ?", u.customer_id) : null);
const maskEmail = (e) => String(e || "").replace(/^(.{2})[^@]*(@.*)$/, "$1***$2");

// ---------- 帳號連結（官方流程：link token → 我們的登入頁 → nonce → accountLink 事件） ----------
function createNonce(customerId) {
  run("DELETE FROM line_link_nonces WHERE expires_at < ?", Date.now());
  const nonce = crypto.randomBytes(24).toString("base64url");
  run("INSERT INTO line_link_nonces (nonce, customer_id, expires_at) VALUES (?, ?, ?)", nonce, customerId, Date.now() + LINK_MINUTES * 60 * 1000);
  return nonce;
}
function useNonce(nonce) {
  const r = get("SELECT * FROM line_link_nonces WHERE nonce = ?", String(nonce || ""));
  if (!r) return null;
  run("DELETE FROM line_link_nonces WHERE nonce = ?", r.nonce);
  return r.expires_at >= Date.now() ? r.customer_id : null;
}
const accountLinkUrl = (linkToken, nonce) => `${ACCESS()}/dialog/bot/accountLink?linkToken=${encodeURIComponent(linkToken)}&nonce=${encodeURIComponent(nonce)}`;

// ---------- 訊息樣板 ----------
const btn = (label, data, style = "primary") => ({ type: "button", style, height: "sm", color: style === "primary" ? "#2f6b55" : undefined, action: { type: "postback", label, data } });
const uriBtn = (label, uri) => ({ type: "button", style: "primary", height: "sm", color: "#2f6b55", action: { type: "uri", label, uri } });
function card(alt, title, lines, buttons) {
  return {
    type: "flex",
    altText: alt,
    contents: {
      type: "bubble",
      body: {
        type: "box",
        layout: "vertical",
        spacing: "sm",
        contents: [
          { type: "text", text: title, weight: "bold", size: "lg", wrap: true },
          ...lines.map((t) => ({ type: "text", text: t, size: "sm", color: "#555555", wrap: true })),
        ],
      },
      ...(buttons.length ? { footer: { type: "box", layout: "vertical", spacing: "sm", contents: buttons } } : {}),
    },
  };
}
const SOON = {};
// 加好友：歡迎文字＋可以左右滑動的卡片（內容在後台「LINE 官方帳號 → 新好友歡迎訊息」設定）
async function welcome() {
  return require("./linewelcome").messages(siteBase());
}

async function memberCard(event, u) {
  const c = customerOf(u);
  if (c) {
    const lines = [`姓名：${c.name || "（未填）"}`, `Email：${maskEmail(c.email)}`];
    if (members.enabled()) {
      const lv = members.levelOf(c.id);
      lines.push(`會員等級：${lv.tier.name}（${members.describeTier(lv.tier)}）`);
    }
    return reply(event.replyToken, card("會員中心", "會員中心", ["已連結網站帳號", ...lines], [btn("取消連結", "a=unlink", "secondary")]));
  }
  let token;
  try {
    token = (await api("POST", `${API()}/v2/bot/user/${encodeURIComponent(u.user_id)}/linkToken`)).linkToken;
  } catch (e) {
    console.error("取得連結代碼失敗：", e.message);
    return reply(event.replyToken, "系統忙碌中，請稍後再試一次。");
  }
  const url = `${siteBase()}/line/link?t=${encodeURIComponent(token)}`;
  return reply(
    event.replyToken,
    card(
      "連結網站帳號",
      "會員中心",
      ["已經是網站會員嗎？連結後可以享有會員折扣、查看網站上的訂單。", `連結按鈕 ${LINK_MINUTES} 分鐘內有效，過期請再按一次「會員中心」。`, "還沒有帳號也沒關係，可以直接在聊天室購物。"],
      [uriBtn("連結網站帳號", url)]
    )
  );
}

// ---------- 事件處理 ----------
async function onPostback(event, u) {
  const p = new URLSearchParams(event.postback?.data || "");
  const a = p.get("a");
  if (a !== "cs") run("UPDATE line_users SET mode = 'bot', human_until = NULL WHERE user_id = ?", u.user_id);
  // 離開結帳流程去做別的事：打字不再當成結帳資料（再按「結帳」會從中斷的地方繼續）
  if (!/^(co|rep)/.test(a || "")) run("UPDATE line_users SET state = NULL WHERE user_id = ?", u.user_id);
  if (a === "cs") {
    run("UPDATE line_users SET mode = 'human', human_until = ? WHERE user_id = ?", Date.now() + HUMAN_HOURS * 3600 * 1000, u.user_id);
    const s = settings();
    return reply(event.replyToken, `請直接留言，客服人員會在營業時間回覆您。${s.service_hours ? `\n服務時間：${s.service_hours}` : ""}\n\n留言期間機器人不會插話；要繼續購物，點下方選單任一按鈕，或打「選單」即可。`);
  }
  if (a === "member") return memberCard(event, u);
  if (a === "unlink") {
    if (!u.customer_id) return memberCard(event, u);
    return reply(event.replyToken, card("取消連結", "確定要取消連結嗎？", ["取消後，在聊天室購物不會套用會員折扣，網站帳號本身不受影響。"], [btn("確定取消連結", "a=unlink_yes"), btn("先不要", "a=member", "secondary")]));
  }
  if (a === "unlink_yes") {
    unlinkCustomer(u.user_id);
    return reply(event.replyToken, "已取消連結網站帳號。之後想再連結，點「會員中心」即可。");
  }
  const base = siteBase();
  const cid = u.customer_id || null;
  if (a === "cat") return reply(event.replyToken, await catalog.categoryMessages(base));
  if (a === "all") return reply(event.replyToken, await catalog.allProducts(base, cid, Number(p.get("p")) || 1));
  if (a === "hot") return reply(event.replyToken, await catalog.popularMessages(base, cid));
  if (a === "list") return reply(event.replyToken, await catalog.categoryProducts(base, cid, p.get("c"), Number(p.get("p")) || 1));
  if (a === "detail") return reply(event.replyToken, await catalog.productDetail(base, cid, p.get("id")));
  if (a === "search") {
    run("UPDATE line_users SET state = 'search' WHERE user_id = ?", u.user_id);
    return reply(event.replyToken, catalog.searchPrompt());
  }
  if (a === "find") return reply(event.replyToken, (await catalog.searchResults(base, cid, p.get("q"), Number(p.get("p")) || 1)) || catalog.notFound(p.get("q")));
  const orderMsgs = await lineorders.onPostback(u, a, p);
  if (orderMsgs) return reply(event.replyToken, orderMsgs);
  const cartMsgs = await linecart.onPostback(base, u, a, p);
  if (cartMsgs) return reply(event.replyToken, cartMsgs);
  if (SOON[a]) return reply(event.replyToken, `「${SOON[a]}」建置中，很快就能使用！`);
  return reply(event.replyToken, await welcome());
}

async function onAccountLink(event, u) {
  const link = event.link || {};
  if (link.result !== "ok") return reply(event.replyToken, "帳號連結沒有完成，請再點一次「會員中心」重新連結。");
  const customerId = useNonce(link.nonce);
  if (!customerId) return reply(event.replyToken, "連結已過期，請再點一次「會員中心」重新連結。");
  linkCustomer(u.user_id, customerId);
  const c = get("SELECT name FROM customers WHERE id = ?", customerId);
  return reply(event.replyToken, `已連結網站會員：${c?.name || ""}\n之後在聊天室購物會自動套用會員折扣。`);
}

async function handle(event) {
  const userId = event.source?.userId;
  if (!userId || event.source?.type !== "user") return;
  if (event.webhookEventId) {
    // LINE 可能重送同一個事件：處理過就略過
    const dup = get("SELECT 1 AS x FROM line_webhook_events WHERE event_id = ?", event.webhookEventId);
    if (dup) return;
    run("INSERT INTO line_webhook_events (event_id, created_at) VALUES (?, ?)", event.webhookEventId, Date.now());
  }
  if (event.type === "unfollow") return run("UPDATE line_users SET followed = 0 WHERE user_id = ?", userId);
  const isNew = !get("SELECT 1 AS x FROM line_users WHERE user_id = ?", userId);
  const u = userRow(userId);
  touch(userId);
  if (isNew || !u.display_name) fetchName(userId);
  if (!allowed(userId)) return; // 測試期間：不在測試名單的人不回覆
  if (event.type === "follow") return reply(event.replyToken, await welcome());
  if (event.type === "accountLink") return onAccountLink(event, u);
  if (event.type === "postback") return onPostback(event, u);
  if (event.type === "message") {
    const text = event.message?.type === "text" ? String(event.message.text || "").trim() : "";
    const kw = ui.keyword(text);
    // 真人客服中，機器人不插話（打「選單」可以叫回機器人，電腦版 LINE 沒有圖文選單可以按）
    if (u.mode === "human" && Number(u.human_until) > Date.now() && kw !== "menu") return;
    if (u.mode === "human") run("UPDATE line_users SET mode = 'bot', human_until = NULL WHERE user_id = ?", userId);
    if (!text) return reply(event.replyToken, [ui.menuCard("請選擇要做什麼：")]);
    // 打字也能操作：「選單」「購物車」「結帳」「訂單」等
    if (kw === "menu") {
      run("UPDATE line_users SET state = NULL WHERE user_id = ?", userId);
      return reply(event.replyToken, [ui.menuCard("請選擇要做什麼：")]);
    }
    if (kw) return onPostback({ ...event, postback: { data: "a=" + kw } }, { ...u, mode: "bot" });
    if (u.state === "rep") {
      const rep = await lineorders.onText(u, text);
      if (rep) return reply(event.replyToken, rep);
    }
    if (u.state === "co") {
      const co = await linecart.onText(siteBase(), u, text);
      if (co) return reply(event.replyToken, co);
    }
    // 打字就當作搜尋商品（按過「商品搜尋」或直接輸入都可以）
    run("UPDATE line_users SET state = NULL WHERE user_id = ?", userId);
    const found = await catalog.searchResults(siteBase(), u.customer_id || null, text);
    if (found) return reply(event.replyToken, found);
    if (u.state === "search") return reply(event.replyToken, catalog.notFound(text));
    return reply(event.replyToken, [ui.menuCard(`找不到「${ui.cut(text, 20)}」相關的商品。\n可以換個商品名稱搜尋，或從下面選擇：`)]);
  }
}

function prune() {
  run("DELETE FROM line_webhook_events WHERE created_at < ?", Date.now() - 7 * 24 * 3600 * 1000);
  run("DELETE FROM line_link_nonces WHERE expires_at < ?", Date.now());
}

// ---------- Webhook（掛在 body parser 之前，才能拿到原始內容驗證簽章） ----------
const router = express.Router();
router.post("/line/webhook", express.raw({ type: "*/*", limit: "1mb" }), (req, res) => {
  const cfg = config();
  if (!cfg) return res.status(503).send("LINE 官方帳號尚未設定");
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
  if (!verifySignature(raw, req.get("x-line-signature"), cfg.secret)) return res.status(401).send("signature mismatch");
  let body;
  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch {
    return res.status(400).end();
  }
  lastBase = `${req.protocol}://${req.get("host")}`;
  res.status(200).end(); // 先回 200，再慢慢處理（回覆有 1 分鐘的期限）
  const at = new Date().toISOString();
  if (settings().line_last_webhook !== at) saveSettings({ line_last_webhook: at });
  if (!settings().line_basic_id) botInfo().then((i) => i?.basicId && saveSettings({ line_basic_id: i.basicId })).catch(() => {});
  prune();
  (async () => {
    for (const ev of body.events || []) {
      try {
        await handle(ev);
      } catch (e) {
        console.error("LINE 事件處理失敗：", e);
      }
    }
  })();
});

// LINE 只吃 JPEG／PNG：網站圖片轉檔後提供（公開商品圖，不需登入）
router.get("/line/img", async (req, res) => {
  try {
    const file = await catalog.jpeg(String(req.query.u || ""), req.query.w === "1");
    if (!file) return res.status(404).end();
    res.set("Cache-Control", "public, max-age=86400");
    res.type("jpeg").sendFile(file);
  } catch (e) {
    console.error("LINE 圖片轉檔失敗：", e.message);
    res.status(500).end();
  }
});

// ---------- 網站帳號連結頁（掛在 session 之後） ----------
const pages = express.Router();
pages.use(linecart.pages);
const TOKEN_RE = /^[A-Za-z0-9_-]{10,200}$/;
// link token 放在網址裡帶著走：登入會重建 session，存在 session 會不見。
// token 只能用一次，而且 LINE 會檢查是不是發給同一個 LINE 帳號，放網址是安全的。
const linkPath = (t) => "/line/link?t=" + encodeURIComponent(t);
const toLogin = (res, t) => res.redirect("/web/login?redirect=" + encodeURIComponent(linkPath(t)));
pages.get("/line/link", (req, res) => {
  const t = String(req.query.t || "");
  if (!TOKEN_RE.test(t)) return res.status(400).render("pages/line-link", { title: "連結 LINE", step: "bad", customer: null, t: "" });
  if (!req.session.user) return toLogin(res, t);
  const customer = get("SELECT id, name, email FROM customers WHERE id = ?", req.session.user.customerId);
  if (!customer) return toLogin(res, t);
  res.render("pages/line-link", { title: "連結 LINE", step: "confirm", customer, maskEmail, t });
});
pages.post("/line/link", (req, res) => {
  const t = String(req.body.t || "");
  if (!TOKEN_RE.test(t)) return res.status(400).render("pages/line-link", { title: "連結 LINE", step: "bad", customer: null, t: "" });
  if (!req.session.user) return toLogin(res, t);
  const nonce = createNonce(req.session.user.customerId);
  res.redirect(accountLinkUrl(t, nonce));
});
// 換別的帳號：登出會員後回登入頁
pages.post("/line/link/switch", (req, res) => {
  const t = String(req.body.t || "");
  if (!TOKEN_RE.test(t)) return res.status(400).render("pages/line-link", { title: "連結 LINE", step: "bad", customer: null, t: "" });
  delete req.session.user;
  toLogin(res, t);
});

// ---------- 圖文選單 ----------
function menuImagePath() {
  const custom = settings().line_richmenu_image;
  if (custom) {
    const p = require("./db").publicFile(custom);
    if (p && fs.existsSync(p)) return p;
  }
  return DEFAULT_MENU_IMAGE;
}
function menuObject() {
  const cw = Math.floor(MENU_W / 3);
  const ch = Math.floor(MENU_H / 2);
  return {
    size: { width: MENU_W, height: MENU_H },
    selected: true,
    name: OUR_MENU_NAME,
    chatBarText: "選單",
    areas: MENU_ITEMS.map((m, i) => {
      const col = i % 3;
      const row = Math.floor(i / 3);
      return {
        bounds: { x: col * cw, y: row * ch, width: col === 2 ? MENU_W - 2 * cw : cw, height: row === 1 ? MENU_H - ch : ch },
        action: { type: "postback", label: m.label, data: `a=${m.a}`, ...(m.keyboard ? { inputOption: "openKeyboard" } : {}) },
      };
    }),
  };
}
async function applyMenu(scope) {
  if (!["testers", "all"].includes(scope)) throw new Error("套用對象不正確");
  const list = testers();
  if (scope === "testers" && !list.length) throw new Error("測試人員名單是空的，請先加入測試人員");
  const file = menuImagePath();
  const img = fs.readFileSync(file);
  if (img.length > 1024 * 1024) throw new Error("選單圖片超過 1 MB，請換小一點的圖");
  const type = /\.png$/i.test(file) ? "image/png" : "image/jpeg";
  const old = settings().line_richmenu_id;
  const { richMenuId } = await api("POST", `${API()}/v2/bot/richmenu`, menuObject());
  try {
    await api("POST", `${DATA_API()}/v2/bot/richmenu/${richMenuId}/content`, img, { contentType: type, raw: true });
    if (scope === "all") await api("POST", `${API()}/v2/bot/user/all/richmenu/${richMenuId}`);
    else for (const uid of list) await api("POST", `${API()}/v2/bot/user/${uid}/richmenu/${richMenuId}`);
  } catch (e) {
    await api("DELETE", `${API()}/v2/bot/richmenu/${richMenuId}`).catch(() => {});
    throw e;
  }
  if (old && old !== richMenuId) await api("DELETE", `${API()}/v2/bot/richmenu/${old}`).catch((e) => console.error("刪除舊選單失敗：", e.message));
  // 測試網站資料重置後，之前套用的康伴選單 ID 會不見；用名稱找出來一起清掉
  try {
    const { richmenus = [] } = await api("GET", `${API()}/v2/bot/richmenu/list`);
    for (const m of richmenus) if (m.name === OUR_MENU_NAME && m.richMenuId !== richMenuId && m.richMenuId !== old) await api("DELETE", `${API()}/v2/bot/richmenu/${m.richMenuId}`).catch(() => {});
  } catch (e) {
    console.error("清理舊的康伴選單失敗：", e.message);
  }
  saveSettings({ line_richmenu_id: richMenuId, line_richmenu_scope: scope, line_richmenu_at: new Date().toISOString() });
  return { richMenuId, count: scope === "all" ? null : list.length };
}
async function removeMenu() {
  const s = settings();
  if (s.line_richmenu_scope === "all") await api("DELETE", `${API()}/v2/bot/user/all/richmenu`).catch(() => {});
  if (s.line_richmenu_id) await api("DELETE", `${API()}/v2/bot/richmenu/${s.line_richmenu_id}`).catch((e) => {
    if (e.status !== 404) throw e;
  });
  saveSettings({ line_richmenu_id: "", line_richmenu_scope: "", line_richmenu_at: "" });
}
// ---------- 其他程式留下的圖文選單（例如瓦器的程式用 Messaging API 建立的） ----------
// 官方帳號管理後台建立的選單用 API 看不到，要到管理後台處理
const OUR_MENU_NAME = "康伴商店選單";
async function listMenus() {
  const [{ richmenus = [] }, def, aliases] = await Promise.all([
    api("GET", `${API()}/v2/bot/richmenu/list`),
    api("GET", `${API()}/v2/bot/user/all/richmenu`).then((r) => r.richMenuId, (e) => (e.status === 404 ? null : e.status === 403 ? "manager" : Promise.reject(e))),
    api("GET", `${API()}/v2/bot/richmenu/alias/list`).then((r) => r.aliases || [], () => []),
  ]);
  const current = settings().line_richmenu_id;
  const menus = richmenus.map((m) => ({
    id: m.richMenuId,
    name: m.name || "",
    chatBarText: m.chatBarText || "",
    size: m.size,
    buttons: (m.areas || []).length,
    isDefault: def === m.richMenuId,
    isCurrent: m.richMenuId === current,
    isOurs: m.richMenuId === current || m.name === OUR_MENU_NAME,
    aliases: aliases.filter((a) => a.richMenuId === m.richMenuId).map((a) => a.richMenuAliasId),
  }));
  return { menus, managerDefault: def === "manager" };
}
async function deleteMenu(id) {
  if (!/^richmenu-[0-9a-f]{32}$/.test(String(id || ""))) throw new Error("選單 ID 不正確");
  if (id === settings().line_richmenu_id) throw new Error("這是康伴目前使用中的選單，請用「移除」");
  const { menus } = await listMenus();
  const m = menus.find((x) => x.id === id);
  if (!m) throw new Error("找不到這個選單，可能已經刪除了");
  if (m.isDefault) await api("DELETE", `${API()}/v2/bot/user/all/richmenu`);
  for (const a of m.aliases) await api("DELETE", `${API()}/v2/bot/richmenu/alias/${encodeURIComponent(a)}`).catch((e) => console.error("刪除選單別名失敗：", e.message));
  await api("DELETE", `${API()}/v2/bot/richmenu/${id}`);
  return m;
}
async function menuImage(id) {
  if (!/^richmenu-[0-9a-f]{32}$/.test(String(id || ""))) return null;
  const cfg = config();
  if (!cfg) return null;
  const res = await fetch(`${DATA_API()}/v2/bot/richmenu/${id}/content`, { headers: { Authorization: `Bearer ${cfg.token}` } });
  if (!res.ok) return null;
  return { type: res.headers.get("content-type") || "image/jpeg", body: Buffer.from(await res.arrayBuffer()) };
}
async function botInfo() {
  return api("GET", `${API()}/v2/bot/info`);
}

function recentUsers(limit = 30) {
  return all(
    `SELECT u.*, c.name AS customer_name, c.email AS customer_email FROM line_users u LEFT JOIN customers c ON c.id = u.customer_id
     ORDER BY COALESCE(u.last_seen, u.created_at) DESC LIMIT ?`,
    limit
  );
}
function stats() {
  return {
    users: get("SELECT COUNT(*) AS n FROM line_users WHERE followed = 1").n,
    linked: get("SELECT COUNT(*) AS n FROM line_users WHERE customer_id IS NOT NULL").n,
  };
}

linecart.init({ siteBase });
lineorders.init({
  push: (to, messages, retryKey) => {
    if (!config()) throw new Error("尚未設定 LINE 官方帳號金鑰");
    return api("POST", `${API()}/v2/bot/message/push`, { to, messages }, { headers: { "X-Line-Retry-Key": retryKey } });
  },
});
// 後台確認收款時呼叫（只有在 LINE 下的單才會通知）
const notifyPaid = (orderId) => (config() ? lineorders.notifyPaid(orderId) : Promise.resolve(false));
// 有設定 LINE 才預先轉圖片
if (config()) setTimeout(() => catalog.warm().then((n) => n && console.log(`LINE 商品圖片已預先轉好 ${n} 張`)).catch(() => {}), 3000).unref();

module.exports = {
  notifyPaid,
  router,
  pages,
  ready,
  testers,
  listMenus,
  deleteMenu,
  menuImage,
  envTesters,
  applyMenu,
  removeMenu,
  botInfo,
  recentUsers,
  stats,
  menuObject,
  MENU_ITEMS,
  DEFAULT_MENU_IMAGE,
  verifySignature,
};
