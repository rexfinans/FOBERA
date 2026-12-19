/**
 * FOBERA — Sunucu tarafı (Firebase Functions v2, Node 20, europe-west1)
 * ------------------------------------------------------------------
 * createOrder   : Mağazadan gelen sipariş. Fiyat, kupon, kargo, stok ve minimum tutar
 *                 SUNUCUDA hesaplanır (müşteri tarayıcıdan tutarı değiştiremez).
 *                 Havale/EFT için sipariş kaydını oluşturur. Kart için PayTR ödeme bağlantısı üretir.
 * paytrCallback : PayTR'ın ödeme sonucu bildirimi. Hash doğrulanır, sipariş güncellenir.
 *
 * Kurulum:
 *   npm install   (functions klasöründe)
 *   firebase deploy --only functions
 * PayTR bilgileri admin panelinden (Ödemeler > PayTR Bağlantısı) girilir.
 * PayTR bilgileri yönetici panelinden kaydedilir; gateway/paytr belgesi istemci kurallarıyla kapatılmalıdır.
 * PayTR panelinde "Bildirim URL" = https://<region>-<proje>.cloudfunctions.net/paytrCallback
 * Test için ortam değişkeni PAYTR_TEST=1 (canlıda 0 / tanımsız).
 */
const { onCall, HttpsError, onRequest } = require('firebase-functions/v2/https');
const admin = require('firebase-admin');
const crypto = require('crypto');

admin.initializeApp();
const db = admin.firestore();
const FieldValue = admin.firestore.FieldValue;

const REGION = 'europe-west1';
const SITE_URL = process.env.SITE_URL || 'https://foberakozmetik.com.tr';

// Beklenmeyen hatalar istemciye "internal" olarak düşmesin: gerçek nedeni (yetki, veritabanı vb.) döndür.
const safe = (fn) => async (req) => {
  try { return await fn(req); }
  catch (e) {
    if (e instanceof HttpsError) throw e;
    console.error('Callable hatası:', e);
    throw new HttpsError('failed-precondition', 'Sunucu hatası: ' + String(e?.message || e).slice(0, 300));
  }
};

const GATEWAY_DOC = () => db.collection('gateway').doc('paytr');
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);

// PayTR bilgileri yalnızca sunucudan erişilen gateway/paytr belgesinden okunur.
// Firestore istemci kurallarında match /gateway/{docId} için read/write false olmalıdır.
async function paytrCreds() {
  const s = await GATEWAY_DOC().get();
  const d = s.exists ? s.data() : {};
  if (!d.merchant_id || !d.merchant_key || !d.merchant_salt) {
    fail('PayTR bağlantısı tanımlı değil. Admin > Ödemeler > PayTR Bağlantısı bölümünden bilgileri kaydedin.');
  }
  return {
    mid: String(d.merchant_id),
    key: String(d.merchant_key),
    salt: String(d.merchant_salt),
    test: d.testMode === true ? 1 : 0,
  };
}

function assertAdmin(req) {
  if (!req.auth) fail('Giriş gerekli.', 'unauthenticated');
  const t = req.auth.token;
  if (t.firebase?.sign_in_provider !== 'password' || !ADMIN_EMAILS.includes(String(t.email || '').toLowerCase())) {
    fail('Bu işlem için yönetici yetkisi gerekli.', 'permission-denied');
  }
}

const PAY_BANK = 'Havale / EFT';
const PAY_CARD = 'Kart ile Ödeme';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ---------- yardımcılar ----------
const money = n => Math.round(Number(n) * 100) / 100;
const toKurus = v => String(Math.round(money(v) * 100));
const tlText = v => money(v).toFixed(2);
const hmacB64 = (str, key) => crypto.createHmac('sha256', key).update(str).digest('base64');
const str = (v, max) => String(v ?? '').trim().slice(0, max);
const today = () => new Date().toISOString().slice(0, 10);
const fail = (msg, code = 'failed-precondition') => { throw new HttpsError(code, msg); };

