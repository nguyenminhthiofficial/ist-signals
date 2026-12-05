/**
 * Chạy phía máy chủ / GitHub Actions (Node.js 20+) - KHÔNG đưa lên frontend/HTML.
 * Tuân thủ đúng tài liệu "Nguyên tắc & Bộ điều kiện lọc cổ phiếu - Hệ thống IST":
 * - Lọc đầu vào: Vốn hóa > 2.000 tỷ đồng + Phân kỳ RSI(14) khung 1D (không lọc theo P/E, P/B, ROE).
 * - Mục 1 (Cơ hội): Phân kỳ dương RSI(14), khoảng cách 2 đáy 3–45 phiên, đáy RSI 1 < 30,
 *   ưu tiên lấy giá thấp nhất khi đối chiếu đáy giá và đáy RSI. Ẩn mã thanh khoản Rất yếu (< 1 tỷ).
 * - Mục 2 (Rủi ro): Phân kỳ âm RSI(14), đỉnh RSI 1 > 70,
 *   ưu tiên lấy giá cao nhất khi đối chiếu đỉnh giá và đỉnh RSI.
 * - Sau khi lọc: Dùng P/E, P/B và GTGDTB 10 phiên để gắn nhãn hiển thị.
 */

const crypto = require("crypto");

const SSI_BASE_URL = "https://fc-data.ssi.com.vn";
const MIN_MARKET_CAP_VND = 2_000_000_000_000; // Vốn hóa > 2.000 tỷ đồng

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getVnDateString(offsetDays = 0) {
  const now = new Date();
  const vnTime = new Date(now.getTime() + 7 * 60 * 60 * 1000 + offsetDays * 86400 * 1000);
  const yyyy = vnTime.getUTCFullYear();
  const mm = String(vnTime.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(vnTime.getUTCDate()).padStart(2, "0");
  return { iso: `${yyyy}-${mm}-${dd}`, dmy: `${dd}/${mm}/${yyyy}` };
}

function parseDmyToTimestamp(dmyStr) {
  const parts = String(dmyStr || "").trim().split("/");
  if (parts.length === 3) {
    const [dd, mm, yyyy] = parts.map(Number);
    if (yyyy && mm && dd) return Date.UTC(yyyy, mm - 1, dd);
  }
  const parsed = Date.parse(dmyStr);
  return Number.isFinite(parsed) ? parsed : 0;
}

function dmyToIso(dmyStr, fallbackIso) {
  const parts = String(dmyStr || "").trim().split("/");
  if (parts.length === 3) {
    const [dd, mm, yyyy] = parts;
    if (yyyy && mm && dd) {
      return `${yyyy.padStart(4, "0")}-${mm.padStart(2, "0")}-${dd.padStart(2, "0")}`;
    }
  }
  return fallbackIso;
}

// Bảng 3.2: Thang 5 mức Thanh khoản (GTGDTB 10 phiên) & Giới hạn mua tối đa
function classifyLiquidity(gtgd10dVnd) {
  const val = Number(gtgd10dVnd) || 0;
  if (val < 1_000_000_000) {
    return { level: "Rất yếu", limitLabel: "0 đồng", maxAllocation: "0 đồng" };
  }
  if (val < 5_000_000_000) {
    return { level: "Yếu", limitLabel: "Tối đa 200tr", maxAllocation: "Tối đa 200tr" };
  }
  if (val < 20_000_000_000) {
    return { level: "Trung bình", limitLabel: "Tối đa 1 tỷ", maxAllocation: "Tối đa 1 tỷ" };
  }
  if (val < 100_000_000_000) {
    return { level: "Cao", limitLabel: "Tối đa 5 tỷ", maxAllocation: "Tối đa 5 tỷ" };
  }
  return { level: "Rất cao", limitLabel: "Tối đa 30 tỷ", maxAllocation: "Tối đa 30 tỷ" };
}

// Bảng 3.1: Thang 5 mức Định giá (chỉ dùng gắn nhãn hiển thị sau lọc)
function classifyValuation(pe, pb) {
  const peNum = Number(pe);
  const pbNum = Number(pb);
  if (Number.isFinite(peNum) && peNum > 0) {
    if (peNum < 7 && Number.isFinite(pbNum) && pbNum > 0 && pbNum < 1.0) return "Rất thấp";
    if (peNum < 10 && Number.isFinite(pbNum) && pbNum > 0 && pbNum < 1.5) return "Thấp";
    if (peNum <= 18 && (!Number.isFinite(pbNum) || pbNum <= 2.5)) return "Hợp lý";
    if (peNum <= 25) return "Cao";
    return "Rất cao";
  }
  return "Hợp lý";
}

function buildSsiHeaders(accessToken, apiKey, privateKey) {
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${accessToken}`
  };
  if (privateKey) {
    const signature = crypto
      .createHash("sha256")
      .update(`${apiKey}:${privateKey}`)
      .digest("base64");
    headers["X-Signature"] = signature;
  }
  return headers;
}

async function fetchWithRetry(url, options = {}, retries = 3) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(url, options);
    if (res.status === 429 && attempt < retries) {
      await sleep(1200 * (attempt + 1));
      continue;
    }
    return res;
  }
  throw new Error(`Vượt quá số lần thử lại cho URL: ${url}`);
}

async function fetchSsiAccessToken(apiKey, apiSecret) {
  const res = await fetchWithRetry(`${SSI_BASE_URL}/api/v2/Market/AccessToken`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      consumerID: apiKey,
      consumerSecret: apiSecret
    })
  });
  const json = await res.json();
  const token = json?.data?.accessToken || json?.accessToken;
  if (!res.ok || !token) {
    throw new Error(`Không lấy được accessToken từ SSI: ${JSON.stringify(json)}`);
  }
  return token;
}

async function fetchSecuritiesByMarket(accessToken, apiKey, privateKey, market) {
  const url = new URL(`${SSI_BASE_URL}/api/v2/Market/Securities`);
  url.searchParams.set("market", market);
  url.searchParams.set("pageIndex", "1");
  url.searchParams.set("pageSize", "1000");

  const res = await fetchWithRetry(url.toString(), {
    headers: buildSsiHeaders(accessToken, apiKey, privateKey)
  });
  if (!res.ok) return [];
  const json = await res.json();
  const rawList = Array.isArray(json?.data) ? json.data : json?.data?.data || [];

  return rawList
    .map((item) => ({
      symbol: String(item.Symbol || item.symbol || "").trim().toUpperCase(),
      exchange: market,
      listedShares: Number(item.ListedShares || item.listedShares || item.IssueShare || 0)
    }))
    .filter((item) => item.symbol.length === 3);
}

async function fetchSsiSecuritiesDetails(accessToken, apiKey, privateKey, market) {
  const url = new URL(`${SSI_BASE_URL}/api/v2/Market/SecuritiesDetails`);
  url.searchParams.set("market", market);
  url.searchParams.set("pageIndex", "1");
  url.searchParams.set("pageSize", "1000");

  const res = await fetchWithRetry(url.toString(), {
    headers: buildSsiHeaders(accessToken, apiKey, privateKey)
  });
  if (!res.ok) return new Map();
  const json = await res.json();
  const rows = Array.isArray(json?.data) ? json.data : json?.data?.data || [];
  const map = new Map();

  for (const r of rows) {
    const sym = String(r.Symbol || r.symbol || "").trim().toUpperCase();
    if (!sym) continue;
    const refPrice = Number(r.RefPrice ?? r.Close ?? r.PriorVal ?? 0);
    const refPriceVnd = refPrice > 0 && refPrice < 1000 ? refPrice * 1000 : refPrice;
    const listedShares = Number(r.ListedShares || r.listedShares || r.IssueShare || r.TotalQtty || 0);
    const rawCap = Number(r.MarketCap || r.marketCap || 0);
    const marketCapVnd =
      rawCap > 0
        ? rawCap < 1_000_000_000
          ? rawCap * 1_000_000_000
          : rawCap
        : refPriceVnd * listedShares;

    map.set(sym, {
      listedShares,
      marketCapVnd
    });
  }
  return map;
}

// Đọc P/E, P/B từ Supabase (nếu có) chỉ để gắn nhãn định giá hiển thị sau lọc
async function fetchSupabaseValuationLabels(supabaseUrl, serviceRoleKey) {
  try {
    const res = await fetch(`${supabaseUrl}/rest/v1/stock_fundamentals?select=symbol,pe,pb,listed_shares,market_cap_vnd`, {
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`
      }
    });
    if (!res.ok) return new Map();
    const rows = await res.json();
    const map = new Map();
    for (const r of rows || []) {
      const sym = String(r.symbol || "").trim().toUpperCase();
      if (!sym) continue;
      map.set(sym, {
        pe: Number(r.pe),
        pb: Number(r.pb),
        listedShares: Number(r.listed_shares || 0),
        marketCapVnd: Number(r.market_cap_vnd || 0)
      });
    }
    return map;
  } catch (_) {
    return new Map();
  }
}

