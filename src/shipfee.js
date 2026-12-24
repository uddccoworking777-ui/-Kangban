// 運費規則（運費設定：後台 → 設定）：網站結帳和 LINE 聊天室共用，避免兩邊算出不同金額
const { settings } = require("./db");
const { SHIPPING } = require("./constants");

function shipOptions() {
  const s = settings();
  return {
    home: { code: "home", label: SHIPPING.home, fee: Number(s.shipping_home || 0) },
    cvs: { code: "cvs", label: SHIPPING.cvs, fee: Number(s.shipping_cvs || 0) },
  };
}
const freeShip = () => Number(settings().free_shipping_threshold || 0);
function shippingFee(method, subtotal) {
  const m = shipOptions()[method] || shipOptions().home;
  return subtotal >= freeShip() || subtotal === 0 ? 0 : m.fee;
}

module.exports = { shipOptions, freeShip, shippingFee };
