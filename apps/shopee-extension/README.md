# Pakti Shopee Sync Extension

Chrome MV3 extension untuk extract order dari Shopee Seller dan import ke Pakti API.

## Load Lokal

1. Buka `chrome://extensions`.
2. Aktifkan `Developer mode`.
3. Klik `Load unpacked`.
4. Pilih folder `apps/shopee-extension`.

## Config

- `API Base URL`: default `https://api-pakti.zakado.id`, bisa diganti ke `http://localhost:3001` untuk local backend.
- `Extension API Key`: isi sama dengan env backend `SHOPEE_EXTENSION_API_KEY`.

Jika `SHOPEE_EXTENSION_API_KEY` tidak diset di backend, endpoint import tetap bisa dipakai lewat sesi admin Pakti, tetapi flow extension lintas domain sebaiknya memakai API key.

## Cara Pakai

1. Buka halaman order/detail order di Shopee Seller.
2. Extension otomatis membaca order yang terlihat di halaman `/portal/sale/order` dan sync ke Pakti.
3. Tombol `Extract & Sync` tetap tersedia untuk sync manual jika dibutuhkan.

Extractor saat ini memakai heuristic DOM umum. Mapping final perlu disesuaikan setelah ada contoh DOM/screenshot dari halaman Shopee Seller yang dipakai operasional.

## Prepare Shopee Chat

1. Dari Pakti Web History, buka detail recording dan klik `prepare-shopee-chat`.
2. Buka halaman `https://seller.shopee.co.id/new-webchat/conversations`.
3. Webchat mengambil antrean otomatis. Untuk memilih job tertentu, buka extension, muat antrean, lalu klik `Kirim chat terpilih`.
4. Worker mengunci job di Pakti, mencocokkan username pembeli, lalu mengirim dan memeriksa setiap lampiran. Pakti mencatat `sent` setelah seluruh lampiran terkonfirmasi.
5. Jika status `Perlu verifikasi di Webchat` muncul, periksa lampiran di percakapan pembeli. Catat hasilnya lewat halaman Shopee di Pakti sebelum mencoba lagi.

Pengiriman chat hanya berjalan di tab Shopee Webchat (`/new-webchat/conversations`). Sidebar/minichat Seller Center tidak dipakai.

## Shipping Chat

1. Buka halaman `https://seller.shopee.co.id/portal/sale/order?type=shipping`.
2. Extension otomatis sync order yang terlihat dan menyiapkan antrean shipping chat saat halaman terbuka atau tab kembali aktif.
3. Jika perlu menjalankan manual, klik extension lalu klik `Prepare Shipping Chats`.
4. Buka `https://seller.shopee.co.id/new-webchat/conversations`.
5. Biarkan tab Webchat terbuka. Extension akan memproses antrean shipping chat dari tab ini.

## Auto Video Chat

1. Pastikan order Shopee sudah tersync dari halaman shipping.
2. Biarkan tab `https://seller.shopee.co.id/new-webchat/conversations` terbuka.
3. Extension meminta backend memulihkan antrean QC dan packing hari ini. Bukti QC yang menunggu order juga masuk antrean saat data pembeli tersinkron.
4. Extension mengirim video chat dari tab Webchat dan menandai job sebagai `sent`.
5. Jika buyer tidak ditemukan di Webchat, job ditandai `cancelled` agar antrean lanjut.

Popup menampilkan mode tab aktif:

- `[x] order sync`: halaman order shipping, extension dapat sync order dan prepare shipping queue. Halaman order lain tetap auto-sync order yang terlihat.
- `[x] webchat worker`: halaman Webchat, extension dapat auto-prepare dan mengirim antrean chat.
- `[~] seller page`: halaman Seller Center lain, bukan halaman utama automation.
- `[!] unsupported`: tab bukan Shopee Seller.

Tombol `[auto-prepare-video]` mengecek bukti QC dan packing hari ini untuk melengkapi antrean.

Job `failed` atau `cancelled` bisa dipantau dan di-retry manual dari Admin Console Pakti. Job `sent` tidak akan di-reset oleh auto-prepare maupun retry otomatis.

Saat tab Webchat terbuka, extension mengirim heartbeat ke backend agar Admin Console bisa menampilkan status worker terakhir. Di semua tab order `type=toship`, extension memantau perubahan kartu dan memindai ulang tiap 10 detik sebagai cadangan. Order dari tab `Telah Diproses` langsung diimpor. Jika kartu masih tertahan di tab lain, order dengan tanda sudah diproses tetap diimpor; layanan kirim `Instan` juga diimpor meskipun statusnya belum diproses. Scan pertama membaca satu layar tambahan; scan berikutnya membaca kartu yang tampil tanpa menggeser halaman. Badge icon kuning berarti sync berjalan, hijau berhasil, dan merah gagal. Di halaman `Pesanan Dikirim`, hasil scan juga dipakai untuk menyiapkan antrean chat. Tombol sync manual tetap tersedia sebagai fallback.
