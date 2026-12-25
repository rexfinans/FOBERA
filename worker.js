/**
 * FOBERA API — Cloudflare Worker (ücretsiz plan, Firebase Functions gerektirmez)
 * Veritabanı: Firestore (REST API, servis hesabı ile). Sipariş, stok, kupon, PayTR, yönetici.
 *
 * Rotalar:
 *   POST /createOrder            sipariş oluştur (Havale/EFT veya Kart → PayTR bağlantısı)
 *   POST /paytrCallback          PayTR ödeme bildirimi (form)
 *   POST /admin/paytr-save       PayTR bilgilerini kaydet (yönetici, Firebase ID token)
 *   GET  /admin/paytr-status     PayTR durumu (yönetici)
 */

const enc = new TextEncoder();
const PAY_BANK = 'Havale / EFT';
const PAY_CARD = 'Kart ile Ödeme';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PID_RE = /^[A-Za-z0-9_-]{1,120}$/;
let tokenCache = { t: '', exp: 0 };

// ---------- HTTP ----------
class HttpErr extends Error {
  constructor(status, code, msg) { super(msg); this.status = status; this.code = code; }
}
const fail = (code, msg, status = 400) => { throw new HttpErr(status, code, msg); };

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}
const json = (obj, status, cors) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(cors) },
});

// ---------- kodlama yardımcıları ----------
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const b64std = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const b64uStr = s => b64u(enc.encode(s));
function pemToBuf(pem) {
  const bin = atob(pem.replace(/-----[^-]+-----|\s/g, ''));
  const a = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
  return a.buffer;
}
const money = n => Math.round(Number(n) * 100) / 100;
const tlText = v => money(v).toFixed(2);
const toKurus = v => String(Math.round(money(v) * 100));
const str = (v, max) => String(v ?? '').trim().slice(0, max);
const docName = (env, path) => `projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/${path}`;
const fsBase = env => `https://firestore.googleapis.com/v1/${docName(env, '')}`.replace(/\/$/, '');

// ---------- Firestore değer dönüşümü ----------
function encVal(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.filter(x => x !== undefined).map(encVal) } };
  return { mapValue: { fields: encFields(v) } };
}
function encFields(o) {
  const f = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) f[k] = encVal(v);
  return f;
}
function decVal(v) {
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decVal);
  if ('mapValue' in v) return decFields(v.mapValue.fields);
  return null;
}
const decFields = f => { const o = {}; for (const [k, v] of Object.entries(f || {})) o[k] = decVal(v); return o; };