async function fetchSsiDailyOhlc(accessToken, apiKey, privateKey, symbol, fromDmy, toDmy) {
  const url = new URL(`${SSI_BASE_URL}/api/v2/Market/DailyOhlc`);
  url.searchParams.set("symbol", symbol);
  url.searchParams.set("fromDate", fromDmy);
  url.searchParams.set("toDate", toDmy);
  url.searchParams.set("pageIndex", "1");
  url.searchParams.set("pageSize", "150");

  const res = await fetchWithRetry(url.toString(), {
    headers: buildSsiHeaders(accessToken, apiKey, privateKey)
  });
  if (!res.ok) return [];
  const json = await res.json();
  const rows = Array.isArray(json?.data) ? json.data : json?.data?.data || [];

  return rows
    .map((r) => {
      const close = Number(r.Close ?? r.close ?? r.ClosePrice);
      const low = Number(r.Low ?? r.low ?? r.LowPrice ?? close);
      const high = Number(r.High ?? r.high ?? r.HighPrice ?? close);
      const volume = Number(r.Volume ?? r.volume ?? r.TotalVol ?? 0);
      const value = Number(r.Value ?? r.value ?? r.TotalVal ?? 0);
      const tradingDate = String(r.TradingDate ?? r.tradingDate ?? r.Date ?? "").trim();
      const ts = parseDmyToTimestamp(tradingDate);
      return { tradingDate, ts, close, low, high, volume, value };
    })
    .filter((c) => Number.isFinite(c.close) && c.close > 0 && c.ts > 0)
    .sort((a, b) => a.ts - b.ts);
}