async function getSettings() {
  const s = await db.collection('settings').doc('main').get();
  return s.exists ? s.data() : {};
}

function parseCustomer(c = {}) {
  const cust = {
    name: str(c.name, 80), phone: str(c.phone, 20).replace(/\D/g, ''), email: str(c.email, 120).toLowerCase(),
    city: str(c.city, 60), district: str(c.district, 60), address: str(c.address, 300), postal: str(c.postal, 10),
    invoiceType: c.invoiceType === 'Kurumsal' ? 'Kurumsal' : 'Bireysel',
    company: str(c.company, 120), taxInfo: str(c.taxInfo, 80),
  };
  if (cust.name.length < 3) fail('Ad soyad bilgisi girin.', 'invalid-argument');
  if (cust.phone.length < 10) fail('Geçerli bir telefon numarası girin.', 'invalid-argument');
  if (!EMAIL_RE.test(cust.email)) fail('Geçerli bir e-posta adresi girin.', 'invalid-argument');
  if (!cust.city || !cust.district || cust.address.length < 8) fail('İl, ilçe ve açık adres gereklidir.', 'invalid-argument');
  return cust; // T.C. kimlik no bilinçli olarak kaydedilmez (KVKK)
}

// Sepet satırını ürün fiyatından hesapla. Admin "stok" = satılan birim (q) olarak düşülür.
function priceLine(prod, it) {
  const quantity = Math.max(1, Math.min(50, Math.floor(Number(it.quantity) || 1)));
  const packageQty = Math.floor(Number(it.packageQty) || 0);
  const shade = (Array.isArray(prod.sh) && prod.sh[Number(it.variantIndex) || 0]) || null;
  const sh = shade?.n || 'Standart';
  if (packageQty > 0) {
    const pkg = (prod.packages || []).find(x => Number(x.qty) === packageQty);
    if (!pkg || !(Number(pkg.price) > 0)) fail(`${prod.name}: seçilen paket artık geçerli değil.`);
    const unit = money(Number(pkg.price) / packageQty);
    return { pid: prod.id, n: prod.name, sh, q: quantity * packageQty, p: unit, line: money(Number(pkg.price) * quantity) };
  }
  const unit = money(prod.price);
  if (!(unit > 0)) fail(`${prod.name}: fiyat bilgisi yok.`);
  return { pid: prod.id, n: prod.name, sh, q: quantity, p: unit, line: money(unit * quantity) };
}

async function applyCoupon(tx, code, subtotal) {
  const c = str(code, 40).toUpperCase();
  if (!c) return null;
  const snap = await tx.get(db.collection('coupons').where('code', '==', c).limit(1));
  if (snap.empty) fail('Kupon kodu geçersiz.');
  const k = snap.docs[0].data();
  if (k.off === true) fail('Bu kupon artık geçerli değil.');
  if (k.exp && String(k.exp) < today()) fail('Kuponun süresi dolmuş.');
  if (Number(k.min) > 0 && subtotal < Number(k.min)) fail(`Bu kupon için minimum sepet tutarı ${Number(k.min)} ₺.`);
  let discount = k.type === 'pct' ? subtotal * (Number(k.val) || 0) / 100 : Number(k.val) || 0;
  if (Number(k.max) > 0) discount = Math.min(discount, Number(k.max));
  discount = Math.min(money(discount), subtotal);
  return { id: snap.docs[0].id, code: c, discount };
}

async function nextOrderNo(tx) {
  const ref = db.collection('counters').doc('orders');
  const snap = await tx.get(ref);
  const n = (snap.exists ? Number(snap.data().n) || 0 : 0) + 1;
  tx.set(ref, { n }, { merge: true });
  return `FB${new Date().getFullYear()}${String(n).padStart(6, '0')}`;
}

