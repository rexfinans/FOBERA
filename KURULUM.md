# FOBERA — Cloudflare kurulumu (ücretsiz, telefondan, Termux yok)

## 1. Firebase servis hesabı anahtarı
1. Tarayıcıda `console.firebase.google.com` > **fobera-e5dba**.
2. ⚙ **Proje ayarları** > **Hizmet hesapları** > **Yeni özel anahtar oluştur** > **Anahtar oluştur**.
3. `.json` dosyası iner. Kimseyle paylaşmayın.

## 2. Cloudflare Worker
1. `dash.cloudflare.com` > ücretsiz hesap aç.
2. **Workers & Pages** > **Create** > **Create Worker** > ad: `fobera-api` > **Deploy**.
3. **Edit code** > içindeki kodu sil > `cloudflare/worker.js` içeriğini yapıştır > **Deploy**.
4. Üstte çıkan adresi kopyala: `https://fobera-api.velatyasar76.workers.dev`

## 3. Worker ayarları (Settings > Variables and Secrets)
Değişken (Text):
- `FIREBASE_PROJECT_ID` = `fobera-e5dba`
- `FIREBASE_API_KEY` = `AIzaSyBuzB8PaY5dWiLLprsu1e_vksffyn2HBns`
- `SITE_URL` = `https://foberakozmetik.com.tr`
- `ALLOWED_ORIGINS` = `https://foberakozmetik.com.tr,https://www.foberakozmetik.com.tr`
- `ADMIN_EMAILS` = `fobera.destek@gmail.com`

Gizli (Secret):
- `FIREBASE_SA` = 1. adımda indirdiğiniz `.json` dosyasının TAMAMI

**Deploy** edin.

## 4. Adresi siteye yazın
GitHub'da şu üç dosyada `https://fobera-api.YOUR-SUBDOMAIN.workers.dev` yazan yeri, 2. adımdaki adresinizle değiştirin:
- `satin-al.html`
- `admin.html`
- `siparis-takip.html`

Sonra dosyaları GitHub'a yükleyin.

## 5. Firestore kuralı
Firebase konsolu > Firestore > **Kurallar** > `firestore.rules.snippet` içindeki bloğu mevcut kurallara ekleyin > **Yayınla**.

## 6. PayTR'yi admin panelinden bağlayın
1. `foberakozmetik.com.tr/admin.html` > fobera.destek@gmail.com ile giriş.
2. Site Ayarları > Ödemeler > **PayTR Bağlantısı**: Mağaza No, yeni parola, yeni gizli anahtar, Test modu açık, **Kaydet**.
3. **Kart ile Ödeme (PayTR)** kutusunu işaretleyin, **Kaydet**.

## 7. PayTR bildirim adresi
PayTR panelinde Bildirim URL:
`https://fobera-api.velatyasar76.workers.dev/paytrCallback`

## 8. Test
- Havale ile test siparişi: admin Siparişler'de görünmeli, stok düşmeli.
- Kart ile test: PayTR sayfası açılmalı.
- Sorun olursa Cloudflare > Worker > **Logs** sekmesindeki kırmızı satırı yazın.
- Test bitince PayTR ve admin panelinde test modunu kapatın.