function computeWilderRsi(closes, period = 14) {
  const n = closes.length;
  const rsi = new Array(n).fill(null);
  if (n <= period) return rsi;

  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gainSum += diff;
    else lossSum += -diff;
  }

  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  rsi[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < n; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    rsi[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return rsi;
}

function findLocalTroughs(rsiArr, order = 2) {
  const indices = [];
  for (let i = order; i < rsiArr.length - order; i++) {
    if (rsiArr[i] === null) continue;
    let isMin = true;
    for (let k = i - order; k <= i + order; k++) {
      if (k === i || rsiArr[k] === null) continue;
      if (rsiArr[k] <= rsiArr[i]) {
        isMin = false;
        break;
      }
    }
    if (isMin) indices.push(i);
  }
  return indices;
}

function findLocalPeaks(rsiArr, order = 2) {
  const indices = [];
  for (let i = order; i < rsiArr.length - order; i++) {
    if (rsiArr[i] === null) continue;
    let isMax = true;
    for (let k = i - order; k <= i + order; k++) {
      if (k === i || rsiArr[k] === null) continue;
      if (rsiArr[k] >= rsiArr[i]) {
        isMax = false;
        break;
      }
    }
    if (isMax) indices.push(i);
  }
  return indices;
}

function analyzeCandles(candles) {
  const closes = candles.map((c) => c.close);
  const lows = candles.map((c) => c.low);
  const highs = candles.map((c) => c.high);
  const lastIdx = candles.length - 1;
  const latestClose = closes[lastIdx];

  // GTGDTB 10 phiên (VND) để gắn nhãn thanh khoản & hạn mức
  const last10 = candles.slice(-10);
  const gtgd10dVnd =
    last10.length > 0
      ? last10.reduce((sum, c) => {
          const pVnd = c.close < 1000 ? c.close * 1000 : c.close;
          const vVnd =
            c.value > 0
              ? c.value < 1_000_000_000
                ? c.value * 1_000_000
                : c.value
              : pVnd * c.volume;
          return sum + vVnd;
        }, 0) / last10.length
      : 0;

  const rsiArr = computeWilderRsi(closes, 14);

  // Mục 1: Phân kỳ dương RSI(14) trên đồ thị ngày (1D)
  // - Đáy giá sau thấp hơn đáy giá trước, đáy RSI sau cao hơn đáy RSI trước
  // - Khoảng cách giữa hai đáy từ 3 đến 45 phiên
  // - Đáy RSI 1 (đáy thấp nhất) < 30
  // - Khi đối chiếu đáy giá và đáy RSI tương ứng, ưu tiên lấy mức giá thấp nhất
  const troughs = findLocalTroughs(rsiArr, 2);
  let hasPositiveRsiDivergence = false;
  let rsiBottom1 = NaN;
  let rsiBottom2 = NaN;
  let lowestPrice = 0;
  let isNewOpportunity = false;

  if (troughs.length >= 2) {
    const t2 = troughs[troughs.length - 1];
    if (lastIdx - t2 <= 10) {
      let bestT1 = -1;
      let minRsi1 = Infinity;

      for (let i = 0; i < troughs.length - 1; i++) {
        const candIdx = troughs[i];
        const distance = t2 - candIdx;
        const candRsi = rsiArr[candIdx];
        if (distance >= 3 && distance <= 45 && candRsi < 30 && candRsi < minRsi1) {
          minRsi1 = candRsi;
          bestT1 = candIdx;
        }
      }

      if (bestT1 !== -1) {
        const r1 = rsiArr[bestT1];
        const r2 = rsiArr[t2];
        const win1 = lows.slice(Math.max(0, bestT1 - 1), Math.min(lows.length, bestT1 + 2));
        const win2 = lows.slice(Math.max(0, t2 - 1), Math.min(lows.length, t2 + 2));
        const low1 = Math.min(...win1);
        const low2 = Math.min(...win2);

        if (r2 > r1 && low2 < low1) {
          hasPositiveRsiDivergence = true;
          rsiBottom1 = r1;
          rsiBottom2 = r2;
          lowestPrice = Math.min(low1, low2); // Ưu tiên lấy mức giá thấp nhất
          isNewOpportunity = lastIdx - t2 <= 4;
        }
      }
    }
  }

  // Mục 2: Phân kỳ âm RSI(14) trên đồ thị ngày (1D)
  // - Đỉnh giá sau cao hơn đỉnh giá trước, đỉnh RSI sau thấp hơn đỉnh RSI trước
  // - Đỉnh RSI 1 (đỉnh cao nhất) > 70
  // - Khi đối chiếu đỉnh giá và đỉnh RSI tương ứng, ưu tiên lấy mức giá cao nhất
  const peaks = findLocalPeaks(rsiArr, 2);
  let hasNegativeRsiDivergence = false;
  let rsiPeak1 = NaN;
  let rsiPeak2 = NaN;
  let highestPrice = 0;
  let isNewRisk = false;

  if (peaks.length >= 2) {
    const p2 = peaks[peaks.length - 1];
    if (lastIdx - p2 <= 10) {
      let bestP1 = -1;
      let maxRsi1 = -Infinity;

      for (let i = 0; i < peaks.length - 1; i++) {
        const candIdx = peaks[i];
        const distance = p2 - candIdx;
        const candRsi = rsiArr[candIdx];
        if (distance >= 3 && distance <= 45 && candRsi > 70 && candRsi > maxRsi1) {
          maxRsi1 = candRsi;
          bestP1 = candIdx;
        }
      }

      if (bestP1 !== -1) {
        const r1 = rsiArr[bestP1];
        const r2 = rsiArr[p2];
        const win1 = highs.slice(Math.max(0, bestP1 - 1), Math.min(highs.length, bestP1 + 2));
        const win2 = highs.slice(Math.max(0, p2 - 1), Math.min(highs.length, p2 + 2));
        const high1 = Math.max(...win1);
        const high2 = Math.max(...win2);

        if (r2 < r1 && high2 > high1) {
          hasNegativeRsiDivergence = true;
          rsiPeak1 = r1;
          rsiPeak2 = r2;
          highestPrice = Math.max(high1, high2); // Ưu tiên lấy mức giá cao nhất
          isNewRisk = lastIdx - p2 <= 4;
        }
      }
    }
  }

  return {
    latestClose,
    gtgd10dVnd,
    hasPositiveRsiDivergence,
    rsiBottom1,
    rsiBottom2,
    lowestPrice,
    isNewOpportunity,
    hasNegativeRsiDivergence,
    rsiPeak1,
    rsiPeak2,
    highestPrice,
    isNewRisk
  };
}

function evaluateSymbol(item) {
  const marketCapVnd = Number(item.marketCapVnd) || 0;
  // Điều kiện chung: Vốn hóa thị trường > 2.000 tỷ đồng
  if (marketCapVnd <= MIN_MARKET_CAP_VND) {
    return { bucket: "none", row: null };
  }

  const liq = classifyLiquidity(item.gtgd10dVnd);
  const valuation = classifyValuation(item.pe, item.pb);

  // Mục 1 — Tìm kiếm cơ hội
  if (
    Boolean(item.hasPositiveRsiDivergence) &&
    Number(item.rsiBottom1) < 30 &&
    Number(item.lowestPrice) > 0
  ) {
    // Bảng 3.2: Rất yếu (< 1 tỷ) -> Ẩn khỏi danh sách Mục 1
    if (liq.level === "Rất yếu") {
      return { bucket: "none", row: null };
    }

    return {
      bucket: "opportunity",
      row: {
        symbol: item.symbol,
        exchange: item.exchange,
        bucket: "opportunity",
        status: item.isNewOpportunity ? "Mới xuất hiện" : "Đang theo dõi",
        liquidity: liq.level,
        buy_limit: liq.limitLabel,
        valuation,
        note: `Phân kỳ dương RSI(14) 1D (đáy 1: ${Number(item.rsiBottom1).toFixed(1)} -> đáy 2: ${Number(item.rsiBottom2).toFixed(1)}, giá thấp nhất ${item.lowestPrice})`,
        is_active: true,
        is_locked: Boolean(item.locked)
      }
    };
  }

  // Mục 2 — Cảnh báo rủi ro
  if (
    Boolean(item.hasNegativeRsiDivergence) &&
    Number(item.rsiPeak1) > 70 &&
    Number(item.highestPrice) > 0
  ) {
    return {
      bucket: "risk",
      row: {
        symbol: item.symbol,
        exchange: item.exchange,
        bucket: "risk",
        status: item.isNewRisk ? "Rủi ro mới xuất hiện" : "Đang trong nhịp điều chỉnh",
        liquidity: liq.level,
        buy_limit: liq.maxAllocation,
        valuation,
        note: `Phân kỳ âm RSI(14) 1D (đỉnh 1: ${Number(item.rsiPeak1).toFixed(1)} -> đỉnh 2: ${Number(item.rsiPeak2).toFixed(1)}, giá cao nhất ${item.highestPrice})`,
        is_active: true,
        is_locked: Boolean(item.locked)
      }
    };
  }

  return { bucket: "none", row: null };
}

async function pushResultsToSupabase(supabaseUrl, serviceRoleKey, sessionIsoDate, rows) {
  const headers = {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    "Content-Type": "application/json",
    Prefer: "return=representation"
  };

  const metaRes = await fetch(`${supabaseUrl}/rest/v1/market_meta?id=eq.latest`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      session_date: sessionIsoDate,
      updated_at: new Date().toISOString()
    })
  });
  if (!metaRes.ok) {
    throw new Error(`Lỗi cập nhật market_meta: ${await metaRes.text()}`);
  }

  const oldRes = await fetch(`${supabaseUrl}/rest/v1/screener_items?select=id&is_active=eq.true`, {
    headers
  });
  const oldRows = oldRes.ok ? await oldRes.json() : [];

  if (rows.length > 0) {
    const insRes = await fetch(`${supabaseUrl}/rest/v1/screener_items`, {
      method: "POST",
      headers,
      body: JSON.stringify(rows)
    });
    if (!insRes.ok) {
      throw new Error(`Lỗi ghi screener_items mới: ${await insRes.text()}`);
    }
  }

  if (Array.isArray(oldRows) && oldRows.length > 0) {
    const ids = oldRows.map((r) => r.id).filter(Boolean);
    if (ids.length > 0) {
      const offRes = await fetch(
        `${supabaseUrl}/rest/v1/screener_items?id=in.(${ids.join(",")})`,
        {
          method: "PATCH",
          headers,
          body: JSON.stringify({ is_active: false })
        }
      );
      if (!offRes.ok) {
        console.warn(`Cảnh báo khi tắt bản ghi cũ: ${await offRes.text()}`);
      }
    }
  }
}

