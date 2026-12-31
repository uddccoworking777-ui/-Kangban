// LINE 聊天室商店：商品分類、商品卡片、詳細介紹、搜尋（第 2 步）
// 訊息格式依 LINE Messaging API 官方規格：
// - 一次回覆最多 5 則訊息；文字訊息最多 5000 字
// - Flex 輪播最多 12 張；一張卡片 JSON 最大 30 KB
// - 圖片要 HTTPS、JPEG 或 PNG、最大 1024×1024 → 網站的 WebP 圖片透過 /line/img 轉成 JPEG
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const store = require("./store");
const reviews = require("./reviews");
const members = require("./members");
const { settings, DATA_DIR, publicFile } = require("./db");

const BRAND = "#2f6b55";
const PRICE = "#c8402a";
const PER_PAGE = 10; // 一頁 10 個商品 + 1 張「看更多」
const money = (n) => "NT$" + Math.round(Number(n) || 0).toLocaleString("en-US");
const cut = (s, n) => {
  const a = [...String(s || "")];
  return a.length > n ? a.slice(0, n - 1).join("") + "…" : a.join("");
};

// ---------- 圖片 ----------
const IMG_RE = /^\/(img|uploads)\/[A-Za-z0-9_./-]+\.(jpe?g|png|webp|gif)$/i;
// wide：做成 3:2 橫圖（商品照放中間、淺色底，不會被裁掉），給歡迎卡片用
function imgUrl(base, src, { wide = false } = {}) {
  const s = String(src || "");
  if (/^https:\/\//i.test(s) && /\.(jpe?g|png)(\?|$)/i.test(s)) return s; // 外部 JPEG／PNG 直接用
  const f = IMG_RE.test(s) ? publicFile(s) : null;
  const local = f && fs.existsSync(f) ? s : "/img/logo.webp";
  let v = "";
  try {
    v = Math.round(fs.statSync(publicFile(local)).mtimeMs).toString(36);
  } catch {}
  return `${base}/line/img?u=${encodeURIComponent(local)}&v=${v}${wide ? "&w=1" : ""}`;
}
const CACHE_DIR = path.join(DATA_DIR, "line-img");
let sharp = null;
try {
  sharp = require("sharp");
} catch {
  console.warn("沒有安裝 sharp，LINE 商品圖片無法轉檔");
}
// 轉成 JPEG（最大 1024×1024，白底），存在快取資料夾
async function jpeg(src, wide = false) {
  if (!IMG_RE.test(src) || src.includes("..")) return null;
  const file = publicFile(src);
  if (!file || !fs.existsSync(file) || !sharp) return null;
  const key = crypto.createHash("sha1").update(src + "|" + fs.statSync(file).mtimeMs + (wide ? "|wide2" : "")).digest("hex");
  const out = path.join(CACHE_DIR, key + ".jpg");
  if (fs.existsSync(out)) return out;
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const buf = wide
    ? await sharp({ create: { width: 1020, height: 680, channels: 3, background: "#ffffff" } })
        .composite([{ input: await sharp(file).rotate().resize(680, 680, { fit: "contain", background: "#ffffff" }).flatten({ background: "#ffffff" }).png().toBuffer(), gravity: "center" }])
        .jpeg({ quality: 84, mozjpeg: true }).toBuffer()
    : await sharp(file).rotate().resize(1024, 1024, { fit: "inside", withoutEnlargement: true }).flatten({ background: "#ffffff" }).jpeg({ quality: 82, mozjpeg: true }).toBuffer();
  fs.writeFileSync(out + ".tmp", buf);
  fs.renameSync(out + ".tmp", out);
  return out;
}

// ---------- 按鈕 ----------
const pb = (label, data, style = "primary") => ({ type: "button", style, height: "sm", ...(style === "primary" ? { color: BRAND } : {}), action: { type: "postback", label: cut(label, 20), data } });
const quick = (items) => ({ items: items.slice(0, 13) });
const qFind = (word) => ({ type: "action", action: { type: "postback", label: cut(word, 20), data: "a=find&q=" + encodeURIComponent(cut(word, 30)) } });
const qPb = (label, data) => ({ type: "action", action: { type: "postback", label: cut(label, 20), data } });
const navQuick = () => quick([qPb("商品分類", "a=cat"), qPb("商品搜尋", "a=search"), qPb("購物車", "a=cart")]);
const stars = (avg) => "★".repeat(Math.round(avg)) + "☆".repeat(5 - Math.round(avg));

function memberPrice(customerId, price) {
  if (!customerId || !members.enabled()) return null;
  const d = members.memberDiscount(customerId, price);
  return d.discount > 0 ? { price: price - d.discount, label: d.level.tier.name } : null;
}

function priceRow(p, customerId, big) {
  const row = [{ type: "text", text: money(p.price), color: PRICE, weight: "bold", size: big ? "xl" : "md", flex: 0 }];
  if (p.comparePrice) row.push({ type: "text", text: money(p.comparePrice), size: "xs", color: "#999999", decoration: "line-through", flex: 0, margin: "sm", gravity: "bottom" });
  const out = [{ type: "box", layout: "baseline", contents: row }];
  const mp = memberPrice(customerId, p.price);
  if (mp) out.push({ type: "text", text: `${mp.label}會員價 ${money(mp.price)}`, size: "xs", color: BRAND, weight: "bold" });
  return out;
}

// ---------- 商品卡片 ----------
function productBubble(base, p, customerId, rating) {
  const body = [{ type: "text", text: p.name, weight: "bold", size: "sm", wrap: true, maxLines: 2 }, ...priceRow(p, customerId)];
  if (rating && rating.count) body.push({ type: "text", text: `${stars(rating.avg)} ${rating.avg}（${rating.count}）`, size: "xxs", color: "#e8a33d" });
  if (p.soldOut) body.push({ type: "text", text: "已售完", size: "xs", color: "#999999", weight: "bold" });
  const footer = [pb("詳細介紹", `a=detail&id=${p.id}`, "secondary")];
  if (!p.soldOut) footer.push(pb("加入購物車", `a=add&id=${p.id}`));
  return {
    type: "bubble",
    size: "kilo",
    hero: { type: "image", url: imgUrl(base, p.image), size: "full", aspectRatio: "1:1", aspectMode: "cover", action: { type: "postback", label: "詳細介紹", data: `a=detail&id=${p.id}` } },
    body: { type: "box", layout: "vertical", spacing: "xs", contents: body },
    footer: { type: "box", layout: "vertical", spacing: "sm", contents: footer },
  };
}
function moreBubble(label, data) {
  return {
    type: "bubble",
    size: "kilo",
    body: {
      type: "box",
      layout: "vertical",
      justifyContent: "center",
      contents: [{ type: "text", text: "還有更多商品", align: "center", color: "#666666", size: "sm" }],
    },
    footer: { type: "box", layout: "vertical", contents: [pb(label, data)] },
  };
}
function carousel(alt, bubbles) {
  return { type: "flex", altText: cut(alt, 400), contents: { type: "carousel", contents: bubbles.slice(0, 12) } };
}

// ---------- 分類 ----------
async function categoryMessages(base) {
  const cats = (await store.categories()).filter((c) => !c.parentId);
  const counts = {};
  for (const c of cats) counts[c.id] = (await store.listProducts({ categoryId: c.id, perPage: 1 })).total;
  const list = cats.filter((c) => counts[c.id] > 0).slice(0, 12);
  if (!list.length) return ["目前還沒有上架的商品，請稍後再來看看。"];
  const bubbles = list.map((c) => ({
    type: "bubble",
    size: "micro",
    hero: { type: "image", url: imgUrl(base, c.icon), size: "full", aspectRatio: "1:1", aspectMode: "cover", action: { type: "postback", label: cut(c.name, 20), data: `a=list&c=${c.id}` } },
    body: {
      type: "box",
      layout: "vertical",
      spacing: "xs",
      contents: [
        { type: "text", text: c.name, weight: "bold", size: "sm", wrap: true, maxLines: 2 },
        { type: "text", text: `${counts[c.id]} 項商品`, size: "xxs", color: "#888888" },
      ],
    },
    footer: { type: "box", layout: "vertical", contents: [pb("看商品", `a=list&c=${c.id}`)] },
  }));
  return [{ ...carousel("商品分類", bubbles), quickReply: quick([qPb("商品搜尋", "a=search"), qPb("購物車", "a=cart")]) }];
}

async function productList(base, customerId, { categoryId, q, page }) {
  const r = await store.listProducts({ categoryId, q, page, perPage: PER_PAGE });
  if (!r.total) return null;
  const rating = reviews.summaries(r.items.map((p) => p.id));
  const bubbles = r.items.map((p) => productBubble(base, p, customerId, rating[p.id]));
  if (r.page < r.pages) {
    const next = categoryId ? `a=list&c=${categoryId}&p=${r.page + 1}` : q ? `a=find&q=${encodeURIComponent(q)}&p=${r.page + 1}` : `a=all&p=${r.page + 1}`;
    bubbles.push(moreBubble(`看下 ${Math.min(PER_PAGE, r.total - r.page * PER_PAGE)} 項`, next));
  }
  return { r, msg: carousel("商品列表", bubbles) };
}

async function categoryProducts(base, customerId, categoryId, page) {
  const cat = (await store.categories()).find((c) => c.id === Number(categoryId));
  if (!cat) return categoryMessages(base);
  const out = await productList(base, customerId, { categoryId: cat.id, page });
  if (!out) return [{ type: "text", text: `「${cat.name}」目前沒有上架的商品。`, quickReply: navQuick() }];
  const { r, msg } = out;
  const head = `${cat.name}・共 ${r.total} 項${r.pages > 1 ? `（第 ${r.page}/${r.pages} 頁）` : ""}\n左右滑動看商品，點圖片看詳細介紹。`;
  return [{ type: "text", text: head }, { ...msg, quickReply: quick([qPb("回商品分類", "a=cat"), qPb("商品搜尋", "a=search"), qPb("購物車", "a=cart")]) }];
}

// 全部商品（歡迎卡片的「立即選購」）
async function allProducts(base, customerId, page) {
  const out = await productList(base, customerId, { page });
  if (!out) return ["目前還沒有上架的商品，請稍後再來看看。"];
  const { r, msg } = out;
  const head = `全部商品・共 ${r.total} 項${r.pages > 1 ? `（第 ${r.page}/${r.pages} 頁）` : ""}\n左右滑動看商品，點圖片看詳細介紹。`;
  return [{ type: "text", text: head }, { ...msg, quickReply: quick([qPb("商品分類", "a=cat"), qPb("商品搜尋", "a=search"), qPb("購物車", "a=cart")]) }];
}
// 熱門商品（和網站首頁「熱門商品」同一份）
async function popularMessages(base, customerId) {
  const list = await store.popularProducts(PER_PAGE);
  if (!list.length) return ["目前還沒有上架的商品，請稍後再來看看。"];
  const rating = reviews.summaries(list.map((p) => p.id));
  const msg = carousel("熱門商品", list.map((p) => productBubble(base, p, customerId, rating[p.id])));
  return [{ type: "text", text: "熱門商品\n左右滑動看商品，點圖片看詳細介紹。" }, { ...msg, quickReply: quick([qPb("商品分類", "a=cat"), qPb("商品搜尋", "a=search"), qPb("購物車", "a=cart")]) }];
}

// ---------- 搜尋 ----------
function hotWords() {
  return String(settings().hot_keywords || "")
    .split(/[,，、]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 8);
}
function searchPrompt() {
  const hot = hotWords();
  return [{ type: "text", text: "請輸入想找的商品名稱或關鍵字，例如「護膝」。" + (hot.length ? "\n也可以點下方的熱門搜尋。" : ""), quickReply: quick([...hot.map(qFind), qPb("商品分類", "a=cat")]) }];
}
async function searchResults(base, customerId, q, page = 1) {
  const query = cut(String(q || "").trim(), 30); // postback data 最多 300 字元（中文編碼後一字 9 字元）
  if (!query) return searchPrompt();
  const out = await productList(base, customerId, { q: query, page });
  if (!out) return null;
  const { r, msg } = out;
  return [{ type: "text", text: `「${query}」找到 ${r.total} 項商品${r.pages > 1 ? `（第 ${r.page}/${r.pages} 頁）` : ""}` }, { ...msg, quickReply: navQuick() }];
}
function notFound(q) {
  const hot = hotWords();
  return [{ type: "text", text: `找不到「${cut(q, 40)}」相關的商品，換個關鍵字試試，或點「商品分類」瀏覽全部商品。`, quickReply: quick([...hot.map(qFind), qPb("商品分類", "a=cat"), qPb("客服中心", "a=cs")]) }];
}

// ---------- 詳細介紹 ----------
function htmlToText(h) {
  return String(h || "")
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li|tr)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "・")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
function infoRow(label, value) {
  return {
    type: "box",
    layout: "baseline",
    spacing: "sm",
    contents: [
      { type: "text", text: label, size: "xs", color: "#888888", flex: 3 },
      { type: "text", text: cut(value, 160), size: "xs", color: "#333333", wrap: true, flex: 7 },
    ],
  };
}
async function productDetail(base, customerId, id) {
  const p = await store.getProduct(id);
  if (!p) return [{ type: "text", text: "這個商品已下架或不存在。", quickReply: navQuick() }];
  const out = [];
  const pics = [p.image, ...p.images].filter(Boolean).slice(0, 10);
  if (pics.length > 1) {
    out.push(
      carousel(
        `${p.name} 圖片`,
        pics.map((src) => ({ type: "bubble", size: "kilo", hero: { type: "image", url: imgUrl(base, src), size: "full", aspectRatio: "1:1", aspectMode: "fit", backgroundColor: "#ffffff" } }))
      )
    );
  }
  const rs = reviews.summary(p.id);
  const body = [{ type: "text", text: p.name, weight: "bold", size: "lg", wrap: true }, ...priceRow(p, customerId, true)];
  if (rs.count) body.push({ type: "text", text: `${stars(rs.avg)} ${rs.avg}（${rs.count} 則評價）`, size: "xs", color: "#e8a33d" });
  const rows = [];
  if (p.spec) rows.push(infoRow("規格", p.spec.replace(/\s*\n\s*/g, "、")));
  if (p.origin) rows.push(infoRow("產地", p.origin));
  if (p.manufacturer) rows.push(infoRow("製造商", p.manufacturer));
  rows.push(infoRow("庫存", p.soldOut ? "已售完" : "現貨供應"));
  body.push({ type: "separator", margin: "md" }, { type: "box", layout: "vertical", spacing: "xs", margin: "md", contents: rows });
  const top = reviews.list(p.id, { limit: 2 });
  if (top.length) {
    body.push({ type: "separator", margin: "md" }, { type: "text", text: "顧客評價", size: "xs", weight: "bold", margin: "md" });
    for (const r of top) body.push({ type: "text", text: `${"★".repeat(r.rating)} ${r.author}：${cut(r.body, 60)}`, size: "xxs", color: "#555555", wrap: true });
  }
  const footer = [];
  if (!p.soldOut) footer.push(pb("加入購物車", `a=add&id=${p.id}`));
  if (p.categoryIds[0]) footer.push(pb("看同分類商品", `a=list&c=${p.categoryIds[0]}`, "secondary"));
  out.push({
    type: "flex",
    altText: cut(`${p.name} ${money(p.price)}`, 400),
    contents: {
      type: "bubble",
      size: "mega",
      hero: { type: "image", url: imgUrl(base, p.image), size: "full", aspectRatio: "1:1", aspectMode: "cover" },
      body: { type: "box", layout: "vertical", spacing: "sm", contents: body },
      ...(footer.length ? { footer: { type: "box", layout: "vertical", spacing: "sm", contents: footer } } : {}),
    },
  });
  // 完整介紹（純文字）
  const parts = [];
  if (p.summary.length) parts.push(p.summary.map((s) => "・" + s).join("\n"));
  const desc = htmlToText(p.descriptionHtml) || p.description;
  if (desc) parts.push(desc);
  if (p.sizeChart) parts.push("【尺寸】\n" + htmlToText(p.sizeChart));
  if (p.precautions) parts.push("【注意事項】\n" + htmlToText(p.precautions));
  if (parts.length) {
    const text = `【${p.name}】\n\n` + parts.join("\n\n");
    const chunks = [];
    for (let rest = [...text]; rest.length && chunks.length < 2; rest = rest.slice(4900)) chunks.push(rest.slice(0, 4900).join(""));
    if ([...text].length > 9800) chunks[1] = cut(chunks[1], 4880) + "\n（內容較長，其餘請洽客服）";
    chunks.forEach((t, i) => out.push(i === chunks.length - 1 ? { type: "text", text: t, quickReply: quick([...(p.soldOut ? [] : [qPb("加入購物車", `a=add&id=${p.id}`)]), qPb("回商品分類", "a=cat"), qPb("商品搜尋", "a=search")]) } : { type: "text", text: t }));
  } else {
    out[out.length - 1].quickReply = navQuick();
  }
  return out.slice(0, 5);
}

// 啟動後在背景把所有商品圖先轉好：免費主機 CPU 很慢，第一次看商品時才轉會卡好幾秒
async function warm() {
  if (!sharp) return;
  const { all } = require("./db");
  const srcs = new Set();
  for (const r of all("SELECT image, images FROM products WHERE published = 1")) {
    if (r.image) srcs.add(r.image);
    try {
      JSON.parse(r.images || "[]").forEach((x) => srcs.add(x));
    } catch {}
  }
  for (const r of all("SELECT icon FROM categories WHERE published = 1")) if (r.icon) srcs.add(r.icon);
  srcs.add("/img/logo.webp");
  let n = 0;
  for (const src of srcs) {
    try {
      if (await jpeg(src)) n++;
    } catch {}
    await new Promise((r) => setTimeout(r, 50)); // 讓出 CPU，不影響網站回應
  }
  return n;
}
if (sharp) sharp.concurrency(1);

module.exports = { warm, allProducts, popularMessages, categoryMessages, categoryProducts, productDetail, searchPrompt, searchResults, notFound, jpeg, imgUrl, htmlToText };
