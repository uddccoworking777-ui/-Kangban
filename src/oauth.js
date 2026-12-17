// LINE／Google 快速登入（OAuth 2.0 + OpenID Connect）
// 金鑰在後台「系統 → LINE／Google 登入」填寫；網址可用環境變數改成測試伺服器
const crypto = require('crypto');
const { get, run, settings, hashPassword } = require('./db');

const PROVIDERS = {
  line: {
    name: 'LINE',
    col: 'line_sub',
    idKey: 'oauth_line_id',
    secretKey: 'oauth_line_secret',
    authUrl: () => process.env.LINE_AUTH_URL || 'https://access.line.me/oauth2/v2.1/authorize',
    tokenUrl: () => process.env.LINE_TOKEN_URL || 'https://api.line.me/oauth2/v2.1/token',
    scope: 'profile openid email',
    issuers: ['https://access.line.me'],
    extra: { bot_prompt: 'normal' },
  },
  google: {
    name: 'Google',
    col: 'google_sub',
    idKey: 'oauth_google_id',
    secretKey: 'oauth_google_secret',
    authUrl: () => process.env.GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: () => process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token',
    scope: 'openid email profile',
    issuers: ['https://accounts.google.com', 'accounts.google.com'],
    extra: { prompt: 'select_account' },
  },
};

const config = (p) => {
  const P = PROVIDERS[p];
  const s = settings();
  const id = String(s[P?.idKey] || '').trim();
  const secret = String(s[P?.secretKey] || '').trim();
  return P && id && secret ? { ...P, id, secret } : null;
};
const enabled = () => Object.keys(PROVIDERS).filter((p) => config(p));
// 登入完回到這個網址（要和 Google／LINE 後台登記的完全一樣）
const callbackUrl = (base, p) => `${base}/auth/${p}/callback`;

function authorizeUrl(p, base, state, nonce) {
  const c = config(p);
  const q = new URLSearchParams({ response_type: 'code', client_id: c.id, redirect_uri: callbackUrl(base, p), scope: c.scope, state, nonce, ...c.extra });
  return `${c.authUrl()}?${q}`;
}

const b64json = (s) => JSON.parse(Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));

// 用授權碼換 id_token，回傳 { sub, email, emailVerified, name }
async function exchange(p, base, code, nonce) {
  const c = config(p);
  if (!c) throw new Error(`${PROVIDERS[p]?.name || p} 登入尚未設定`);
  const res = await fetch(c.tokenUrl(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: callbackUrl(base, p), client_id: c.id, client_secret: c.secret }),
    signal: AbortSignal.timeout(15000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.id_token) throw new Error(`${c.name} 回應錯誤：${j.error_description || j.error || res.status}`);
  const [h, body, sig] = String(j.id_token).split('.');
  if (!body) throw new Error(`${c.name} 回傳的資料格式不正確`);
  const head = b64json(h);
  const t = b64json(body);
  // LINE 用 Channel Secret 簽章（HS256），可以直接驗證；Google 的 id_token 是透過 HTTPS 直接向 Google 取得，依規範不用另外驗簽
  if (p === 'line') {
    if (head.alg !== 'HS256') throw new Error('LINE 簽章格式不支援');
    const want = crypto.createHmac('sha256', c.secret).update(`${h}.${body}`).digest('base64url');
    if (!sig || want.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig))) throw new Error('LINE 簽章驗證失敗');
  }
  const aud = Array.isArray(t.aud) ? t.aud : [t.aud];
  if (!c.issuers.includes(t.iss)) throw new Error(`${c.name} 登入資料來源不正確`);
  if (!aud.includes(c.id)) throw new Error(`${c.name} 登入資料不是給這個網站的`);
  if (t.nonce !== nonce) throw new Error('登入資料驗證失敗，請再試一次');
  if (!t.exp || t.exp * 1000 < Date.now() - 60000) throw new Error('登入已逾時，請再試一次');
  if (!t.sub) throw new Error(`${c.name} 沒有回傳帳號識別碼`);
  const email = t.email ? String(t.email).trim().toLowerCase() : '';
  // Google 會告訴我們 Email 有沒有驗證；LINE 只會給驗證過的 Email
  const emailVerified = Boolean(email) && (p === 'line' ? true : t.email_verified === true || t.email_verified === 'true');
  return { sub: String(t.sub), email, emailVerified, name: String(t.name || '').trim().slice(0, 60) };
}

