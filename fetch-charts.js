const fs = require('fs');
const path = require('path');

// ==========================================
// 1. ĐỌC CẤU HÌNH (ƯU TIÊN GITHUB SECRETS / ENV, CÓ FILE .ENV THÌ ĐỌC THÊM)
// ==========================================
function loadEnvIfPresent() {
  const candidates = [
    path.resolve(process.cwd(), '.env'),
    path.resolve(__dirname, '.env'),
  ];
  const visited = new Set();

  for (const envPath of candidates) {
    if (visited.has(envPath)) continue;
    visited.add(envPath);
    if (!fs.existsSync(envPath)) continue;

    const content = fs.readFileSync(envPath, 'utf8');
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) {
        process.env[key] = val;
      }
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
  console.error('[Lỗi] Thiếu SSI_API_KEY hoặc SSI_API_SECRET trong biến môi trường / GitHub Secrets.');
  process.exit(1);
}
if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error('[Lỗi] Thiếu SUPABASE_URL hoặc khóa Supabase (SUPABASE_SERVICE_ROLE_KEY / SUPABASE_KEY / SUPABASE_ANON_KEY).');
  process.exit(1);
}

// ==========================================
// 2. HẰNG SỐ & HÀM TIỆN ÍCH
// ==========================================
const OUTPUT_FILE = path.resolve(__dirname, 'charts_data.json');
const SYMBOL_RE = /^[A-Z][A-Z0-9]{2}$/;
const CONCURRENCY = 5;
const BATCH_DELAY_MS = 150;
const PAGE_SIZE = 120;
const MAX_PAGES = 10;
const INCREMENTAL_DAYS = 20;
const FULL_LOOKBACK_DAYS = 620;
const CACHE_MIN_SESSIONS = 220;
const MAX_SESSIONS = 400;
const ADJUSTMENT_THRESHOLD = 0.02; // 2% lệch giá đóng cửa ngày trùng -> tải lại toàn bộ 620 ngày
const MIN_SUCCESS_RATIO = 0.70;

