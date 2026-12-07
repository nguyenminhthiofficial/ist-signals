const fs = require('fs');
const path = require('path');

// ==========================================
// 1. ĐỌC CẤU HÌNH (ƯU TIÊN GITHUB SECRETS / ENV, CÓ FILE .ENV THÌ ĐỌC THÊM)
// ==========================================
function loadEnvIfPresent() {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

loadEnvIfPresent();

const SSI_BASE_URL = (process.env.SSI_API_URL || 'https://api.ssi.com.vn').replace(/\/+$/, '');
const SSI_API_KEY = (process.env.SSI_API_KEY || process.env.SSI_CONSUMER_ID || '').trim();
const SSI_API_SECRET = (process.env.SSI_API_SECRET || process.env.SSI_CONSUMER_SECRET || '').trim();

const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_KEY = (
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  ''
).trim();

if (!SSI_API_KEY || !SSI_API_SECRET) {
  console.error('[Lỗi] Thiếu SSI_API_KEY hoặc SSI_API_SECRET trong GitHub Secrets.');
  process.exit(1);
}
if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error('[Lỗi] Thiếu SUPABASE_URL hoặc SUPABASE_SERVICE_ROLE_KEY trong GitHub Secrets.');
  process.exit(1);
}

// ==========================================
// 2. HÀM TIỆN ÍCH THỜI GIAN & XÁC THỰC SSI V3
// ==========================================
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getDateParts(daysAgo = 0) {
  const now = new Date(Date.now() + 7 * 3600 * 1000 - daysAgo * 86400 * 1000);
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(now.getUTCDate()).padStart(2, '0');
  return {
    slash: `${yyyy}/${mm}/${dd}`,
    dash: `${yyyy}-${mm}-${dd}`,
  };
}

const FROM_DATE = getDateParts(120);
const TO_DATE = getDateParts(0);

async function getSsiAccessToken() {
  const res = await fetch(`${SSI_BASE_URL}/api/v3/auth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      apiKey: SSI_API_KEY,
      apiSecret: SSI_API_SECRET,
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Xác thực SSI thất bại (HTTP ${res.status}): ${text}`);
  }
  const json = JSON.parse(text);
  const token = json.accessToken || (json.data && json.data.accessToken);
  if (!token) {
    throw new Error(`Không nhận được accessToken từ SSI: ${text}`);
  }
  return token;
}

function parseNumericValue(val) {
  if (val === undefined || val === null || val === '' || typeof val === 'boolean') return null;
  if (typeof val === 'number') {
    return Number.isFinite(val) && val !== 0 ? val : null;
  }
  if (typeof val === 'string') {
    const cleaned = val.trim().replace(/,/g, '');
    if (!cleaned) return null;
    const num = Number(cleaned);
    return Number.isFinite(num) && num !== 0 ? num : null;
  }
  return null;
}

function findNumericMetricDeep(obj, candidates, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 3) return null;

  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = findNumericMetricDeep(item, candidates, depth + 1);
      if (found !== null) return found;
    }
    return null;
  }

  const lowerMap = new Map();
  for (const [k, v] of Object.entries(obj)) {
    lowerMap.set(k.toLowerCase(), v);
  }

  for (const key of candidates) {
    const val = lowerMap.get(key.toLowerCase());
    const parsed = parseNumericValue(val);
    if (parsed !== null) return parsed;
  }

  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') {
      const found = findNumericMetricDeep(v, candidates, depth + 1);
      if (found !== null) return found;
    }
  }

  return null;
}

