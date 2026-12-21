/**
 * FOBERA — SEO sayfa üreticisi
 * ------------------------------------------------------------------
 * Firestore'daki yayındaki ürünler için her ürüne ayrı, Google'ın okuyabildiği
 * bir HTML sayfası (/urun/<slug>.html) üretir. Ayrıca sitemap.xml ve robots.txt yazar.
 *
 * Kullanım (proje klasöründe, Firebase servis hesabı ile):
 *   npm install firebase-admin
 *   GOOGLE_APPLICATION_CREDENTIALS=./serviceAccount.json node seo/generate-seo.js ./public
 *
 * Her yayından önce bu komutu çalıştırın; ürün eklendiğinde/değiştiğinde tekrar çalışır.
 * Çıktı klasörünü (./public) Firebase Hosting'e yükleyin.
 */
const fs = require('fs');
const path = require('path');

const SITE = 'https://foberakozmetik.com.tr';
const BRAND = 'FOBERA Kozmetik';
const STATIC_PAGES = ['hakkimizda', 'iletisim', 'sss', 'iade-ve-teslimat', 'gizlilik-sozlesmesi',
  'mesafeli-satis-sozlesmesi', 'kvkk', 'cerez-politikasi', 'satin-al', 'siparis-takip'];

const decode = s => String(s ?? '').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const trSlug = s => decode(s).toLocaleLowerCase('tr-TR')
  .replace(/ğ/g, 'g').replace(/ü/g, 'u').replace(/ş/g, 's').replace(/ı/g, 'i').replace(/ö/g, 'o').replace(/ç/g, 'c')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
const money = n => (Math.round(Number(n) * 100) / 100).toFixed(2);
const isPublicUrl = u => /^https:\/\//i.test(String(u || ''));

function productSlug(p) { return `${trSlug(p.name) || 'urun'}-${trSlug(p.id)}`; }
function cleanName(p) { return decode(p.name).replace(/\s+/g, ' ').trim(); }
function brandOf(p) { return decode(p.brand || 'FOBERA').trim() || 'FOBERA'; }
function productUrl(p) { return `${SITE}/urun/${productSlug(p)}.html`; }

function productJsonLd(p) {
  const img = (p.img || []).filter(isPublicUrl).slice(0, 8);
  const inStock = Number(p.stock) > 0;
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: cleanName(p),
    description: String(p.desc || p.description || p.name).slice(0, 300),
    sku: String(p.id),
    brand: { '@type': 'Brand', name: brandOf(p) },
    category: p.cat || undefined,
    url: productUrl(p),
    offers: {
      '@type': 'Offer',
      url: productUrl(p),
      priceCurrency: 'TRY',
      price: money(p.price || 0),
      availability: inStock ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
      itemCondition: 'https://schema.org/NewCondition',
      seller: { '@type': 'Organization', name: BRAND },
    },
  };
  if (img.length) ld.image = img;
  return JSON.stringify(ld).replace(/</g, '\\u003c');
}