const SUPABASE_ENDPOINTS = [
  'screener_items?select=symbol,exchange&is_active=eq.true',
  'trade_signals?select=symbol,exchange',
  'trade_history?select=symbol,exchange',
  'scenario_strategies?select=symbol,exchange',
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function round2(n) {
  return Math.round(n * 100) / 100;
}

function getVnDateParts(daysAgo = 0) {
  const now = new Date(Date.now() + 7 * 3600 * 1000 - daysAgo * 86400 * 1000);
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(now.getUTCDate()).padStart(2, '0');
  return {
    slash: `${yyyy}/${mm}/${dd}`,
    dash: `${yyyy}-${mm}-${dd}`,
  };
}

function getVnUpdatedAt() {
  const now = new Date(Date.now() + 7 * 3600 * 1000);
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(now.getUTCDate()).padStart(2, '0');
  const hh = String(now.getUTCHours()).padStart(2, '0');
  const mi = String(now.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

function normalizeDateStr(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';

  // YYYY/MM/DD or YYYY-MM-DD (optionally followed by time)
  let m = s.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/);
  if (m) {
    return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  }

  // DD/MM/YYYY or DD-MM-YYYY
  m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (m) {
    return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  }

  return '';
}

// ==========================================
// 3. XÁC THỰC SSI V3 & ĐỌC DANH SÁCH MÃ TỪ SUPABASE (CHỈ GET)
// ==========================================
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

async function fetchSymbolsFromSupabase() {
  const symbolMap = new Map();
  const headers = {
    apikey: SUPABASE_KEY,
    Authorization: `Bearer ${SUPABASE_KEY}`,
    Range: '0-4999',
  };

  for (const endpoint of SUPABASE_ENDPOINTS) {
    const url = `${SUPABASE_URL}/rest/v1/${endpoint}`;
    try {
      const res = await fetch(url, { method: 'GET', headers });
      if (!res.ok) {
        console.warn(`[Cảnh báo] Supabase GET ${endpoint} lỗi HTTP ${res.status}; bỏ qua bảng này.`);
        continue;
      }
      const rows = await res.json();
      let count = 0;
      if (Array.isArray(rows)) {
        for (const row of rows) {
          const sym = String(row?.symbol || '').trim().toUpperCase();
          if (!SYMBOL_RE.test(sym)) continue;
          const exch = String(row?.exchange || '').trim().toUpperCase();
          if (!symbolMap.has(sym) || (!symbolMap.get(sym) && exch)) {
            symbolMap.set(sym, exch);
          }
          count++;
        }
      }
      console.log(`    -> Supabase GET ${endpoint.padEnd(55)} : ${count} dòng`);
    } catch (err) {
      console.warn(`[Cảnh báo] Supabase GET ${endpoint} thất bại (${err.message}); bỏ qua bảng này.`);
    }
  }

  return Array.from(symbolMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([symbol, exchange]) => ({ symbol, exchange: exchange || 'HOSE' }));
}

function loadExistingCache(filePath) {
  if (!fs.existsSync(filePath)) return {};
  try {
    const rawText = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(rawText);
    const symbols = parsed && typeof parsed.symbols === 'object' ? parsed.symbols : null;
    if (!symbols) return {};

    const valid = {};
    for (const [sym, entry] of Object.entries(symbols)) {
      if (
        SYMBOL_RE.test(sym) &&
        entry &&
        typeof entry === 'object' &&
        Array.isArray(entry.ohlcv) &&
        entry.ohlcv.length > 0
      ) {
        const cleanBars = [];
        for (const bar of entry.ohlcv) {
          if (!Array.isArray(bar) || bar.length < 6) continue;
          const date = normalizeDateStr(bar[0]);
          const o = Number(bar[1]);
          const h = Number(bar[2]);
          const l = Number(bar[3]);
          const c = Number(bar[4]);
          const v = Number(bar[5]);
          if (
            date &&
            Number.isFinite(o) && o > 0 &&
            Number.isFinite(h) && h > 0 &&
            Number.isFinite(l) && l > 0 &&
            Number.isFinite(c) && c > 0
          ) {
            cleanBars.push([
              date,
              round2(o),
              round2(h),
              round2(l),
              round2(c),
              Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0,
            ]);
          }
        }
        if (cleanBars.length > 0) {
          valid[sym] = {
            exchange: String(entry.exchange || 'HOSE').trim().toUpperCase() || 'HOSE',
            ohlcv: cleanBars,
          };
        }
      }
    }
    console.log(`    -> Đã nạp cache ${Object.keys(valid).length} mã từ ${path.basename(filePath)}.`);
    return valid;
  } catch (err) {
    console.warn(`[Cảnh báo] Không đọc được cache ${path.basename(filePath)} (${err.message}); chạy không dùng cache.`);
    return {};
  }
}

// ==========================================
// 4. LẤY NẾN NGÀY SSI API V3 (TỰ KHÓA ĐỊNH DẠNG NGÀY + RETRY + PHÂN TRANG)
// ==========================================
const DATE_QUERY_CANDIDATES = [
  {
    name: 'YYYY/MM/DD HH:mm:ss',
    build: (fromDate, toDate) => `from=${fromDate.slash}%2000:00:00&to=${toDate.slash}%2023:59:59`,
  },
  {
    name: 'YYYY/MM/DD (raw slash)',
    build: (fromDate, toDate) => `from=${fromDate.slash}&to=${toDate.slash}`,
  },
];

let lockedCandidateIndex = null;
let loggedErrors = 0;

async function fetchOhlcPage(symbol, fromDate, toDate, pageIndex, pageSize, token) {
  const indicesToTry =
    lockedCandidateIndex !== null
      ? [lockedCandidateIndex]
      : DATE_QUERY_CANDIDATES.map((_, idx) => idx);

  let lastErrorMsg = '';

  for (const idx of indicesToTry) {
    const candidate = DATE_QUERY_CANDIDATES[idx];
    const url =
      `${SSI_BASE_URL}/api/v3/data/ohlc?symbol=${encodeURIComponent(symbol)}` +
      `&${candidate.build(fromDate, toDate)}` +
      `&timeFrame=1d&pageIndex=${pageIndex}&pageSize=${pageSize}`;

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
        });

        if (res.status === 429) {
          if (attempt < 3) {
            await sleep(1200 * attempt);
            continue;
          }
          lastErrorMsg = `HTTP 429 Too Many Requests (page ${pageIndex})`;
          break;
        }

        const text = await res.text();

        if (!res.ok) {
          lastErrorMsg = `HTTP ${res.status}: ${text.slice(0, 200)}`;
          if (res.status === 400 && text.includes('400213') && lockedCandidateIndex === null) {
            break;
          }
          if (res.status >= 500 && attempt < 3) {
            await sleep(500 * attempt);
            continue;
          }
          break;
        }

        const json = text ? JSON.parse(text) : {};
        if (json.code && json.code !== 200 && json.code !== 204) {
          lastErrorMsg = `API Code ${json.code}: ${json.msg || text.slice(0, 200)}`;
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
        return { ok: true, rows: rawRows };
      } catch (err) {
        lastErrorMsg = err.message || String(err);
        if (attempt < 3) {
          await sleep(500 * attempt);
        }
      }
    }
  }

  return { ok: false, rows: [], error: lastErrorMsg || 'Unknown SSI OHLC error' };
}

