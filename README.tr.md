<div align="center">

<img src="docs/assets/logo-seal.png" alt="Tuğra" width="200" />

# Tuğra

*Her sunucuda sizin mührünüz.*

**Fleet'ler ve yapay zekâ ajanları için geliştirilmiş, açık çekirdekli, self-host edilebilir PaaS.**

[![GitHub stars](https://img.shields.io/github/stars/SimerayCom/tugra?style=flat&logo=github&label=stars)](https://github.com/SimerayCom/tugra/stargazers)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)
[![Release](https://img.shields.io/github/v/release/SimerayCom/tugra?sort=semver&label=release)](https://github.com/SimerayCom/tugra/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/SimerayCom/tugra/ci.yml?branch=main&label=CI)](https://github.com/SimerayCom/tugra/actions/workflows/ci.yml)
[![Image: ghcr.io](https://img.shields.io/badge/image-ghcr.io%2Fsimeraycom%2Ftugra--hub-blue?logo=docker&logoColor=white)](#hızlı-başlangıç)

[Web sitesi](https://tugra.io) · [Dokümanlar](docs/README.md) · [Release süreci](docs/RELEASING.md) · [Yol haritası](#yol-haritası)

[<img src="docs/assets/flags/gb.svg" width="20" alt=""> English](README.md) · <img src="docs/assets/flags/tr.svg" width="20" alt=""> **Türkçe** · [<img src="docs/assets/flags/es.svg" width="20" alt=""> Español](README.es.md) · [<img src="docs/assets/flags/de.svg" width="20" alt=""> Deutsch](README.de.md) · [<img src="docs/assets/flags/fr.svg" width="20" alt=""> Français](README.fr.md) · [<img src="docs/assets/flags/br.svg" width="20" alt=""> Português](README.pt.md) · [<img src="docs/assets/flags/cn.svg" width="20" alt=""> 简体中文](README.zh.md) · [<img src="docs/assets/flags/jp.svg" width="20" alt=""> 日本語](README.ja.md)

</div>

---

> Issue açmanız ve geri bildirim vermeniz bizim için değerli. Neyi deneyeceğinizi ve nasıl bildireceğinizi [test rehberinde](docs/beta-testing.md) bulabilirsiniz.

<div align="center">

<img src="docs/assets/screenshot-app-store.png" alt="Tuğra App Store — yüzlerce self-host uygulama şablonundan tek tıkla deploy" width="860" />

<img src="docs/assets/screenshot-dashboard.png" alt="Command Center — her ekibin uygulamaları, veritabanları ve fleet'i tek bakışta" width="860" />

<img src="docs/assets/screenshot-app-detail.png" alt="Uygulama detayı — her uygulama için deploy, yeniden başlatma, ölçekleme, log'lar ve dosyalar" width="420" />&nbsp;<img src="docs/assets/screenshot-databases.png" alt="Kalıcı volume'larla tek tıkla kurulan yönetilen veritabanları" width="420" />

</div>

## Varsayılan olarak yapay zekâ ajanlarına yerel destek

Tuğra, yerleşik bir [MCP](https://modelcontextprotocol.io) sunucusuyla gelir — Claude'u, Cursor'ı ya da kendi ajanınızı altyapınıza yönlendirerek REST API ile aynı kişisel erişim token'larını, scope'ları ve audit trail'i kullanarak altyapınızı incelemesini, deploy etmesini, ölçeklemesini ve yönetmesini sağlayabilirsiniz. Ayrı bir entegrasyon paketi gerekmez; modele hiçbir secret değeri asla döndürülmez.

```bash
# List every tool the server exposes
curl -s https://your-tugra-host/api/v1/mcp \
  -H "Authorization: Bearer $TUGRA_PAT" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

# Ask it something real: what's actually deployed right now?
curl -s https://your-tugra-host/api/v1/mcp \
  -H "Authorization: Bearer $TUGRA_PAT" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_applications","arguments":{}}}'
```

Bu, altta yatan REST API ile aynı `POST /api/v1/mcp` endpoint'idir; aynı kişisel erişim token'ıyla kimlik doğrulama, aynı scope'lar ve aynı IP allowlist geçerlidir — yönetmeniz gereken ayrı bir kimlik bilgisi yoktur ve şifresi çözülmüş hiçbir secret değeri modele döndürülmez. Katalogda **84 tool** vardır: 47'si salt okunurdur (tek çağrıda fleet durumu / sağlık / uygulama listesi özetleri ve sandbox içinde çalışan bir volume dosya tarayıcısı dahil), 37'si ise PAT scope'lu, değişiklik yapan (mutate/ops) tool'lardır (deploy · kuyruktaki deploy'u iptal etme · yeniden başlatma · canlı ölçekleme · rollback · env ayarlama · sunucuyu yeniden başlatma (yazarak onay, ardından doğrulama) · cloud sunucusunu sağlayıcı tarafında açıp kapatma, agent çevrimdışı olsa bile (yazarak onay) · Swarm kurma/büyütme · bir cluster genelinde fleet çapında eylemler · tek tıkla alan adı DNS kurulumu · guided-migration çalıştırması, varsayılan olarak dry-run). Değişiklik yapan her tool, REST API'nin ekip izin kontrollerini ve audit trail'ini birebir yeniden kullanır; geri alınamayan işlemler (Swarm'ı sonlandırma, uygulamayı silme) ise adı yazarak açık onay vermeyi gerektirir. Üçüncü taraf client'lar için OAuth henüz yol haritasındadır.

## Tuğra nedir?

Tuğra; uygulamaları ve veritabanlarını kendi sunucularınızda deploy etmek, izlemek ve işletmek için self-host edebileceğiniz, açık çekirdekli bir control plane'dir — Heroku, Render ya da Railway'in sunduğu gündelik deneyimi, altyapınızı başkasının bulutuna teslim etmeden sağlar. Odağı **fleet**'tir: sunucularınıza yayılan gerçek Docker Swarm cluster'ları (yalnızca tek seferde tek sunucu yönetmek değil), fleet çapında toplu işlemler ve yapay zekâ destekli operasyonlar için yerleşik bir MCP sunucusu — hepsi gerçekten okuyabileceğiniz bir lisansla.

## Neden Tuğra

- **Tek sunucu değil, fleet öncelikli** — sunucuları cluster'lar halinde gruplayın, aralarında gerçek bir Docker Swarm kurun ve her sunucuya tek tek SSH ile bağlanmak yerine tüm fleet'inizde tek bir toplu işlem çağrısıyla aynı komutu çalıştırın.
- **Yapay zekâ ajanlarına da yerel destek** — yerleşik MCP sunucusu, `POST /api/v1/mcp` üzerinden 84 tool (okuma + PAT scope'lu değişiklik yapan/fleet operasyonları) sunar; erişim REST API ile aynı kişisel erişim token'larıyla scope'lanır.
- **9 veritabanı motoru, tek iş akışı** — PostgreSQL, MySQL, MariaDB, MongoDB, Redis, KeyDB, Dragonfly, ClickHouse ve LibSQL; hepsi aynı şekilde kurulur. Sekizinde yerleşik mantıksal dump/restore backup'ı vardır (dump aracı olmayan LibSQL yalnızca dosya düzeyindeki volume backup'larıyla kapsanır — tutarlı bir kopya için önce uygulamayı durdurun).
- **Gerçek TLS, gerçek wildcard'lar** — Traefik üzerinden uygulama başına otomatik Let's Encrypt ve cluster'lı/Swarm ingress için DNS-01 wildcard sertifikaları (`*.yourdomain.com`) — yalnızca tek alan adlı HTTP-01 değil.
- **Sunucu dışı (off-site) backup'lar** — yerel diske ya da S3 uyumlu depolamaya (S3/R2/MinIO) zamanlanmış, isteğe bağlı olarak şifreli (gpg AES-256) dump'lar ve tek tıkla restore; zamanlanmış **restore-verify tatbikatları** bir backup'ın gerçekten geri yüklendiğini kanıtlar, PostgreSQL ise **belirli bir ana geri dönüş (point-in-time recovery)** sunar (WAL shipping + base backup'lar, panelden istediğiniz saniyeye restore).
- **Güvenebileceğiniz deploy'lar** — health gate'li rolling deploy'lar ve başarısız gate'te otomatik rollback (ayrıca opt-in, otomatik geri alan cutover sonrası soak süreci), fleet rollout'ları (canary → dalgalar → durdurma/rollback), image'a asla girmeyen build secret'ları ve control plane yeniden başlatmasından sağ çıkan deploy'lar.
- **Coolify'dan panelden çıkın** — Coolify'ın çalıştığı sunucuyu ekleyin, sonra **Import > Coolify > Connect through the agent** yolunu izleyin. Tugra, Coolify'ın kendi veritabanını agent üzerinden okur (API token gerekmez), Coolify'ın sunucularını sizinkilerle kanıta göre eşleştirir ve her sunucuyu yerinde devralır: Coolify'ın build ettiği image'lar ve zaten kullandığı volume'lar olduğu gibi kalır. Sonra Coolify'ın geride bıraktıklarını temizlersiniz (veri volume'larına asla dokunulmaz), projeleri geri alma imkânıyla sunucular arasında taşırsınız ve Coolify'ı kapatırsınız. "Give back to Coolify", temizliğe kadar devralmayı tek tıkla geri alır. Ayrıntılar: [Move off Coolify](docs/move-off-coolify.md).
- **Açık çekirdek** — yukarıdakilerin hepsi *bu* repoda AGPL-3.0 altında ücretsiz gelir. Pro/Cloud özellikleri (SSO, audit log dışa aktarma, whitelabel) ayrı lisanslı, imzalı bir anahtarla açılır — buradaki hiçbir şey sizi durmadan yükseltmeye itmez ya da yapabileceklerinizi sessizce kısıtlamaz. Tuğra, varsayılan olarak açık olan anonim kullanım istatistikleri gönderir. Bunlar toplu/özet sayılar (sunucu, uygulama, veritabanı, servis, deploy, ekip, kullanıcı, cluster, monitor) ile sürüm, sürüm kanalı, edition, işletim sistemi, CPU mimarisi ve Node.js ana sürümünden oluşur. Her rapor hub'ınızın ürettiği bir anahtar çiftiyle imzalanır ve açık anahtardan türetilen bir hub kimliğine bağlanır; ad, IP, alan adı ya da secret içermez ve alıcı IP adresinizi saklamaz. İstediğiniz zaman `--no-stats` / `TUGRA_STATS=0` ile ya da Settings'ten kapatabilirsiniz. Güncelleme kontrolleri de varsayılan olarak açıktır: saatte bir imzalı, yaklaşık 2 KB'lık tek bir manifest çekilir, hiçbir tanımlayıcı gönderilmez; `--no-update-checks` / `TUGRA_UPDATE_CHECKS=0` ile kapatabilirsiniz. Genel IP tespiti opt-in olarak kalır.

## Tuğra rakipleriyle nasıl kıyaslanıyor?

İnsanların gerçekten değerlendirdiği self-host edilebilir PaaS araçlarıyla yan yana bir karşılaştırma (rakip verileri 2026-11'da kontrol edildi). `✅` yerleşik · `~` kısmi / sınırlı · `—` belgelenmiş yerleşik karşılığı yok · `🔜` Tuğra'nın yol haritasında. Bir hata mı fark ettiniz? [Issue açın](https://github.com/SimerayCom/tugra/issues).

| | **Tuğra** | Coolify | Dokploy | Portainer | CapRover | Dokku |
|---|---|---|---|---|---|---|
| **Deploy ve build** | | | | | | |
| Web UI dashboard'u | ✅ | ✅ | ✅ | ✅ | ✅ | — |
| Git'ten deploy | ✅ | ✅ | ✅ | ~ | ~ | ✅ |
| Docker Compose ile deploy | ✅ | ✅ | ✅ | ✅ | ~ | ~ |
| Preview deploy'lar (PR uygulamaları) | ✅¹¹ | ✅ | ✅ | — | — | ~ |
| Rollback'ler | ✅ | ✅ | ✅ | ~¹² | ✅ | ~ |
| App store / tek tıkla şablonlar | ✅ | ✅ | ✅ | ✅ | ✅ | — |
| **Veri** | | | | | | |
| Yönetilen veritabanı motorları | **9** | 9 (SQLite deneysel)¹² | 6 | — | — | ~¹² |
| Zamanlanmış S3 backup'ları + restore | ✅ | ✅ | ✅ | — | — | ~ |
| Uygulama Docker volume backup'ları (dosya düzeyinde, snapshot değil) | ✅ | ~¹² | ✅ | — | — | — |
| **Alan adları ve TLS** | | | | | | |
| Özel alan adları + otomatik SSL | ✅ | ✅ | ✅ | — | ✅ | ✅ |
| DNS-01 wildcard sertifikaları | ✅ | ~ | — | — | ~¹² | ~ |
| **Fleet ve HA** | | | | | | |
| Multi-node cluster | ✅ Swarm | Tek tek¹ | ✅ Swarm | ✅ | ✅ | ~ k3s⁶ |
| Multi-manager Raft HA + ingress HA | ✅ | — | — | — | — | — |
| Fleet çapında toplu işlemler (tek çağrı) | ✅ | — | — | — | — | — |
| İşletim sistemi yamalama (sunucu başına + fleet) | ✅ | ~¹² | — | — | — | — |
| Belirli bir ana geri yükleme — point-in-time (PostgreSQL WAL) | ✅¹⁰ | — | — | — | — | — |
| Zamanlanmış restore-verify tatbikatları | ✅ | — | — | — | — | — |
| Fleet rollout'ları (canary → dalgalar → otomatik durdurma/rollback) | ✅ | — | — | ~¹² | — | — |
| Cutover sonrası otomatik rollback (soak penceresi, uygulama başına opt-in) | ✅ | — | ~¹² | — | — | — |
| **Gözlemlenebilirlik** | | | | | | |
| Yerleşik metrikler (CPU/RAM/disk) | ✅ | ~ | ✅ | ~ | ~¹² | — |
| Uptime izleme + bildirimler | ✅ | ~ | ~¹² | — | — | — |
| Uygulama / container log görüntüleyici | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| **Erişim ve ajan** | | | | | | |
| Ekipler / RBAC | ✅ | ✅ | ✅ | ~⁷ | — | — |
| SSO / OIDC | ✅ (Pro)⁸ | ✅ | ✅ | ~⁷ | — | — |
| Audit log | ✅ | ✅ | ✅ | ~⁷ | — | — |
| MCP / ajan kontrolü | ✅ 84 tools⁵ | ✅ | ✅ | ~⁷ | — | ~² |
| **Güven ve lisans** | | | | | | |
| Kullanım istatistikleri | Anonim, opt-out (yalnızca sayılar) | n/a | n/a | n/a | n/a | n/a |
| Migrasyon (Coolify'dan import) | ✅⁹ | — | — | — | — | — |
| Çekirdek lisans | AGPL-3.0 | Apache-2.0 | Apache-2.0³ | zlib + BE⁷ | Apache-2.0 + ek şartlar⁴ | MIT |

<sub>¹ Coolify v4 sunucuları tek tek yönetir (yerleşik cluster desteği yoktur); Docker Swarm desteği kullanımdan kaldırılmıştır (v5'te kaldırılması planlanıyor) ve tek bir image'ı birden fazla sunucuya deploy etmek için kendi load balancer'ınız gerekir. ² Üçüncü taraf, erken aşamadaki bir Dokku MCP projesi; resmî bir sürüm değildir. ³ Dokploy'un çekirdeği Apache-2.0'dır; kurumsal `proprietary/` dizinini (SSO, audit log'lar, whitelabel) ayrı bir Source-Available lisansı kapsar — Tuğra'nın kullandığı açık çekirdek modelinin aynısı. ⁴ CapRover'ın `LICENSE` dosyası Apache-2.0'dır; ancak ücretli özelliklerin değiştirilmesini/yeniden dağıtılmasını kısıtlayan bir ek içerir. ⁵ Tuğra, Coolify ve Dokploy'un üçü de read ve write tool'lu MCP sunucuları sunar. Tuğra buna fleet çapında eylemleri (bir cluster'da tek çağrı), yıkıcı tool'larda isim onayını ve secret redaction'ı ekler. ⁶ Dokku'nun Docker Swarm desteği yoktur; multi-node seçeneği, farklı bir mimari olan `scheduler-k3s` eklentisidir (k3s/Kubernetes). ⁷ Portainer'ın tam RBAC, AD/OIDC SSO şablonları ve audit log'ları Business Edition'dadır (3 node'a kadar ücretsiz); Community sürümünde temel kullanıcılar ve sınırlı LDAP/OAuth bulunur. Resmî MCP sunucu deposu desteklenmiyor; desteklenen yapay zekâ yolu (Portainer Command) Business Edition'dır. ⁸ Tuğra'nın çekirdeği ücretsiz ve tam özellikli (ekipler/RBAC, audit log, backup'lar, izleme, MCP, migrator, multi-node HA); SSO/OIDC ise bir Pro özelliğidir. ⁹ Coolify'ı, sunucusundaki Tugra agent'ı üzerinden (API token gerekmez) ya da Coolify API'si üzerinden okur; ardından her sunucuyu yerinde devralır ya da başka bir sunucuya kopyalar. Yerel Docker devralma aracı da aynı host'taki container'ları yerinde devralır (adlandırılmış volume'larını koruyarak). Postgres, MySQL, MariaDB, MongoDB, ClickHouse, Redis, KeyDB ve Dragonfly için veritabanı **verisi**, Coolify host'una yapıştırdığınız tek komutluk bir migrator ile taşınır; uygulama **volume** verisi migrator'ın akışlı, kaldığı yerden devam edebilen volume kopyasıyla, LibSQL ise `tar`/`rsync` ile taşınır ([docs/move-off-coolify.md](docs/move-off-coolify.md), [docs/coolify-migration.md](docs/coolify-migration.md)). ¹⁰ Yalnızca PostgreSQL; diğer motorlar zamanlanmış mantıksal dump'ları korur. ¹¹ GitHub, GitLab, Gitea/Forgejo ve Bitbucket (Cloud ve Server) pull/merge request olayları önizlemeleri oluşturur, günceller ve kaldırır; önizleme için Git'ten derlenen ve önizlemesi açık bir uygulama gerekir, fork'lardan gelen pull request'ler yok sayılır. ¹² Rakip notları resmî dokümanlardan, 2026-11: Coolify Server Patching sunucu başınadır ve Beta'dır, storage backup'larında UI'dan restore yoktur; 9 DB motorunu belgeler ancak zamanlanmış backup 6 motor içindir; Dokploy izleme eşikleri yalnızca Cloud olarak etiketlenmiştir ve rollback'i kendinizin yapılandırdığı Docker Swarm-native update rollback'tir; Portainer'ın canary tarzı grup rollout'u Business Edition'dır ve yalnızca Edge Stacks içindir; CapRover DNS-01 ve Netdata izleme manuel/opt-in kurulumlardır; Dokku veritabanı motorları UI'sız resmî CLI eklentileridir. Ürün adları ilgili sahiplerinin ticari markalarıdır; Tuğra bu ürünlerle bağlantılı değildir ve onlar tarafından onaylanmamıştır.</sub>

## Hızlı başlangıç

Yeni bir Linux host'unda **tek bir komut** ön koşulları (git, Docker) kurar, repoyu klonlar ve stack'i ayağa kaldırır. Alan adı, Cloudflare token'ı ya da başka bir kurulum gerekmez; panel `http://<server-ip>/` adresinde açılır (80 numaralı portta, Tugra'nın kendi proxy'si üzerinden; yani yalnızca 80/443 portlarının açık olması yeterli):

```bash
curl -fsSL https://tugra.io/install | sh
```

Sonra yazdırılan URL'yi açın, owner hesabını oluşturun ve alan adınız varsa **Settings → Instance → Panel domain** altından girin (Let's Encrypt ile ücretsiz HTTPS, token gerekmez, Cloudflare'in turuncu bulutunun arkasında da çalışır). Alan adını ilk dakikadan kullanmak istiyorsanız DNS kaydını sunucuya yönlendirin ve aynı komuta ekleyin:

```bash
curl -fsSL https://tugra.io/install | sh -s -- --domain panel.example.com
```

<p align="center"><img src="docs/assets/install.png" alt="Yeni bir Ubuntu host'ta Tuğra'nın tek komutla kurulumu: ön koşullar kuruldu, yapılandırma yazıldı, stack sağlıklı biçimde ayağa kalkıyor ve owner kurulum kodu görünüyor" width="840" /></p>

Çalıştırmadan önce okumayı mı tercih edersiniz (root'a yakın Docker erişimi verdiğiniz her script için mantıklı bir alışkanlık)? Repoyu klonlayın ve kurulum script'ini kendiniz çalıştırın — yalnızca yerel bir `.env` yazar ve `docker compose` çağırır, Docker eksikse kurar ve idempotent'tir (tekrar çalıştırmak güvenlidir):

```bash
git clone https://github.com/SimerayCom/tugra.git
cd tugra
less scripts/install.sh   # review it first
./scripts/install.sh
```

Kurulum script'i güçlü secret'ları yerel bir `.env` dosyasına üretir (yeniden çalıştırıldığında korunurlar), ardından `docker compose` ile hub'ı, Web UI'ı, PostgreSQL'i ve Redis'i ayağa kaldırır. İş bittiğinde yazdırılan **Web UI** URL'sini (`http://<host-ip>/`; `--domain` ile `https://<your-domain>`) açın ve ilk hesabı oluşturun — bu hesap instance'ın **owner**'ı olur. Yeni bir kurulumda script ayrıca, o hesabı oluştururken girmeniz gereken tek seferlik bir **setup code** yazdırır (`grep SETUP_CODE .env` ile tekrar bulabilirsiniz). Ardından ilk sunucunuzu bağlamak için onboarding sihirbazını izleyin.

`./scripts/install.sh` dosyasını yeniden çalıştırmak (ör. `git pull` sonrasında) güvenlidir — secret'larınızı korur, yalnızca yapılandırmayı günceller; dolayısıyla aynı zamanda upgrade yolu görevi görür.

**Production (TLS + alan adı).** `--domain`, paneli Tugra'nın kendi proxy'si üzerinden HTTPS ile sunar ve Let's Encrypt sertifikasını otomatik alır (HTTP-01; e-posta ya da Cloudflare token'ı gerekmez). Önce alan adının DNS kaydını sunucuya yönlendirin. İsterseniz bayrağı hiç kullanmayıp alan adını sonradan **Settings → Instance → Panel domain** altında da ayarlayabilirsiniz: sertifika verilene kadar eski adres çalışmaya devam eder, sertifika alınamazsa değişiklik geri alınır. Tugra'nın önüne **kendi** reverse proxy'nizi koymak için `--no-auto-tls` kullanın (:80/:443'ü başka bir servis zaten tutuyorsa bu da otomatik seçilir) ve trafiği aşağıdaki gibi yönlendirin:

```bash
./scripts/install.sh --domain tugra.example.com --no-auto-tls
```

Trafiğin çoğunu **web**'e (`:3001`) yönlendirin — REST API'yi ve OAuth başlatma isteğini sizin yerinize hub'a proxy'ler — ve yalnızca web'in işleyemediği yolları **hub**'a (`:3000`) iletin:

| Yol öneki | → |
|---|---|
| `/agent`, `/terminal` (WebSocket), `/install`, `/webhooks`, `/auth/oauth` | hub `:3000` |
| geri kalan her şey (`/`, `/api/*`) | web `:3001` |

Notlar:

- **TLS:** `--domain` ile varsayılan olarak otomatiktir (yerleşik Traefik + Let's Encrypt; `--acme-email you@domain` süre bitimi bildirimleri için isteğe bağlı bir iletişim adresidir) ya da `--no-auto-tls` ile kendi reverse proxy'nizi (Caddy, Traefik, nginx, …) getirin. Cloudflare'in turuncu bulutunun arkasında token olmadan çalışır; ilk sertifika alınamazsa SSL/TLS modunu **Full** yapın ve alınana kadar **Always Use HTTPS**'i kapatın (`--acme-dns-cloudflare-file` ile DNS-01 token'ı isteğe bağlı bir alternatiftir). `--domain`, `COOKIE_SECURE=true` + `HUB_TRUSTED_PROXY=true` ayarlar.
- **Klasik iki portlu hızlı başlangıç.** `--raw-ports` eski düzeni korur (proxy yok; web `:3001`, hub `:3000`). Bu değişiklikten önce yapılmış bir kurulum da bunu korur, 80 numaralı portu zaten dolu olan bir host da bunu alır.
- **Ham portları kilitleyin.** `HUB_TRUSTED_PROXY=true` iken hub `X-Forwarded-For` başlığına güvenir (yalnızca private/loopback/docker eşlerinden veya `HUB_TRUSTED_PROXY_CIDRS` ile belirtilenlerden) ve ham `:3000`/`:3001` portlarına **yalnızca** proxy erişebilmelidir. Yeni bir `--domain` kurulumu bunları `127.0.0.1`'e bağlar (aynı host'taki proxy için); https'e geçen mevcut bir kurulum da buraya taşınır (`--keep-raw-ports` bunu devre dışı bırakır). Proxy başka bir host'ta çalışıyorsa `HUB_BIND`/`WEB_BIND` değerini bu makinenin private arayüz IP'sine ayarlayın ve portları firewall ile koruyun — Docker'ın publish ettiği portlar `ufw`'yi atlar.
- **"Sign in with GitHub"** yalnızca bu single-origin proxy kurulumunda çalışır (session cookie'sinin SPA tarafından görülebilmesi için hub ve web ortak bir public origin'i paylaşır); düz iki portlu hızlı başlangıçta kullanılamaz.

> Yayımlanmış image'lar (`ghcr.io/simeraycom/tugra-*`) otomatik olarak çekilir; mimarisi için yayımlanmış image bulunmayan bir host'ta kurulum script'i checkout'unuzdan build eder — aynı komut, hiçbir değişiklik gerekmez. Her sürüm digest'e sabitlenir ve imzalı provenance ile gelir; bkz. [docs/upgrade.md](docs/upgrade.md).

**MCP hızlı başlangıç.** Tuğra ayağa kalktıktan sonra bir kişisel erişim token'ı oluşturun (**Settings → API tokens**) ve herhangi bir MCP client'ını ona yönlendirin:

```bash
curl -s http://<web-url>/api/v1/mcp \
  -H "Authorization: Bearer $TUGRA_PAT" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize"}'
```

## Kendi sunucunuzda barındırma ve bulut

Yukarıdaki [Neden Tuğra](#neden-tuğra) bölümündeki her şey, kendi sunucularınızda self-host edilmek üzere AGPL-3.0 altında **sonsuza dek ücretsiz ve açık kaynaktır** — yapay bir limit yok, para karşılığı açılmayı bekleyen bir feature flag yok. Bu repodaki Community edition gerçek ürünün kendisidir, kırpılmış bir demo değil.

Pro ve Cloud edition'ları (SSO, audit log dışa aktarma, whitelabel, managed control plane) ayrı bir ticari lisansla sunulur. AGPL dışı bir lisans için ya da Community'nin yapamadığı bir şey için **license@tugra.io** adresiyle iletişime geçin.

## Mimari

| Bileşen | Teknoloji |
|---|---|
| Hub (API + merkez) | NestJS · PostgreSQL (Prisma) · Redis / BullMQ |
| Web | Next.js |
| Agent | Go (sunucu başına tek binary) |
| Proxy | Traefik (otomatik SSL, DNS-01 wildcard dahil) |

Canlı log'lar, metrikler ve terminal WebSocket'ler üzerinden akar. Tüm ayrıntılar [docs/architecture.md](docs/architecture.md) içinde.

## Yol haritası

**Tamamlananlar** (v0.1.0-beta.33'e kadar)

- [x] Hub ↔ Agent protokolü + sunucu kaydı (dışa bağlanan WSS · ed25519 · imzalı komutlar + capability scope)
- [x] Git / Docker Compose / image'dan deploy (Nixpacks · Railpack · Heroku buildpack'leri · Dockerfile · statik site)
- [x] Reverse proxy + otomatik SSL (Traefik · Let's Encrypt, DNS-01 wildcard dahil)
- [x] Canlı metrikler, build log'ları ve web terminal (WebSocket akışları; terminal capability ile korunur ve varsayılan olarak kapalıdır)
- [x] Backup ve restore destekli veritabanları (9 motor; yerel + S3/R2 off-site)
- [x] Multi-server cluster'lar + Docker Swarm kurulumu, fleet genelinde toplu işlemler
- [x] Yerleşik MCP sunucusu — 84 tool (okuma + PAT scope'lu değişiklik yapan/fleet operasyonları) + yönlendirmeli prompt'lar
- [x] App store — 280+ tek tıkla şablon + Home modu launcher'ı
- [x] Uygulama volume'ları için dosya yöneticisi — gezme, indirme, yükleme, düzenleme, yeniden adlandırma, izin değiştirme ve silme (yazma, isteğe bağlı bir sunucu capability'sidir; Web UI, okuma için ayrıca MCP `list_files`)
- [x] Preview deploy'lar (pull request başına)
- [x] Uptime izleme (HTTP/TCP/metrik) + 12 bildirim kanalı (webhook · Telegram · ntfy · Discord · Slack · Gotify · SMTP · Pushover · Teams · Mattermost · Lark · Resend)
- [x] Zamanlanmış görevler (cron) · rollback'ler · kaynak limitleri ve health check'ler
- [x] Projeler / ortamlar · ekipler, roller ve davetler · etiketler · paylaşılan değişkenler
- [x] Public API (OpenAPI) + CLI (`tugra`)
- [x] Sunucu yamalama (işletim sistemi paket güncellemeleri); host üzerinde geçici bir systemd unit olarak çalışır, böylece Docker/containerd yükseltmesi işi yarıda kesemez; Ubuntu'nun kademeli (phased) güncellemeleri ayrı listelenir · Coolify'ınki gibi çalışan Docker temizliği (günlük çalışma, ayrıca sunucunun diski eşiği aştığında; neyi sildiği ve asla silmediği sunucu sayfasında görünür)
- [x] Panelden sunucu yeniden başlatma (hemen ya da 7 güne kadar zamanlanmış), etki önizlemesiyle; ardından Docker'ın, çalışan her container'ın, yönlendirilen her domain'in ve reboot-required bayrağının geri geldiğinin otomatik doğrulanması; yalnızca elle tetiklenir, CLI ve MCP'den de kullanılabilir
- [x] Self-update (imzalı sürümler) + yönlendirmeli onboarding
- [x] Migrator — yerel Docker container'larını devralma + Coolify (web sihirbazı; Tugra agent'ı veya API üzerinden) ve Dokploy (web sihirbazı / API / MCP / CLI) üzerinden import (bağlan · planla · uygula · rollback) + tek komutla host'lar arası veritabanı verisi migrasyonu (Postgres · MySQL · MariaDB · Redis · KeyDB · Dragonfly) + akışlı, kaldığı yerden devam edebilen uygulama volume kopyası + yönlendirmeli, kaldığı yerden devam eden bir migrasyon çalıştırması (`tugra import run` ve `migration_run_*` MCP tool'ları: önce dry-run, yazılı onaylar, iptal/geri alma) ve büyük veritabanları için akışlı dump hattı (Postgres · MySQL · MariaDB) — Coolify 4.1.2 ve 4.7.5'e karşı doğrulandı (API hız limitleri, zaman damgalı container adları, `read:sensitive` token'lar)
- [x] Move off Coolify — Coolify'ı sunucusundaki agent üzerinden oku, sunucularını kanıta göre eşleştir, her birini yerinde devral (image'lar ve volume'lar aynen kalır, tek tıkla geri verme), geride kalanları temizle, projeleri geri alma imkânıyla sunucular arasında taşı, her takım için bir kampanya; bkz. [docs/move-off-coolify.md](docs/move-off-coolify.md)
- [x] Restore-verify tatbikatları (zamanlanmış, liveness watchdog ile) · PostgreSQL point-in-time recovery (WAL shipping · base backup'lar · istediğiniz saniyeye restore)
- [x] Health gate'li rolling deploy'lar + opt-in cutover sonrası soak ve otomatik geri alma · fleet rollout'ları (canary → dalgalar → health gate → durdur/devam et/rollback)
- [x] Deploy'lar hub yeniden başlatmasından sağ çıkar (agent command journal + sonuç devralma) · deploy başına ayrıntı sayfası (zaman çizelgesi · canlı log · config diff)
- [x] BuildKit `--secret` ile build secret'ları (Dockerfile build'leri) · master-key rotation (devam ettirilebilir yeniden şifreleme işi, hiçbir şey yeniden girilmez, uygulamalara dokunulmaz; hub iki kez yeniden başlar) · digest'e sabitlenmiş, imzalı self-update'ler ve güncelleme öncesi restore noktası
- [x] Cloud sunucu provizyonu (Hetzner · DigitalOcean · Vultr) · Cloudflare Tunnel · yerleşik trafik analitiği (yerel GeoIP, phone-home yok) · [log drain'leri](docs/log-drains.md) · özel registry'ler · Vault secret sağlayıcısı (Pro)
- [x] Üçüncü taraf client'lar için MCP OAuth (dinamik client kaydı, PKCE) · CapRover'dan içe aktarma · hub, web, updater ve ajan için arm64 imajları

**Sırada**

- [ ] Kutudan çıktığı gibi Tailscale / mesh ağ
- [ ] Tuğra Cloud (yönetilen kontrol düzlemi)
- [ ] PostgreSQL dışındaki motorlarda belirli bir saniyeye geri dönüş
- [ ] Mobil uygulama

## Topluluk ve dokümantasyon

- [Tam dokümantasyon](docs/README.md) — kurulum, mimari, API, CLI, güvenlik, açık çekirdek
- [Issues](https://github.com/SimerayCom/tugra/issues) — hata bildirimleri ve özellik istekleri
- [Discussions](https://github.com/SimerayCom/tugra/discussions) — sorular, fikirler, geliştirdiklerinizi paylaşın
- [Katkıda bulunma](CONTRIBUTING.md) · [Davranış Kuralları](CODE_OF_CONDUCT.md) · [CLA](CLA.md)
- [Güvenlik politikası](SECURITY.md)

## Katkıda bulunanlar

<a href="https://github.com/SimerayCom/tugra/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=SimerayCom/tugra" alt="Katkıda bulunanlar" />
</a>

## Sponsorlar

Tuğra açık geliştiriliyor ve sürdürülüyor. Size ya da ekibinize faydalıysa [projeye GitHub'da sponsor olmayı](https://github.com/sponsors/mrcandev) düşünebilirsiniz. Her sponsorluk geliştirmenin bağımsız kalmasına yardım eder.

## Yıldız geçmişi

[![Star History Chart](https://api.star-history.com/svg?repos=SimerayCom/tugra&type=Date)](https://star-history.com/#SimerayCom/tugra&Date)

## Lisans

Tuğra, **açık çekirdek** modelini kullanır:

- **Çekirdek** (bu repo) — [GNU AGPLv3](LICENSE). Kullanımı, self-host edilmesi, incelenmesi ve değiştirilmesi ücretsizdir. Değiştirilmiş bir sürümü ağ hizmeti olarak çalıştırırsanız, değişikliklerinizi aynı lisansla paylaşmak zorundasınız.
- **Agent ve CLI** — [MIT](agent/LICENSE). İstediğiniz yerde kullanın, hiçbir şart yok.
- **Tuğra Cloud ve Pro özellikleri** — proprietary, ayrı bir ticari lisansla (yakında) ([Kendi sunucunuzda barındırma ve bulut](#kendi-sunucunuzda-barındırma-ve-bulut) bölümüne bakın).

**Ticari lisans:** AGPLv3'e uyamıyorsanız (ör. Tuğra'nın üzerine proprietary ya da SaaS bir ürün kurmak istiyorsanız) ticari lisans mevcuttur. **license@tugra.io** adresiyle iletişime geçin. Tüm ayrıntılar [docs/open-core.md](docs/open-core.md) içinde.

---

<div align="center"><sub>AGPL-3.0 © Simeray Ltd — bkz. <a href="LICENSE">LICENSE</a>.</sub></div>
