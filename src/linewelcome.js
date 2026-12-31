// LINE 新好友歡迎訊息：一句歡迎文字＋可以左右滑動的卡片（圖片、標題、說明、2 個按鈕）
// 內容可以在後台「LINE 官方帳號 → 新好友歡迎訊息」修改；沒改過就用下面的預設內容
const { settings, saveSettings } = require("./db");
const members = require("./members");
const { imgUrl } = require("./linecatalog");
const store = require("./store");

const BRAND = "#2f6b55";
const MAX_CARDS = 5;
// 圖片設成這個值 = 每次送出時，自動用「目前銷量第一名」商品的照片（排名變了就跟著換）
const AUTO_HOT = "auto:hot";
async function topProduct() {
  const [p] = await store.popularProducts(1);
  return p || null;
}
const cut = (s, n) => {
  const a = [...String(s || "")];
  return a.length > n ? a.slice(0, n - 1).join("") + "…" : a.join("");
};

// 按鈕可以做的事
const ACTIONS = {
  all: { label: "全部商品", data: "a=all" },
  cat: { label: "商品分類", data: "a=cat" },
  hot: { label: "熱門商品", data: "a=hot" },
  search: { label: "搜尋商品", data: "a=search", keyboard: true },
  member: { label: "連結網站會員", data: "a=member" },
  signup: { label: "註冊網站會員（開網頁）", uri: "/web/signup" },
  cart: { label: "購物車", data: "a=cart" },
  orders: { label: "訂單查詢", data: "a=orders" },
  cs: { label: "客服中心", data: "a=cs" },
  url: { label: "自訂網址", uri: "" },
};

// 會員最高折扣，例如「92 折」
function bestDiscount() {
  const pct = Math.max(0, ...members.tiers().map((t) => Number(t.discount) || 0));
  if (!pct) return "";
  const n = 100 - pct;
  return `${n % 10 === 0 ? n / 10 : n} 折`;
}

function defaults() {
  const best = members.enabled() ? bestDiscount() : "";
  const name = settings().store_name || "康伴";
  return {
    intro: `歡迎加入${name}！🌿\n左右滑動看看我們為您準備的內容，下方選單可以隨時逛商品、查訂單。`,
    cards: [
      {
        image: "/img/hero.jpg",
        title: "讓健康，成為生活的日常",
        text: "從日常照護到居家保健，嚴選實用、安心的健康用品。",
        buttons: [
          { label: "🛒 立即選購", action: "all" },
          { label: "📂 商品分類", action: "cat" },
        ],
      },
      {
        image: AUTO_HOT,
        title: "熱門商品",
        text: "從日常保健到居家照護，這些是最多人選擇的好幫手。",
        buttons: [
          { label: "⭐ 看熱門商品", action: "hot" },
          { label: "🔍 搜尋商品", action: "search" },
        ],
      },
      {
        image: "/img/line-welcome-member.jpg",
        title: "加入會員，購物享折扣",
        text: best ? `連結網站會員，消費累積升等，最高享 ${best}。訂單也能在這裡一起查。` : "連結網站會員，訂單、會員資料都能在這裡一起查。",
        buttons: [
          { label: "🎁 連結會員享折扣", action: "member" },
          { label: "📝 還沒有帳號？免費註冊", action: "signup" },
        ],
      },
    ],
  };
}

// 後台存的內容（JSON）；格式不對就用預設
function current() {
  try {
    const c = JSON.parse(settings().line_welcome || "");
    if (c && Array.isArray(c.cards) && c.cards.length) return { custom: true, ...c };
  } catch {}
  return { custom: false, ...defaults() };
}