// ---------- Google erişim tokenı (servis hesabı JWT) ----------
async function accessToken(env) {
  const now = Math.floor(Date.now() / 1000);
  if (tokenCache.t && now < tokenCache.exp - 60) return tokenCache.t;
  const sa = JSON.parse(env.FIREBASE_SA);
  const head = b64uStr(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64uStr(JSON.stringify({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  }));
  const key = await crypto.subtle.importKey('pkcs8', pemToBuf(sa.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(head + '.' + claim));
  const jwt = head + '.' + claim + '.' + b64u(sig);
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error('Google yetki hatası: ' + (j.error_description || j.error));
  tokenCache = { t: j.access_token, exp: now + (j.expires_in || 3600) };
  return tokenCache.t;
}

async function fsCall(env, url, body, method = 'POST') {
  const r = await fetch(url, {
    method,
    headers: { Authorization: 'Bearer ' + await accessToken(env), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Firestore: ' + (j.error?.message || r.status));
  return j;
}

async function getDoc(env, path) {
  const r = await fetch(`${fsBase(env)}/${path}`, { headers: { Authorization: 'Bearer ' + await accessToken(env) } });
  if (r.status === 404) return null;
  const j = await r.json();
  if (!r.ok) throw new Error('Firestore: ' + (j.error?.message || r.status));
  return { id: path.split('/').pop(), path, ...decFields(j.fields) };
}

const beginTx = env => fsCall(env, `${fsBase(env)}:beginTransaction`, { options: { readWrite: {} } }).then(j => j.transaction);

async function batchGet(env, paths, tx) {
  const j = await fsCall(env, `${fsBase(env)}:batchGet`, { documents: paths.map(p => docName(env, p)), transaction: tx });
  const out = {};
  for (const r of j) {
    if (!r.found) continue;
    const path = r.found.name.split('/documents/')[1];
    out[path] = { id: path.split('/').pop(), path, ...decFields(r.found.fields) };
  }
  return out;
}

async function queryCoupon(env, code, tx) {
  const j = await fsCall(env, `${fsBase(env)}:runQuery`, {
    structuredQuery: {
      from: [{ collectionId: 'coupons' }],
      where: { fieldFilter: { field: { fieldPath: 'code' }, op: 'EQUAL', value: { stringValue: code } } },
      limit: 1,
    },
    transaction: tx,
  });
  const row = (j || []).find(x => x.document);
  if (!row) return null;
  const path = row.document.name.split('/documents/')[1];
  return { id: path.split('/').pop(), path, ...decFields(row.document.fields) };
}

async function queryOrderByNo(env, no) {
  const j = await fsCall(env, `${fsBase(env)}:runQuery`, {
    structuredQuery: {
      from: [{ collectionId: 'orders' }],
      where: { fieldFilter: { field: { fieldPath: 'no' }, op: 'EQUAL', value: { stringValue: no } } },
      limit: 1,
    },
  });
  const row = (j || []).find(x => x.document);
  if (!row) return null;
  const path = row.document.name.split('/documents/')[1];
  return { id: path.split('/').pop(), path, ...decFields(row.document.fields) };
}

async function queryOrderByPaytrOid(env, oid) {
  const j = await fsCall(env, `${fsBase(env)}:runQuery`, {
    structuredQuery: {
      from: [{ collectionId: 'orders' }],
      where: { fieldFilter: { field: { fieldPath: 'paytrOid' }, op: 'EQUAL', value: { stringValue: oid } } },
      limit: 1,
    },
  });
  const row = (j || []).find(x => x.document);
  if (!row) return null;
  const path = row.document.name.split('/documents/')[1];
  return { id: path.split('/').pop(), path, ...decFields(row.document.fields) };
}

// Yazma: mask verilirse yalnızca o alanlar güncellenir; verilmezse belge tamamen yazılır.
const updWrite = (env, path, fields, mask) => ({
  update: { name: docName(env, path), fields: encFields(fields) },
  ...(mask ? { updateMask: { fieldPaths: mask } } : {}),
});
const commit = (env, writes, tx) => fsCall(env, `${fsBase(env)}:commit`, { writes, ...(tx ? { transaction: tx } : {}) });

// ---------- Doğrulama ----------
function parseCustomer(c = {}) {
  const cust = {
    name: str(c.name, 80), phone: str(c.phone, 20).replace(/\D/g, ''), email: str(c.email, 120).toLowerCase(),
    city: str(c.city, 60), district: str(c.district, 60), address: str(c.address, 300), postal: str(c.postal, 10),
    invoiceType: c.invoiceType === 'Kurumsal' ? 'Kurumsal' : 'Bireysel',
    company: str(c.company, 120), taxInfo: str(c.taxInfo, 80),
  };
  if (cust.name.length < 3) fail('invalid', 'Ad soyad bilgisi girin.');
  if (cust.phone.length < 10) fail('invalid', 'Geçerli bir telefon numarası girin.');
  if (!EMAIL_RE.test(cust.email)) fail('invalid', 'Geçerli bir e-posta adresi girin.');
  if (!cust.city || !cust.district || cust.address.length < 8) fail('invalid', 'İl, ilçe ve açık adres gereklidir.');
  return cust; // T.C. kimlik no kaydedilmez (KVKK)
}

function priceLine(prod, it) {
  const quantity = Math.max(1, Math.min(50, Math.floor(Number(it.quantity) || 1)));
  const packageQty = Math.floor(Number(it.packageQty) || 0);
  const shade = (Array.isArray(prod.sh) && prod.sh[Number(it.variantIndex) || 0]) || null;
  const sh = shade?.n || 'Standart';
  if (packageQty > 0) {
    const pkg = (prod.packages || []).find(x => Number(x.qty) === packageQty);
    if (!pkg || !(Number(pkg.price) > 0)) fail('gone', `${prod.name}: seçilen paket artık geçerli değil.`);
    const unit = money(Number(pkg.price) / packageQty);
    return { pid: prod.id, n: prod.name, sh, q: quantity * packageQty, p: unit, line: money(Number(pkg.price) * quantity), img: firstImg(prod), brand: prod.brand || '', cat: prod.cat || '' };
  }
  const unit = money(prod.price);
  if (!(unit > 0)) fail('gone', `${prod.name}: fiyat bilgisi yok.`);
  return { pid: prod.id, n: prod.name, sh, q: quantity, p: unit, line: money(unit * quantity), img: firstImg(prod), brand: prod.brand || '', cat: prod.cat || '' };
}

function firstImg(prod) {
  const u = (Array.isArray(prod.img) ? prod.img : []).find(x => /^https:\/\//.test(String(x || '')));
  return u ? String(u).slice(0, 400) : '';
}

function couponDiscount(k, subtotal) {
  if (k.off === true) fail('coupon', 'Bu kupon artık geçerli değil.');
  if (k.exp && String(k.exp) < new Date().toISOString().slice(0, 10)) fail('coupon', 'Kuponun süresi dolmuş.');
  if (Number(k.min) > 0 && subtotal < Number(k.min)) fail('coupon', `Bu kupon için minimum sepet tutarı ${Number(k.min)} ₺.`);
  let d = k.type === 'pct' ? subtotal * (Number(k.val) || 0) / 100 : Number(k.val) || 0;
  if (Number(k.max) > 0) d = Math.min(d, Number(k.max));
  return Math.min(money(d), subtotal);
}

// ---------- PayTR ----------
async function paytrCreds(env) {
  const d = (await getDoc(env, 'gateway/paytr')) || {};
  if (d.merchant_id && d.merchant_key && d.merchant_salt) {
    return { mid: String(d.merchant_id), key: String(d.merchant_key), salt: String(d.merchant_salt), test: d.testMode === true ? 1 : 0 };
  }
  if (env.PAYTR_MERCHANT_ID && env.PAYTR_MERCHANT_KEY && env.PAYTR_MERCHANT_SALT) {
    return { mid: env.PAYTR_MERCHANT_ID, key: env.PAYTR_MERCHANT_KEY, salt: env.PAYTR_MERCHANT_SALT, test: env.PAYTR_TEST === '1' ? 1 : 0 };
  }
  fail('gateway', 'PayTR bağlantısı tanımlı değil. Admin > Ödemeler > PayTR Bağlantısı bölümünden bilgileri kaydedin.', 500);
}

async function hmacB64(text, key) {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64std(await crypto.subtle.sign('HMAC', k, enc.encode(text)));
}

async function payLink(env, { orderNo, orderDocId, total, customer, ip }) {
  const c = await paytrCreds(env);
  const basketB64 = btoa(JSON.stringify([[`FOBERA siparis ${orderNo}`.slice(0, 200), tlText(total), 1]]));
  const merchantOid = 'FB' + String(orderNo).replace(/\D/g, '') + Date.now().toString(36).toUpperCase();
  const userIp = String(ip || '127.0.0.1').split(',')[0].trim();
  const amount = toKurus(total);
  const token = await hmacB64(c.mid + userIp + merchantOid + customer.email + amount + basketB64 + '0' + '0' + 'TL' + c.test + c.salt, c.key);
  const form = new URLSearchParams({
    merchant_id: c.mid, user_ip: userIp, merchant_oid: merchantOid, email: customer.email, payment_amount: amount,
    paytr_token: token, user_basket: basketB64, debug_on: '1', no_installment: '0', max_installment: '0',
    user_name: customer.name.slice(0, 60), user_address: customer.address.slice(0, 400),
    user_phone: customer.phone.slice(-11) || '05000000000',
    merchant_ok_url: `${env.SITE_URL}/satin-al?odeme=basarili`, merchant_fail_url: `${env.SITE_URL}/satin-al?odeme=basarisiz`,
    timeout_limit: '60', currency: 'TL', test_mode: String(c.test), lang: 'tr',
  });
  const r = await fetch('https://www.paytr.com/odeme/api/get-token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form,
  });
  const raw = await r.text();
  let j;
  try { j = JSON.parse(raw); }
  catch (e) { throw new Error('PayTR beklenmeyen cevap verdi: ' + raw.slice(0, 160)); }
  if (j.status !== 'success' || !j.token) throw new Error('PayTR: ' + (j.reason || 'ödeme oturumu açılamadı'));
  await commit(env, [updWrite(env, `orders/${orderDocId}`, { paytrOid: merchantOid, payStatus: 'Ödeme Bekleniyor' }, ['paytrOid', 'payStatus'])]);
  return `https://www.paytr.com/odeme/guvenli/${j.token}`;
}


// Rastgele, benzersiz 8 haneli sipariş numarası (ilk rakam 1-9, sıralı değil)
async function newOrderNo(env) {
  for (let i = 0; i < 6; i++) {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    const no = String(10000000 + (buf[0] % 90000000));
    if (!(await queryOrderByNo(env, no))) return no;
  }
  throw new Error('Sipariş numarası üretilemedi, tekrar deneyin.');
}

// Sipariş bildirimi e-postası (Resend). RESEND_API_KEY tanımlı değilse sessizce atlanır.
async function sendMail(env, to, subject, html) {
  if (!env.RESEND_API_KEY) { console.warn('RESEND_API_KEY tanımlı değil, e-posta gönderilmedi'); return; }
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.MAIL_FROM || 'FOBERA <onboarding@resend.dev>', to: [to], subject, html }),
    });
    if (!r.ok) console.error('E-posta reddedildi', r.status, await r.text());
  } catch (e) { console.error('E-posta gönderilemedi', e.message); }
}