const randomPassword = () => hashPassword(crypto.randomBytes(24).toString('hex'));
const publicUser = (c) => ({ userId: c.id, customerId: c.id, name: c.name, email: c.email });

// 依第三方帳號找出（或建立）會員
// 回傳 { user, created } 或 { needEmail: true } 或 { error }
function resolve(p, prof) {
  const col = PROVIDERS[p].col;
  const linked = get(`SELECT * FROM customers WHERE ${col} = ?`, prof.sub);
  if (linked) return { user: publicUser(linked) };
  if (!prof.email) return { needEmail: true };
  if (!prof.emailVerified) return { error: `這個 ${PROVIDERS[p].name} 帳號的 Email 還沒驗證，請改用 Email 註冊。` };
  const c = get('SELECT * FROM customers WHERE email = ?', prof.email);
  if (c) {
    // 同一個 Email：自動連結。還沒驗證的帳號換掉密碼（避免別人先用這個 Email 註冊）；訪客變成會員
    const reset = !c.password || c.email_unverified;
    run(
      `UPDATE customers SET ${col} = ?, email_unverified = 0, email_verified_at = COALESCE(email_verified_at, datetime('now','localtime'))${reset ? ", password = ?, registered_at = datetime('now','localtime')" : ''}${!c.name && prof.name ? ', name = ?' : ''} WHERE id = ?`,
      ...[prof.sub, ...(reset ? [randomPassword()] : []), ...(!c.name && prof.name ? [prof.name] : []), c.id]
    );
    return { user: publicUser(c), created: !c.password };
  }
  return { user: create(p, prof.sub, prof.email, prof.name, true), created: true };
}
function create(p, sub, email, name, verified) {
  const col = PROVIDERS[p].col;
  const r = run(
    `INSERT INTO customers (name, email, password, ${col}, email_unverified, email_verified_at, registered_at) VALUES (?, ?, ?, ?, ?, ${verified ? "datetime('now','localtime')" : 'NULL'}, datetime('now','localtime'))`,
    name || email.split('@')[0],
    email,
    randomPassword(),
    sub,
    verified ? 0 : 1
  );
  return { userId: Number(r.lastInsertRowid), customerId: Number(r.lastInsertRowid), name: name || email.split('@')[0], email };
}
// LINE 沒給 Email：顧客自己填。已經有人用的 Email 不能直接接上（無法確認是本人）
function completeWithEmail(p, pending, email) {
  email = String(email || '').trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(email)) return { error: '請填寫正確的 Email' };
  if (get(`SELECT id FROM customers WHERE ${PROVIDERS[p].col} = ?`, pending.sub)) return { user: publicUser(get(`SELECT * FROM customers WHERE ${PROVIDERS[p].col} = ?`, pending.sub)) };
  if (get('SELECT id FROM customers WHERE email = ?', email)) return { exists: true, error: `這個 Email 已經有帳號或訂單紀錄。請用 Email 登入（沒有密碼可以按「忘記密碼」），再到「我的帳戶」連結 ${PROVIDERS[p].name}。` };
  return { user: create(p, pending.sub, email, pending.name, false), created: true };
}
// 已登入的會員連結第三方帳號
function link(p, customerId, prof) {
  const col = PROVIDERS[p].col;
  const other = get(`SELECT id FROM customers WHERE ${col} = ?`, prof.sub);
  if (other && other.id !== customerId) return { error: `這個 ${PROVIDERS[p].name} 帳號已經連結到另一個會員。` };
  run(`UPDATE customers SET ${col} = ? WHERE id = ?`, prof.sub, customerId);
  return { ok: `已連結 ${PROVIDERS[p].name}，下次可以直接用 ${PROVIDERS[p].name} 登入。` };
}
function unlink(p, customerId) {
  run(`UPDATE customers SET ${PROVIDERS[p].col} = NULL WHERE id = ?`, customerId);
  return { ok: `已取消連結 ${PROVIDERS[p].name}。` };
}

module.exports = { PROVIDERS, config, enabled, callbackUrl, authorizeUrl, exchange, resolve, completeWithEmail, link, unlink };
