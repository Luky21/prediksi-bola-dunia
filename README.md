# Prediksi Bola Dunia — versi stabil

## Deploy di Render
- Runtime: Node
- Build Command: `npm install`
- Start Command: `npm start`
- Health Check Path: `/api/health`

## Environment Variables Render
Wajib:
- `ODDS_API_KEY` = API key provider milik Anda
- `ODDS_API_BASE` = `https://api.oddsapi.dev/v1/1xbet`

Disarankan:
- `CACHE_TTL_SECONDS` = `900`
- `EVENTS_PER_PAGE` = `100`
- `MAX_EVENT_PAGES` = `2`
- `ODDS_ENRICH_LIMIT` = `5`
- `REQUEST_INTERVAL_MS` = `5000`
- `MAX_RETRIES` = `2`
- `REQUEST_TIMEOUT_MS` = `20000`

Jangan memasukkan API key ke source code atau GitHub.

## Menjalankan lokal
```bash
npm install
npm start
```
Buka `http://localhost:3000`.

## Catatan
- HTTP 429 tidak di-retry secara agresif. Server membaca `Retry-After`, menyimpan cooldown sebagai timestamp (bukan timer panjang; angka Retry-After yang panjang tidak memicu overflow), dan menggunakan cache lama jika tersedia.
- Jadwal dibatasi dua halaman per refresh sebagai pengaman kuota. Naikkan `MAX_EVENT_PAGES` secara bertahap hanya jika kuota provider mengizinkan.
- Odds dianalisis maksimal lima pertandingan per pembaruan.
- Over/Under 1.5, 2.5, dan 3.5 ditampilkan jika provider mengirimkan line tersebut.
- Prediksi HT belum dapat dijamin karena endpoint/market HT belum terverifikasi pada respons provider yang tersedia.
- Probabilitas berasal dari odds pasar yang tersedia, bukan jaminan hasil pertandingan.