function parseRawOhlcRow(r) {
  const date = normalizeDateStr(r?.tradingDate ?? r?.date ?? r?.time);
  if (!date) return null;

  const closeRaw = Number(r?.close ?? r?.closePrice ?? 0);
  const openRaw = Number(r?.open ?? r?.openPrice ?? closeRaw);
  const highRaw = Number(r?.high ?? r?.highPrice ?? closeRaw);
  const lowRaw = Number(r?.low ?? r?.lowPrice ?? closeRaw);
  const volRaw = Number(r?.volume ?? r?.totalMatch ?? 0);

  if (
    !Number.isFinite(openRaw) || openRaw <= 0 ||
    !Number.isFinite(highRaw) || highRaw <= 0 ||
    !Number.isFinite(lowRaw) || lowRaw <= 0 ||
    !Number.isFinite(closeRaw) || closeRaw <= 0
  ) {
    return null;
  }

  const volume = Number.isFinite(volRaw) ? Math.max(0, Math.round(volRaw)) : 0;
  return { date, open: openRaw, high: highRaw, low: lowRaw, close: closeRaw, volume };
}

async function fetchOhlcRange(symbol, lookbackDays, token) {
  const fromDate = getVnDateParts(lookbackDays);
  const toDate = getVnDateParts(0);

  const byDate = new Map();

  for (let pageIndex = 1; pageIndex <= MAX_PAGES; pageIndex++) {
    const pageRes = await fetchOhlcPage(symbol, fromDate, toDate, pageIndex, PAGE_SIZE, token);
    if (!pageRes.ok) {
      return { ok: false, bars: [], error: pageRes.error };
    }

    const rawRows = pageRes.rows;
    if (rawRows.length === 0) break;

    let addedNewDates = 0;
    for (const r of rawRows) {
      const parsed = parseRawOhlcRow(r);
      if (!parsed) continue;
      if (!byDate.has(parsed.date)) {
        addedNewDates++;
      }
      byDate.set(parsed.date, parsed);
    }

    if (rawRows.length < PAGE_SIZE || addedNewDates === 0) {
      break;
    }
  }

  const rawBars = Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
  return { ok: true, bars: rawBars };
}

