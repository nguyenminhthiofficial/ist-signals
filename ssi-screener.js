#!/usr/bin/env node
/**
 * IST Daily Stock Screener — SSI FastConnect API v3 -> Supabase
 * Chạy tự động sau phiên (20:00 T2-T6) hoặc chạy thủ công qua workflow_dispatch.
 */

const SSI_BASE_URL = "https://api.ssi.com.vn";
const {
  SSI_API_KEY,
  SSI_API_SECRET,
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
} = process.env;

if (!SSI_API_KEY || !SSI_API_SECRET || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error("Thiếu biến môi trường bắt buộc (SSI_API_KEY, SSI_API_SECRET, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY).");
  process.exit(1);
}

const BOARDS = ["HOSE", "HNX", "UPCOM"];
const CONCURRENCY = 4;
const BATCH_DELAY_MS = 300;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function formatDateSlash(date) {
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  return `${yyyy}/${mm}/${dd}`;
}

function toIsoDate(rawDate) {
  if (!rawDate) {
    const vnNow = new Date(Date.now() + 7 * 3600 * 1000);
    return vnNow.toISOString().slice(0, 10);
  }
  const clean = String(rawDate).split(" ")[0].replace(/\//g, "-");
  const parts = clean.split("-");
  if (parts.length === 3 && parts[2].length === 4) {
    return `${parts[2]}-${parts[1].padStart(2, "0")}-${parts[0].padStart(2, "0")}`;
  }
  return clean;
}

function toDisplayDate(rawDate) {
  const iso = toIsoDate(rawDate);
  const parts = iso.split("-");
  return parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : iso;
}

// 1. Lấy Bearer Access Token từ SSI FastConnect v3
async function getSsiAccessToken() {
  const res = await fetch(`${SSI_BASE_URL}/api/v3/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      apiKey: SSI_API_KEY,
      apiSecret: SSI_API_SECRET,
    }),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`SSI Auth failed: ${res.status} ${text}`);
  }

  const json = JSON.parse(text);
  const token = json.accessToken || json.data?.accessToken;
  if (!token) {
    throw new Error(`Không tìm thấy accessToken trong phản hồi SSI: ${text}`);
  }
  return token;
}

// 2. Helper gọi GET Market Data v3 có xử lý Rate Limit (429) & 204 No Content
async function ssiGet(endpoint, params, token, retries = 3) {
  const url = new URL(`${SSI_BASE_URL}${endpoint}`);
  Object.entries(params || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== "") {
      url.searchParams.set(k, String(v));
    }
  });

  for (let attempt = 1; attempt <= retries; attempt++) {
    const res = await fetch(url.toString(), {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
    });

    if (res.status === 204) return { data: [] };

    if (res.status === 429) {
      const resetHeader = res.headers.get("X-RATELIMIT-RESET");
      const waitMs = resetHeader ? Math.min(Number(resetHeader) || 2000, 10000) : 1500 * attempt;
      await sleep(waitMs);
      continue;
    }

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`SSI GET ${endpoint} failed (${res.status}): ${text}`);
    }

    return text ? JSON.parse(text) : { data: [] };
  }

  throw new Error(`SSI GET ${endpoint} vượt quá số lần thử lại do Rate Limit.`);
}

// 3. Lấy danh sách cổ phiếu thường theo sàn (/api/v3/data/securitiesByBoard)
async function fetchSymbolsByBoard(board, token) {
  const payload = await ssiGet("/api/v3/data/securitiesByBoard", { board }, token);
  const list = Array.isArray(payload) ? payload : payload.data || [];

  return list
    .filter((item) => item?.symbol && /^[A-Z]{3}$/.test(String(item.symbol).trim()))
    .map((item) => ({
      symbol: String(item.symbol).trim(),
      board,
      listedShares: Number(item.listedShares || 0),
    }));
}

// 4. Lấy dữ liệu nến ngày 1D (/api/v3/data/ohlc)
async function fetchDailyOhlc(symbol, fromDate, toDate, token) {
  const payload = await ssiGet(
    "/api/v3/data/ohlc",
    {
      symbol,
      from: fromDate,
      to: toDate,
      timeFrame: "1d",
      pageIndex: 1,
      pageSize: 120,
    },
    token
  );

  const rows = Array.isArray(payload?.data) ? payload.data : [];
  if (!rows.length) return [];

  const normalized = rows
    .map((r) => {
      const open = Number(r.open || 0);
      const high = Number(r.high || 0);
      const low = Number(r.low || 0);
      const close = Number(r.close || 0);
      const volume = Number(r.volume || 0);
      const rawValue = Number(r.value || 0);
      const valueVnd = rawValue > 0 ? rawValue : close * 1000 * volume;

      return {
        tradingDate: r.tradingDate,
        open,
        high,
        low,
        close,
        volume,
        valueVnd,
      };
    })
    .filter((c) => c.close > 0 && c.high > 0 && c.low > 0);

  normalized.sort((a, b) => String(a.tradingDate).localeCompare(String(b.tradingDate)));
  return normalized;
}

// 5. Tính RSI(14) chuẩn Wilder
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

// 6. Mục 1 — Phân kỳ dương RSI (14) khung 1D (khoảng cách 3-45 phiên, Đáy RSI 1 < 30, ưu tiên giá thấp nhất)
function detectBullishDivergence(candles, rsiValues) {
  const n = candles.length;
  if (n < 30) return null;

  const swingLows = [];
  for (let i = 15; i < n - 1; i++) {
    if (rsiValues[i] === null) continue;
    if (candles[i].low <= candles[i - 1].low && candles[i].low <= candles[i + 1].low) {
      swingLows.push(i);
    }
  }

  if (swingLows.length < 2) return null;

  const idx2 = swingLows[swingLows.length - 1];
  if (n - 1 - idx2 > 5) return null;

  const price2 = candles[idx2].low;
  const rsi2 = rsiValues[idx2];

  let bestIdx1 = null;
  for (let k = swingLows.length - 2; k >= 0; k--) {
    const idx1 = swingLows[k];
    const distance = idx2 - idx1;
    if (distance < 3) continue;
    if (distance > 45) break;

    const price1 = candles[idx1].low;
    const rsi1 = rsiValues[idx1];

    if (rsi1 < 30 && price2 < price1 && rsi2 > rsi1) {
      if (bestIdx1 === null || rsi1 < rsiValues[bestIdx1]) {
        bestIdx1 = idx1;
      }
    }
  }

  if (bestIdx1 === null) return null;

  return {
    distance: idx2 - bestIdx1,
    price1: candles[bestIdx1].low,
    price2,
    rsi1: Number(rsiValues[bestIdx1].toFixed(1)),
    rsi2: Number(rsi2.toFixed(1)),
    date1: toDisplayDate(candles[bestIdx1].tradingDate),
    date2: toDisplayDate(candles[idx2].tradingDate),
  };
}

// 7. Mục 2 — Phân kỳ âm RSI (14) khung 1D (khoảng cách 3-45 phiên, Đỉnh RSI 1 > 70, ưu tiên giá cao nhất)
function detectBearishDivergence(candles, rsiValues) {
  const n = candles.length;
  if (n < 30) return null;

  const swingHighs = [];
  for (let i = 15; i < n - 1; i++) {
    if (rsiValues[i] === null) continue;
    if (candles[i].high >= candles[i - 1].high && candles[i].high >= candles[i + 1].high) {
      swingHighs.push(i);
    }
  }

  if (swingHighs.length < 2) return null;

  const idx2 = swingHighs[swingHighs.length - 1];
  if (n - 1 - idx2 > 5) return null;

  const price2 = candles[idx2].high;
  const rsi2 = rsiValues[idx2];

  let bestIdx1 = null;
  for (let k = swingHighs.length - 2; k >= 0; k--) {
    const idx1 = swingHighs[k];
    const distance = idx2 - idx1;
    if (distance < 3) continue;
    if (distance > 45) break;

    const price1 = candles[idx1].high;
    const rsi1 = rsiValues[idx1];

    if (rsi1 > 70 && price2 > price1 && rsi2 < rsi1) {
      if (bestIdx1 === null || rsi1 > rsiValues[bestIdx1]) {
        bestIdx1 = idx1;
      }
    }
  }

  if (bestIdx1 === null) return null;

  return {
    distance: idx2 - bestIdx1,
    price1: candles[bestIdx1].high,
    price2,
    rsi1: Number(rsiValues[bestIdx1].toFixed(1)),
    rsi2: Number(rsi2.toFixed(1)),
    date1: toDisplayDate(candles[bestIdx1].tradingDate),
    date2: toDisplayDate(candles[idx2].tradingDate),
  };
}

// 8. Thang 5 mức Thanh khoản (GTGDTB 10 phiên) & Giới hạn mua tối đa
function classifyLiquidity(avg10dBillion) {
  if (avg10dBillion < 1) {
    return { label: "Rất yếu", maxBuy: "0 đồng", hideInSec1: true };
  }
  if (avg10dBillion < 5) {
    return { label: "Yếu", maxBuy: "Tối đa 200tr", hideInSec1: false };
  }
  if (avg10dBillion < 20) {
    return { label: "Trung bình", maxBuy: "Tối đa 1 tỷ", hideInSec1: false };
  }
  if (avg10dBillion < 100) {
    return { label: "Cao", maxBuy: "Tối đa 5 tỷ", hideInSec1: false };
  }
  return { label: "Rất cao", maxBuy: "Tối đa 30 tỷ", hideInSec1: false };
}

// 9. Thang 5 mức Định giá (chỉ dùng gắn nhãn hiển thị sau lọc)
function classifyValuation(pe, pb) {
  if (pe === null && pb === null) return "Hợp lý";
  if ((pe !== null && pe < 7) || (pb !== null && pb < 1.0)) return "Rất thấp";
  if ((pe !== null && pe < 10) || (pb !== null && pb < 1.5)) return "Thấp";
  if ((pe !== null && pe <= 18) || (pb !== null && pb <= 2.5)) return "Hợp lý";
  if (pe !== null && pe <= 25) return "Cao";
  return "Rất cao";
}

// 10. Lấy ngày phiên giao dịch gần nhất từ nến VNINDEX
async function fetchLatestSessionIsoDate(token, fromDate, toDate) {
  try {
    const idxCandles = await fetchDailyOhlc("VNINDEX", fromDate, toDate, token);
    if (idxCandles.length > 0) {
      const last = idxCandles[idxCandles.length - 1];
      return toIsoDate(last.tradingDate);
    }
  } catch (err) {
    console.warn("Cảnh báo lấy ngày phiên VNINDEX:", err.message);
  }
  return toIsoDate(null);
}

// 11. Đồng bộ kết quả lên Supabase (khớp đúng cấu trúc bảng screener_items & market_meta)
async function syncToSupabase(results, sessionIsoDate) {
  const headers = {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    "Content-Type": "application/json",
    Prefer: "return=minimal",
  };

  // Đọc danh sách mã đang active để gắn trạng thái "Mới xuất hiện" vs "Tiếp tục duy trì"
  const oldRes = await fetch(
    `${SUPABASE_URL}/rest/v1/screener_items?select=symbol,bucket&is_active=eq.true`,
    { headers }
  );
  const oldRows = oldRes.ok ? await oldRes.json() : [];
  const oldSet = new Set(oldRows.map((r) => `${r.bucket}:${r.symbol}`));

  const payload = results.map((item) => {
    const existed = oldSet.has(`${item.bucket}:${item.symbol}`);
    const status =
      item.bucket === "opportunity"
        ? existed
          ? "Tiếp tục duy trì"
          : "Mới xuất hiện"
        : existed
          ? "Đang trong nhịp điều chỉnh"
          : "Rủi ro mới xuất hiện";

    return {
      symbol: item.symbol,
      exchange: item.exchange,
      bucket: item.bucket,
      status,
      liquidity: item.liquidity,
      valuation: item.valuation,
      buy_limit: item.buy_limit,
      note: item.note,
      is_active: true,
      is_locked: false,
    };
  });

  // Xóa dữ liệu cũ đang active
  const delRes = await fetch(`${SUPABASE_URL}/rest/v1/screener_items?is_active=eq.true`, {
    method: "DELETE",
    headers,
  });
  if (!delRes.ok) {
    throw new Error(`Lỗi xóa dữ liệu cũ screener_items: ${delRes.status} ${await delRes.text()}`);
  }

  // Ghi danh sách mã mới
  if (payload.length > 0) {
    const insRes = await fetch(`${SUPABASE_URL}/rest/v1/screener_items`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    if (!insRes.ok) {
      throw new Error(`Lỗi ghi screener_items lên Supabase: ${insRes.status} ${await insRes.text()}`);
    }
  }

  // Cập nhật ngày phiên giao dịch mới nhất vào market_meta
  const metaRes = await fetch(`${SUPABASE_URL}/rest/v1/market_meta?id=not.is.null`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ session_date: sessionIsoDate }),
  });
  if (!metaRes.ok) {
    throw new Error(`Lỗi cập nhật market_meta: ${metaRes.status} ${await metaRes.text()}`);
  }
}

async function main() {
  console.log("=== BẮT ĐẦU BỘ LỌC TÍN HIỆU IST (SSI FASTCONNECT V3) ===");
  const token = await getSsiAccessToken();
  console.log("Xác thực SSI FastConnect v3 thành công.");

  const now = new Date(Date.now() + 7 * 3600 * 1000);
  const from = new Date(now.getTime() - 150 * 86400 * 1000);
  const fromDate = formatDateSlash(from);
  const toDate = formatDateSlash(now);

  const sessionIsoDate = await fetchLatestSessionIsoDate(token, fromDate, toDate);
  console.log(`Ngày phiên dữ liệu: ${sessionIsoDate}`);

  const allStocks = [];
  for (const board of BOARDS) {
    const boardStocks = await fetchSymbolsByBoard(board, token);
    console.log(`Sàn ${board}: ${boardStocks.length} cổ phiếu thường`);
    allStocks.push(...boardStocks);
    await sleep(200);
  }

  const results = [];
  let scanned = 0;

  for (let i = 0; i < allStocks.length; i += CONCURRENCY) {
    const batch = allStocks.slice(i, i + CONCURRENCY);

    const batchOutputs = await Promise.all(
      batch.map(async (stock) => {
        try {
          const candles = await fetchDailyOhlc(stock.symbol, fromDate, toDate, token);
          if (candles.length < 30) return [];

          const latest = candles[candles.length - 1];

          // Kiểm tra vốn hóa > 2.000 tỷ đồng (khi có dữ liệu SLCP niêm yết)
          const marketCapBillion =
            stock.listedShares > 0
              ? (stock.listedShares * latest.close * 1000) / 1e9
              : null;

          if (marketCapBillion !== null && marketCapBillion <= 2000) {
            return [];
          }

          // Tính GTGDTB 10 phiên (tỷ đồng)
          const last10 = candles.slice(-10);
          const avg10dBillion =
            last10.reduce((sum, c) => sum + c.valueVnd, 0) / last10.length / 1e9;
          const liq = classifyLiquidity(avg10dBillion);

          const closes = candles.map((c) => c.close);
          const rsiValues = calculateRSI(closes, 14);
          const valuation = classifyValuation(null, null);

          const matched = [];

          // Mục 1: Tìm kiếm cơ hội (Phân kỳ dương RSI 14, Đáy RSI 1 < 30, ẩn thanh khoản Rất yếu)
          const bull = detectBullishDivergence(candles, rsiValues);
          if (bull && !liq.hideInSec1) {
            const notes = [
              "Phân kỳ dương RSI(14) 1D",
              `Đáy RSI: ${bull.rsi1} -> ${bull.rsi2} (${bull.distance} phiên)`,
            ];
            if (liq.label === "Yếu" || liq.label === "Trung bình") {
              notes.push("Chia nhỏ lệnh");
            }
            matched.push({
              symbol: stock.symbol,
              exchange: stock.board,
              bucket: "opportunity",
              liquidity: liq.label,
              valuation,
              buy_limit: liq.maxBuy,
              note: notes,
            });
          }

          // Mục 2: Cảnh báo rủi ro (Phân kỳ âm RSI 14, Đỉnh RSI 1 > 70)
          const bear = detectBearishDivergence(candles, rsiValues);
          if (bear) {
            const notes = [
              "Phân kỳ âm RSI(14) 1D",
              `Đỉnh RSI: ${bear.rsi1} -> ${bear.rsi2} (${bear.distance} phiên)`,
            ];
            matched.push({
              symbol: stock.symbol,
              exchange: stock.board,
              bucket: "risk",
              liquidity: liq.label,
              valuation,
              buy_limit: liq.maxBuy,
              note: notes,
            });
          }

          return matched;
        } catch (err) {
          console.warn(`Bỏ qua ${stock.symbol}: ${err.message}`);
          return [];
        }
      })
    );

    for (const arr of batchOutputs) {
      if (arr.length > 0) results.push(...arr);
    }

    scanned += batch.length;
    if (scanned % 120 === 0 || scanned === allStocks.length) {
      console.log(`Đã quét ${scanned}/${allStocks.length} mã | Tín hiệu đạt chuẩn: ${results.length}`);
    }

    await sleep(BATCH_DELAY_MS);
  }

  const oppCount = results.filter((r) => r.bucket === "opportunity").length;
  const riskCount = results.filter((r) => r.bucket === "risk").length;
  console.log(`Tổng kết: Mục 1 (Cơ hội) = ${oppCount} mã | Mục 2 (Cảnh báo rủi ro) = ${riskCount} mã`);

  await syncToSupabase(results, sessionIsoDate);
  console.log("=== ĐỒNG BỘ SUPABASE THÀNH CÔNG ===");
}

main().catch((err) => {
  console.error("LỖI NGHIÊM TRỌNG:", err);
  process.exit(1);
});