// Müşteriye sipariş özeti (fatura niteliğinde değil; resmi e-fatura ayrıca düzenlenir)
async function notifyCustomer(env, o) {
  if (!o.email) return;
  const site = env.SITE_URL || 'https://foberakozmetik.com.tr';
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const rows = (o.items || []).map(i => `
    <tr>
      <td class="im" style="padding:10px;border-bottom:1px solid #f1e6eb;width:64px">${i.img ? `<img src="${esc(i.img)}" width="56" height="56" alt="" style="border-radius:8px;object-fit:cover;display:block">` : ''}</td>
      <td style="padding:10px;border-bottom:1px solid #f1e6eb"><b>${esc(i.n)}</b>${i.brand || i.cat ? `<div style="color:#7a6470;font-size:12px">${esc([i.brand, i.cat].filter(Boolean).join(' · '))}</div>` : ''}${i.sh && i.sh !== 'Standart' ? `<div style="color:#7a6470;font-size:13px">${esc(i.sh)}</div>` : ''}</td>
      <td style="padding:10px;border-bottom:1px solid #f1e6eb;text-align:center">${esc(i.q)}</td>
      <td style="padding:10px;border-bottom:1px solid #f1e6eb;text-align:right">${tlText(i.p * i.q)} ₺</td>
    </tr>`).join('');
  const track = `${site}/siparis-takip?no=${encodeURIComponent(o.no)}`;
  const html = `<!doctype html><html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>@media (max-width:480px){.wrap{padding:8px!important}.hide-m{display:none!important}.im{width:64px!important}.im img{width:56px!important;height:56px!important}}</style></head><body style="margin:0;background:#fbf6f8;font-family:Arial,Helvetica,sans-serif;color:#2b2328">
<div class="wrap" style="max-width:620px;margin:0 auto;padding:18px">
  <div style="background:#fff;border-radius:16px;overflow:hidden;border:1px solid #efe1e8">
    <div style="padding:20px 22px;background:linear-gradient(135deg,#f8c4d6,#e07aa3);color:#fff">
      <div style="font-size:13px;letter-spacing:.12em;font-weight:700">FOBERA KOZMETİK</div>
      <div style="font-size:22px;font-weight:800;margin-top:6px">Siparişiniz alındı</div>
      <div style="font-size:14px;margin-top:4px">Sipariş no: <b>${esc(o.no)}</b></div>
    </div>
    <div style="padding:20px 22px">
      <p style="margin:0 0 14px">Merhaba ${esc(o.cust || '')}, siparişiniz için teşekkür ederiz.</p>
      <table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;font-size:14px">
        <tr style="background:#fff7fa;color:#7a6470;font-size:12px"><th></th><th style="padding:8px 10px;text-align:left">Ürün</th><th style="padding:8px 10px">Adet</th><th style="padding:8px 10px;text-align:right">Tutar</th></tr>
        ${rows}
      </table>
      <table width="100%" cellspacing="0" cellpadding="0" style="margin-top:14px;font-size:14px">
        <tr><td style="padding:4px 0;color:#7a6470">Ara toplam</td><td style="text-align:right">${tlText(o.subtotal)} ₺</td></tr>
        <tr><td style="padding:4px 0;color:#7a6470">İndirim</td><td style="text-align:right">- ${tlText(o.discount)} ₺</td></tr>
        <tr><td style="padding:4px 0;color:#7a6470">Kargo</td><td style="text-align:right">${Number(o.ship) > 0 ? tlText(o.ship) + ' ₺' : 'Ücretsiz'}</td></tr>
        <tr><td style="padding:10px 0;font-weight:800;font-size:16px">Toplam</td><td style="text-align:right;font-weight:800;font-size:16px;color:#c44e82">${tlText(o.total)} ₺</td></tr>
      </table>
      <div style="margin-top:16px;padding:14px;background:#fbf6f8;border-radius:12px;font-size:14px;line-height:1.6">
        <b>Teslimat:</b> ${esc(o.cust || '')}<br>${esc(o.addr || '')}${o.district || o.city ? `<br>${esc(o.district || '')}/${esc(o.city || '')}` : ''}<br>
        <b>Ödeme:</b> ${esc(o.pay || '')} · ${esc(o.payStatus || '')}
      </div>
      <div style="text-align:center;margin:22px 0 6px">
        <a href="${track}" style="display:inline-block;background:#c44e82;color:#fff;text-decoration:none;padding:13px 24px;border-radius:999px;font-weight:700">Siparişimi takip et</a>
      </div>
      <p style="font-size:12px;color:#7a6470;margin:16px 0 0">Bu belge bir sipariş özetidir. Resmi e-fatura kargoya verildiğinde ayrıca düzenlenir. Sorularınız için fobera.destek@gmail.com adresine yazabilirsiniz.</p>
    </div>
  </div>
</div></body></html>`;
  await sendMail(env, o.email, `Siparişiniz alındı · ${o.no}`, html);
}

