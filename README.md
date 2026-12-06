# Tesla Player

IPTV/M3U, Xtream Codes, Jellyfin ve kişisel medya klasörü oynatıcısını tek sayfada birleştiren, Tesla/mobil/masaüstü arayüzüne otomatik uyum sağlayan web uygulaması.

## Hızlı kurulum (Docker Hub image ile)

1. `docker-compose.example.yml` dosyasını sunucunuza `docker-compose.yml` adıyla kopyalayın.
2. İçindeki `JELLYFIN_URL`, `XTREAM_SERVER`, `XTREAM_USERNAME`, `XTREAM_PASSWORD` değerlerini kendinize göre düzenleyin.
3. `/YOUR/HOST/MEDIA/PATH` kısmını video/müzik klasörünüzün gerçek yoluyla değiştirin.
4. Çalıştırın:

```bash
docker compose up -d
```

Uygulama `http://SUNUCU_IP:8098` adresinde açılır.

## Birden fazla medya klasörü / disk

Media Player ve Müzik sekmeleri konteynerdeki `/media` klasörünü gösterir. Birden fazla klasörü (farklı
disklerde bile) göstermek için her birini `/media` altına ayrı bir adla bağlayın:

```yaml
    volumes:
      - /DATA/Media:/media/Filmler:ro
      - /media/IKINCI-DISK/Muzik:/media/Muzik:ro
```

Media Player'da en üstte **Filmler** ve **Muzik** klasörleri görünür; Müzik sekmesinin klasör seçiminde
ikisinden de klasör seçilebilir. CasaOS'ta: uygulamanın **Ayarlar → Volumes** bölümünden satır ekleyin
(Container tarafı `/media/<ad>`).

## Kaynak koddan build etmek isterseniz

```bash
git clone https://github.com/berzahbey/Tesla-player.git
cd Tesla-player
docker compose up -d --build
```

## 4K / HEVC kanallar ve hızlı açılış (Xtream)

- Xtream canlı kanallar artık doğrudan `.ts` akışıyla açılır (mpegts.js); `.m3u8` yalnızca yedek olarak ve iPhone/iPad/Safari'de kullanılır. Bu, çoğu sağlayıcıda kanal açılışını belirgin şekilde hızlandırır.
- Tarayıcının çözemediği 4K/HEVC kanallarda (ses var, görüntü siyah) uygulama bunu otomatik algılar ve kanalı sunucuda ffmpeg ile **H.264 1080p**'ye dönüştürür ("Uyumluluk modu"). Böyle bir kanal hatırlanır, sonraki açılışta doğrudan dönüştürülür.
- Intel GPU'lu sunucularda (`/dev/dri`) dönüştürme donanımla (VAAPI) yapılır; yoksa yazılımla (libx264) yapılır. Kapatmak için `DISABLE_VAAPI=1`.
- İsteğe bağlı: `TRANSCODE_MAX_HEIGHT` (varsayılan `1080`).

## Sesli kitap

- **📚 Sesli Kitap** sekmesi: ⚙ ile sesli kitap klasörleri seçilir (birden fazla klasör, farklı disklerde olabilir; kutuda dahili hafıza / SD kart).
- Bir kitap = içinde ses dosyaları olan klasör (dosyalar bölümler; `CD1`, `Disk 2` gibi alt klasörler aynı kitabın parçası) ya da tek bir `.m4b` dosyası (bölümleri dosyanın içinden okunur).
- Kapak: klasördeki `cover.jpg` / `folder.jpg` (ya da tek resim), yoksa dosyanın içine gömülü kapak.
- Oynatıcı: önceki/sonraki bölüm, 30 sn geri/ileri, hız 0,1 adımlarla (0,5×–3,0×; hıza dokununca 1,0×), bölüm listesi.
- Her kitabın kaldığı yer (bölüm, saniye, hız) sunucuya kaydedilir (kutuda kutuya); kitap açılınca oradan devam eder. **Devam eden** listesi son dinlenenden başlar.

## Tesla: sürüş modu (araç hareket halindeyken görüntü)

