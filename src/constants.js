module.exports = {
  // 結帳頁顯示順序；card／ecpay_* 走綠界，atm 是自行匯款（舊訂單沿用相同代碼）
  PAYMENTS: {
    card: '信用卡（VISA、MasterCard、JCB）',
    ecpay_atm: 'ATM 虛擬帳號轉帳',
    ecpay_cvs: '超商代碼繳費',
    atm: '銀行匯款（自行轉帳後回報）',
    cod: '超商取貨付款',
  },
  PAYMENT_HINTS: {
    card: '透過綠界 ECPay 安全付款頁刷卡，付款完成立即確認',
    ecpay_atm: '取得專屬轉帳帳號，轉帳後系統自動對帳，不用回報',
    ecpay_cvs: '取得繳費代碼，到 7-11、全家、萊爾富、OK 超商機台繳費',
    atm: '下單後顯示匯款帳號，轉帳完成請回報帳號後五碼',
    cod: '到超商取貨時付現（需選擇超商取貨）',
  },
  INVOICES: { member: '會員載具（寄送至 Email）', mobile: '手機條碼載具', company: '公司統編', donate: '捐贈發票' },
  SHIPPING: { home: '宅配到府', cvs: '超商取貨' },
};