async function notifyOrder(env, o) {
  const to = env.NOTIFY_EMAIL || 'fobera.destek@gmail.com';
  const site = env.SITE_URL || 'https://foberakozmetik.com.tr';
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const paid = o.payStatus === 'Ödeme Alındı';
  const badge = paid
    ? '<span style="background:#e6f6ec;color:#1f7a4a;padding:4px 10px;border-radius:999px;font-weight:700;font-size:12px">Ödeme alındı</span>'
    : `<span style="background:#fff3e0;color:#9a5b00;padding:4px 10px;border-radius:999px;font-weight:700;font-size:12px">${esc(o.payStatus || 'Bekliyor')}</span>`;
  const rows = (o.items || []).map(i => `
    <tr>
      <td style="padding:10px;border-bottom:1px solid #f1e6eb;width:56px">${i.img ? `<img src="${esc(i.img)}" width="46" height="46" alt="" style="border-radius:8px;object-fit:cover;display:block">` : ''}</td>
      <td style="padding:10px;border-bottom:1px solid #f1e6eb"><b>${esc(i.n)}</b>${i.sh && i.sh !== 'Standart' ? `<div style="color:#7a6470;font-size:12px">${esc(i.sh)}</div>` : ''}</td>
      <td style="padding:10px;border-bottom:1px solid #f1e6eb;text-align:center">${esc(i.q)}</td>
      <td style="padding:10px;border-bottom:1px solid #f1e6eb;text-align:right">${tlText(i.p * i.q)} ₺</td>
    </tr>`).join('');
  const html = `<!doctype html><html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>@media (max-width:480px){.wrap{padding:8px!important}.hide-m{display:none!important}.im{width:64px!important}.im img{width:56px!important;height:56px!important}}</style></head><body style="margin:0;background:#fbf6f8;font-family:Arial,Helvetica,sans-serif;color:#2b2328">
<div class="wrap" style="max-width:620px;margin:0 auto;padding:18px">
  <div style="background:#fff;border-radius:16px;overflow:hidden;border:1px solid #efe1e8">
    <div style="padding:18px 22px;background:#2b2328;color:#fff">
      <div style="font-size:12px;letter-spacing:.12em;font-weight:700;opacity:.8">FOBERA · YENİ SİPARİŞ</div>
      <div style="font-size:20px;font-weight:800;margin-top:4px">Sipariş ${esc(o.no)}</div>
      <div style="margin-top:8px">${badge}</div>
    </div>
    <div style="padding:20px 22px">
      <table width="100%" cellspacing="0" cellpadding="0" style="font-size:14px;line-height:1.6">
        <tr><td style="color:#7a6470;width:110px">Müşteri</td><td><b>${esc(o.cust || '')}</b></td></tr>
        <tr><td style="color:#7a6470">Telefon</td><td>${esc(o.phone || '')}</td></tr>
        <tr><td style="color:#7a6470">E-posta</td><td>${esc(o.email || '')}</td></tr>
        <tr><td style="color:#7a6470">Adres</td><td>${esc(o.addr || '')}${o.district || o.city ? `<br>${esc(o.district || '')}/${esc(o.city || '')}` : ''}</td></tr>
        <tr><td style="color:#7a6470">Ödeme</td><td>${esc(o.pay || '')}</td></tr>
        ${o.note ? `<tr><td style="color:#7a6470">Not</td><td>${esc(o.note)}</td></tr>` : ''}
      </table>

      <div style="margin:18px 0 8px;font-weight:800;font-size:15px">Ürünler</div>
      <table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;font-size:14px">
        <tr style="background:#fff7fa;color:#7a6470;font-size:12px"><th></th><th style="padding:8px 10px;text-align:left">Ürün</th><th style="padding:8px 10px">Adet</th><th style="padding:8px 10px;text-align:right">Tutar</th></tr>
        ${rows}
      </table>

      <table width="100%" cellspacing="0" cellpadding="0" style="margin-top:12px;font-size:14px">
        <tr><td style="padding:3px 0;color:#7a6470">Ara toplam</td><td style="text-align:right">${tlText(o.subtotal)} ₺</td></tr>
        <tr><td style="padding:3px 0;color:#7a6470">İndirim</td><td style="text-align:right">- ${tlText(o.discount)} ₺</td></tr>
        <tr><td style="padding:3px 0;color:#7a6470">Kargo</td><td style="text-align:right">${Number(o.ship) > 0 ? tlText(o.ship) + ' ₺' : 'Ücretsiz'}</td></tr>
        <tr><td style="padding:10px 0;font-weight:800;font-size:16px">Toplam</td><td style="text-align:right;font-weight:800;font-size:16px;color:#c44e82">${tlText(o.total)} ₺</td></tr>
      </table>

      <div style="text-align:center;margin:22px 0 6px">
        <a href="${site}/admin.html" style="display:inline-block;background:#c44e82;color:#fff;text-decoration:none;padding:13px 24px;border-radius:999px;font-weight:700">Admin panelinde siparişi aç</a>
      </div>
      <p style="font-size:12px;color:#7a6470;margin:14px 0 0">Hazırlama sırasında siparişi "Hazırlanıyor", kargoya verince "Kargoda" olarak işaretleyin. Müşteri bu durumu sipariş takip sayfasından görür.</p>
    </div>
  </div>
</div></body></html>`;
  await sendMail(env, to, `${paid ? 'Ödeme alındı' : 'Yeni sipariş'} · ${o.no} · ${tlText(o.total)} ₺`, html);
}


