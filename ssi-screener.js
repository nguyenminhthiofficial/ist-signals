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
  const json = await res.json();
  const list = Array.isArray(json) ? json : Array.isArray(json.data) ? json.data : [];
  return list
    .filter((item) => item && item.symbol && /^[A-Z]{3}$/.test(item.symbol.trim()))
    .map((item) => ({
      symbol: item.symbol.trim(),
      exchange: (item.board || board).toUpperCase(),
      listedShares: Number(item.listedShares || 0),
    }));
}

async function fetchFundamentalsFromSupabase() {
  const map = new Map();
  try {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/stock_fundamentals?select=symbol,eps_ttm,bvps,pe,pb,roe`,
      {
        headers: {
          'Content-Type': 'application/json',
          apikey: SUPABASE_KEY,
          Authorization: `Bearer ${SUPABASE_KEY}`,
          Range: '0-4999',
        },
      }
    );
    if (!res.ok) {
      console.warn(`[Cảnh báo] Không đọc được bảng stock_fundamentals (HTTP ${res.status}).`);
      return map;
    }
    const rows = await res.json();
    for (const r of rows) {
      if (r && r.symbol) {
        map.set(r.symbol.trim().toUpperCase(), {
          eps_ttm: r.eps_ttm !== null && r.eps_ttm !== undefined ? Number(r.eps_ttm) : null,
          bvps: r.bvps !== null && r.bvps !== undefined ? Number(r.bvps) : null,
          pe: r.pe !== null && r.pe !== undefined ? Number(r.pe) : null,
          pb: r.pb !== null && r.pb !== undefined ? Number(r.pb) : null,
          roe: r.roe !== null && r.roe !== undefined ? Number(r.roe) : null,
        });
      }
    }
    console.log(`    -> Đã tải dữ liệu định giá của ${map.size} mã từ Supabase.`);
  } catch (err) {
    console.warn(`[Cảnh báo] Lỗi tải stock_fundamentals: ${err.message}`);
  }
  return map;
}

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
// 3. TÍNH RSI(14), ĐỊNH GIÁ & QUÉT PHÂN KỲ CHUẨN IST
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

function classifyValuation(closeVnd, fund) {
  if (!fund) return 'Chưa có dữ liệu';

  const pe =
    typeof fund.eps_ttm === 'number' && Number.isFinite(fund.eps_ttm) && fund.eps_ttm > 0
      ? closeVnd / fund.eps_ttm
      : fund.pe;

  const pb =
    typeof fund.bvps === 'number' && Number.isFinite(fund.bvps) && fund.bvps > 0
      ? closeVnd / fund.bvps
      : fund.pb;

  const hasPe = typeof pe === 'number' && Number.isFinite(pe) && pe > 0;
  const hasPb = typeof pb === 'number' && Number.isFinite(pb) && pb > 0;

  if (!hasPe && !hasPb) return 'Chưa có dữ liệu';

  if ((hasPe && pe < 7) || (hasPb && pb < 1.0)) return 'Rất thấp';
  if ((hasPe && pe < 10) || (hasPb && pb < 1.5)) return 'Thấp';
  if ((hasPe && pe <= 18) || (hasPb && pb <= 2.5)) return 'Hợp lý';
  if (hasPe && pe <= 25) return 'Cao';
  if (hasPe && pe > 25) return 'Rất cao';
  if (hasPb && pb > 2.5) return 'Cao';

  return 'Chưa có dữ liệu';
}

function analyzeStock(stock, bars, fundamentalsMap) {
  if (!bars || bars.length < 30) return [];

  const latest = bars[bars.length - 1];

  if (stock.listedShares > 0) {
    const marketCap = stock.listedShares * latest.close;
    if (marketCap <= 2_000_000_000_000) return [];
  }

  const last10 = bars.slice(-10);
  const avgValue10 = last10.reduce((sum, b) => sum + b.value, 0) / last10.length;
  const liq = classifyLiquidity(avgValue10);

  const fund = fundamentalsMap.get(stock.symbol);
  const valuationLabel = classifyValuation(latest.close, fund);

  const rsi = calculateRSI14(bars);
  const lastIdx = bars.length - 1;
  const signals = [];

  if (!liq.hiddenInOpp) {
    const lows = findPivotLows(bars, rsi, 2, 2);
    if (lows.length >= 2) {
      const p2 = lows[lows.length - 1];
      if (lastIdx - p2.index <= 8) {
        for (let k = lows.length - 2; k >= 0; k--) {
          const p1 = lows[k];
          const dist = p2.index - p1.index;
          if (dist < 3) continue;
          if (dist > 45) break;

          if (p1.rsi < 30 && p2.low < p1.low && p2.rsi > p1.rsi) {
            signals.push({
              symbol: stock.symbol,
              exchange: stock.exchange,
              bucket: 'opportunity',
              status: 'Phân kỳ dương RSI(14)',
              liquidity: liq.label,
              limit_text: liq.buyLimit,
              valuation: valuationLabel,
              note: `Đáy RSI 1: ${p1.rsi.toFixed(1)} (${p1.date}) -> Đáy RSI 2: ${p2.rsi.toFixed(
                1
              )} (${p2.date}) | Khoảng cách ${dist} phiên | Giá: ${(
                latest.close / 1000
              ).toFixed(2)}k`,
              locked: false,
            });
            break;
          }
        }
      }
    }
  }

  const highs = findPivotHighs(bars, rsi, 2, 2);
  if (highs.length >= 2) {
    const p2 = highs[highs.length - 1];
    if (lastIdx - p2.index <= 8) {
      for (let k = highs.length - 2; k >= 0; k--) {
        const p1 = highs[k];
        const dist = p2.index - p1.index;
        if (dist < 3) continue;
        if (dist > 45) break;

        if (p1.rsi > 70 && p2.high > p1.high && p2.rsi < p1.rsi) {
          signals.push({
            symbol: stock.symbol,
            exchange: stock.exchange,
            bucket: 'risk',
            status: 'Phân kỳ âm RSI(14)',
            liquidity: liq.label,
            limit_text: liq.buyLimit,
            valuation: valuationLabel,
            note: `Đỉnh RSI 1: ${p1.rsi.toFixed(1)} (${p1.date}) -> Đỉnh RSI 2: ${p2.rsi.toFixed(
              1
            )} (${p2.date}) | Khoảng cách ${dist} phiên | Giá: ${(
              latest.close / 1000
            ).toFixed(2)}k`,
            locked: false,
          });
          break;
        }
      }
    }
  }

  return signals;
}

// ==========================================
// 4. ĐỒNG BỘ SUPABASE (AN TOÀN DỮ LIỆU)
// ==========================================
async function syncToSupabase(items, sessionDateDash) {
  const headers = {
    'Content-Type': 'application/json',
    apikey: SUPABASE_KEY,
    Authorization: `Bearer ${SUPABASE_KEY}`,
    Prefer: 'return=minimal',
  };

  // Đọc danh sách mã hiện có trên screener_items để giữ lại ngày xuất hiện ban đầu (Tiếp diễn)
  const existingMap = new Map();
  const prevRes = await fetch(`${SUPABASE_URL}/rest/v1/screener_items?select=*`, {
    method: 'GET',
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
    },
  });
  if (prevRes.ok) {
    const prevRows = await prevRes.json();
    for (const row of prevRows) {
      const sym = String(row.symbol || '').trim().toUpperCase();
      const bucket = row.bucket || 'opportunity';
      const origDate = row.first_seen || row.appeared_date || row.session_date;
      if (sym && origDate) {
        existingMap.set(`${bucket}:${sym}`, origDate);
      }
    }
  } else {
    console.warn(`[Cảnh báo] Không đọc được screener_items cũ (HTTP ${prevRes.status}), sẽ coi tất cả là Mới xuất hiện.`);
  }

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

  if (items.length > 0) {
    const payload = items.map((item) => {
      const sym = String(item.symbol || '').trim().toUpperCase();
      const bucket = item.bucket || 'opportunity';
      const prevDate = existingMap.get(`${bucket}:${sym}`);
      return {
        ...item,
        appeared_date: prevDate || sessionDateDash,
        status: prevDate ? 'Tiếp diễn' : 'Mới xuất hiện',
        session_date: sessionDateDash,
      };
    });

    const insRes = await fetch(`${SUPABASE_URL}/rest/v1/screener_items`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    if (!insRes.ok) {
      const errText = await insRes.text();
      throw new Error(`Lỗi ghi dữ liệu mới screener_items (HTTP ${insRes.status}): ${errText}`);
    }
  }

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
// 5. LUỒNG CHẠY CHÍNH
// ==========================================
async function main() {
  console.log(`=== BẮT ĐẦU QUÉT TÍN HIỆU IST (${FROM_DATE.slash} -> ${TO_DATE.slash}) ===`);

  console.log('[1] Đang xác thực SSI FastConnect API...');
  const token = await getSsiAccessToken();
  console.log('    -> Xác thực thành công.');

  console.log('[2] Đang lấy danh sách mã niêm yết & dữ liệu định giá...');
  const [hose, hnx, upcom, fundamentalsMap] = await Promise.all([
    fetchSecuritiesByBoard('HOSE', token),
    fetchSecuritiesByBoard('HNX', token),
    fetchSecuritiesByBoard('UPCOM', token),
    fetchFundamentalsFromSupabase(),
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
  const allSignals = [];
  let validOhlcCount = 0;
  let latestTradingDate = TO_DATE.dash;

  const firstStock = stocks[0];
  const firstBars = await fetchOhlcDaily(firstStock.symbol, token);
  if (firstBars.length > 0) {
    validOhlcCount++;
    latestTradingDate = firstBars[firstBars.length - 1].date.replace(/\//g, '-');
    allSignals.push(...analyzeStock(firstStock, firstBars, fundamentalsMap));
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
        allSignals.push(...analyzeStock(stock, bars, fundamentalsMap));
      }
    }

    const scanned = Math.min(1 + i + CONCURRENCY, stocks.length);
    if (scanned % 100 === 0 || scanned === stocks.length) {
      console.log(
        `    Đã quét ${scanned}/${stocks.length} mã | Có dữ liệu: ${validOhlcCount} | Tín hiệu đạt chuẩn: ${allSignals.length}`
      );
    }

    await sleep(150);
  }

  const oppCount = allSignals.filter((s) => s.bucket === 'opportunity').length;
  const riskCount = allSignals.filter((s) => s.bucket === 'risk').length;
  console.log(`Tổng kết: Mục 1 (Cơ hội) = ${oppCount} mã | Mục 2 (Cảnh báo rủi ro) = ${riskCount} mã`);

  if (validOhlcCount === 0) {
    console.error(
      '[Dừng khẩn cấp] Không tải được dữ liệu nến từ SSI (0 mã hợp lệ). Giữ nguyên dữ liệu hiện tại trên web.'
    );
    process.exit(1);
  }

  console.log('[4] Đang đồng bộ kết quả lên Supabase...');
  await syncToSupabase(allSignals, latestTradingDate);
  console.log('=== ĐỒNG BỘ SUPABASE THÀNH CÔNG ===');
}

main().catch((err) => {
  console.error('[Lỗi hệ thống]:', err.message || err);
  process.exit(1);
});