// ---------- PayTR ----------
async function createPayTRCheckout({ orderNo, orderDocId, total, customer, ip }) {
  const basketRows = [[`FOBERA siparis ${orderNo}`.slice(0, 200), tlText(total), 1]];
  // PayTR expects user_basket as Base64(JSON.stringify([...])).
  const basketB64 = Buffer.from(JSON.stringify(basketRows), 'utf8').toString('base64');
  const merchantOid = 'FB' + String(orderNo).replace(/\D/g, '') + Date.now().toString(36).toUpperCase();
  const userIp = String(ip || '127.0.0.1').split(',')[0].trim();
  const email = customer.email;
  const amount = toKurus(total);
  const { mid, key, salt, test } = await paytrCreds();
  const hashStr = mid + userIp + merchantOid + email + amount + basketB64 + '0' + '0' + 'TL' + test;
  const token = hmacB64(hashStr + salt, key);
  const form = new URLSearchParams({
    merchant_id: mid, user_ip: userIp, merchant_oid: merchantOid, email, payment_amount: amount,
    paytr_token: token, user_basket: basketB64, debug_on: '0', no_installment: '0', max_installment: '0',
    user_name: customer.name.slice(0, 60), user_address: customer.address.slice(0, 400),
    user_phone: customer.phone.slice(-11) || '05000000000',
    merchant_ok_url: `${SITE_URL}/?odeme=basarili`, merchant_fail_url: `${SITE_URL}/?odeme=basarisiz`,
    timeout_limit: '30', currency: 'TL', test_mode: String(test), lang: 'tr',
  });
  const r = await fetch('https://www.paytr.com/odeme/api/get-token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form,
  });
  const j = await r.json();
  if (j.status !== 'success' || !j.token) {
    console.error('PayTR get-token hatası', j);
    throw new Error('PayTR ödeme oturumu oluşturulamadı');
  }
  await db.collection('orders').doc(orderDocId).set({ paytrOid: merchantOid, paymentStatus: 'Ödeme Bekleniyor' }, { merge: true });
  return `https://www.paytr.com/odeme/guvenli/${j.token}`;
}

