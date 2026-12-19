const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.ODDS_API_KEY || "";
const API_BASE = (
  process.env.ODDS_API_BASE || "https://api.oddsapi.dev/v1/1xbet"
).replace(/\/+$/, "");

function envInt(name, fallback, min, max) {
  const value = Number.parseInt(process.env[name] || "", 10);
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

const CACHE_TTL_SECONDS = envInt("CACHE_TTL_SECONDS", 900, 60, 86400);
const CACHE_TTL_MS = CACHE_TTL_SECONDS * 1000;
const EVENTS_PER_PAGE = envInt("EVENTS_PER_PAGE", 100, 10, 100);
const MAX_EVENT_PAGES = envInt("MAX_EVENT_PAGES", 2, 1, 10);
const ODDS_ENRICH_LIMIT = envInt("ODDS_ENRICH_LIMIT", 5, 0, 20);
const REQUEST_INTERVAL_MS = envInt("REQUEST_INTERVAL_MS", 5000, 1000, 60000);
const MAX_RETRIES = envInt("MAX_RETRIES", 2, 0, 4);
const REQUEST_TIMEOUT_MS = envInt("REQUEST_TIMEOUT_MS", 20000, 5000, 60000);

let cache = { time: 0, data: null };
let lastRequestTime = 0;
let queueTail = Promise.resolve();
let loadingPromise = null;
let providerBlockedUntil = 0;
let lastProviderError = null;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function send(res, status, data, type = "application/json") {
  if (res.writableEnded) return;
  res.writeHead(status, {
    "Content-Type": `${type}; charset=utf-8`,
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Cache-Control": type.includes("json") ? "no-store" : "public, max-age=300",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(type.includes("json") ? JSON.stringify(data) : data);
}

function parseRetryAfter(header) {
  if (!header) return null;
  const raw = String(header).trim();

  // Retry-After dapat berupa jumlah detik atau HTTP-date.
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const seconds = Number(raw);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
  }

  const dateMs = Date.parse(raw);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : null;
}

function enqueueApi(task) {
  const run = queueTail.then(task, task);
  // Queue harus tetap hidup meskipun satu request gagal.
  queueTail = run.catch(() => undefined);
  return run;
}

async function apiGet(endpoint) {
  if (!API_KEY) throw new Error("ODDS_API_KEY belum dipasang di Render.");

  return enqueueApi(async () => {
    if (Date.now() < providerBlockedUntil) {
      const remaining = Math.ceil((providerBlockedUntil - Date.now()) / 1000);
      throw new Error(`Provider sedang membatasi permintaan. Coba lagi sekitar ${remaining} detik.`);
    }

    let lastError;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      const waitMs = Math.max(0, REQUEST_INTERVAL_MS - (Date.now() - lastRequestTime));
      if (waitMs) await sleep(waitMs);
      lastRequestTime = Date.now();

      try {
        const response = await fetch(`${API_BASE}${endpoint}`, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${API_KEY}`,
            Accept: "application/json"
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });

        if (response.status === 429) {
          const retryHeader = response.headers.get("Retry-After");
          const retryMs = parseRetryAfter(retryHeader);
          // Jangan setTimeout dengan angka Retry-After yang tidak masuk akal.
          // Simpan cooldown sebagai timestamp; tidak membuat timer panjang.
          const cooldownMs = retryMs === null
            ? 60000
            : Math.min(Math.max(retryMs, 1000), 365 * 24 * 60 * 60 * 1000);

          providerBlockedUntil = Math.max(providerBlockedUntil, Date.now() + cooldownMs);
          lastProviderError = "HTTP 429: batas permintaan provider tercapai.";
          const seconds = Math.ceil(cooldownMs / 1000);
          console.error(`Provider HTTP 429. Cooldown ${seconds} detik. Retry-After=${retryHeader || "tidak tersedia"}.`);
          throw new Error(`HTTP 429: batas permintaan API tercapai. Data cache akan digunakan jika tersedia. Perkiraan cooldown ${seconds} detik.`);
        }

        if (response.status >= 500 && attempt < MAX_RETRIES) {
          lastError = new Error(`Provider HTTP ${response.status}`);
          await sleep(Math.min(2000 * (attempt + 1), 10000));
          continue;
        }

        if (!response.ok) {
          const body = await response.text().catch(() => "");
          throw new Error(`OddsAPI error HTTP ${response.status}${body ? `: ${body.slice(0, 180)}` : ""}`);
        }

        const data = await response.json();
        lastProviderError = null;
        return data;
      } catch (error) {
        lastError = error;
        if (String(error.message).includes("HTTP 429")) throw error;
        if (attempt >= MAX_RETRIES) break;
        // Retry terbatas hanya untuk gangguan jaringan/5xx, bukan 429.
        await sleep(Math.min(1500 * (attempt + 1), 5000));
      }
    }

    lastProviderError = lastError?.message || "Gagal menghubungi provider.";
    throw lastError || new Error(lastProviderError);
  });
}

function getArray(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.events)) return data.events;
  if (Array.isArray(data?.matches)) return data.matches;
  if (Array.isArray(data?.data?.events)) return data.data.events;
  if (Array.isArray(data?.data?.matches)) return data.data.matches;
  return [];
}

function getName(value) {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (value && typeof value === "object") {
    return value.name || value.title || value.team_name ||
      value.display_name || value.short_name || "";
  }
  return "";
}

function normalizeEvent(event) {
  return {
    id: String(event.id ?? event.event_id ?? event.fixture_id ?? ""),
    league: getName(event.league ?? event.competition ?? event.tournament) ||
      event.league_name || event.competition_name || "Sepak Bola",
    kickoff: event.start_time ?? event.kickoff ?? event.commence_time ?? event.date ?? null,
    home: getName(event.home_team ?? event.home ?? event.homeTeam),
    away: getName(event.away_team ?? event.away ?? event.awayTeam),
    odds1: null,
    oddsX: null,
    odds2: null,
    oddsSource: "Belum tersedia",
    probabilities: null,
    overUnder25: null,
    btts: null,
    prediction: null,
    confidence: "Rendah",
    dataQuality: "0/4"
  };
}

async function getAllScheduledEvents() {
  const allEvents = [];
  const seen = new Set();

  for (let page = 1; page <= MAX_EVENT_PAGES; page++) {
    console.log(`Mengambil jadwal halaman ${page}/${MAX_EVENT_PAGES}...`);
    const response = await apiGet(
      `/events?status=scheduled&per_page=${EVENTS_PER_PAGE}&page=${page}`
    );
    const events = getArray(response);

    for (const event of events) {
      const id = String(event.id ?? event.event_id ?? event.fixture_id ?? "");
      const key = id || JSON.stringify(event);
      if (!seen.has(key)) {
        seen.add(key);
        allEvents.push(event);
      }
    }

    const meta = response.meta || response.data?.meta || {};
    const totalPages = Number(meta.total_pages || meta.last_page || 0);
    if ((totalPages && page >= totalPages) || !events.length || events.length < EVENTS_PER_PAGE) break;
  }

  return allEvents;
}

function findMarket(markets, key) {
  return markets.find(m =>
    m.key === key && (!m.period || m.period === "full_time")
  );
}

function impliedProbabilities(outcomes, keys) {
  if (!Array.isArray(outcomes)) return null;
  const inverse = {};

  for (const key of keys) {
    const item = outcomes.find(o => String(o.key).toLowerCase() === key);
    const price = Number(item?.price);
    if (!Number.isFinite(price) || price <= 1) return null;
    inverse[key] = 1 / price;
  }

  const total = Object.values(inverse).reduce((a, b) => a + b, 0);
  if (!total) return null;

  return Object.fromEntries(keys.map(key => [
    key,
    Number((inverse[key] / total * 100).toFixed(1))
  ]));
}

function applyOdds(match, oddsData) {
  const payload = oddsData?.data ?? oddsData;
  const markets = Array.isArray(payload?.markets) ? payload.markets : [];

  const resultMarket = findMarket(markets, "match_result");
  if (resultMarket) {
    const p = impliedProbabilities(resultMarket.outcomes, ["home", "draw", "away"]);
    if (p) {
      match.odds1 = Number(resultMarket.outcomes.find(o => String(o.key).toLowerCase() === "home").price);
      match.oddsX = Number(resultMarket.outcomes.find(o => String(o.key).toLowerCase() === "draw").price);
      match.odds2 = Number(resultMarket.outcomes.find(o => String(o.key).toLowerCase() === "away").price);
      match.probabilities = { home: p.home, draw: p.draw, away: p.away };
    }
  }

  const goalsMarket = findMarket(markets, "total_goals");
  if (goalsMarket && Array.isArray(goalsMarket.outcomes)) {
    match.overUnderLines = {};
    for (const line of [1.5, 2.5, 3.5]) {
      const lineOutcomes = goalsMarket.outcomes.filter(o => Number(o.line) === line);
      const p = impliedProbabilities(lineOutcomes, ["over", "under"]);
      if (p) match.overUnderLines[String(line)] = p;
    }
    if (match.overUnderLines["2.5"]) {
      match.overUnder25 = match.overUnderLines["2.5"];
    }
    if (!Object.keys(match.overUnderLines).length) delete match.overUnderLines;
  }

  const bttsMarket = findMarket(markets, "both_teams_to_score");
  if (bttsMarket) {
    const p = impliedProbabilities(bttsMarket.outcomes, ["yes", "no"]);
    if (p) match.btts = { yes: p.yes, no: p.no };
  }

  const scoreMarket = findMarket(markets, "correct_score");
  if (scoreMarket && Array.isArray(scoreMarket.outcomes)) {
    const scores = scoreMarket.outcomes
      .filter(o => /^\d+\s*[:\-]\s*\d+$/.test(String(o.key || "")) && Number(o.price) > 1)
      .sort((a, b) => Number(a.price) - Number(b.price));
    if (scores.length) {
      match.prediction = {
        score: String(scores[0].key).replace("-", ":"),
        method: "Odds Correct Score dari provider"
      };
    }
  }

  const quality = [
    Boolean(match.probabilities),
    Boolean(match.overUnder25),
    Boolean(match.btts),
    Boolean(match.prediction)
  ].filter(Boolean).length;

  match.dataQuality = `${quality}/4`;
  match.confidence = quality >= 3 ? "Tinggi" : quality >= 2 ? "Sedang" : "Rendah";
  if (match.probabilities) match.oddsSource = "OddsAPI.dev / 1xBet";
  if (quality < 4) match.marketNote = "Sebagian market tidak tersedia dari provider.";
  return match;
}

function getCachedResult(stale = false, reason = null) {
  if (!cache.data) return null;
  return {
    ...cache.data,
    stale,
    cacheAgeSeconds: Math.floor((Date.now() - cache.time) / 1000),
    ...(reason ? { notice: reason } : {})
  };
}

async function getFootballData(force = false) {
  const cacheFresh = cache.data && Date.now() - cache.time < CACHE_TTL_MS;
  if (!force && cacheFresh) {
    console.log("Menggunakan cache jadwal.");
    return getCachedResult(false);
  }

  // Saat provider sedang cooldown, jangan kirim request baru.
  if (Date.now() < providerBlockedUntil) {
    const stale = getCachedResult(true, lastProviderError || "Provider sedang cooldown; menampilkan cache terakhir.");
    if (stale) return stale;
    throw new Error("Provider sedang membatasi permintaan dan belum ada cache. Coba kembali setelah cooldown.");
  }

  try {
    console.log("Memperbarui jadwal dari provider...");
    const events = await getAllScheduledEvents();
    const now = Date.now();

    const matches = events.map(normalizeEvent).filter(item => {
      if (!item.home || !item.away) return false;
      if (!item.kickoff) return true;
      const kickoff = Date.parse(item.kickoff);
      return !Number.isFinite(kickoff) || kickoff > now;
    });

    matches.sort((a, b) => {
      const ta = Date.parse(a.kickoff);
      const tb = Date.parse(b.kickoff);
      if (!Number.isFinite(ta)) return 1;
      if (!Number.isFinite(tb)) return -1;
      return ta - tb;
    });

    const selected = matches.slice(0, ODDS_ENRICH_LIMIT);
    for (const current of selected) {
      if (!current.id) continue;
      try {
        const odds = await apiGet(
          `/events/${encodeURIComponent(current.id)}/odds?markets=match_result,total_goals,both_teams_to_score,correct_score`
        );
        applyOdds(current, odds);
      } catch (error) {
        current.oddsError = error.message;
        console.warn(`Odds gagal ${current.home} vs ${current.away}: ${error.message}`);
        // Jika provider mulai rate-limit, hentikan pengayaan odds berikutnya.
        if (Date.now() < providerBlockedUntil) break;
      }
    }

    for (const match of matches) {
      if (!match.oddsSource || match.oddsSource === "Belum tersedia") {
        match.oddsSource = match.oddsError
          ? "Odds belum berhasil diambil"
          : "Jadwal tersedia, odds belum dimuat";
      }
    }

    const result = {
      success: true,
      provider: "OddsAPI.dev - 1xBet",
      updatedAt: new Date().toISOString(),
      count: matches.length,
      analyzedCount: selected.length,
      stale: false,
      matches
    };

    cache = { time: Date.now(), data: result };
    console.log(`Selesai: ${matches.length} jadwal; ${selected.length} pertandingan diminta odds.`);
    return getCachedResult(false);
  } catch (error) {
    lastProviderError = error.message;
    const stale = getCachedResult(true, `Pembaruan gagal: ${error.message}`);
    if (stale) {
      console.warn("Provider gagal; mengembalikan cache terakhir.");
      return stale;
    }
    throw error;
  }
}

const publicDir = path.resolve(__dirname, "public");

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  } catch {
    return send(res, 400, { success: false, error: "URL tidak valid." });
  }

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    });
    return res.end();
  }

  if (req.method !== "GET") {
    return send(res, 405, { success: false, error: "Method tidak diizinkan." });
  }

  if (url.pathname === "/api/health") {
    return send(res, 200, {
      ok: true,
      providerConfigured: Boolean(API_KEY),
      provider: "OddsAPI.dev / 1xBet",
      cacheSeconds: CACHE_TTL_SECONDS,
      cacheAgeSeconds: cache.data ? Math.floor((Date.now() - cache.time) / 1000) : null,
      hasCachedData: Boolean(cache.data),
      oddsLimit: ODDS_ENRICH_LIMIT,
      maxEventPages: MAX_EVENT_PAGES,
      requestIntervalMs: REQUEST_INTERVAL_MS,
      providerCooldownSeconds: Math.max(0, Math.ceil((providerBlockedUntil - Date.now()) / 1000)),
      lastProviderError
    });
  }

  if (url.pathname === "/api/football/1xbet") {
    try {
      if (!loadingPromise) {
        const force = url.searchParams.get("refresh") === "1";
        loadingPromise = getFootballData(force).finally(() => {
          loadingPromise = null;
        });
      }
      const data = await loadingPromise;
      return send(res, 200, data);
    } catch (error) {
      console.error("Football API error:", error.message);
      return send(res, 503, {
        success: false,
        error: error.message,
        cachedAvailable: Boolean(cache.data),
        message: "Data provider belum tersedia dan cache belum pernah terisi."
      });
    }
  }

  let requested;
  try {
    requested = url.pathname === "/"
      ? "index.html"
      : decodeURIComponent(url.pathname).replace(/^\/+/, "");
  } catch {
    return send(res, 400, { error: "Path tidak valid." });
  }

  const filePath = path.resolve(publicDir, requested);
  if (filePath !== publicDir && !filePath.startsWith(publicDir + path.sep)) {
    return send(res, 403, { error: "Forbidden" });
  }

  fs.readFile(filePath, (error, content) => {
    if (error) return send(res, 404, "File tidak ditemukan", "text/plain");
    const ext = path.extname(filePath).toLowerCase();
    const types = {
      ".html": "text/html",
      ".css": "text/css",
      ".js": "application/javascript",
      ".json": "application/json",
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".svg": "image/svg+xml",
      ".ico": "image/x-icon"
    };
    return send(res, 200, content.toString(), types[ext] || "application/octet-stream");
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Prediksi Bola Dunia aktif pada port ${PORT}`);
  console.log(`Provider API key: ${API_KEY ? "terpasang" : "BELUM terpasang"}`);
  console.log(`Cache=${CACHE_TTL_SECONDS}s, maxPages=${MAX_EVENT_PAGES}, oddsLimit=${ODDS_ENRICH_LIMIT}, interval=${REQUEST_INTERVAL_MS}ms`);
});

process.on("unhandledRejection", error => {
  console.error("Unhandled rejection:", error?.message || error);
});