function renderProductPage(p) {
  const name = cleanName(p), brand = brandOf(p);
  const title = (brand === 'FOBERA' ? `${name} | ${BRAND}` : `${name} | ${brand} | ${BRAND}`).slice(0, 70);
  const desc = decode(p.desc || p.description || `${name} — ${brand} ${decode(p.cat || '')} ürünü. Orijinal ürün, hızlı kargo, kolay iade.`).replace(/\s+/g, ' ').slice(0, 155);
  const img = (p.img || []).filter(isPublicUrl)[0];
  const inStock = Number(p.stock) > 0;
  const url = productUrl(p);
  return `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<meta name="robots" content="index,follow">
<link rel="canonical" href="${esc(url)}">
<meta property="og:type" content="product">
<meta property="og:site_name" content="${BRAND}">
<meta property="og:locale" content="tr_TR">
<meta property="og:title" content="${esc(name)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${esc(url)}">
${img ? `<meta property="og:image" content="${esc(img)}">` : ''}
<meta property="product:price:amount" content="${money(p.price || 0)}">
<meta property="product:price:currency" content="TRY">
<script type="application/ld+json">${productJsonLd(p)}</script>
<style>
body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;color:#1d1a1f;background:#fff}
header{padding:14px 18px;border-bottom:1px solid #f0e4ea}
header a{color:#1d1a1f;text-decoration:none;font-weight:800;letter-spacing:.12em}
main{max-width:980px;margin:0 auto;padding:22px 18px 60px;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:28px;align-items:start}
.pimg{width:100%;aspect-ratio:1/1;object-fit:cover;border-radius:14px;background:#f5f1f3;border:1px solid #eee}
.brand{font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#8a737f;font-weight:700}
h1{font-size:26px;line-height:1.2;margin:8px 0 12px}
.price{font-size:26px;font-weight:800;color:#d6336c;margin:10px 0}
.stock{font-size:14px;font-weight:600;color:${inStock ? '#1f7a4a' : '#b42318'}}
.desc{color:#4b434b;line-height:1.6;margin:14px 0}
.cta{display:inline-block;margin-top:14px;background:#d6336c;color:#fff;text-decoration:none;padding:13px 22px;border-radius:999px;font-weight:700}
.cat{font-size:13px;color:#8a737f;margin-top:10px}
footer{border-top:1px solid #f0e4ea;padding:18px;text-align:center;font-size:13px;color:#8a737f}
footer a{color:#d6336c;text-decoration:none;margin:0 8px}
@media(max-width:760px){main{grid-template-columns:1fr}}
</style>
</head>
<body>
<header><a href="${SITE}/">FOBERA</a></header>
<main>
  <div>${img ? `<img class="pimg" src="${esc(img)}" alt="${esc(name)}" width="800" height="800">` : ''}</div>
  <article>
    <div class="brand">${esc(brand)}</div>
    <h1>${esc(name)}</h1>
    ${p.cat ? `<div class="cat">Kategori: ${esc(decode(p.cat))}</div>` : ''}
    <div class="price">${money(p.price || 0)} ₺</div>
    <div class="stock">${inStock ? 'Stokta' : 'Tükendi'}</div>
    <p class="desc">${esc(desc)}</p>
    <a class="cta" href="${SITE}/#urun-${esc(p.id)}">Ürünü incele ve sepete ekle</a>
  </article>
</main>
<footer>
  <a href="${SITE}/hakkimizda.html">Hakkımızda</a>
  <a href="${SITE}/iletisim.html">İletişim</a>
  <a href="${SITE}/iade-ve-teslimat.html">İade ve teslimat</a>
  <a href="${SITE}/mesafeli-satis-sozlesmesi.html">Mesafeli satış</a>
</footer>
</body>
</html>
`;
}

function renderSitemap(products) {
  const today = new Date().toISOString().slice(0, 10);
  const urls = [
    { loc: `${SITE}/`, pri: '1.0' },
    ...STATIC_PAGES.map(p => ({ loc: `${SITE}/${p}${p === 'satin-al' || p === 'siparis-takip' ? '' : '.html'}`, pri: '0.5' })),
    ...products.filter(p => p.off !== true).map(p => ({ loc: productUrl(p), pri: '0.8', mod: today })),
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map(u => `  <url><loc>${esc(u.loc)}</loc><lastmod>${u.mod || today}</lastmod><priority>${u.pri}</priority></url>`).join('\n')}
</urlset>
`;
}

const ROBOTS = `User-agent: *
Allow: /
Disallow: /admin
Disallow: /admin.html
Disallow: /satin-al
Disallow: /satin-al.html

Sitemap: ${SITE}/sitemap.xml
`;

async function loadProducts() {
  const admin = require('firebase-admin');
  // Cloud Shell'de Google hesabınızla çalışır (gizli anahtar gerekmez).
  if (!admin.apps.length) admin.initializeApp({ projectId: 'fobera-e5dba' });
  const snap = await admin.firestore().collection('products').get();
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
}

async function main() {
  const outDir = path.resolve(process.argv[2] || './public');
  const products = (await loadProducts()).filter(p => p.off !== true && p.name);
  const dir = path.join(outDir, 'urun');
  fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(dir)) if (f.endsWith('.html')) fs.unlinkSync(path.join(dir, f));
  for (const p of products) fs.writeFileSync(path.join(dir, productSlug(p) + '.html'), renderProductPage(p), 'utf8');
  fs.writeFileSync(path.join(outDir, 'sitemap.xml'), renderSitemap(products), 'utf8');
  fs.writeFileSync(path.join(outDir, 'robots.txt'), ROBOTS, 'utf8');
  console.log(`Tamam: ${products.length} ürün sayfası, sitemap.xml ve robots.txt yazıldı -> ${outDir}`);
}

module.exports = { renderProductPage, renderSitemap, productSlug, productUrl, productJsonLd };
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