// ---------- createOrder (mağaza bu fonksiyonu çağırır) ----------
exports.createOrder = onCall(
  { region: REGION, cors: true },
  safe(async (req) => {
    const d = req.data || {};
    const settings = await getSettings();
    if (settings.closed) fail(settings.closedMsg || 'Mağaza geçici olarak sipariş almıyor.');

    const idemKey = str(d.idempotencyKey, 80);
    if (!idemKey) fail('Geçersiz istek.', 'invalid-argument');
    const cust = parseCustomer(d.customer);
    const payment = d.payment === PAY_CARD ? PAY_CARD : d.payment === PAY_BANK ? PAY_BANK : null;
    if (!payment) fail('Bir ödeme yöntemi seçin.', 'invalid-argument');
    if (payment === PAY_BANK && settings.payment?.bankEnabled === false) fail('Havale/EFT şu an kullanılamıyor.');
    if (payment === PAY_CARD && settings.payment?.cardEnabled !== true) fail('Kart ile ödeme şu an kullanılamıyor.');
    const items = Array.isArray(d.items) ? d.items.slice(0, 50) : [];
    if (!items.length) fail('Sepetiniz boş.', 'invalid-argument');

    // Idempotency: aynı istek tekrar gelirse aynı sonuç
    const idemRef = db.collection('idempotency').doc(idemKey);
    const prior = await idemRef.get();
    if (prior.exists && prior.data().orderDocId) {
      const o = await db.collection('orders').doc(prior.data().orderDocId).get();
      if (o.exists) {
        const od = o.data();
        const checkoutUrl = payment === PAY_CARD && od.paid !== 1
          ? await createPayTRCheckout({ orderNo: od.no, orderDocId: o.id, total: od.total, customer: cust, ip: req.rawRequest?.ip }).catch(() => null)
          : null;
        return { orderNo: od.no, checkoutUrl, paymentError: payment === PAY_CARD && !checkoutUrl };
      }
    }

    // Ürünleri ve fiyatları sunucuda oku
    const ids = [...new Set(items.map(i => str(i.pid, 120)).filter(Boolean))];
    const refs = ids.map(id => db.collection('products').doc(id));
    const lines = [];
    let orderDocId, orderNo, subtotal = 0, discount = 0, ship = 0, total = 0, couponCode = '', couponId = null;

    await db.runTransaction(async (tx) => {
      const snaps = await tx.getAll(...refs);
      const byId = new Map(snaps.filter(s => s.exists).map(s => [s.id, { id: s.id, ...s.data() }]));
      const need = new Map();
      lines.length = 0;
      for (const it of items) {
        const prod = byId.get(str(it.pid, 120));
        if (!prod || prod.off === true) fail('Sepetinizdeki bir ürün artık satışta değil. Lütfen sepetinizi kontrol edin.');
        const line = priceLine(prod, it);
        lines.push(line);
        need.set(prod.id, (need.get(prod.id) || 0) + line.q);
      }
      for (const [pid, qty] of need) {
        const prod = byId.get(pid);
        if (Number(prod.stock) < qty) fail(`Stok yetersiz: ${prod.name}`);
      }
      subtotal = money(lines.reduce((s, l) => s + l.line, 0));
      const coupon = await applyCoupon(tx, d.coupon, subtotal);
      discount = coupon?.discount || 0;
      couponCode = coupon?.code || '';
      couponId = coupon?.id || null;
      const afterDisc = money(subtotal - discount);
      const minOrder = Number(settings.minOrder ?? 499);
      if (afterDisc < minOrder) fail(`Minimum sipariş tutarı ${minOrder} ₺.`);
      ship = afterDisc >= Number(settings.free ?? 1500) ? 0 : Number(settings.ship ?? 140);
      total = money(afterDisc + ship);

      orderNo = await nextOrderNo(tx);
      const orderRef = db.collection('orders').doc();
      orderDocId = orderRef.id;
      const iso = new Date().toISOString();
      tx.set(orderRef, {
        no: orderNo, st: 'Yeni', cust: cust.name, phone: cust.phone, email: cust.email,
        addr: cust.address, city: cust.city, district: cust.district, postal: cust.postal,
        invoiceType: cust.invoiceType, company: cust.company, taxInfo: cust.taxInfo,
        items: lines.map(l => ({ pid: l.pid, n: l.n, sh: l.sh, q: l.q, p: l.p })),
        subtotal, discount, ship, total, coupon: couponCode,
        pay: payment, payStatus: payment === PAY_CARD ? 'Ödeme Bekleniyor' : 'Havale Bekleniyor',
        paid: 0, carrier: '', track: '', note: str(d.note, 300),
        stockReserved: true, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
        statusHistory: [{ status: 'Yeni', at: iso }], idempotencyKey: idemKey,
      });
      for (const [pid, qty] of need) {
        tx.update(db.collection('products').doc(pid), { stock: Number(byId.get(pid).stock) - qty });
      }
      if (couponId) tx.update(db.collection('coupons').doc(couponId), { used: FieldValue.increment(1) });
      tx.set(idemRef, { orderDocId, orderNo, createdAt: FieldValue.serverTimestamp() });
    });

    let checkoutUrl = null;
    if (payment === PAY_CARD) {
      try {
        checkoutUrl = await createPayTRCheckout({
          orderNo, orderDocId, total, customer: cust, ip: req.rawRequest?.ip,
        });
      } catch (e) {
        console.error('PayTR hatası', orderNo, e.message);
        return { orderNo, paymentError: true, paymentMessage: 'Ödeme sayfası açılamadı. Siparişiniz kaydedildi; lütfen havale/EFT ile tamamlayın veya bizimle iletişime geçin.' };
      }
    }
    return { orderNo, checkoutUrl, paymentError: false };
  })
);