async function main() {
  const apiKey = (process.env.SSI_API_KEY || "").trim();
  const apiSecret = (process.env.SSI_API_SECRET || "").trim();
  const privateKey = (process.env.SSI_PRIVATE_KEY || "").trim();
  const supabaseUrl = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

  if (!apiKey || !apiSecret || !privateKey || !supabaseUrl || !serviceRoleKey) {
    throw new Error("Thiếu biến môi trường: SSI_API_KEY, SSI_API_SECRET, SSI_PRIVATE_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY");
  }

  const today = getVnDateString(0);
  const past = getVnDateString(-120);

  const token = await fetchSsiAccessToken(apiKey, apiSecret);
  const [hoseList, hnxList, hoseDetails, hnxDetails, sbLabels] = await Promise.all([
    fetchSecuritiesByMarket(token, apiKey, privateKey, "HOSE"),
    fetchSecuritiesByMarket(token, apiKey, privateKey, "HNX"),
    fetchSsiSecuritiesDetails(token, apiKey, privateKey, "HOSE"),
    fetchSsiSecuritiesDetails(token, apiKey, privateKey, "HNX"),
    fetchSupabaseValuationLabels(supabaseUrl, serviceRoleKey)
  ]);

  const detailMap = new Map([...hoseDetails, ...hnxDetails]);
  const candidates = [...hoseList, ...hnxList];
  const matchedRows = [];
  let latestSessionIso = today.iso;
  let latestSessionTs = 0;

  for (const base of candidates) {
    const det = detailMap.get(base.symbol) || {};
    const labelInfo = sbLabels.get(base.symbol) || {};
    const estMarketCap = labelInfo.marketCapVnd || det.marketCapVnd || 0;

    if (estMarketCap > 0 && estMarketCap <= MIN_MARKET_CAP_VND) {
      continue;
    }

    try {
      const candles = await fetchSsiDailyOhlc(token, apiKey, privateKey, base.symbol, past.dmy, today.dmy);
      if (candles.length < 30) continue;

      const tech = analyzeCandles(candles);
      const lastCandle = candles[candles.length - 1];
      if (lastCandle.ts > latestSessionTs) {
        latestSessionTs = lastCandle.ts;
        latestSessionIso = dmyToIso(lastCandle.tradingDate, today.iso);
      }

      const listedShares = base.listedShares || det.listedShares || labelInfo.listedShares || 0;
      const priceVnd = tech.latestClose < 1000 ? tech.latestClose * 1000 : tech.latestClose;
      const marketCapVnd =
        labelInfo.marketCapVnd > 0
          ? labelInfo.marketCapVnd
          : det.marketCapVnd > 0
            ? det.marketCapVnd
            : priceVnd * listedShares;

      const evaluated = evaluateSymbol({
        symbol: base.symbol,
        exchange: base.exchange,
        pe: labelInfo.pe,
        pb: labelInfo.pb,
        marketCapVnd,
        ...tech
      });

      if (evaluated.bucket !== "none" && evaluated.row) {
        matchedRows.push(evaluated.row);
      }
      await sleep(60);
    } catch (err) {
      console.warn(`Bỏ qua ${base.symbol}: ${err.message}`);
    }
  }

  await pushResultsToSupabase(supabaseUrl, serviceRoleKey, latestSessionIso, matchedRows);
  const oppCount = matchedRows.filter((r) => r.bucket === "opportunity").length;
  const riskCount = matchedRows.filter((r) => r.bucket === "risk").length;
  console.log(`Hoàn tất phiên ${latestSessionIso}: đẩy ${oppCount} mã Cơ hội và ${riskCount} mã Rủi ro lên Supabase.`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  classifyLiquidity,
  classifyValuation,
  evaluateSymbol,
  analyzeCandles,
  main
};
