# Tesla Player Box (Ottocast P3 Pro / Android AI box / Android telefon)

Tesla Player sunucusu (`server.js` + arayüz) **kutunun içinde** çalışır. Tesla, kutunun Wi‑Fi
hotspot'una bağlanır; Tesla tarayıcısında kutunun adresi açılınca Tesla Player arayüzü gelir.

- **İnternet varsa (kutudaki SIM):** IPTV/M3U, Xtream, Jellyfin
- **İnternet yoksa:** Media Player → kutunun dahili hafızası ve SD karttaki filmler/müzikler
- Kutu açılır açılmaz her şey kendiliğinden başlar (ekran gerekmez): sunucu, hotspot, bekçi

## Nasıl çalışır

| Parça | Görevi |
|---|---|
| `MainActivity` | Kurulum/durum ekranı. **Ana ekran (launcher)** olarak ayarlanır → kutu açılınca ilk o çalışır |
| `BootReceiver` | Kutu açılınca / uygulama güncellenince bekçiyi başlatır (ana ekran olmasa bile) |
| `KeeperService` | Ön planda sürekli çalışır: sunucuyu ayakta tutar (cevap vermezse yeniden başlatır), hotspot kapalıysa 30 sn'de bir açar, cihazın uyumasını engeller, 6 saatte bir güncelleme arar |
| `NodeService` | Ayrı süreçte (`:node`) Node.js (nodejs-mobile) ile `server.js`'i çalıştırır, port **8080** |
| `Hotspot` | Wi‑Fi hotspot'u uygulamanın kendisi açar ("Sistem ayarlarını değiştirme" izniyle) |
| `/box` sayfası | Tesla tarayıcısından kutu ayarları (Jellyfin adresi) |

Player ayarları (M3U listeleri, Xtream hesapları, favoriler, kaldığın yer) kutuda saklanır ve
güncellemelerde silinmez.

## Sürüş modu (araç hareket halindeyken görüntü)

Tesla tarayıcısı araç hareket ederken `<video>` görüntüsünü durduruyor. Kutunun ffmpeg'i bu yüzden H.264/HEVC
görüntüyü çözüp hafif MPEG-1'e (480p) çevirebiliyor; Tesla bunu `<canvas>`'ta (JSMpeg) gösteriyor.
Normal oynatmada (park halinde) kutu görüntüyü yine kodlamaz, yalnızca kopyalar.

- Tesla'da adres: `http://<kutu-adresi>:8080/arac` (yer imi yap). Sayfa her zaman araba düzeninde ve sürüş
  modunda açılır; video sağ üstte **PARK** düğmesiyle normal oynatıcıya (tam kalite) geçer.
- Çıplak adres (`http://<kutu-adresi>:8080`) de iPhone/Mac/Windows/Android/TV dışındaki tarayıcılara (Tesla)
  araba sayfasını verir.
- Kutunun ffmpeg'inde HTTPS yok; https kaynaklar (Xtream, Jellyfin, dedplay) ffmpeg'e kutunun kendi Node
  sunucusu üzerinden verilir, böylece sürüş modu bunlarda da çalışır.
- Kutu işlemcisi görüntüyü yazılımla çözdüğü için sürüş modunda hızlı ayarlar kullanılır (döngü filtresi
  yalnızca anahtar karelerde, hızlı küçültme).

## Derleme (GitHub Actions)

`main` dalına push edince `.github/workflows/android-box.yml` çalışır:
nodejs-mobile'ı indirir, sunucuyu paketler (`box/prepare.sh`), APK'yı derler ve
**Releases**'a `box-vNN` olarak yükler (`TeslaPlayerBox.apk`).
İmza için TV uygulamasıyla aynı GitHub Secrets kullanılır (`TV_KEYSTORE_B64`, `TV_KEYSTORE_PASSWORD`,
`TV_KEY_ALIAS`, `TV_KEY_PASSWORD`). `server.js` veya `public/` değişince kutu APK'sı da yeniden derlenir.

## Kutu ayarları (Tesla ekranından)

Player'daki **⚙** düğmesi → `http://<kutu-adresi>:8080/box`. Buradan:
durum ve izinler, **hotspot** (şimdi aç, kapanınca otomatik aç), **Bluetooth** (aç/kapat, cihaz ara, eşleştir,
eşleşmeyi kaldır, kutuyu görünür yap), **güncelleme** (denetle, şimdi kur), **sunucuyu yeniden başlat**, **kutuyu yeniden başlat**, Jellyfin.