// ---------- PayTR bildirimi ----------
exports.paytrCallback = onRequest(
  { region: REGION },
  async (req, res) => {
    try {
      const { merchant_oid, status, total_amount, hash } = req.body || {};
      if (!merchant_oid || !['success', 'failed'].includes(String(status))) {
        return res.status(400).send('invalid callback');
      }
      const c = await paytrCreds();
      const expected = hmacB64(String(merchant_oid) + c.salt + String(status) + String(total_amount), c.key);
      const givenBuf = Buffer.from(String(hash || ''));
      const expectedBuf = Buffer.from(expected);
      if (givenBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(givenBuf, expectedBuf)) {
        return res.status(400).send('hash mismatch');
      }

      const q = await db.collection('orders').where('paytrOid', '==', String(merchant_oid)).limit(1).get();
      if (!q.empty) {
        const orderRef = q.docs[0].ref;
        const iso = new Date().toISOString();
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(orderRef);
          if (!snap.exists) return;
          const order = snap.data();
          // Reject signed callbacks if the amount does not match this order.
          if (Math.round(Number(order.total || 0) * 100) !== Number(total_amount)) {
            throw new Error('PayTR callback tutarı sipariş tutarıyla eşleşmiyor.');
          }
          // Once paid, a later duplicate/failure callback must not downgrade the order.
          if (order.paid === 1) return;

          if (status === 'success') {
            tx.set(orderRef, {
              paid: 1,
              payStatus: 'Ödeme Alındı',
              paidAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
              statusHistory: FieldValue.arrayUnion({ status: 'Ödeme Alındı', at: iso }),
            }, { merge: true });
            return;
          }

          // Release reserved stock exactly once on a failed payment.
          if (order.stockReserved === true) {
            const quantities = new Map();
            for (const item of (Array.isArray(order.items) ? order.items : [])) {
              const pid = String(item.pid || '');
              const qty = Number(item.q) || 0;
              if (pid && qty > 0) quantities.set(pid, (quantities.get(pid) || 0) + qty);
            }
            const refs = [...quantities.keys()].map(pid => db.collection('products').doc(pid));
            const productSnaps = refs.length ? await tx.getAll(...refs) : [];
            productSnaps.forEach((productSnap) => {
              if (!productSnap.exists) return;
              const qty = quantities.get(productSnap.id) || 0;
              tx.update(productSnap.ref, { stock: Number(productSnap.data().stock || 0) + qty });
            });
          }
          tx.set(orderRef, {
            payStatus: 'Ödeme Başarısız',
            stockReserved: false,
            updatedAt: FieldValue.serverTimestamp(),
            statusHistory: FieldValue.arrayUnion({ status: 'Ödeme Başarısız', at: iso }),
          }, { merge: true });
        });
      }
      // PayTR retries callbacks unless it receives HTTP 200.
      return res.status(200).send('OK');
    } catch (e) {
      console.error('PayTR callback hatası:', e);
      return res.status(500).send('error');
    }
  }
);

