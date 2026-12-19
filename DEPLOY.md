# FOBERA — Canlıya alma adımları

## 1. Dosyalar
- `index.html`, `satin-al.html`, `admin.html`, `siparis-takip.html`, yasal sayfalar, `404.html`, `robots.txt`, `CNAME`: sitenin kök klasörüne (`public/`) konur.
- `functions/`: Firebase Functions kodu (`createOrder`, `paytrCallback`).
- `seo/generate-seo.js`: ürün sayfaları ve `sitemap.xml` üretir.
- `storage.rules`: Storage güvenlik kuralları.
- `firebase.json.example`: hosting ve function ayarları örneği. Kendi `firebase.json` dosyanıza bakarak uyarlayın.

## 2. Firebase planı
Cloud Functions'ın PayTR'a dış bağlantı yapabilmesi için proje **Blaze** planında olmalıdır.

## 3. Yönetici e-postası (zorunlu)
`functions/.env` dosyası oluşturun (deploy öncesi):
```
ADMIN_EMAILS=sizin-admin-epostaniz@ornek.com
```
Bu adres, admin panelinde PayTR bilgilerini kaydedebilecek tek kişidir.

## 3a. PayTR bilgileri (admin panelinden, önerilen)
Admin > Site Ayarları > Ödemeler > **PayTR Bağlantısı** bölümüne Mağaza No, Mağaza Parolası ve Gizli Anahtar'ı girip kaydedin. Parola ve anahtar sunucuda saklanır, tekrar gösterilmez.
Firestore kurallarına `firestore.rules.snippet` içeriğini ekleyin ve deploy edin: `firebase deploy --only firestore:rules`

## 3b. Alternatif: Firebase Secret
Admin paneli yerine Secret kullanmak isterseniz (panelde kayıt yoksa bu kullanılır):
```
firebase functions:secrets:set PAYTR_MERCHANT_ID
firebase functions:secrets:set PAYTR_MERCHANT_KEY
firebase functions:secrets:set PAYTR_MERCHANT_SALT
```
PayTR panelinde **Bildirim URL** olarak `https://europe-west1-<proje-id>.cloudfunctions.net/paytrCallback` yazın.
Test için function ortamında `PAYTR_TEST=1`, canlıda bu değişkeni kaldırın.

## 4. Fonksiyonları yükleme
```
cd functions && npm install && cd ..
firebase deploy --only functions
```

## 5. Storage kuralları
```
firebase deploy --only storage
```
Admin panelinde **Ürünler > "Görselleri Storage'a taşı"** düğmesine bir kez basın. Eski base64 görseller Storage URL'sine dönüşür.

## 6. Ürün sayfaları ve SEO
```
GOOGLE_APPLICATION_CREDENTIALS=./serviceAccount.json node seo/generate-seo.js ./public
firebase deploy --only hosting
```
Ürün eklediğinizde veya fiyat/stok değiştirdiğinizde bu komutu tekrar çalıştırın.
Google Search Console'a `https://foberakozmetik.com.tr/sitemap.xml` adresini ekleyin.

## 7. Admin ayarları
Admin > Ödemeler: **Kart ile Ödeme** anahtarını açın. Havale/EFT için IBAN bilgilerini girin.
Kart ödemesi açık olduğunda sipariş sunucuda oluşturulur ve müşteri PayTR sayfasına yönlendirilir.

## 8. Test
Test modunda (`PAYTR_TEST=1`) bir sipariş verin:
- Stok düşüyor mu (admin ürün listesinde)?
- Sipariş admin "Siparişler" ekranında görünüyor mu?
- Kart ödemesinde PayTR sayfası açılıyor mu, ödeme sonrası sipariş "Ödeme Alındı" oluyor mu?
- Kupon, minimum tutar ve kargo ücreti doğru hesaplanıyor mu?
Sonra canlıya geçin.

## Bilinen sınırlar
- Kademeli (tier) indirim kuralları sunucuda hesaplanmıyor. Bu kural kullanılıyorsa `functions/index.js` içindeki `priceLine` fonksiyonuna eklenmeli.
- Kart ödemesinde T.C. kimlik numarası saklanmaz (KVKK). Mağaza formu bunu isteyebilir, ancak sunucu kaydetmez.
- Kart ödemesi PayTR'da başarısız olursa sipariş "Ödeme Bekleniyor" durumunda kalır, admin panelinden takip edilir.