// ==========================================
// 5. CHUẨN HÓA ĐƠN VỊ THOUSAND_VND & CẬP NHẬT NỐI ĐUÔI THÔNG MINH
// ==========================================
function normalizeToThousandVnd(rawBars, cachedBars = []) {
  if (!rawBars || rawBars.length === 0) return [];

  let maxClose = 0;
  for (const b of rawBars) {
    if (b.close > maxClose) maxClose = b.close;
  }

  let shouldDivideBy1000 = maxClose >= 1000;

  if (!shouldDivideBy1000 && cachedBars.length > 0) {
    const oldCloseByDate = new Map();
    for (const bar of cachedBars) {
      oldCloseByDate.set(bar[0], Number(bar[4]));
    }
    for (const b of rawBars) {
      const oldClose = oldCloseByDate.get(b.date);
      if (oldClose && oldClose > 0 && b.close / oldClose > 500) {
        shouldDivideBy1000 = true;
        break;
      }
    }
  }

  const divisor = shouldDivideBy1000 ? 1000 : 1;
  return rawBars.map((b) => [
    b.date,
    round2(b.open / divisor),
    round2(b.high / divisor),
    round2(b.low / divisor),
    round2(b.close / divisor),
    b.volume,
  ]);
}

function mergeAndTrimBars(baseBars, freshBars) {
  const byDate = new Map();
  for (const bar of baseBars) {
    byDate.set(bar[0], bar);
  }
  for (const bar of freshBars) {
    byDate.set(bar[0], bar);
  }
  const sorted = Array.from(byDate.values()).sort((a, b) => a[0].localeCompare(b[0]));
  return sorted.slice(-MAX_SESSIONS);
}

function detectPriceAdjustmentMismatch(cachedBars, freshBars) {
  const oldCloseByDate = new Map();
  for (const bar of cachedBars) {
    oldCloseByDate.set(bar[0], Number(bar[4]));
  }
  for (const bar of freshBars) {
    const date = bar[0];
    const newClose = Number(bar[4]);
    const oldClose = oldCloseByDate.get(date);
    if (oldClose && oldClose > 0 && newClose > 0) {
      const relDiff = Math.abs(newClose - oldClose) / oldClose;
      if (relDiff > ADJUSTMENT_THRESHOLD) {
        return { date, oldClose, newClose, relDiff };
      }
    }
  }
  return null;
}

async function updateSingleSymbol(stock, cachedEntry, token) {
  const cachedBars = cachedEntry && Array.isArray(cachedEntry.ohlcv) ? cachedEntry.ohlcv : [];
  const canIncremental = cachedBars.length >= CACHE_MIN_SESSIONS;

  if (canIncremental) {
    const incRes = await fetchOhlcRange(stock.symbol, INCREMENTAL_DAYS, token);
    if (!incRes.ok || incRes.bars.length === 0) {
      return {
        ok: false,
        mode: 'incremental',
        error: incRes.error || '0 phiên hợp lệ (incremental)',
      };
    }

    const incNormalized = normalizeToThousandVnd(incRes.bars, cachedBars);
    const mismatch = detectPriceAdjustmentMismatch(cachedBars, incNormalized);

    if (mismatch) {
      console.log(
        `    [Vá lệch giá] ${stock.symbol}: ngày ${mismatch.date} cache=${mismatch.oldClose} vs SSI=${mismatch.newClose} ` +
          `(lệch ${(mismatch.relDiff * 100).toFixed(2)}%) -> tải lại ${FULL_LOOKBACK_DAYS} ngày.`
      );
      const fullRes = await fetchOhlcRange(stock.symbol, FULL_LOOKBACK_DAYS, token);
      if (!fullRes.ok || fullRes.bars.length === 0) {
        return {
          ok: false,
          mode: 'reheal',
          error: fullRes.error || '0 phiên hợp lệ khi tải lại 620 ngày',
        };
      }
      const fullNormalized = normalizeToThousandVnd(fullRes.bars, cachedBars);
      const trimmed = mergeAndTrimBars([], fullNormalized);
      return { ok: trimmed.length > 0, mode: 'reheal', ohlcv: trimmed };
    }

    const merged = mergeAndTrimBars(cachedBars, incNormalized);
    return { ok: merged.length > 0, mode: 'incremental', ohlcv: merged };
  }

  // Mã mới hoặc cache < 220 phiên -> tải đầy đủ 620 ngày (~400 phiên cho MA200)
  const fullRes = await fetchOhlcRange(stock.symbol, FULL_LOOKBACK_DAYS, token);
  if (!fullRes.ok || fullRes.bars.length === 0) {
    return {
      ok: false,
      mode: 'full',
      error: fullRes.error || '0 phiên hợp lệ (full)',
    };
  }

  const fullNormalized = normalizeToThousandVnd(fullRes.bars, cachedBars);
  const trimmed = mergeAndTrimBars([], fullNormalized);
  return { ok: trimmed.length > 0, mode: 'full', ohlcv: trimmed };
}