// ---------- Sipariş takibi: sipariş numarası + telefonun son 4 hanesi ----------
// İstemci hiçbir sipariş belgesini doğrudan okuyamaz; yalnızca doğrulanan alanlar döner.
exports.trackOrder = onCall(
  { region: REGION, cors: true },
  safe(async (req) => {
    const d = req.data || {};
    const orderNo = str(d.orderNo, 20).replace(/\s/g, '').toUpperCase();
    const phoneLast4 = str(d.phoneLast4, 8).replace(/\D/g, '');
    const validNo = /^FB\d{10}$/.test(orderNo) || /^\d{8}$/.test(orderNo);
    if (!validNo || !/^\d{4}$/.test(phoneLast4)) {
      fail('Sipariş numarasını ve telefonun son 4 hanesini kontrol edin.', 'invalid-argument');
    }

    let orderSnap = await db.collection('orders').where('no', '==', orderNo).limit(1).get();
    let orderDoc = orderSnap.empty ? null : orderSnap.docs[0];
    // Legacy bank-transfer orders use the 8-digit order number as their document ID.
    if (!orderDoc && /^\d{8}$/.test(orderNo)) {
      const legacy = await db.collection('orders').doc(orderNo).get();
      if (legacy.exists) orderDoc = legacy;
    }
    if (!orderDoc) fail('Sipariş bulunamadı veya doğrulama bilgileri hatalı.', 'not-found');

    const order = orderDoc.data() || {};
    const storedPhone = String(order.phone || '').replace(/\D/g, '');
    if (storedPhone.slice(-4) !== phoneLast4) {
      fail('Sipariş bulunamadı veya doğrulama bilgileri hatalı.', 'permission-denied');
    }

    const trackingSnap = await db.collection('tracking').doc(orderNo).get();
    const tracking = trackingSnap.exists ? trackingSnap.data() : {};
    const items = Array.isArray(order.items) && order.items.length
      ? order.items
      : (Array.isArray(tracking.items) ? tracking.items : []);
    const history = Array.isArray(order.statusHistory) && order.statusHistory.length
      ? order.statusHistory
      : (Array.isArray(tracking.statusHistory) ? tracking.statusHistory : []);

    return {
      no: order.no || orderNo,
      st: order.st || tracking.st || 'Yeni',
      pay: order.pay || '',
      payStatus: order.payStatus || tracking.payStatus || '',
      carrier: order.carrier || tracking.carrier || '',
      track: order.track || tracking.track || '',
      total: Number(order.total ?? tracking.total ?? 0),
      items: items.map(item => ({ n: str(item.n || item.name || 'Ürün', 120), q: Math.max(1, Number(item.q) || 1) })),
      statusHistory: history.map(h => ({ status: str(h.status || 'Güncellendi', 80), at: h.at || null })),
    };
  })
);

// ---------- Yönetici: PayTR bağlantısını admin panelinden kaydet ----------
// Anahtarlar istemciye (tarayıcıya) hiçbir zaman geri gönderilmez.
exports.savePayTRSettings = onCall({ region: REGION, cors: true }, safe(async (req) => {
  assertAdmin(req);
  const d = req.data || {};
  const mid = str(d.merchant_id, 20).replace(/\D/g, '');
  if (!mid) fail('Mağaza numarası gerekli.', 'invalid-argument');
  const cur = (await GATEWAY_DOC().get()).data() || {};
  const key = str(d.merchant_key, 100) || cur.merchant_key || '';
  const salt = str(d.merchant_salt, 100) || cur.merchant_salt || '';
  if (!key || !salt) fail('Mağaza parolası ve gizli anahtar gerekli.', 'invalid-argument');
  await GATEWAY_DOC().set({
    merchant_id: mid, merchant_key: key, merchant_salt: salt,
    testMode: d.testMode === true,
    updatedAt: FieldValue.serverTimestamp(), updatedBy: req.auth.token.email,
  }, { merge: true });
  return { ok: true, merchant_id: mid, testMode: d.testMode === true };
}));

exports.getPayTRStatus = onCall({ region: REGION, cors: true }, safe(async (req) => {
  assertAdmin(req);
  const d = (await GATEWAY_DOC().get()).data() || {};
  const configured = !!(d.merchant_id && d.merchant_key && d.merchant_salt);
  return {
    configured,
    merchant_id: d.merchant_id || '',
    testMode: d.testMode === true,
    hasKey: !!d.merchant_key,
    hasSalt: !!d.merchant_salt,
    updatedAt: d.updatedAt?.toDate ? d.updatedAt.toDate().toISOString() : null,
  };
}));