Kutunun ekranı olmadığı için Android'in "İzin ver / Eşle / Yükle" pencerelerine **Otomatik onay**
(erişilebilirlik hizmeti) basar: yalnızca bu sayfadan bir işlem başlattıktan sonraki kısa süre içinde ve yalnızca
Android'in ayarlar, Bluetooth ve kurulum pencerelerinde.

**Kutuyu yeniden başlat** Android'in kendisini yeniden başlatır (ör. SIM 3G'de takılınca). Uygulamaların buna izni olmadığı için
Otomatik onay kutunun güç menüsünü açar ve yalnızca "Yeniden başlat" yazan düğmeye basar; bulamazsa menüyü kapatır, "Kapat"a hiç basmaz.
İzleyen varsa ya da araç hareketliyse onayda uyarır. Kutu açılınca sunucu, hotspot ve uzaktan erişim kendiliğinden gelir.

## Box sayfası (`/box`, Player'daki **Box** düğmesi)

- **Solda:** saat, işlemci/RAM göstergeleri (sıcaklık okunabiliyorsa), depolamalar, canlı ağ hızı grafiği
  (indirme/gönderme), **internet hız testi** (Cloudflare; indirme, gönderme, gecikme), bağlantı bilgileri
  (hotspot, Tesla adresi, internet yolu: Wi‑Fi / SIM, IP adresleri).
- **Sağda:** Kutunun ekranı, Dosyalar, Hotspot, Bluetooth, Güncelleme, Jellyfin, İzinler, Depolama,
  Sunucuyu yeniden başlat, Kayıtlar.
- **Wi‑Fi'ye bağlan (otel, ev):** kutuda Android'in Wi‑Fi ayarlarını açar, Ekran sayfasında ağ seçilip şifre girilir.
  Hotspot açık kalır (kutu Wi‑Fi istemcisi ve hotspot'u birlikte çalıştırabiliyor), Tesla/telefon kutuya aynı
  adresle bağlanmaya devam eder. Otel giriş sayfası: Ekran → Bildirimler → "Ağda oturum açın".

## SIM günlüğü (`/sim.html`)

SIM verisi gidip gelince saati, süresi, şebeke kaydı (ve şebekenin ret kodu), 4G/3G, sinyal ve kopmadan önceki gönderim hızı kutuda
saklanır (`SimLog`, en çok 256 KB, kutu yeniden başlayınca silinmez). Telefon izni isteğe bağlıdır (**Telefon iznini ver** ya da
`box-kurulum.sh`); yoksa yalnızca verinin gidip geldiği yazılır. Hiçbir ağ ayarına dokunmaz.

## Dashcam (`/dashcam`)

- Kameranın SD kartına yazılan her yeni kayıt kendiliğinden dedplay'e gider (`dashcam-sync.js` → `dashcam-store.js`), sunucu
  "tamam" deyince kutudan silinir. İnternet ya da kamera koparsa kaldığı yerden sürer. Sunucuda `DASHCAM_DIR` ayarlı olmalı.
- Durum (kamera bağlı mı, kayıt gidiyor mu) Box sayfasında Bağlantı kartında ve Dashcam düğmesinde görünür.
- **Bütün kayıtlar kutuya iner** (kameranın Wi-Fi'ından, SIM harcamaz), kutunun ana dizininde 10 GB boş yer kalana kadar. Yer bitince
  en eski normal kayıt silinir; sunucuya ulaşmamış acil kayıt silinmez. Ana dizinde `Dashcam/` altında üç klasör:
  `Gidecek` ve `Acil` (sırada; sunucuya ulaşınca silinir), `Gönderilmeyen` (kutuda saklanır).
- **Araç 3 dakikadan uzun durunca** çekilenler gönderilmez (kısa duraklamalar gider, araç kalkınca yeniden başlar): önce kutunun GPS'ine bakılır (`Gps.java`; kayıt süresince hareket var mı). GPS o sırada
  çekmiyorsa kaydın birkaç karesi karşılaştırılır (`dashcam-still.js`), emin olunamazsa gönderilir. Duranlar `Gönderilmeyen`'e ayrılır.
  Kutu kapalıyken çekilenler: kapanmadan önceki konumla açıldığındaki ilk konum aynıysa (100 m) ve görüntü sürüşe benzemiyorsa duruyor sayılır.
  Dashcam sayfasından kapatılabilir; konum izni oradaki **GPS izni ver** düğmesiyle ya da `box-kurulum.sh` ile verilir.
- **Acil kayıtlar** sunucuda `<gün>/Acil kayıtlar/` klasörüne gider (klasör o günün ilk acil kaydıyla açılır); son üçünün durumu Dashcam sayfasında
  (Son acil kayıtlar) ve günlükte (`/api/box/log?q=acil`) görünür. Bu elemeye girmez, dakikada bir aranır ve gönderirken öne geçer; durdurulmuşken de gider.
- **Kaydı durdur**: devam edilene kadar normal kayıtlar sunucuya gitmez; o arada çekilenler kutuda `Gönderilmeyen`'de kalır.
- **Tatil modu** (Player'ın üst menüsünde, Box sayfasında ve ana ekran widget'ında düğme, Dashcam sayfasında onay kutusu; SIM kotası azken): SIM'den yalnızca acil kayıtlar gider,
  diğerleri kutuda bekler. Kutu kotasız bir Wi-Fi'a ya da kabloya bağlanınca bekleyenler de gider (telefon hotspot'u kotalı
  sayılır). Kapatılınca bekleyenler SIM'den gitmeye başlar. Kutu yeniden açılınca hatırlanır.
- **Kaydı durdur / başlat** Player'ın üst menüsünde (Dashcam'in yanında) ve canlı görüntüde de var; canlı izlemeden bağımsızdır.
- **Canlı izle** yalnızca düğmeyle açılır; açıkken aktarım bekler, kapanınca sürer.
- **Kameraya bağlan** / kendiliğinden bağlanma: kutu açılınca kameranın Wi-Fi'ını (75 sn) bekler. Kamera ve hotspot birlikte
  çalışabiliyorsa Wi-Fi hep açık kalır ve kopunca yarım dakikada bir aranır; çalışamıyorsa yalnızca hotspot'u kullanan yokken aranır.
  Bir kez elle bağlanıp Android'in "internet yok" sorusunda bağlı kalmayı ve "bir daha sorma"yı seçmek gerekir.