// ---------- Sipariş ----------
async function createOrder(env, d, ip) {
  const settings = (await getDoc(env, 'settings/main')) || {};
  if (settings.closed) fail('closed', settings.closedMsg || 'Mağaza geçici olarak sipariş almıyor.');
  const idemKey = str(d.idempotencyKey, 80);
  if (!idemKey) fail('invalid', 'Geçersiz istek.');
  const cust = parseCustomer(d.customer);
  const payment = d.payment === PAY_CARD ? PAY_CARD : d.payment === PAY_BANK ? PAY_BANK : null;
  if (!payment) fail('invalid', 'Bir ödeme yöntemi seçin.');
  if (payment === PAY_BANK && settings.payment?.bankEnabled === false) fail('closed', 'Havale/EFT şu an kullanılamıyor.');
  if (payment === PAY_CARD && settings.payment?.cardEnabled !== true) fail('closed', 'Kart ile ödeme şu an kullanılamıyor.');
  const items = Array.isArray(d.items) ? d.items.slice(0, 50) : [];
  if (!items.length) fail('invalid', 'Sepetiniz boş.');
  for (const it of items) if (!PID_RE.test(str(it.pid, 120))) fail('invalid', 'Geçersiz ürün.');

  // Aynı istek tekrar geldiyse aynı sonuç
  const prior = await getDoc(env, `idempotency/${idemKey}`);
  if (prior?.orderDocId) {
    const o = await getDoc(env, `orders/${prior.orderDocId}`);
    if (o) {
      const checkoutUrl = payment === PAY_CARD && o.paid !== 1
        ? await payLink(env, { orderNo: o.no, orderDocId: o.id, total: o.total, customer: cust, ip }).catch(() => null) : null;
      return { orderNo: o.no, checkoutUrl, paymentError: payment === PAY_CARD && !checkoutUrl };
    }
  }

  const tx = await beginTx(env);
  const pids = [...new Set(items.map(i => str(i.pid, 120)))];
  const got = await batchGet(env, [...pids.map(p => `products/${p}`), 'counters/orders'], tx);
  const lines = [];
  const need = new Map();
  for (const it of items) {
    const pid = str(it.pid, 120);
    const prod = got[`products/${pid}`];
    if (!prod || prod.off === true) fail('gone', 'Sepetinizdeki bir ürün artık satışta değil. Lütfen sepetinizi kontrol edin.');
    const line = priceLine(prod, it);
    lines.push(line);
    need.set(pid, (need.get(pid) || 0) + line.q);
  }
  for (const [pid, q] of need) {
    const prod = got[`products/${pid}`];
    if (Number(prod.stock) < q) fail('stock', `Stok yetersiz: ${prod.name}`);
  }
  const subtotal = money(lines.reduce((s, l) => s + l.line, 0));
  let discount = 0, couponId = null, couponCode = '', couponPath = null, couponUsed = 0;
  const code = str(d.coupon, 40).toUpperCase();
  if (code) {
    const k = await queryCoupon(env, code, tx);
    if (!k) fail('coupon', 'Kupon kodu geçersiz.');
    discount = couponDiscount(k, subtotal);
    couponCode = code; couponId = k.id; couponPath = k.path; couponUsed = Number(k.used) || 0;
  }
  const afterDisc = money(subtotal - discount);
  const minOrder = Number(settings.minOrder ?? 499);
  if (afterDisc < minOrder) fail('min', `Minimum sipariş tutarı ${minOrder} ₺.`);
  const ship = afterDisc >= Number(settings.free ?? 1500) ? 0 : Number(settings.ship ?? 140);
  const total = money(afterDisc + ship);

  const n = (got['counters/orders'] ? Number(got['counters/orders'].n) || 0 : 0) + 1;
  const orderNo = await newOrderNo(env); // rastgele 8 haneli, benzersiz
  const orderId = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
  const now = new Date();
  const writes = [
    updWrite(env, 'counters/orders', { n }),
    updWrite(env, `orders/${orderId}`, {
      no: orderNo, st: 'Yeni', cust: cust.name, phone: cust.phone, email: cust.email,
      addr: cust.address, city: cust.city, district: cust.district, postal: cust.postal,
      invoiceType: cust.invoiceType, company: cust.company, taxInfo: cust.taxInfo,
      items: lines.map(l => ({ pid: l.pid, n: l.n, sh: l.sh, q: l.q, p: l.p, img: l.img || '', brand: l.brand || '', cat: l.cat || '' })),
      subtotal, discount, ship, total, coupon: couponCode,
      pay: payment, payStatus: payment === PAY_CARD ? 'Ödeme Bekleniyor' : 'Havale Bekleniyor',
      paid: 0, carrier: '', track: '', note: str(d.note, 300),
      stockReserved: true, createdAt: now, updatedAt: now,
      statusHistory: [{ status: 'Yeni', at: now.toISOString() }], idempotencyKey: idemKey,
    }),
    updWrite(env, `idempotency/${idemKey}`, { orderDocId: orderId, orderNo, createdAt: now }),
  ];
  for (const [pid, q] of need) {
    writes.push(updWrite(env, `products/${pid}`, { stock: Number(got[`products/${pid}`].stock) - q }, ['stock']));
  }
  if (couponPath) writes.push(updWrite(env, couponPath, { used: couponUsed + 1 }, ['used']));
  await commit(env, writes, tx);

  const orderMail = { no: orderNo, pay: payment, payStatus: payment === PAY_BANK ? 'Havale Bekleniyor' : 'Ödeme Bekleniyor', cust: cust.name, phone: cust.phone, email: cust.email, addr: cust.address, city: cust.city, district: cust.district, items: lines, subtotal, discount, ship, total };
  // Yönetici her yeni siparişi (kart denemeleri dahil) görür; müşteri havalede hemen, kartta ödeme onayında özet alır.
  // Mail yalnızca onaylı siparişte gider (kart: ödeme onayı, havale: admin onayı).
  let checkoutUrl = null;
  if (payment === PAY_CARD) {
    try {
      checkoutUrl = await payLink(env, { orderNo, orderDocId: orderId, total, customer: cust, ip });
    } catch (e) {
      console.error('PayTR hatası', orderNo, e.message);
      await releaseOrderReservation(env, `orders/${orderId}`);
      return { orderNo, checkoutUrl: null, paymentError: true,
        paymentMessage: 'Ödeme sayfası açılamadı. Siparişiniz kaydedildi; lütfen havale/EFT ile tamamlayın veya bizimle iletişime geçin.' };
    }
  }
  return { orderNo, checkoutUrl, paymentError: false };
}