// ==========================================
// 6. LUỒNG CHẠY CHÍNH
// ==========================================
async function main() {
  const t0 = Date.now();
  const today = getVnDateParts(0);
  console.log(`=== CẬP NHẬT DỮ LIỆU BIỂU ĐỒ IST QUA SSI API V3 (${today.dash}) ===`);

  console.log('[1] Đang xác thực SSI API v3...');
  const token = await getSsiAccessToken();
  console.log('    -> Xác thực thành công.');

  console.log('[2] Đang lấy danh sách mã cần vẽ biểu đồ từ Supabase (chỉ GET)...');
  const stocks = await fetchSymbolsFromSupabase();
  console.log(`    -> Tổng cộng ${stocks.length} mã duy nhất hợp lệ.`);

  if (stocks.length === 0) {
    console.error('[Dừng khẩn cấp] Danh sách mã từ Supabase trống (0 mã). Giữ nguyên charts_data.json.');
    process.exit(1);
  }

  console.log('[3] Đang đọc cache biểu đồ hiện có...');
  const existingCache = loadExistingCache(OUTPUT_FILE);

  console.log(`[4] Đang tải nến 1D từ SSI v3 (lô ${CONCURRENCY} mã, nghỉ ${BATCH_DELAY_MS}ms)...`);
  const freshResults = new Map();
  const failedSymbols = [];
  const stats = { incremental: 0, full: 0, reheal: 0 };

  function recordOutcome(stock, result) {
    if (result.ok && Array.isArray(result.ohlcv) && result.ohlcv.length > 0) {
      freshResults.set(stock.symbol, {
        exchange: stock.exchange || 'HOSE',
        ohlcv: result.ohlcv,
      });
      if (result.mode === 'incremental') stats.incremental++;
      else if (result.mode === 'reheal') stats.reheal++;
      else stats.full++;
    } else {
      failedSymbols.push(stock.symbol);
      if (result.error && loggedErrors < 10) {
        console.warn(`    [Lỗi OHLC ${stock.symbol}]: ${result.error}`);
        loggedErrors++;
      }
    }
  }

  // Khởi động với mã đầu tiên để tự khóa định dạng ngày SSI v3 (tránh race condition 400213)
  const firstStock = stocks[0];
  const firstResult = await updateSingleSymbol(firstStock, existingCache[firstStock.symbol], token);
  recordOutcome(firstStock, firstResult);

  const remaining = stocks.slice(1);
  for (let i = 0; i < remaining.length; i += CONCURRENCY) {
    const batch = remaining.slice(i, i + CONCURRENCY);
    const batchOutcomes = await Promise.all(
      batch.map(async (st) => {
        const res = await updateSingleSymbol(st, existingCache[st.symbol], token);
        return { stock: st, res };
      })
    );

    for (const { stock, res } of batchOutcomes) {
      recordOutcome(stock, res);
    }

    const done = Math.min(1 + i + CONCURRENCY, stocks.length);
    if (done % 25 === 0 || done === stocks.length) {
      console.log(
        `    Tiến độ ${done}/${stocks.length} mã | Thành công mới: ${freshResults.size} | Lỗi: ${failedSymbols.length}`
      );
    }

    if (i + CONCURRENCY < remaining.length) {
      await sleep(BATCH_DELAY_MS);
    }
  }

  const total = stocks.length;
  const freshSuccessCount = freshResults.size;
  const successRatio = total > 0 ? freshSuccessCount / total : 0;

  if (freshSuccessCount === 0 || successRatio < MIN_SUCCESS_RATIO) {
    console.error(
      `[Dừng khẩn cấp] Chỉ tải thành công ${freshSuccessCount}/${total} mã ` +
        `(${(successRatio * 100).toFixed(1)}% < ${(MIN_SUCCESS_RATIO * 100).toFixed(0)}%). ` +
        `KHÔNG ghi đè charts_data.json để bảo vệ dữ liệu cũ.`
    );
    if (failedSymbols.length > 0) {
      console.error(`    Mã lỗi (${failedSymbols.length}): ${failedSymbols.join(', ')}`);
    }
    process.exit(1);
  }

  // Gộp kết quả theo thứ tự A-Z; giữ dữ liệu cache cũ cho các mã lỗi mạng tạm thời
  const symbolsOut = {};
  const keptFromCache = [];
  const unrecovered = [];

  for (const st of stocks) {
    if (freshResults.has(st.symbol)) {
      symbolsOut[st.symbol] = freshResults.get(st.symbol);
    } else if (existingCache[st.symbol]) {
      symbolsOut[st.symbol] = {
        exchange: st.exchange || existingCache[st.symbol].exchange || 'HOSE',
        ohlcv: existingCache[st.symbol].ohlcv,
      };
      keptFromCache.push(st.symbol);
    } else {
      unrecovered.push(st.symbol);
    }
  }

  const totalWritten = Object.keys(symbolsOut).length;
  if (totalWritten === 0) {
    console.error('[Dừng khẩn cấp] Kết quả symbols rỗng; KHÔNG ghi đè charts_data.json.');
    process.exit(1);
  }

  const payload = {
    updated_at: getVnUpdatedAt(),
    price_unit: 'thousand_vnd',
    symbols: symbolsOut,
  };

  // Ghi nguyên tử UTF-8 không BOM
  const tmpFile = `${OUTPUT_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(payload), { encoding: 'utf8' });
  fs.renameSync(tmpFile, OUTPUT_FILE);

  const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);
  const sizeBytes = fs.statSync(OUTPUT_FILE).size;
  console.log(
    `=== HOÀN TẤT trong ${elapsedSec}s | Mới: ${freshSuccessCount}/${total} (${(successRatio * 100).toFixed(1)}%) ` +
      `[nối đuôi: ${stats.incremental}, tải full: ${stats.full}, vá cổ tức: ${stats.reheal}] | ` +
      `Giữ cache: ${keptFromCache.length} | Tổng ghi: ${totalWritten} | ` +
      `updated_at=${payload.updated_at} | Kích thước: ${(sizeBytes / 1024).toFixed(1)} KB ===`
  );

  if (keptFromCache.length > 0) {
    console.warn(`[Cảnh báo] Giữ dữ liệu cũ cho ${keptFromCache.length} mã lỗi tạm thời: ${keptFromCache.join(', ')}`);
  }
  if (unrecovered.length > 0) {
    console.warn(`[Cảnh báo] ${unrecovered.length} mã lỗi và chưa có trong cache: ${unrecovered.join(', ')}`);
  }
}

main().catch((err) => {
  console.error('[Lỗi hệ thống]:', err && err.message ? err.message : err);
  process.exit(1);
});
