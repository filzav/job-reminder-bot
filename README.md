# 🤖 Job Matcher Telegram Bot

Bot Telegram otomatis yang memantau halaman karir / job board / RSS feed pilihan kamu, membandingkan setiap lowongan baru dengan CV kamu menggunakan **Gemini AI**, dan langsung mengirim notifikasi Telegram ketika menemukan lowongan yang cocok.

## ✨ Alur Kerja (Flow)

1. **Upload CV** — Kirim file CV (`PDF`, `DOCX`, atau `TXT`) langsung ke bot Telegram (atau pakai `/setcv`).
2. **Daftarkan Sumber Lowongan** — Tambahkan URL halaman karir perusahaan, job board, RSS feed, atau JSON job API dengan `/addurl <url>`.
3. **Auto-Search & Compare** — Bot secara berkala (default setiap 30 menit, atau manual via `/check`) mengambil lowongan terbaru, men-deduplikasi lowongan yang sudah pernah dicek, lalu membandingkan dengan CV kamu memakai Gemini AI.
4. **Instant Notification** — Jika skor kecocokan >= threshold (default `70/100`), bot langsung mengirim notifikasi lengkap dengan skor, alasan kecocokan, skill yang perlu diperhatikan, dan tombol langsung ke halaman lowongan.

## 🚀 Cara Setup & Menjalankan

### 1. Prasyarat
- **Node.js v22+** (menggunakan built-in `node:sqlite`, tanpa perlu install compiler/Python)
- **Telegram Bot Token** — buat bot gratis lewat [@BotFather](https://t.me/BotFather) (`/newbot`)
- **Gemini API Key** — dapatkan gratis di [Google AI Studio](https://aistudio.google.com/apikey)

### 2. Install Dependencies
```bash
npm install
```

### 3. Konfigurasi `.env`
Salin `.env.example` menjadi `.env` lalu isi token & API key:
```bash
copy .env.example .env
```
Edit `.env`:
```env
TELEGRAM_BOT_TOKEN=123456:ABC-DEF...
GEMINI_API_KEY=AIzaSy...
GEMINI_MODEL=gemini-2.5-flash
CHECK_INTERVAL_MINUTES=30
DEFAULT_MATCH_THRESHOLD=70
```

### 4. Jalankan Bot
```bash
npm start
```

### 5. Jalankan Test
```bash
npm test
```

## 📱 Daftar Perintah di Telegram

| Perintah | Fungsi |
|---|---|
| *(Upload file PDF/DOCX/TXT)* | Upload & ekstrak CV otomatis |
| `/setcv <teks>` | Simpan CV dari teks langsung |
| `/cv` | Lihat status & ringkasan CV yang tersimpan |
| `/addurl <url>` | Tambah URL halaman karir / job board / RSS / JSON API |
| `/listurl` | Lihat daftar URL yang sedang dipantau |
| `/delurl <id>` | Hapus URL dari daftar pantauan |
| `/check` | Jalankan scan & pencocokan lowongan sekarang juga |
| `/threshold <0-100>` | Atur minimal skor kecocokan untuk notifikasi (default 70) |
| `/status` | Lihat ringkasan status & statistik bot |
| `/resetseen` | Reset riwayat lowongan yang sudah dicek agar di-scan ulang |

## 💡 Contoh URL yang Didukung
- **RSS / Atom Feed**: `https://weworkremotely.com/remote-jobs.rss`
- **JSON Job API**: `https://remotive.com/api/remote-jobs`, `https://www.arbeitnow.com/api/job-board-api`
- **Halaman Karir HTML**: halaman karir perusahaan atau job board publik mana pun (selama tidak diblokir login/CAPTCHA; bot otomatis mengekstrak daftar lowongan menggunakan Cheerio + Gemini AI).
