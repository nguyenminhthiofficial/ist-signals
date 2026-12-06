// ssi-screener.js — Node.js thuần (không dùng thư viện ngoài)

const SSI_BASE_URL = 'https://api.ssi.com.vn';
const SSI_API_KEY = process.env.SSI_API_KEY || process.env.SSI_CONSUMER_ID;
const SSI_API_SECRET = process.env.SSI_API_SECRET || process.env.SSI_CONSUMER_SECRET;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY;

const BOARDS = ['HOSE', 'HNX', 'UPCOM'];
const CONCURRENCY = 6;
const BATCH_DELAY_MS = 250;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Định dạng YYYY/MM/DD theo giờ Việt Nam (UTC+7) đúng chuẩn /api/v3/data/ohlc (timeFrame=1d)
function formatDateSSI(dateObj) {
  const vn = new Date(dateObj.getTime() + 7 * 60 * 60 * 1000);
  const yyyy = vn.getUTCFullYear();
  const mm = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(vn.getUTCDate()).padStart(2, '0');
  return `${yyyy}/${mm}/${dd}`;
}

function getVnTimestampISO() {
  const vn = new Date(Date.now() + 7 * 60 * 60 * 1000);
  return vn.toISOString().replace('Z', '+07:00');
}

// 1. Lấy Bearer Token từ SSI FastConnect V3
async function getAccessToken() {
  const res = await fetch(`${SSI_BASE_URL}/api/v3/auth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      apiKey: SSI_API_KEY,
      apiSecret: SSI_API_SECRET,
    }),
  });
  const json = await res.json();
  const token = json?.accessToken || json?.data?.accessToken;
  if (!res.ok || !token) {
    throw new Error(`Auth SSI thất bại (${res.status}): ${JSON.stringify(json)}`);
  }
  return token;
}

// Gọi GET SSI có tự động xử lý Rate Limit (HTTP 429)
async function ssiGet(path, token, retries = 3) {
  const url = `${SSI_BASE_URL}${path}`;
  for (let attempt = 1; attempt <= retries; attempt++) {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
    });

    if (res.status === 429 && attempt < retries) {
      const resetHeader = Number(res.headers.get('X-RATELIMIT-RESET'));
      const waitMs = resetHeader > 0 ? Math.min(resetHeader * 1000, 15000) : 2000 * attempt;
      await sleep(waitMs);
      continue;
    }

    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    return { ok: res.ok, status: res.status, json, url };
  }
  return { ok: false, status: 429, json: { msg: 'Rate limit exceeded' }, url };
}

// 2. Lấy danh sách mã cổ phiếu theo sàn (HOSE, HNX, UPCOM)
async function fetchSymbolsByBoard(token, board) {
  const { ok, status, json } = await ssiGet(
    `/api/v3/data/securitiesByBoard?board=${encodeURIComponent(board)}`,
    token
  );
  if (!ok) {
    console.warn(`Cảnh báo lấy danh sách sàn ${board} lỗi (${status}):`, JSON.stringify(json));
    return [];
  }
  const list = Array.isArray(json) ? json : json?.data || [];
  return list
    .filter((item) => item?.symbol && /^[A-Z]{3}$/.test(item.symbol.trim()))
    .map((item) => ({
      symbol: item.symbol.trim(),
      name: item.symboNameVi || item.symbolNameEn || item.symbol.trim(),
      board: item.board || board,
      listedShares: Number(item.listedShares) || 0,
    }));
}

// 3. Lấy dữ liệu nến ngày OHLCV (timeFrame=1d, from & to dạng YYYY/MM/DD)
async function fetchDailyOHLC(token, symbol, fromDate, toDate) {
  const query = new URLSearchParams({
    symbol,
    from: fromDate,
    to: toDate,
    timeFrame: '1d',
    pageIndex: '1',
    pageSize: '120',
  });
  const res = await ssiGet(`/api/v3/data/ohlc?${query.toString()}`, token);
  if (!res.ok) return res;

  const rows = Array.isArray(res.json?.data) ? res.json.data : [];
  const candles = rows
    .map((c) => ({
      date: c.tradingDate,
      open: Number(c.open),
      high: Number(c.high),
      low: Number(c.low),
      close: Number(c.close),
      volume: Number(c.volume) || 0,
      value: Number(c.value) || Number(c.close) * (Number(c.volume) || 0),
    }))
    .filter((c) => c.date && c.close > 0 && c.low > 0 && c.high > 0)
    .sort((a, b) => a.date.localeCompare(b.date)); // Sắp xếp cũ -> mới

  return { ok: true, status: 200, candles };
}

// 4. Tính RSI(14) theo Wilder's Smoothing
function calculateRSI(closes, period = 14) {
  const rsi = new Array(closes.length).fill(null);
  if (closes.length <= period) return rsi;

  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gainSum += diff;
    else lossSum -= diff;
  }

  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  rsi[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    rsi[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return rsi;
}

// 5. Phân loại 5 mức thanh khoản theo GTGDTB 10 phiên
function classifyLiquidity(avgValue10d) {
  const billion = 1_000_000_000;
  if (avgValue10d < 1 * billion) {
    return { level: 'Rất yếu', maxBuy: '0 đồng', hiddenInOpportunity: true };
  }
  if (avgValue10d < 5 * billion) {
    return { level: 'Yếu', maxBuy: 'Tối đa 200tr', hiddenInOpportunity: false };
  }
  if (avgValue10d < 20 * billion) {
    return { level: 'Trung bình', maxBuy: 'Tối đa 1 tỷ', hiddenInOpportunity: false };
  }
  if (avgValue10d < 100 * billion) {
    return { level: 'Cao', maxBuy: 'Tối đa 5 tỷ', hiddenInOpportunity: false };
  }
  return { level: 'Rất cao', maxBuy: 'Tối đa 30 tỷ', hiddenInOpportunity: false };
}

// 6. Quét Phân kỳ dương RSI (Mục 1) & Phân kỳ âm RSI (Mục 2)
function analyzeStock(stock, candles) {
  if (candles.length < 30) return [];

  const n = candles.length;
  const closes = candles.map((c) => c.close);
  const lows = candles.map((c) => c.low);
  const highs = candles.map((c) => c.high);
  const rsi = calculateRSI(closes, 14);

  const lastCandle = candles[n - 1];
  const prevCandle = candles[n - 2];
  const priceChangePct = prevCandle?.close
    ? Number((((lastCandle.close - prevCandle.close) / prevCandle.close) * 100).toFixed(2))
    : 0;

  // Vốn hóa > 2.000 tỷ (nếu API trả về số cổ phiếu lưu hành)
  if (stock.listedShares > 0) {
    const marketCap = stock.listedShares * lastCandle.close;
    if (marketCap <= 2_000_000_000_000) return [];
  }

  // GTGDTB 10 phiên gần nhất
  const recent10 = candles.slice(-10);
  const avgValue10d = recent10.reduce((sum, c) => sum + c.value, 0) / recent10.length;
  const liq = classifyLiquidity(avgValue10d);

  const results = [];

  // --- MỤC 1: PHÂN KỲ DƯƠNG RSI (Ưu tiên giá thấp nhất 'low', Đáy RSI 1 < 30, cách 3-45 phiên) ---
  if (!liq.hiddenInOpportunity) {
    const pivotLows = [];
    for (let i = 16; i <= n - 2; i++) {
      if (rsi[i] === null) continue;
      if (lows[i] <= lows[i - 1] && lows[i] <= lows[i - 2] && lows[i] <= lows[i + 1]) {
        const localRsi = Math.min(
          rsi[i - 1] ?? 100,
          rsi[i],
          rsi[i + 1] ?? 100
        );
        pivotLows.push({ idx: i, price: lows[i], rsi: localRsi, date: candles[i].date });
      }
    }

    if (pivotLows.length >= 2) {
      const p2 = pivotLows[pivotLows.length - 1];
      // Đáy 2 phải mới hình thành trong 5 phiên gần nhất
      if (p2.idx >= n - 5) {
        for (let k = pivotLows.length - 2; k >= 0; k--) {
          const p1 = pivotLows[k];
          const barsApart = p2.idx - p1.idx;
          if (barsApart < 3) continue;
          if (barsApart > 45) break;

          if (p1.rsi < 30 && p2.price < p1.price && p2.rsi > p1.rsi) {
            results.push({
              symbol: stock.symbol,
              name: stock.name,
              board: stock.board,
              signal_type: 'BULLISH_DIV',
              category: 'opportunity',
              close_price: lastCandle.close,
              change_pct: priceChangePct,
              rsi_1: Number(p1.rsi.toFixed(2)),
              rsi_2: Number(p2.rsi.toFixed(2)),
              rsi_current: Number((rsi[n - 1] ?? p2.rsi).toFixed(2)),
              price_1: p1.price,
              price_2: p2.price,
              bars_apart: barsApart,
              avg_value_10d: Math.round(avgValue10d),
              liquidity_level: liq.level,
              max_buy_limit: liq.maxBuy,
              valuation_level: null,
              trading_date: lastCandle.date,
              updated_at: getVnTimestampISO(),
            });
            break;
          }
        }
      }
    }
  }

  // --- MỤC 2: PHÂN KỲ ÂM RSI (Ưu tiên giá cao nhất 'high', Đỉnh RSI 1 > 70, cách 3-45 phiên) ---
  const pivotHighs = [];
  for (let i = 16; i <= n - 2; i++) {
    if (rsi[i] === null) continue;
    if (highs[i] >= highs[i - 1] && highs[i] >= highs[i - 2] && highs[i] >= highs[i + 1]) {
      const localRsi = Math.max(
        rsi[i - 1] ?? 0,
        rsi[i],
        rsi[i + 1] ?? 0
      );
      pivotHighs.push({ idx: i, price: highs[i], rsi: localRsi, date: candles[i].date });
    }
  }

  if (pivotHighs.length >= 2) {
    const h2 = pivotHighs[pivotHighs.length - 1];
    if (h2.idx >= n - 5) {
      for (let k = pivotHighs.length - 2; k >= 0; k--) {
        const h1 = pivotHighs[k];
        const barsApart = h2.idx - h1.idx;
        if (barsApart < 3) continue;
        if (barsApart > 45) break;

        if (h1.rsi > 70 && h2.price > h1.price && h2.rsi < h1.rsi) {
          results.push({
            symbol: stock.symbol,
            name: stock.name,
            board: stock.board,
            signal_type: 'BEARISH_DIV',
            category: 'risk',
            close_price: lastCandle.close,
            change_pct: priceChangePct,
            rsi_1: Number(h1.rsi.toFixed(2)),
            rsi_2: Number(h2.rsi.toFixed(2)),
            rsi_current: Number((rsi[n - 1] ?? h2.rsi).toFixed(2)),
            price_1: h1.price,
            price_2: h2.price,
            bars_apart: barsApart,
            avg_value_10d: Math.round(avgValue10d),
            liquidity_level: liq.level,
            max_buy_limit: liq.maxBuy,
            valuation_level: null,
            trading_date: lastCandle.date,
            updated_at: getVnTimestampISO(),
          });
          break;
        }
      }
    }
  }

  return results;
}

// 7. Ghi kết quả vào Supabase qua REST API (không cần @supabase/supabase-js)
async function saveToSupabase(items, totalScanned) {
  const headers = {
    'Content-Type': 'application/json',
    apikey: SUPABASE_KEY,
    Authorization: `Bearer ${SUPABASE_KEY}`,
    Prefer: 'return=minimal',
  };

  // Xóa dữ liệu phiên cũ trong screener_items
  const delRes = await fetch(`${SUPABASE_URL}/rest/v1/screener_items?symbol=neq.__NONE__`, {
    method: 'DELETE',
    headers,
  });
  if (!delRes.ok) {
    throw new Error(`Lỗi xóa screener_items (${delRes.status}): ${await delRes.text()}`);
  }

  // Insert dữ liệu mới nếu có mã đạt điều kiện
  if (items.length > 0) {
    const insRes = await fetch(`${SUPABASE_URL}/rest/v1/screener_items`, {
      method: 'POST',
      headers,
      body: JSON.stringify(items),
    });
    if (!insRes.ok) {
      throw new Error(`Lỗi ghi screener_items (${insRes.status}): ${await insRes.text()}`);
    }
  }

  // Cập nhật bảng market_meta
  const metaPayload = {
    id: 1,
    last_updated: getVnTimestampISO(),
    total_scanned: totalScanned,
    opportunity_count: items.filter((i) => i.category === 'opportunity').length,
    risk_count: items.filter((i) => i.category === 'risk').length,
  };

  const metaRes = await fetch(`${SUPABASE_URL}/rest/v1/market_meta?on_conflict=id`, {
    method: 'POST',
    headers: { ...headers, Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(metaPayload),
  });
  if (!metaRes.ok) {
    console.warn(`Cảnh báo cập nhật market_meta (${metaRes.status}): ${await metaRes.text()}`);
  }
}

async function main() {
  if (!SSI_API_KEY || !SSI_API_SECRET || !SUPABASE_URL || !SUPABASE_KEY) {
    throw new Error('Thiếu biến môi trường SSI_API_KEY / SSI_API_SECRET / SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY');
  }

  const now = new Date();
  const past = new Date(now.getTime() - 120 * 24 * 60 * 60 * 1000); // ~120 ngày lịch (~80 phiên)
  const fromDate = formatDateSSI(past);
  const toDate = formatDateSSI(now);

  console.log(`=== BẮT ĐẦU QUÉT TÍN HIỆU IST (${fromDate} -> ${toDate}) ===`);
  const token = await getAccessToken();

  // Kiểm tra nhanh 1 mã chuẩn (SSI) trước khi quét toàn thị trường
  const testRes = await fetchDailyOHLC(token, 'SSI', fromDate, toDate);
  if (!testRes.ok) {
    throw new Error(`Kiểm tra API OHLC thất bại (${testRes.status}): ${JSON.stringify(testRes.json)}`);
  }
  console.log(`Kết nối OHLC OK (SSI có ${testRes.candles.length} nến 1D).`);

  // Lấy toàn bộ mã từ 3 sàn
  const symbolMap = new Map();
  for (const board of BOARDS) {
    const list = await fetchSymbolsByBoard(token, board);
    for (const s of list) {
      if (!symbolMap.has(s.symbol)) symbolMap.set(s.symbol, s);
    }
  }
  const stocks = Array.from(symbolMap.values());
  console.log(`Tổng số mã cổ phiếu cần quét: ${stocks.length}`);

  const matchedItems = [];
  let errorCount = 0;

  for (let i = 0; i < stocks.length; i += CONCURRENCY) {
    const batch = stocks.slice(i, i + CONCURRENCY);
    const batchResults = await Promise.all(
      batch.map(async (stock) => {
        const res = await fetchDailyOHLC(token, stock.symbol, fromDate, toDate);
        if (!res.ok) {
          errorCount++;
          if (errorCount <= 3) {
            console.warn(`Lỗi mã ${stock.symbol} (${res.status}):`, JSON.stringify(res.json));
          }
          return [];
        }
        return analyzeStock(stock, res.candles);
      })
    );

    for (const arr of batchResults) {
      matchedItems.push(...arr);
    }
    await sleep(BATCH_DELAY_MS);
  }

  console.log(
    `Hoàn tất quét ${stocks.length} mã | Lỗi API: ${errorCount} | Tín hiệu đạt chuẩn: ${matchedItems.length}`
  );

  await saveToSupabase(matchedItems, stocks.length);
  console.log('Đã đồng bộ dữ liệu lên Supabase thành công.');
}

main().catch((err) => {
  console.error('LỖI NGHIÊM TRỌNG:', err.message);
  process.exit(1);
});