function extractRawValuationFields(obj) {
  if (!obj || typeof obj !== 'object') {
    return { pe: null, pb: null, eps: null, bvps: null };
  }
  return {
    pe: findNumericMetricDeep(obj, [
      'pe',
      'p_e',
      'priceToEarning',
      'priceToEarnings',
      'peRatio',
      'trailingPe',
      'peTrailing',
    ]),
    pb: findNumericMetricDeep(obj, [
      'pb',
      'p_b',
      'priceToBook',
      'pbRatio',
      'pbTrailing',
    ]),
    eps: findNumericMetricDeep(obj, [
      'eps',
      'trailingEps',
      'eps4Q',
      'basicEps',
      'dilutedEps',
      'epsTrailing',
    ]),
    bvps: findNumericMetricDeep(obj, [
      'bvps',
      'bookValue',
      'bookValuePerShare',
      'bv',
    ]),
  };
}

async function fetchSecuritiesByBoard(board, token) {
  const res = await fetch(
    `${SSI_BASE_URL}/api/v3/data/securitiesByBoard?board=${encodeURIComponent(board)}`,
    {
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
    }
  );
  if (!res.ok) {
    const errText = await res.text();
    console.warn(`[Cảnh báo] Lỗi lấy danh sách sàn ${board}: HTTP ${res.status} - ${errText}`);
    return [];
  }
  const json = JSON.parse(await res.text());
  const list = Array.isArray(json) ? json : Array.isArray(json.data) ? json.data : [];
  return list
    .filter((item) => item && item.symbol && /^[A-Z]{3}$/.test(item.symbol.trim()))
    .map((item) => ({
      symbol: item.symbol.trim(),
      exchange: (item.board || board).toUpperCase(),
      listedShares: Number(item.listedShares || item.outstandingShares || 0),
      rawMetrics: extractRawValuationFields(item),
    }));
}

// ==========================================
// 3. LẤY CHỈ SỐ & TÍNH ĐỊNH GIÁ TRỰC TIẾP TỪ API SSI
// ==========================================
let lockedValuationSourceIdx = null;
let loggedValuationSample = false;
let loggedValuationDiag = false;

async function fetchJsonWithHeaders(url, headers) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(url, { headers });
      if (res.status === 429) {
        await sleep(1000 * attempt);
        continue;
      }
      const text = await res.text();
      if (!res.ok) {
        return { ok: false, status: res.status, text };
      }
      const json = JSON.parse(text);
      return { ok: true, status: res.status, json };
    } catch (err) {
      if (attempt === 2) {
        return { ok: false, status: 0, text: err.message };
      }
      await sleep(400);
    }
  }
  return { ok: false, status: 0, text: 'Unknown error' };
}