// 後台表單 → 檢查後存起來
function clean(body) {
  const cards = [];
  for (let i = 0; i < MAX_CARDS; i++) {
    const title = String(body[`title_${i}`] || "").trim().slice(0, 40);
    const text = String(body[`text_${i}`] || "").trim().slice(0, 120);
    const auto = body[`auto_${i}`] === "1" && !body[`image_uploaded_${i}`];
    const image = auto ? AUTO_HOT : String(body[`image_${i}`] || "").trim();
    if (!title && !text) continue;
    const buttons = [];
    for (let j = 0; j < 2; j++) {
      const label = String(body[`btn_${i}_${j}_label`] || "").trim();
      const action = String(body[`btn_${i}_${j}_action`] || "");
      const url = String(body[`btn_${i}_${j}_url`] || "").trim();
      if (!label || !ACTIONS[action]) continue;
      if (action === "url" && !/^https:\/\/\S+$/i.test(url) && !/^\/[^\s/]\S*$/.test(url)) throw new Error(`第 ${i + 1} 張卡片「${label}」的網址要用 https:// 開頭，或網站內的路徑（例如 /shop）`);
      buttons.push({ label: cut(label, 20), action, ...(action === "url" ? { url } : {}) });
    }
    cards.push({ image: image === AUTO_HOT ? AUTO_HOT : /^(\/(img|uploads)\/\S+|https:\/\/\S+\.(jpe?g|png))$/i.test(image) ? image : "/img/logo.webp", title: title || "　", text, buttons });
  }
  if (!cards.length) throw new Error("至少要有一張卡片（標題或說明要填）");
  return { intro: String(body.intro || "").trim().slice(0, 500), cards };
}
const save = (data) => saveSettings({ line_welcome: JSON.stringify(data) });
const reset = () => saveSettings({ line_welcome: "" });

function action(base, b) {
  const a = ACTIONS[b.action];
  if (!a) return null;
  if (a.uri !== undefined) {
    const u = b.action === "url" ? b.url : a.uri;
    if (!u) return null;
    return { type: "uri", label: cut(b.label, 20), uri: /^https:\/\//i.test(u) ? u : base + u };
  }
  return { type: "postback", label: cut(b.label, 20), data: a.data, ...(a.keyboard ? { inputOption: "openKeyboard" } : {}) };
}

function bubble(base, c, hot) {
  const body = [{ type: "text", text: cut(c.title, 40), weight: "bold", size: "lg", wrap: true, color: "#222222" }];
  if (c.text) body.push({ type: "text", text: cut(c.text, 120), size: "sm", color: "#555555", wrap: true, margin: "md" });
  const buttons = (c.buttons || []).map((b) => action(base, b)).filter(Boolean).map((act) => ({ type: "button", style: "link", height: "sm", color: BRAND, action: act }));
  return {
    type: "bubble",
    hero: c.image === AUTO_HOT
      ? { type: "image", url: imgUrl(base, hot ? hot.image : "/img/hero.jpg", { wide: true }), size: "full", aspectRatio: "3:2", aspectMode: "cover" }
      : { type: "image", url: imgUrl(base, c.image), size: "full", aspectRatio: "3:2", aspectMode: "cover" },
    body: { type: "box", layout: "vertical", contents: body },
    ...(buttons.length ? { footer: { type: "box", layout: "vertical", spacing: "none", contents: buttons } } : {}),
  };
}

// 加好友時回覆的訊息（最多 5 則；這裡用 2 則）
async function messages(base) {
  const c = current();
  const hot = c.cards.some((x) => x.image === AUTO_HOT) ? await topProduct() : null;
  const cards = c.cards.slice(0, MAX_CARDS).map((x) => bubble(base, x, hot));
  const out = [];
  if (c.intro) out.push({ type: "text", text: cut(c.intro, 4900) });
  out.push({ type: "flex", altText: cut(c.intro || c.cards[0].title, 400) || "歡迎加入", contents: { type: "carousel", contents: cards } });
  return out;
}

module.exports = { ACTIONS, MAX_CARDS, AUTO_HOT, topProduct, current, defaults, clean, save, reset, messages };
