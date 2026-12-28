// LINE 訊息的共用樣式
// 電腦版 LINE 不顯示圖文選單和快速回覆按鈕，所以要給客人按的選項一律做成卡片裡的按鈕，手機、電腦都看得到
const BRAND = "#2f6b55";
const cut = (s, n) => {
  const a = [...String(s || "")];
  return a.length > n ? a.slice(0, n - 1).join("") + "…" : a.join("");
};
// 快速回覆的按鈕物件 → 卡片按鈕
const toButton = (q, i) => ({ type: "button", height: "sm", style: i === 0 ? "primary" : "secondary", ...(i === 0 ? { color: BRAND } : {}), action: q.action });
// 文字訊息；有選項時變成「文字＋按鈕」卡片
function say(t, options) {
  const items = (options || []).filter(Boolean);
  if (!items.length) return { type: "text", text: cut(t, 4900) };
  return {
    type: "flex",
    altText: cut(t, 400),
    contents: {
      type: "bubble",
      body: { type: "box", layout: "vertical", contents: [{ type: "text", text: cut(t, 1800), size: "sm", color: "#333333", wrap: true }] },
      footer: { type: "box", layout: "vertical", spacing: "sm", contents: items.slice(0, 8).map(toButton) },
    },
  };
}
const MENU = [
  ["商品分類", "a=cat"],
  ["商品搜尋", "a=search"],
  ["購物車", "a=cart"],
  ["訂單查詢", "a=orders"],
  ["會員中心", "a=member"],
  ["客服中心", "a=cs"],
];
// 選單卡片（電腦版 LINE 沒有圖文選單時用）
function menuCard(t = "請選擇要做什麼：") {
  const btn = ([label, data]) => ({ type: "button", height: "sm", style: "secondary", action: { type: "postback", label, data } });
  const rows = [];
  for (let i = 0; i < MENU.length; i += 2) rows.push({ type: "box", layout: "horizontal", spacing: "sm", contents: MENU.slice(i, i + 2).map(btn) });
  return {
    type: "flex",
    altText: cut(t + " 商品分類／商品搜尋／購物車／訂單查詢／會員中心／客服中心", 400),
    contents: { type: "bubble", body: { type: "box", layout: "vertical", spacing: "sm", contents: [{ type: "text", text: cut(t, 1800), size: "sm", color: "#333333", wrap: true }, ...rows] } },
  };
}
// 打字也能操作（電腦版沒有圖文選單）
const KEYWORDS = [
  [/^(選單|主選單|功能|menu|開始|help|幫助)$/i, "menu"],
  [/^(商品分類|分類|商品|逛逛|看商品)$/, "cat"],
  [/^(商品搜尋|搜尋|找商品)$/, "search"],
  [/^(購物車|看購物車|cart)$/i, "cart"],
  [/^(結帳|結賬|下單|買單)$/, "co"],
  [/^(訂單查詢|訂單|我的訂單|查訂單|查詢訂單)$/, "orders"],
  [/^(會員中心|會員|連結帳號|帳號連結)$/, "member"],
  [/^(客服中心|客服|真人客服|人工客服)$/, "cs"],
  [/^(匯款回報|回報匯款|我匯款了|已匯款)$/, "orders"],
];
const keyword = (t) => KEYWORDS.find(([re]) => re.test(String(t || "").trim()))?.[1] || null;

module.exports = { BRAND, cut, say, menuCard, keyword, MENU };