async function fetchValuationMetricsFromSsi(stock, latestClose, token) {
  const base = stock.rawMetrics || { pe: null, pb: null, eps: null, bvps: null };
  let { pe, pb, eps, bvps } = base;

  const iboardHeaders = {
    Accept: 'application/json',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    Origin: 'https://iboard.ssi.com.vn',
    Referer: 'https://iboard.ssi.com.vn/',
  };

  const fastConnectHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };

  const sources = [
    {
      name: 'SSI iBoard Query (iboard-query.ssi.com.vn)',
      url: `https://iboard-query.ssi.com.vn/stock/${encodeURIComponent(stock.symbol)}`,
      headers: iboardHeaders,
    },
    {
      name: 'SSI iBoard Stock Info (iboard-api.ssi.com.vn)',
      url: `https://iboard-api.ssi.com.vn/statistics/company/ssmi/stock-info?symbol=${encodeURIComponent(
        stock.symbol
      )}`,
      headers: iboardHeaders,
    },
    {
      name: 'SSI FastConnect securitiesDetails',
      url: `${SSI_BASE_URL}/api/v3/data/securitiesDetails?board=${encodeURIComponent(
        stock.exchange
      )}&symbol=${encodeURIComponent(stock.symbol)}`,
      headers: fastConnectHeaders,
    },
  ];

  const orderedIndices =
    lockedValuationSourceIdx !== null
      ? [
          lockedValuationSourceIdx,
          ...sources.map((_, idx) => idx).filter((idx) => idx !== lockedValuationSourceIdx),
        ]
      : sources.map((_, idx) => idx);

  const diagNotes = [];

  for (const idx of orderedIndices) {
    if ((pe !== null || eps !== null) && (pb !== null || bvps !== null)) break;

    const src = sources[idx];
    const res = await fetchJsonWithHeaders(src.url, src.headers);

    if (!res.ok) {
      if (!loggedValuationDiag) {
        diagNotes.push(`${src.name}: HTTP ${res.status} (${String(res.text || '').slice(0, 120)})`);
      }
      continue;
    }

    const extracted = extractRawValuationFields(res.json);
    const foundAny =
      extracted.pe !== null ||
      extracted.pb !== null ||
      extracted.eps !== null ||
      extracted.bvps !== null;

    if (foundAny) {
      if (lockedValuationSourceIdx === null) {
        lockedValuationSourceIdx = idx;
        console.log(`    -> Đã xác nhận nguồn chỉ số định giá SSI: ${src.name}`);
      }
      if (!loggedValuationSample) {
        loggedValuationSample = true;
        console.log(
          `    -> Mẫu dữ liệu định giá (${stock.symbol}): PE=${extracted.pe}, PB=${extracted.pb}, EPS=${extracted.eps}, BVPS=${extracted.bvps}`
        );
      }
      if (pe === null) pe = extracted.pe;
      if (pb === null) pb = extracted.pb;
      if (eps === null) eps = extracted.eps;
      if (bvps === null) bvps = extracted.bvps;
    } else if (!loggedValuationDiag) {
      const sampleKeys =
        res.json?.data && typeof res.json.data === 'object'
          ? Object.keys(Array.isArray(res.json.data) ? res.json.data[0] || {} : res.json.data).slice(0, 12).join(',')
          : Object.keys(res.json || {}).slice(0, 12).join(',');
      diagNotes.push(`${src.name}: 200 OK nhưng không khớp key (keys: ${sampleKeys})`);
    }
  }

  if (!loggedValuationSample && !loggedValuationDiag && diagNotes.length > 0) {
    loggedValuationDiag = true;
    console.warn(`    [Chẩn đoán nguồn định giá ${stock.symbol}]: ${diagNotes.join(' | ')}`);
  }

  // Nếu API trả về EPS / BVPS mà chưa tính sẵn P/E, P/B -> tự tính theo giá đóng cửa
  if (pe === null && eps !== null && eps > 0 && latestClose > 0) {
    const epsVnd = eps < 100 && latestClose >= 1000 ? eps * 1000 : eps;
    pe = latestClose / epsVnd;
  }
  if (pb === null && bvps !== null && bvps > 0 && latestClose > 0) {
    const bvpsVnd = bvps < 200 && latestClose >= 1000 ? bvps * 1000 : bvps;
    pb = latestClose / bvpsVnd;
  }

  return { pe, pb };
}

function classifyValuation({ pe, pb }) {
  const validPe = typeof pe === 'number' && Number.isFinite(pe) && pe > 0 && pe < 500;
  const validPb = typeof pb === 'number' && Number.isFinite(pb) && pb > 0 && pb < 100;

  if (!validPe && !validPb) {
    return 'Chưa có dữ liệu';
  }

  let peScore = null;
  if (validPe) {
    if (pe < 8) peScore = 1;
    else if (pe < 12) peScore = 2;
    else if (pe < 18) peScore = 3;
    else if (pe < 25) peScore = 4;
    else peScore = 5;
  }

  let pbScore = null;
  if (validPb) {
    if (pb < 1.0) pbScore = 1;
    else if (pb < 1.5) pbScore = 2;
    else if (pb < 2.5) pbScore = 3;
    else if (pb < 4.0) pbScore = 4;
    else pbScore = 5;
  }

  let finalScore;
  if (peScore !== null && pbScore !== null) {
    finalScore = Math.round((peScore + pbScore) / 2);
  } else {
    finalScore = peScore !== null ? peScore : pbScore;
  }

  const labels = {
    1: 'Rất thấp',
    2: 'Thấp',
    3: 'Hợp lý',
    4: 'Cao',
    5: 'Rất cao',
  };

  return labels[finalScore] || 'Chưa có dữ liệu';
}

