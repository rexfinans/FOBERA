FOBERA – PayTR ve Sipariş Takibi güncelleme paketi
=================================================

BU PAKETTE
- functions/index.js: PayTR basket verisi düzeltildi; callback tutar doğrulaması ve yinelenen callback/stok iadesi güvenliği eklendi; trackOrder callable eklendi.
- public/: mevcut index.html, admin.html, satin-al.html ve yeni gönderdiğiniz siparis-takip.html.
- firestore.rules.snippet: PayTR gizli bilgilerini tutan gateway belgesini istemci erişimine kapatan kural parçası.
- storage.rules ve firebase.json.example: sağladığınız yapılandırma dosyaları.

ÖNEMLİ GÜVENLİK NOTU
firestore.rules.snippet tam firestore.rules dosyası değildir. Mevcut Firestore kurallarını silmeyin veya bununla değiştirmeyin. Dosyanın içindeki match bloğunu mevcut firestore.rules dosyanızdaki
match /databases/{database}/documents { ... }
alanının içine, diğer match bloklarıyla aynı seviyeye ekleyin. Ardından:
firebase deploy --only firestore:rules

YAYIN ADIMLARI
1. Projenizin yedeğini alın. Bu paketteki public/ dosyalarını Firebase Hosting'in mevcut public klasörüne kopyalayın/üzerine alın. Sitenizde ayrıca bulunan yasal sayfalar, görseller, favicon ve diğer varlıkları silmeyin.
2. functions/ klasörünü projenizin köküne kopyalayın. functions/.env.example dosyasını functions/.env olarak kopyalayın. ADMIN_EMAILS değerini admin paneline giriş yaptığınız e-posta adresiyle değiştirin.
3. Firebase CLI'da doğru projeyi seçtiğinizi kontrol edin: firebase use --add
4. functions bağımlılıklarını kurup yayınlayın: cd functions && npm install && cd .. && firebase deploy --only functions
5. gateway kural parçasını mevcut Firestore kurallarınıza ekleyip yayınlayın.
6. storage.rules dosyasını mevcut firebase.json yapılandırmanız storage.rules dosyasını işaret ediyorsa yayınlayın: firebase deploy --only storage
7. Firebase Hosting yapılandırmanızda public klasörü ve /siparis-takip rewrite'ının bu sayfaya gittiğini doğrulayın. Sonra firebase deploy --only hosting ile yayınlayın.
8. Admin > Ödemeler > PayTR Bağlantısı bölümüne Mağaza No, Mağaza Parolası ve Gizli Anahtar'ı girip kaydedin. Test modu açıkken deneyin.
9. PayTR panelindeki Bildirim URL şu adres olmalıdır: https://europe-west1-fobera-e5dba.cloudfunctions.net/paytrCallback
10. Test siparişi verin. Başarılı test ve PayTR hesabınızın canlıya açılış onayı olmadan kart ödemesini canlıya almayın.

ÖDEME VE TAKİP DAVRANIŞI
- PayTR bilgileri yönetici panelinden sunucuya kaydedilir; tarayıcıya döndürülmez. gateway/paytr Firestore belgesine istemci okuma/yazma izni verilmemelidir.
- trackOrder yalnızca sipariş numarası ve kayıtlı telefonun son 4 hanesi doğrulanırsa sınırlı sipariş/kargo bilgisi döndürür.
- Yeni siparişlerde FB + yıl + 6 haneli sayaç biçiminde sipariş numarası, eski havale siparişlerinde 8 haneli numara kabul edilir.

SINIRLAR / CANLI TEST
- Bu paket Firebase veya PayTR hesabınıza bağlanıp uzaktan yayınlanmadı; gerçek kart işlemi yapılmadı. Burada kaynak kodu denetimi ve yerel sözdizimi kontrolleri yapılmıştır. Firebase Rules, ürün/stok/kupon verileri, PayTR mağaza yetkileri ve gerçek test işlemi sizin proje ortamınızda doğrulanmalıdır.
- firestore.rules tam dosyası bu yüklemede bulunmuyor; yalnızca snippet gönderildi. Mevcut kuralların diğer koleksiyon izinlerini görmeden tam rules dosyası üretmek güvenli olmaz.
- PayTR panelinde test ve canlı durumunu kontrol edin. Canlıya geçerken test modunu kapatın.