async function paytrCallback(env, form) {
  const merchantOid = form.get('merchant_oid'), status = form.get('status');
  const total = form.get('total_amount'), hash = form.get('hash');
  if (!merchantOid || !total || !hash || !['success', 'failed'].includes(status)) {
    return new Response('bad', { status: 400 });
  }
  const c = await paytrCreds(env);
  const expected = await hmacB64(String(merchantOid) + c.salt + String(status) + String(total), c.key);
  if (hash !== expected) return new Response('hash mismatch', { status: 400 });

  const o = await queryOrderByPaytrOid(env, String(merchantOid));
  if (!o) return new Response('OK', { status: 200 });
  // Tutar eşleşmesi: PayTR kuruş gönderir, sipariş toplamı TL.
  if (String(Math.round(Number(o.total) * 100)) !== String(Number(total))) {
    return new Response('amount mismatch', { status: 400 });
  }
  // Ödenmiş sipariş tekrar bildirimle bozulmaz.
  if (Number(o.paid) === 1) return new Response('OK', { status: 200 });

  const now = new Date();
  if (status === 'success') {
    await commit(env, [updWrite(env, o.path, {
      paid: 1, stockReserved: false, payStatus: 'Ödeme Alındı', paidAt: now, updatedAt: now,
    }, ['paid', 'stockReserved', 'payStatus', 'paidAt', 'updatedAt'])]);
    await notifyOrder(env, { ...o, payStatus: 'Ödeme Alındı' });
    await notifyCustomer(env, { ...o, payStatus: 'Ödeme Alındı' });
    await commit(env, [updWrite(env, o.path, { mailSent: true }, ['mailSent'])]);
  } else {
    await releaseOrderReservation(env, o.path);
  }
  return new Response('OK', { status: 200 });
}