// ==========================================
// 4. LẤY DỮ LIỆU NẾN OHLC 1D TỪ SSI
// ==========================================
const DATE_QUERY_CANDIDATES = [
  {
    name: 'YYYY/MM/DD HH:mm:ss',
    build: () => `from=${FROM_DATE.slash}%2000:00:00&to=${TO_DATE.slash}%2023:59:59`,
  },
  {
    name: 'YYYY/MM/DD (raw slash)',
    build: () => `from=${FROM_DATE.slash}&to=${TO_DATE.slash}`,
  },
];

let lockedCandidateIndex = null;
let loggedErrors = 0;

async function fetchOhlcDaily(symbol, token) {
  const indicesToTry =
    lockedCandidateIndex !== null
      ? [lockedCandidateIndex]
      : DATE_QUERY_CANDIDATES.map((_, idx) => idx);

  let lastErrorMsg = '';

  for (const idx of indicesToTry) {
    const candidate = DATE_QUERY_CANDIDATES[idx];
    const url = `${SSI_BASE_URL}/api/v3/data/ohlc?symbol=${encodeURIComponent(
      symbol
    )}&${candidate.build()}&timeFrame=1d&pageIndex=1&pageSize=120`;

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(url, {
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
        });

        if (res.status === 429) {
          await sleep(1200 * attempt);
          continue;
        }

        const text = await res.text();

        if (!res.ok) {
          lastErrorMsg = `HTTP ${res.status}: ${text}`;
          if (res.status === 400 && text.includes('400213') && lockedCandidateIndex === null) {
            break;
          }
          if (res.status >= 500 && attempt < 3) {
            await sleep(500 * attempt);
            continue;
          }
          break;
        }

        const json = JSON.parse(text);
        if (json.code && json.code !== 200 && json.code !== 204) {
          lastErrorMsg = `API Code ${json.code}: ${json.msg || text}`;
          if (String(json.code) === '400213' && lockedCandidateIndex === null) {
            break;
          }
          break;
        }

        if (lockedCandidateIndex === null) {
          lockedCandidateIndex = idx;
          console.log(`    -> Đã xác nhận định dạng ngày OHLC hợp lệ: ${candidate.name}`);
        }

        const rawRows = Array.isArray(json.data) ? json.data : Array.isArray(json) ? json : [];
        if (rawRows.length === 0) return [];

        const bars = rawRows
          .map((r) => {
            const closeRaw = Number(r.close ?? r.closePrice ?? 0);
            const openRaw = Number(r.open ?? r.openPrice ?? closeRaw);
            const highRaw = Number(r.high ?? r.highPrice ?? closeRaw);
            const lowRaw = Number(r.low ?? r.lowPrice ?? closeRaw);
            const volume = Number(r.volume ?? r.totalMatch ?? 0);
            const valueRaw = Number(r.value ?? r.totalMatchValue ?? 0);

            const multiplier = closeRaw > 0 && closeRaw < 1000 ? 1000 : 1;
            const closeVnd = closeRaw * multiplier;
            const valueVnd = valueRaw > 0 ? valueRaw : closeVnd * volume;

            return {
              date: String(r.tradingDate || '').trim(),
              open: openRaw * multiplier,
              high: highRaw * multiplier,
              low: lowRaw * multiplier,
              close: closeVnd,
              volume,
              value: valueVnd,
            };
          })
          .filter((b) => b.date && b.close > 0)
          .sort((a, b) => a.date.localeCompare(b.date));

        return bars;
      } catch (err) {
        lastErrorMsg = err.message;
        if (attempt < 3) await sleep(500 * attempt);
      }
    }
  }

  if (lastErrorMsg && loggedErrors < 5) {
    console.warn(`    [Lỗi OHLC ${symbol}]: ${lastErrorMsg}`);
    loggedErrors++;
  }
  return [];
}