- Tesla tarayıcısı araç hareket ederken `<video>` görüntüsünü durduruyor (ses devam ediyor). Sürüş modunda kanal/film sunucuda ffmpeg ile hafif MPEG-1'e çevrilir ve tarayıcıda JSMpeg ile `<canvas>`'a çizilir; Tesla bunu durdurmaz.
- Yalnızca Tesla'da etkin: görüntü donunca kendiliğinden geçer, oynatıcıdaki 🚗 düğmesiyle elle açılıp kapatılır. Telefon, tablet, PC ve TV'de oynatma değişmez.
- Canlı TV, M3U/Xtream filmleri ve dizileri, Media Player dosyaları: sarma, durdur/oynat, kaldığın yer, ses dili ve altyazı (dosyadaki, harici ve yüklenen) çalışır. YouTube sürüş modunda yok.
- dedplay sunucusunda 720p, kutuda (Tesla Player Box) 480p.

## Film oynatıcı (M3U ve Xtream filmleri / dizileri)

- Filmler için kendi kontrolleri: durdur/oynat, 10 sn geri / 30 sn ileri, filmin tamamında sarma çubuğu, kaldığı yerden devam (her film ayrı, sunucuda saklanır).
- **Ses dili** ve **altyazı** seçimi (dosyanın içindeki diller). Türkçe altyazı varsa kendiliğinden açılır. Bilgisayardan/telefondan `.srt`/`.vtt` altyazı yüklenebilir, altyazı ±0,5 sn kaydırılabilir.
- mp4/H.264 dosyalar doğrudan oynar; mkv/avi vb. sunucuda ffmpeg ile akışa çevrilir (çoğunlukla kopyalayarak, işlemciyi yormadan).
- iPhone: ekran kilitlenince / uygulamadan çıkınca ses devam eder (kilit ekranından oynat/durdur ve sarma). Safari'den açıldığında en iyi çalışır; ana ekrana eklenmiş uygulamada iOS arka plan sesini kısıtlayabiliyor.

## Jellyfin

- Jellyfin uygulamanın kendi adresi üzerinden açılır (`/web/...`), böylece Jellyfin'in kendi girişi ("Beni Hatırla") tarayıcıda kalıcı olur.
- Eski davranış (Jellyfin'i doğrudan kendi adresinden iframe ile açmak) için `JELLYFIN_PROXY=0`.

## YouTube

- YouTube sekmesi: arama ya da bağlantı yapıştırma; videolar film oynatıcıda açılır (durdur/oynat, sarma, altyazı, kaldığı yerden devam, iPhone'da kilit ekranında ses). Yarım kalan videolar "Kaldığın yerden" listesinde (sunucuda saklanır).
- Videolar sunucuda `yt-dlp` ile alınır (YouTube'un gömülü oynatıcısı kullanılmaz): en fazla 1080p H.264 görüntü + AAC ses, dönüştürmeden.
- `yt-dlp` her açılışta arka planda güncellenir (kapatmak için `YTDLP_AUTO_UPDATE=0`).
- Kendi hesabın: YouTube sekmesinde "YouTube hesabımı bağla" → tarayıcıdan dışa aktarılan `cookies.txt` bir kere yüklenir (sunucuda `data/yt-cookies.txt`, sadece sunucu okur). Abonelikler, Sonra izle, Beğenilenler, Listelerim, Kanallarım, Geçmiş, Önerilenler görünür.

## Android TV / Google TV uygulaması (Mi Box, Google TV)

- `android/` klasörü: sunucudaki Tesla Player'ı tam ekran açan TV uygulaması. Kumandayla kullanılır (yön tuşları, OK, Geri; filmde ◀ ▶ sarma, canlı TV'de ▲ ▼ kanal değiştirme).
- GitHub Actions her `android/` değişikliğinde APK'yı derler ve **Releases** bölümünde `tv-vNN` olarak yayınlar. İlk kurulum bağlantısı (hep aynı):
  `https://github.com/berzahbey/Tesla-player/releases/latest/download/TeslaPlayerTV.apk`
- TV'de güncelleme: uygulamada **⚙** (ya da kumandanın Menü tuşu) → **Güncellemeleri denetle** → **Güncelle**. Uygulama açılışta da yeni sürüm varsa sorar.
- Derleme için GitHub Secrets: `TV_KEYSTORE_B64`, `TV_KEYSTORE_PASSWORD`, `TV_KEY_ALIAS`, `TV_KEY_PASSWORD` (imza anahtarı repoda değil; hep aynı anahtar kullanılmalı, yoksa güncelleme kurulmaz).
- Web arayüzündeki değişiklikler (sekme, YouTube vb.) için uygulama güncellemesi gerekmez; sunucuyu güncellemek yeter.