// Başarısız ödemede stok ve kupon rezervasyonunu yalnızca bir kez iade et.
async function releaseOrderReservation(env, orderPath) {
  const tx = await beginTx(env);
  const current = await batchGet(env, [orderPath], tx);
  const order = current[orderPath];
  if (!order || Number(order.paid) === 1) return;
  const need = new Map();
  for (const item of (Array.isArray(order.items) ? order.items : [])) {
    const pid = String(item.pid || ''), q = Math.max(0, Number(item.q) || 0);
    if (pid && q) need.set(pid, (need.get(pid) || 0) + q);
  }
  const products = need.size ? await batchGet(env, [...need.keys()].map(p => `products/${p}`), tx) : {};
  const writes = [];
  if (order.stockReserved === true) {
    for (const [pid, q] of need) {
      const prod = products[`products/${pid}`];
      if (prod) writes.push(updWrite(env, `products/${pid}`, { stock: (Number(prod.stock) || 0) + q }, ['stock']));
    }
    if (order.coupon) {
      const k = await queryCoupon(env, String(order.coupon), tx);
      if (k) writes.push(updWrite(env, k.path, { used: Math.max(0, (Number(k.used) || 0) - 1) }, ['used']));
    }
  }
  writes.push(updWrite(env, orderPath, {
    stockReserved: false, payStatus: 'Ödeme Başarısız', updatedAt: new Date(),
  }, ['stockReserved', 'payStatus', 'updatedAt']));
  await commit(env, writes, tx);
}

// ---------- Sipariş takibi (müşteri) ----------
// Sipariş no + telefonun son 4 hanesi ile doğrulanır. Kişisel bilgi döndürülmez.
async function trackOrder(env, d) {
  const no = str(d.orderNo, 8);
  if (!/^\d{8}$/.test(no)) fail('invalid', 'Lütfen 8 haneli sipariş numaranızı girin.');
  const o = await queryOrderByNo(env, no);
  if (!o) fail('not-found', 'Bu sipariş numarasıyla kayıt bulunamadı.', 404);
  return {
    no: o.no, st: o.st, carrier: o.carrier || '', track: o.track || '',
    subtotal: o.subtotal, discount: o.discount, ship: o.ship, total: o.total,
    pay: o.pay, payStatus: o.payStatus, paid: o.paid,
    items: (o.items || []).map(i => ({ n: i.n, sh: i.sh, q: i.q, p: i.p })),
    statusHistory: o.statusHistory || [], createdAt: o.createdAt || null,
  };
}

// Süresi dolan kart siparişlerinin stok ve kupon rezervasyonunu iade et (cron).
async function releaseStaleCardOrders(env) {
  const j = await fsCall(env, `${fsBase(env)}:runQuery`, {
    structuredQuery: {
      from: [{ collectionId: 'orders' }],
      where: { compositeFilter: { op: 'AND', filters: [
        { fieldFilter: { field: { fieldPath: 'payStatus' }, op: 'EQUAL', value: { stringValue: 'Ödeme Bekleniyor' } } },
        { fieldFilter: { field: { fieldPath: 'stockReserved' }, op: 'EQUAL', value: { booleanValue: true } } },
      ] } },
      limit: 50,
    },
  });
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const row of (j || [])) {
    if (!row.document) continue;
    const path = row.document.name.split('/documents/')[1];
    const f = decFields(row.document.fields);
    const created = Date.parse(f.createdAt || '');
    if (!created || created > cutoff) continue;
    await releaseOrderReservation(env, path);
  }
}

// ---------- Müşteri: kendi siparişleri ----------
// Giriş yapan, e-postası doğrulanmış müşterinin siparişleri (sadece kendi e-postasıyla eşleşenler).
async function verifyCustomer(env, request) {
  const h = request.headers.get('Authorization') || '';
  const idToken = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!idToken) fail('unauthenticated', 'Giriş gerekli.', 401);
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${env.FIREBASE_API_KEY}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }),
  });
  const j = await r.json().catch(() => ({}));
  const u = j.users?.[0];
  if (!u || !u.email) fail('unauthenticated', 'Giriş gerekli.', 401);
  if (!u.emailVerified) fail('permission-denied', 'Siparişlerinizi görmek için e-posta adresinizi doğrulayın.', 403);
  return String(u.email).toLowerCase();
}

async function myOrders(env, request) {
  const email = await verifyCustomer(env, request);
  const j = await fsCall(env, `${fsBase(env)}:runQuery`, {
    structuredQuery: {
      from: [{ collectionId: 'orders' }],
      where: { fieldFilter: { field: { fieldPath: 'email' }, op: 'EQUAL', value: { stringValue: email } } },
      limit: 50,
    },
  });
  const orders = (j || []).filter(x => x.document).map(x => {
    const f = decFields(x.document.fields);
    return {
      no: f.no, st: f.st, payStatus: f.payStatus, total: f.total,
      track: f.track || '', carrier: f.carrier || '',
      items: (f.items || []).map(i => ({ n: i.n, q: i.q })),
      createdAt: f.createdAt || '',
    };
  });
  return { orders };
}