// ==========================================
// 5. TÍNH RSI(14) & QUÉT PHÂN KỲ CHUẨN IST
// ==========================================
function calculateRSI14(bars) {
  const period = 14;
  if (bars.length <= period) return [];

  const rsi = new Array(bars.length).fill(null);
  let gainSum = 0;
  let lossSum = 0;

  for (let i = 1; i <= period; i++) {
    const diff = bars[i].close - bars[i - 1].close;
    if (diff >= 0) gainSum += diff;
    else lossSum -= diff;
  }

  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  rsi[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < bars.length; i++) {
    const diff = bars[i].close - bars[i - 1].close;
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    rsi[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }

  return rsi;
}

function findPivotLows(bars, rsi, left = 2, right = 2) {
  const pivots = [];
  for (let i = 14 + left; i < bars.length - right; i++) {
    if (rsi[i] === null) continue;
    let isLow = true;
    for (let j = i - left; j <= i + right; j++) {
      if (j === i) continue;
      if (bars[j].low < bars[i].low) {
        isLow = false;
        break;
      }
    }
    if (isLow) {
      pivots.push({ index: i, low: bars[i].low, rsi: rsi[i], date: bars[i].date });
    }
  }
  return pivots;
}

function findPivotHighs(bars, rsi, left = 2, right = 2) {
  const pivots = [];
  for (let i = 14 + left; i < bars.length - right; i++) {
    if (rsi[i] === null) continue;
    let isHigh = true;
    for (let j = i - left; j <= i + right; j++) {
      if (j === i) continue;
      if (bars[j].high > bars[i].high) {
        isHigh = false;
        break;
      }
    }
    if (isHigh) {
      pivots.push({ index: i, high: bars[i].high, rsi: rsi[i], date: bars[i].date });
    }
  }
  return pivots;
}

function classifyLiquidity(avgValue10Vnd) {
  const billion = avgValue10Vnd / 1e9;
  if (billion < 1) {
    return { label: 'Rất yếu', buyLimit: '0 đồng', hiddenInOpp: true };
  }
  if (billion < 5) {
    return { label: 'Yếu', buyLimit: 'Tối đa 200tr', hiddenInOpp: false };
  }
  if (billion < 20) {
    return { label: 'Trung bình', buyLimit: 'Tối đa 1 tỷ', hiddenInOpp: false };
  }
  if (billion < 100) {
    return { label: 'Cao', buyLimit: 'Tối đa 5 tỷ', hiddenInOpp: false };
  }
  return { label: 'Rất cao', buyLimit: 'Tối đa 30 tỷ', hiddenInOpp: false };
}

function analyzeStock(stock, bars) {
  if (!bars || bars.length < 30) return [];

  const latest = bars[bars.length - 1];

  if (stock.listedShares > 0) {
    const marketCap = stock.listedShares * latest.close;
    if (marketCap <= 2_000_000_000_000) return [];
  }

  const last10 = bars.slice(-10);
  const avgValue10 = last10.reduce((sum, b) => sum + b.value, 0) / last10.length;
  const liq = classifyLiquidity(avgValue10);

  const rsi = calculateRSI14(bars);
  const lastIdx = bars.length - 1;
  const signals = [];

  // 1. Quét phân kỳ dương RSI(14) — ưu tiên lấy giá thấp nhất & đáy RSI 1 < 30
  if (!liq.hiddenInOpp) {
    const lows = findPivotLows(bars, rsi, 2, 2);
    const recentLows = lows.filter((p) => lastIdx - p.index <= 8);
    if (recentLows.length > 0 && lows.length >= 2) {
      const p2 = recentLows.reduce((lowest, cur) => (cur.low < lowest.low ? cur : lowest), recentLows[0]);

      let bestP1 = null;
      for (const p1 of lows) {
        if (p1.index >= p2.index) break;
        const dist = p2.index - p1.index;
        if (dist < 3 || dist > 45) continue;

        if (p1.rsi < 30 && p2.low < p1.low && p2.rsi > p1.rsi) {
          if (!bestP1 || p1.low < bestP1.low) {
            bestP1 = p1;
          }
        }
      }

      if (bestP1) {
        const dist = p2.index - bestP1.index;
        signals.push({
          symbol: stock.symbol,
          exchange: stock.exchange,
          bucket: 'opportunity',
          status: 'Mới xuất hiện',
          liquidity: liq.label,
          limit_text: liq.buyLimit,
          valuation: 'Chưa có dữ liệu',
          techNote: `Đáy RSI 1: ${bestP1.rsi.toFixed(1)} (${bestP1.date}) -> Đáy RSI 2: ${p2.rsi.toFixed(
            1
          )} (${p2.date}) | Khoảng cách ${dist} phiên | Giá: ${(latest.close / 1000).toFixed(2)}k`,
          locked: false,
          latestClose: latest.close,
          stockRef: stock,
        });
      }
    }
  }

  // 2. Quét phân kỳ âm RSI(14) — cảnh báo rủi ro
  const highs = findPivotHighs(bars, rsi, 2, 2);
  const recentHighs = highs.filter((p) => lastIdx - p.index <= 8);
  if (recentHighs.length > 0 && highs.length >= 2) {
    const p2 = recentHighs.reduce((highest, cur) => (cur.high > highest.high ? cur : highest), recentHighs[0]);

    let bestP1 = null;
    for (const p1 of highs) {
      if (p1.index >= p2.index) break;
      const dist = p2.index - p1.index;
      if (dist < 3 || dist > 45) continue;

      if (p1.rsi > 70 && p2.high > p1.high && p2.rsi < p1.rsi) {
        if (!bestP1 || p1.high > bestP1.high) {
          bestP1 = p1;
        }
      }
    }

    if (bestP1) {
      const dist = p2.index - bestP1.index;
      signals.push({
        symbol: stock.symbol,
        exchange: stock.exchange,
        bucket: 'risk',
        status: 'Mới xuất hiện',
        liquidity: liq.label,
        limit_text: liq.buyLimit,
        valuation: 'Chưa có dữ liệu',
        techNote: `Đỉnh RSI 1: ${bestP1.rsi.toFixed(1)} (${bestP1.date}) -> Đỉnh RSI 2: ${p2.rsi.toFixed(
          1
        )} (${p2.date}) | Khoảng cách ${dist} phiên | Giá: ${(latest.close / 1000).toFixed(2)}k`,
        locked: false,
        latestClose: latest.close,
        stockRef: stock,
      });
    }
  }

  return signals;
}

// ==========================================
// 6. ĐỒNG BỘ SUPABASE (GIỮ GHI CHÚ CỐ VẤN, TRẠNG THÁI ẨN & TIẾP DIỄN)
// ==========================================
async function syncToSupabase(items, sessionDateDash) {
  const headers = {
    'Content-Type': 'application/json',
    apikey: SUPABASE_KEY,
    Authorization: `Bearer ${SUPABASE_KEY}`,
    Prefer: 'return=minimal',
  };

  // 1. Đọc lại các bản ghi hiện có để giữ nguyên ghi chú cố vấn, trạng thái ẩn, ngày xuất hiện đầu tiên
  const existingMap = new Map();
  try {
    const existingRes = await fetch(
      `${SUPABASE_URL}/rest/v1/screener_items?locked=eq.false&select=*`,
      { headers }
    );
    if (existingRes.ok) {
      const existingRows = await existingRes.json();
      if (Array.isArray(existingRows)) {
        for (const row of existingRows) {
          const key = `${row.bucket}:${row.symbol}`;
          existingMap.set(key, row);
        }
      }
    }
  } catch (err) {
    console.warn('[Cảnh báo] Không đọc được dữ liệu cũ để đối chiếu trạng thái Tiếp diễn:', err.message);
  }

  // 2. Xóa các bản ghi tự động cũ
  const delRes = await fetch(
    `${SUPABASE_URL}/rest/v1/screener_items?locked=eq.false`,
    {
      method: 'DELETE',
      headers,
    }
  );
  if (!delRes.ok) {
    const errText = await delRes.text();
    throw new Error(`Lỗi xóa dữ liệu cũ screener_items (HTTP ${delRes.status}): ${errText}`);
  }

  // 3. Hợp nhất dữ liệu mới với trạng thái cũ và ghi lên Supabase
  if (items.length > 0) {
    const payloadWithAppearedDate = items.map((item) => {
      const prev = existingMap.get(`${item.bucket}:${item.symbol}`);
      const isContinuing = Boolean(prev);
      const appearedDate = prev
        ? prev.appeared_date || prev.session_date || sessionDateDash
        : sessionDateDash;

      const resolvedValuation =
        item.valuation && item.valuation !== 'Chưa có dữ liệu'
          ? item.valuation
          : prev?.valuation && prev.valuation !== 'Chưa có dữ liệu'
          ? prev.valuation
          : 'Chưa có dữ liệu';

      // Cột note có ràng buộc NOT NULL: giữ nhãn cố vấn cũ nếu có, ngược lại ghi chuỗi kỹ thuật
      const safeNote =
        prev && typeof prev.note === 'string' && prev.note.trim() !== ''
          ? prev.note
          : item.techNote || '';

      return {
        symbol: item.symbol,
        exchange: item.exchange,
        bucket: item.bucket,
        status: isContinuing ? 'Tiếp diễn' : 'Mới xuất hiện',
        appeared_date: appearedDate,
        session_date: sessionDateDash,
        liquidity: item.liquidity,
        limit_text: item.limit_text,
        valuation: resolvedValuation,
        note: safeNote,
        locked: false,
        is_active: true,
        is_hidden: Boolean(prev?.is_hidden),
      };
    });

    let insRes = await fetch(`${SUPABASE_URL}/rest/v1/screener_items`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payloadWithAppearedDate),
    });

    if (!insRes.ok) {
      const errText = await insRes.text();
      if (errText.includes('appeared_date')) {
        const fallbackPayload = payloadWithAppearedDate.map(({ appeared_date, ...rest }) => rest);
        insRes = await fetch(`${SUPABASE_URL}/rest/v1/screener_items`, {
          method: 'POST',
          headers,
          body: JSON.stringify(fallbackPayload),
        });
        if (!insRes.ok) {
          const retryErr = await insRes.text();
          throw new Error(`Lỗi ghi dữ liệu mới screener_items (HTTP ${insRes.status}): ${retryErr}`);
        }
      } else {
        throw new Error(`Lỗi ghi dữ liệu mới screener_items (HTTP ${insRes.status}): ${errText}`);
      }
    }
  }

  // 4. Cập nhật ngày phiên mới nhất trên market_meta
  const metaRes = await fetch(`${SUPABASE_URL}/rest/v1/market_meta?id=not.is.null`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ session_date: sessionDateDash }),
  });
  if (!metaRes.ok) {
    const errText = await metaRes.text();
    console.warn(`[Cảnh báo] Không cập nhật được market_meta: HTTP ${metaRes.status} - ${errText}`);
  }
}