## Ana ekran widget'ı (`BoxWidget`)

Kutunun ana ekranında boş yere uzun bas → **Widget'lar** → **Tesla Player Box**. Dashcam, internet (bugün sunucuya giden
kayıt) ve araç durumu; **Kaydı durdur / başlat** (Player'daki düğmeyle aynı, acil kayıtlar hep gider), **Tatil modu**; Player, Dosyalar ve
Dashcam kayıtları kısayolları. Durumu kutunun içinden 15 sn'de bir okur; widget yoksa ya da ekran kapalıysa hiç okumaz.

## Dosyalar (`/dosya`)

Dahili hafıza, SD kart ve eklenen kaynaklar (SMB ağ paylaşımı, dedplay/ZimaOS, başka Tesla Player, Jellyfin)
tek yerde. Bilgisayardan sürükle-bırak ile yükleme (klasörler de), indirme, silme, yeni klasör, yeniden adlandırma,
kutu içinde taşıma; **Kopyala / Gönder** ile kaynaklar arasında aktarma (sunucuda iş olarak, ilerlemesi
Aktarımlar'da). SMB paylaşımları okuma ve yazma (yükleme, gönderme, klasör, silme, ad değiştirme); diğer
kaynaklar yalnızca okunur (kutuya alınır, indirilir).

## weZee Disk (Wi-Fi disk, `sources.js` → `dav`)

Storex weZee Disk'in ağ paylaşımı yalnızca SMB1; kutu dosyaları diskin WebDAV'ından (`http://<ip>/data/`, şifresiz) okur.
1. weZee ayarları (`10.10.10.254`, diskin kendi Wi-Fi'ından) → Network Settings → Internet → Wireless Access → kutunun hotspot'u (2,4 GHz).
2. Media Player → **＋ Kaynak ekle → weZee Disk** → adresi boş bırak → Kaydet. Kutu diski kendi ağlarında arar; adres değişirse yeniden bulur.

Film (sürüş modu, ses dili, altyazı dahil), müzik ve resimler buradan açılır; kapaklar filmin yanındaki resimden ya da internetten gelir.
Kaynak yalnızca okunur: diske dosya atmak için USB ile bilgisayara tak.

## Kutunun ekranı (Tesla, PC, Mac)

Player'daki **Ekran** düğmesi (ya da `http://<kutu-adresi>:8080/ekran`) kutunun kendi Android ekranını
tarayıcıda açar. Dokunarak (Tesla, telefon) ya da fareyle (PC, Mac) kullanılır:
- dokun = tıkla, çift dokun = çift tıkla (Android'in dosya seçicisinde klasör/dosya açmak için), basılı tut ya da
  sağ tık = uzun bas, sürükle = kaydır, fare tekerleği = kaydır
- üstte **Geri**, **Ana ekran**, **Uygulamalar**, **Bildirimler**; **Klavye** ile yazı (PC/Mac'te ekrana tıklayıp
  doğrudan klavyeyle de yazılır; Esc = Geri)
- **Kapat** paylaşmayı bitirir; 3 dakika kimse bakmazsa kendiliğinden kapanır

Görüntü Android'in ekran paylaşma özelliğiyle alınır. Ekran donanımla **H.264 video**
olarak kodlanır (`ScreenVideo.java`, `/screen/video`). https'te (box.dedplay.nl) sayfa WebCodecs ile çözer, hotspot
adresinde (http) aynı videoyu yazılımla (`h264-worker.js`, Baseline, 30 kare/sn). Kare beklemeden çizilir; ses açıkken ve
4 sn'dir dokunulmamışken görüntü sesle eşlenir. Hat çok darsa 50-60 karelik yayında kare
sayısı yarıya iner ki her kare daha net olsun. **Tesla'da varsayılan JPEG yoludur**; video orada yalnızca **Video** düğmesiyle
açılır. Video olmuyorsa (eski tarayıcı, yavaş cihaz, kodlayıcı hatası, aynı anda JPEG ile izleyen başka cihaz) tek tek **JPEG** yoluna dönülür (canvas'a çizilir: araç hareket hâlindeyken de görünür); **Video**
düğmesi elle değiştirir. Üstteki satır gecikmeyi gösterir: `gecikme 150 ms (kutu 40, yol 110)` = çizilen kare kaç ms
eski, bunun ne kadarı kutuda ne kadarı yolda geçti.
Dokunmayı **Otomatik onay** erişilebilirlik hizmeti uygular. Android'in "ekranı paylaş" penceresine
Otomatik onay basar; `box-kurulum.sh` ile verilen **PROJECT_MEDIA** izniyle pencere hiç çıkmaz (Android 13 ve öncesi).
Kopya korumalı uygulamalarda (Netflix vb.) görüntü siyah gelir.

**Ses** düğmesi kutuda çalan uygulamanın sesini bulunduğun cihazdan çalar (Android 10+; ham PCM, Web Audio,
gecikme ~0,3 sn). Sesini paylaşmaya izin vermeyen uygulamalarda ve Android sistem seslerinde ses gelmez.
İlk seferde Android "ses kaydı" izni ister: Otomatik onay basar ya da `box-kurulum.sh` verir (mikrofon kullanılmaz).

## Tek seferlik izinler – Mac'ten tek komutla

Android bazı izinleri yalnızca cihazın kendi ekranında verir. Kutuda bir kere **USB hata ayıklama** (ya da kablosuz
hata ayıklama) açıldıktan sonra hepsini Mac'ten tek komutla verebilirsin:

```bash
bash box/box-kurulum.sh                                  # USB ile bağlı kutu
bash box/box-kurulum.sh 192.168.43.1                     # Wi-Fi ile (kutunun adresi)
bash box/box-kurulum.sh --apk ~/Downloads/TeslaPlayerBox.apk   # APK'yı da kurar
bash box/box-kurulum.sh 192.168.1.128 --tv               # TV'de deneme (ana ekran yapılmaz)
```
Verilenler: dosya erişimi, sistem ayarları (hotspot), pil optimizasyonu, bildirim, diğer uygulamaların üzerinde
gösterme, Bluetooth izinleri, ekran paylaşma (Kutu ekranı), Tesla adresi (yerel VPN), Otomatik onay, ana ekran.

## İlk kurulum (evde, kutu monitöre bağlı)

1. Kutuyu monitöre bağla, SIM takılı olsun. Mobil veri açık olsun (yurt dışında **dolaşım/roaming**
   da açık olmalı).
2. `TeslaPlayerBox.apk`'yı Releases'tan indirip kur (kutunun tarayıcısıyla ya da USB bellekle).
   "Bilinmeyen kaynaklar" izni sorulursa ver.
3. **Tesla Player Box**'ı aç. Kurulum ekranındaki kırmızı (✗) adımların hepsini yeşile (✓) çevir:
   1. Dosya erişimi (dahili hafıza + SD kart)
   2. Sistem ayarlarını değiştirme (hotspot için)
   3. Pil optimizasyonunu kapat
   4. Bildirim izni
   5. **Ana ekran olarak ayarla** → "Tesla Player Box" + "Her zaman"
4. **Hotspot adı ve şifresi** düğmesi → Android'in hotspot ayarlarında:
   - Ad ve şifreyi belirle (Tesla bunu hatırlayacak)
   - Varsa **"Hotspot'u otomatik kapat" seçeneğini KAPAT**
   - Bant: 5 GHz destekleniyorsa 5 GHz (film için daha hızlı)
5. **Hotspot'u şimdi aç (test)** → durum satırında "Hotspot: açık ✓" görünmeli.
   - Görünmezse: Android bu kutuda uygulamanın hotspot açmasına izin vermiyor demektir.
     O zaman hotspot'u Android ayarlarından elle aç; açık kaldığı sürece her şey çalışır.
     (Bu durumu bana bildir, başka yol deneriz.)
6. **Tesla adresi** adımına bas (VPN penceresinde Tamam) ve ekranda yazan **"Tesla tarayıcısına yazılacak adres"i**
   not al: `http://100.99.9.9:8080`. Tesla'nın tarayıcısı 192.168.x.x adreslerini açmaz; telefon ve bilgisayar
   ise `http://192.168.43.1:8080` ile de girebilir. Bu "VPN" hiçbir yere bağlanmaz, internet gerekmez.
7. Kutuyu **yeniden başlat** ve hiçbir şeye dokunmadan bekle: Tesla Player Box ana ekranda açılmalı,
   hotspot açılmalı, adres **aynı** kalmalı. (Adres her açılışta değişiyorsa bana bildir.)
8. Kutudaki gereksiz uygulamaları kaldırabilirsin (**Uygulamalar** düğmesi). Fabrika ayarlarına
   döndürme/sistem yazılımı yükleme yapma: hotspot ve SIM onun içinde.

## Tesla'da

1. Kutuyu Tesla'nın bir USB girişine tak (kutu Tesla'dan yalnızca güç alır; torpidodaki USB‑A
   dashcam SSD'sine kalabilir, orta konsoldaki USB‑C yeterli).
2. Tesla → Wi‑Fi → kutunun hotspot'u → şifre. "Sürüş sırasında bağlı kal" kutucuğunu işaretle.
3. Tesla tarayıcısında `http://100.99.9.9:8080` adresini aç ve **yer imlerine ekle**. Açılmazsa
   `http://192.0.0.100:8080`, sonra `http://7.7.7.7:8080` dene.
4. Jellyfin için: Player'daki **⚙** düğmesi (ya da `…:8080/box`) → Jellyfin adresi → Kaydet.

## Bilinen sınırlar (ilk sürüm)

- **ffmpeg sınırlı:** görüntü kodlanmaz (sürüş modundaki hafif MPEG-1 hariç); ses AAC'ye çevrilir,
  HEVC'yi tarayıcı çözemiyorsa park hâlinde görüntü gelmeyebilir (sürüş modunda gelir).
- **Güncelleme:** kutu yeni sürümü kendisi bulur. Android 12+'da, uygulama kendini bir kez
  güncelledikten sonraki güncellemeler sessizce kurulur; ilk güncelleme (veya sessiz kurulum
  olmazsa) kutu monitöre bağlıyken kurulum ekranından **Güncellemeleri denetle** ile yapılır.
  Kendiliğinden kurulum, son 10 dakikada Player kullanıldıysa (hotspot ya da box.dedplay.nl) ya da araç hareket ettiyse
  bekletilir; Box sayfasındaki **Şimdi kur** her zaman çalışır.
- Kutu Tesla uyuyunca (USB gücü kesilince) kapanır; araca binince yeniden açılması ~30–60 sn sürer.

## Sorun giderme (kutu monitöre bağlıyken / adb ile)

```bash
adb logcat -s TeslaPlayerBox TeslaPlayerNode
```
`TeslaPlayerNode` satırları sunucunun (Node) çıktısıdır.

Elle derleme (Mac, Android Studio kurulu): `bash box/prepare.sh` → `export TP_ABIS=…` (betik yazar)
→ `cd box/android && gradle assembleDebug`.

## Müzik sekmesi

**🎵 Müzik** → **⚙ Müzik klasörlerini seç** → dahili hafızadan / SD karttan klasörleri **Seç** → **Kaydet ve tara**.
Alt klasörler ve çalma listeleri (`.m3u`, `.m3u8`, `.pls`; başka bilgisayarda yapılmış listeler de) bulunur,
klasördeki `cover.jpg` / `folder.jpg` kapak olur. Kutu her açılışta yeniden tarar. İnternetsiz çalışır.

## Dosyalar (Media Player) – kaynaklar, kutuya kopyalama, yükleme

Media Player'ın ana listesinde kutunun depolamalarının altında kaynaklar durur; en altta **＋ Kaynak ekle**.

| Kaynak | Ne zaman çalışır | Not |
|---|---|---|
| 🖥 dedplay (Tesla Player sunucusu) | İnternet varken (arabada da) | Adres: `https://player.dedplay.nl`. Kopyalama için dedplay'deki Tesla Player da bu sürüme güncellenmeli |
| 🌐 Ağ paylaşımı (SMB/Samba) | Yalnızca aynı ağdayken (evde) | ZimaOS / NAS / Windows paylaşımı. NTLMv2 ile giriş |
| ☁ Google Drive | İnternet varken | Hizmet hesabıyla (aşağıda) |

- Uzak dosyaya dokun → oynatılır. **⬇** → kutuya kopyala (hedef klasörü seçersin; son seçilen hatırlanır).
  Klasör içinde **⬇ Bu klasörü kutuya kopyala** alt klasörlerle birlikte kopyalar. İlerleme: **📥 İndirmeler**.
- Kutudaki bir klasörde: **⬆ Dosya yükle** (telefon/Mac tarayıcısından, kutunun hotspot'una ya da ev ağına bağlıyken),
  **＋ Yeni klasör**, **🗑** sil.
- Müzik klasörlerine kopyalanan/yüklenen dosyalar Müzik kütüphanesine kendiliğinden eklenir.

### Google Drive kurulumu (bir kere)

Ekransız bir kutunun Drive'a girişi süresi dolmayan bir **hizmet hesabıyla** yapılır:

1. https://console.cloud.google.com → üstten **Yeni proje** (ör. "Tesla Player").
2. **API'ler ve Hizmetler → Kitaplık** → "Google Drive API" → **Etkinleştir**.
3. **IAM ve Yönetici → Hizmet hesapları → Hizmet hesabı oluştur** → ad: `tesla-player` → **Bitti** (rol gerekmez).
4. Oluşan hesaba tıkla → **Anahtarlar → Anahtar ekle → Yeni anahtar oluştur → JSON** → bir `.json` dosyası iner.
   Bu dosya Drive'ına erişim anahtarıdır: kimseyle paylaşma.
5. Google Drive'da filmlerin/müziklerin olduğu klasöre sağ tıkla → **Paylaş** → hizmet hesabının e-postasını yaz
   (`tesla-player@<proje>.iam.gserviceaccount.com`, JSON dosyasında `client_email`) → **Görüntüleyen** → Gönder.
6. Tesla Player → Media Player → **＋ Kaynak ekle → Google Drive** → JSON dosyasını seç (ya da içeriğini yapıştır) → **Kaydet**.
   Bunu evde Mac'ten `http://<kutu-ip>:8080` adresinde yapmak en kolayı.

Paylaştığın her klasör Drive kaynağının altında görünür. İstersen kaynak ayarına klasör bağlantılarını
yazıp yalnızca onları gösterebilirsin. Google Dokümanlar/E-Tablolar gibi dosyalar (indirilemediği için) görünmez.

## Uzaktan erişim (`box.dedplay.nl`)

Kutu internete bağlıyken (SIM, telefon hotspot'u, otel Wi‑Fi) dedplay'deki Tesla Player'a kendisi bağlanır
(`wss://tesla.dedplay.nl/api/box-tunnel`, `tunnel.js`). `box.dedplay.nl`'ye gelen istekler bu bağlantı üzerinden kutuya
iletilir; kutuya dışarıdan port açmak ya da kutuda cloudflared çalıştırmak gerekmez.

1. dedplay'deki Tesla Player konteynerine `BOX_TUNNEL_KEY=<en az 8 karakter>` ortam değişkenini ekle.
2. Cloudflare Tunnel'da yeni genel ad: `box.dedplay.nl` → tesla.dedplay.nl ile **aynı** servis.
3. Box sayfası → **Uzaktan erişim**: adres `https://tesla.dedplay.nl`, aynı şifre → Kaydet ve bağlan.

`box.dedplay.nl`'yi açan herkes önce bu şifreyi girer (çerez 1 yıl hatırlanır). Bu yoldan izlenen her şey kutunun
internetini harcar. Cloudflare'in ücretsiz planında tek seferde 100 MB'tan büyük yükleme geçmez.