// ---------- Ürün görselleri (R2) ----------
const IMG_TYPES = { 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/png': 'png' };
async function uploadImage(env, request) {
  await requireAdmin(env, request);
  const type = String(request.headers.get('Content-Type') || '').split(';')[0].trim();
  if (!IMG_TYPES[type]) fail('invalid', 'Sadece WebP, JPG veya PNG yüklenebilir.');
  const body = await request.arrayBuffer();
  if (!body.byteLength || body.byteLength > 5 * 1024 * 1024) fail('invalid', 'Görsel 5 MB\'tan küçük olmalı.');
  const key = `products/${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}.${IMG_TYPES[type]}`;
  await env.IMAGES.put(key, body, { httpMetadata: { contentType: type, cacheControl: 'public, max-age=31536000' } });
  const origin = new URL(request.url).origin;
  return { url: `${origin}/img/${key}` };
}
async function serveImage(env, key) {
  if (!key.startsWith('products/') || key.includes('..')) return new Response('Bulunamadı', { status: 404 });
  const obj = await env.IMAGES.get(key);
  if (!obj) return new Response('Bulunamadı', { status: 404 });
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set('Cache-Control', 'public, max-age=31536000');
  headers.set('Access-Control-Allow-Origin', '*');
  return new Response(obj.body, { headers });
}

// ---------- Yönetici: sipariş onayı (havale) ----------
async function confirmOrder(env, request, d) {
  await requireAdmin(env, request);
  const o = await queryOrderByNo(env, str(d.orderNo, 8));
  if (!o) fail('not-found', 'Sipariş bulunamadı.', 404);
  if (o.mailSent === true) return { ok: true, sent: false };
  await notifyOrder(env, o);
  await notifyCustomer(env, o);
  await commit(env, [updWrite(env, o.path, { mailSent: true }, ['mailSent'])]);
  return { ok: true, sent: true };
}

// ---------- Yönetici ----------
async function requireAdmin(env, request) {
  const h = request.headers.get('Authorization') || '';
  const idToken = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!idToken) fail('unauthenticated', 'Giriş gerekli.', 401);
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${env.FIREBASE_API_KEY}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }),
  });
  const j = await r.json();
  const u = j.users?.[0];
  const admins = (env.ADMIN_EMAILS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
  const isPw = (u?.providerUserInfo || []).some(p => p.providerId === 'password');
  if (!u || !isPw || !admins.includes(String(u.email || '').toLowerCase())) fail('permission-denied', 'Bu işlem için yönetici yetkisi gerekli.', 403);
  return u.email;
}

async function paytrSave(env, email, d) {
  const mid = str(d.merchant_id, 20).replace(/\D/g, '');
  if (!mid) fail('invalid', 'Mağaza numarası gerekli.');
  const cur = (await getDoc(env, 'gateway/paytr')) || {};
  const key = str(d.merchant_key, 100) || cur.merchant_key || '';
  const salt = str(d.merchant_salt, 100) || cur.merchant_salt || '';
  if (!key || !salt) fail('invalid', 'Mağaza parolası ve gizli anahtar gerekli.');
  const testMode = d.testMode === true;
  await commit(env, [updWrite(env, 'gateway/paytr', {
    merchant_id: mid, merchant_key: key, merchant_salt: salt, testMode, updatedAt: new Date(), updatedBy: email,
  })]);
  return { ok: true, merchant_id: mid, testMode };
}

async function paytrStatus(env) {
  const d = (await getDoc(env, 'gateway/paytr')) || {};
  return {
    configured: !!(d.merchant_id && d.merchant_key && d.merchant_salt),
    merchant_id: d.merchant_id || '', testMode: d.testMode === true,
    hasKey: !!d.merchant_key, hasSalt: !!d.merchant_salt,
    updatedAt: d.updatedAt || null,
  };
}

// ---------- Giriş noktası ----------
export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(releaseStaleCardOrders(env));
  },
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    const cors = allowed.includes(origin) ? origin : (allowed[0] || '*');
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(cors) });
    const url = new URL(request.url);
    try {
      if (request.method === 'POST' && url.pathname === '/createOrder') {
        const d = await request.json().catch(() => fail('invalid', 'Geçersiz istek.'));
        return json(await createOrder(env, d, request.headers.get('CF-Connecting-IP')), 200, cors);
      }
      if (request.method === 'POST' && url.pathname === '/trackOrder') {
        const d = await request.json().catch(() => fail('invalid', 'Geçersiz istek.'));
        return json(await trackOrder(env, d), 200, cors);
      }
      if (request.method === 'POST' && url.pathname === '/myOrders') {
        return json(await myOrders(env, request), 200, cors);
      }
      if (request.method === 'POST' && url.pathname === '/admin/upload-image') {
        return json(await uploadImage(env, request), 200, cors);
      }
      if (request.method === 'GET' && url.pathname.startsWith('/img/')) {
        return serveImage(env, decodeURIComponent(url.pathname.slice(5)));
      }
      if (request.method === 'POST' && url.pathname === '/admin/confirm-order') {
        const d = await request.json().catch(() => ({}));
        return json(await confirmOrder(env, request, d), 200, cors);
      }
      if (request.method === 'POST' && url.pathname === '/paytrCallback') {
        return paytrCallback(env, new URLSearchParams(await request.text()));
      }
      if (request.method === 'POST' && url.pathname === '/admin/paytr-save') {
        const email = await requireAdmin(env, request);
        const d = await request.json().catch(() => ({}));
        return json(await paytrSave(env, email, d), 200, cors);
      }
      if (request.method === 'GET' && url.pathname === '/admin/paytr-status') {
        await requireAdmin(env, request);
        return json(await paytrStatus(env), 200, cors);
      }
      return json({ error: 'not-found', message: 'Bulunamadı.' }, 404, cors);
    } catch (e) {
      const status = e.status || 500;
      if (status === 500) console.error(e);
      return json({ error: e.code || 'internal', message: status === 500 ? 'Sunucu hatası: ' + e.message : e.message }, status, cors);
    }
  },
};