// ==========================================
// 7. LUỒNG CHẠY CHÍNH
// ==========================================
async function main() {
  console.log(`=== BẮT ĐẦU QUÉT TÍN HIỆU IST (${FROM_DATE.slash} -> ${TO_DATE.slash}) ===`);

  console.log('[1] Đang xác thực SSI FastConnect API...');
  const token = await getSsiAccessToken();
  console.log('    -> Xác thực thành công.');

  console.log('[2] Đang lấy danh sách mã niêm yết (HOSE, HNX, UPCOM)...');
  const [hose, hnx, upcom] = await Promise.all([
    fetchSecuritiesByBoard('HOSE', token),
    fetchSecuritiesByBoard('HNX', token),
    fetchSecuritiesByBoard('UPCOM', token),
  ]);

  const stockMap = new Map();
  for (const item of [...hose, ...hnx, ...upcom]) {
    if (!stockMap.has(item.symbol)) {
      stockMap.set(item.symbol, item);
    }
  }
  const stocks = Array.from(stockMap.values());
  console.log(`    -> Tổng cộng ${stocks.length} mã cổ phiếu.`);

  if (stocks.length === 0) {
    console.error('[Dừng khẩn cấp] Không lấy được danh sách mã từ SSI. Giữ nguyên dữ liệu Supabase.');
    process.exit(1);
  }

  console.log('[3] Đang tải dữ liệu lịch sử & quét phân kỳ RSI(14) 1D...');
  const rawSignals = [];
  let validOhlcCount = 0;
  let latestTradingDate = TO_DATE.dash;

  const firstStock = stocks[0];
  const firstBars = await fetchOhlcDaily(firstStock.symbol, token);
  if (firstBars.length > 0) {
    validOhlcCount++;
    latestTradingDate = firstBars[firstBars.length - 1].date.replace(/\//g, '-');
    rawSignals.push(...analyzeStock(firstStock, firstBars));
  }

  const remaining = stocks.slice(1);
  const CONCURRENCY = 5;

  for (let i = 0; i < remaining.length; i += CONCURRENCY) {
    const batch = remaining.slice(i, i + CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (st) => {
        const bars = await fetchOhlcDaily(st.symbol, token);
        return { stock: st, bars };
      })
    );

    for (const { stock, bars } of results) {
      if (bars && bars.length > 0) {
        validOhlcCount++;
        const lastBarDate = bars[bars.length - 1].date.replace(/\//g, '-');
        if (lastBarDate > latestTradingDate) latestTradingDate = lastBarDate;
        rawSignals.push(...analyzeStock(stock, bars));
      }
    }

    const scanned = Math.min(1 + i + CONCURRENCY, stocks.length);
    if (scanned % 100 === 0 || scanned === stocks.length) {
      console.log(
        `    Đã quét ${scanned}/${stocks.length} mã | Có dữ liệu: ${validOhlcCount} | Tín hiệu đạt chuẩn: ${rawSignals.length}`
      );
    }

    await sleep(150);
  }

  if (validOhlcCount === 0) {
    console.error(
      '[Dừng khẩn cấp] Không tải được dữ liệu nến từ SSI (0 mã hợp lệ). Giữ nguyên dữ liệu hiện tại trên web.'
    );
    process.exit(1);
  }

  console.log(`[4] Đang tính chỉ số Định giá (P/E, P/B) từ API SSI cho ${rawSignals.length} tín hiệu...`);
  const valuationCache = new Map();
  for (const sig of rawSignals) {
    if (!valuationCache.has(sig.symbol)) {
      const metrics = await fetchValuationMetricsFromSsi(sig.stockRef, sig.latestClose, token);
      valuationCache.set(sig.symbol, classifyValuation(metrics));
      await sleep(100);
    }
    sig.valuation = valuationCache.get(sig.symbol);
  }

  const oppCount = rawSignals.filter((s) => s.bucket === 'opportunity').length;
  const riskCount = rawSignals.filter((s) => s.bucket === 'risk').length;
  const valuedCount = rawSignals.filter((s) => s.valuation !== 'Chưa có dữ liệu').length;
  console.log(
    `Tổng kết: Mục 1 (Cơ hội) = ${oppCount} mã | Mục 2 (Cảnh báo rủi ro) = ${riskCount} mã | Có định giá = ${valuedCount}/${rawSignals.length}`
  );

  console.log('[5] Đang đồng bộ kết quả lên Supabase...');
  await syncToSupabase(rawSignals, latestTradingDate);
  console.log('=== ĐỒNG BỘ SUPABASE THÀNH CÔNG ===');
}

main().catch((err) => {
  console.error('[Lỗi hệ thống]:', err.message || err);
  process.exit(1);
});
