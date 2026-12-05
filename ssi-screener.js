#!/usr/bin/env node
/**
 * IST Daily Stock Screener — SSI FastConnect API v3 -> Supabase
 * Chạy tự động sau phiên (20:00 T2-T6) hoặc chạy thủ công qua workflow_dispatch.
 *
 * Biến môi trường bắt buộc:
 *   SSI_API_KEY, SSI_API_SECRET, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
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
const CONCURRENCY = 3;
const BATCH_DELAY_MS = 350;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function formatDateSlash(date) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yyyy}/${mm}/${dd}`;
}

function toDisplayDate(rawDate) {
  if (!rawDate) return formatDateSlash(new Date()).split("/").reverse().join("/");
  const clean = String(rawDate).split(" ")[0].replace(/-/g, "/");
  const parts = clean.split("/");
  if (parts.length === 3 && parts[0].length === 4) {
    return `${parts[2]}/${parts[1]}/${parts[0]}`;
  }
  return clean;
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

    if (res.status === 204) {
      return { data: [] };
    }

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

  // Chỉ lấy cổ phiếu niêm yết chuẩn 3 ký tự chữ cái (loại CW, ETF, trái phiếu)
  return list
    .filter((item) => item?.symbol && /^[A-Z]{3}$/.test(String(item.symbol).trim()))
    .map((item) => ({
      symbol: String(item.symbol).trim(),
      board,
      name: item.symboNameVi || item.symbolNameVi || item.symbolNameEn || item.symbol,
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

  // SSI trả nến mới nhất trước -> sắp xếp lại từ cũ đến mới
  const normalized = rows
    .map((r) => {
      const open = Number(r.open || 0);
      const high = Number(r.high || 0);
      const low = Number(r.low || 0);
      const close = Number(r.close || 0);
      const volume = Number(r.volume || 0);
      const rawValue = Number(r.value || 0);
      // Đơn vị close của SSI là nghìn đồng, volume là cổ phiếu, value là đồng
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

// 5. Tính RSI(14) chuẩn Wilder's Smoothing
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

// 6. Phát hiện phân kỳ dương RSI (Mục 1 — Tìm kiếm cơ hội)
// - Đáy giá sau < Đáy giá trước (ưu tiên lấy mức giá thấp nhất: low)
// - Đáy RSI sau > Đáy RSI trước
// - Khoảng cách giữa 2 đáy: 3 đến 45 phiên
// - Đáy RSI 1 (đáy thấp nhất) < 30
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
  // Tín hiệu đáy 2 phải nằm trong 5 phiên gần nhất
  if (n - 1 - idx2 > 5) return null;

  const price2 = candles[idx2].low;
  const rsi2 = rsiValues[idx2];

  // Tìm đáy 1 thỏa khoảng cách 3..45 phiên, có Đáy RSI 1 < 30 (ưu tiên đáy RSI thấp nhất)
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
    rsi1: Number(rsiValues[bestIdx1].toFixed(2)),
    rsi2: Number(rsi2.toFixed(2)),
    date1: toDisplayDate(candles[bestIdx1].tradingDate),
    date2: toDisplayDate(candles[idx2].tradingDate),
  };
}

// 7. Phát hiện phân kỳ âm RSI (Mục 2 — Cảnh báo rủi ro)
// - Đỉnh giá sau > Đỉnh giá trước (ưu tiên lấy mức giá cao nhất: high)
// - Đỉnh RSI sau < Đỉnh RSI trước
// - Khoảng cách giữa 2 đỉnh: 3 đến 45 phiên
// - Đỉnh RSI 1 (đỉnh cao nhất) > 70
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
    rsi1: Number(rsiValues[bestIdx1].toFixed(2)),
    rsi2: Number(rsi2.toFixed(2)),
    date1: toDisplayDate(candles[bestIdx1].tradingDate),
    date2: toDisplayDate(candles[idx2].tradingDate),
  };
}

// 8. Phân loại Thanh khoản (GTGDTB 10 phiên — Bảng 3.2)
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

// 9. Phân loại Định giá (Bảng 3.1 — chỉ gắn nhãn hiển thị, không loại mã)
function classifyValuation(pe, pb) {
  if (pe === null && pb === null) return "Hợp lý";
  if ((pe !== null && pe < 7) || (pb !== null && pb < 1.0)) return "Rất thấp";
  if ((pe !== null && pe < 10) || (pb !== null && pb < 1.5)) return "Thấp";
  if ((pe !== null && pe <= 18) || (pb !== null && pb <= 2.5)) return "Hợp lý";
  if (pe !== null && pe <= 25) return "Cao";
  return "Rất cao";
}

// 10. Lấy thông tin VN-Index & ngày phiên mới nhất
async function fetchMarketMeta(token, fromDate, toDate) {
  let tradingDate = toDisplayDate(toDate);
  let vnindex = 0;
  let vnindexChange = 0;
  let vnindexChangePercent = 0;
  let liquidityText = "Đang cập nhật";

  try {
    const idxPayload = await ssiGet("/api/v3/data/indexSummary", { index: "VNINDEX" }, token);
    const item = Array.isArray(idxPayload?.data) ? idxPayload.data[0] : idxPayload?.data || idxPayload;
    if (item && Number(item.indexValue || item.close || 0) > 0) {
      vnindex = Number(item.indexValue || item.close || 0);
      vnindexChange = Number(item.indexChange || item.priceChange || 0);
      vnindexChangePercent = Number(item.indexChangePercent || item.priceChangePercentage || 0);
      if (item.tradingDate) tradingDate = toDisplayDate(item.tradingDate);
      const totalVal = Number(item.totalTradeValue || item.totalMatchValue || 0);
      if (totalVal > 0) {
        liquidityText = `${(totalVal / 1e9).toLocaleString("vi-VN", { maximumFractionDigits: 0 })} tỷ`;
      }
    }
  } catch (err) {
    console.warn("Cảnh báo lấy indexSummary VNINDEX:", err.message);
  }

  // Fallback qua nến ngày VNINDEX để luôn lấy đúng ngày phiên gần nhất (kể cả khi chạy cuối tuần)
  try {
    const idxCandles = await fetchDailyOhlc("VNINDEX", fromDate, toDate, token);
    if (idxCandles.length >= 2) {
      const last = idxCandles[idxCandles.length - 1];
      const prev = idxCandles[idxCandles.length - 2];
      tradingDate = toDisplayDate(last.tradingDate);
      if (!vnindex) {
        vnindex = last.close;
        vnindexChange = Number((last.close - prev.close).toFixed(2));
        vnindexChangePercent = Number(((vnindexChange / prev.close) * 100).toFixed(2));
      }
      if (liquidityText === "Đang cập nhật" && last.valueVnd > 0) {
        liquidityText = `${(last.valueVnd / 1e9).toLocaleString("vi-VN", { maximumFractionDigits: 0 })} tỷ`;
      }
    }
  } catch (err) {
    console.warn("Cảnh báo lấy OHLC VNINDEX:", err.message);
  }

  return {
    id: 1,
    trading_date: tradingDate,
    vnindex,
    vnindex_change: vnindexChange,
    vnindex_change_percent: vnindexChangePercent,
    liquidity: liquidityText,
    updated_at: new Date().toISOString(),
  };
}

// 11. Ghi kết quả vào Supabase
async function syncToSupabase(items, meta) {
  const headers = {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    "Content-Type": "application/json",
    Prefer: "return=minimal",
  };

  // Xóa dữ liệu cũ của bảng tín hiệu ngày
  const delRes = await fetch(`${SUPABASE_URL}/rest/v1/screener_items?id=not.is.null`, {
    method: "DELETE",
    headers,
  });
  if (!delRes.ok) {
    throw new Error(`Supabase DELETE screener_items failed: ${delRes.status} ${await delRes.text()}`);
  }

  if (items.length > 0) {
    const insRes = await fetch(`${SUPABASE_URL}/rest/v1/screener_items`, {
      method: "POST",
      headers,
      body: JSON.stringify(items),
    });
    if (!insRes.ok) {
      throw new Error(`Supabase INSERT screener_items failed: ${insRes.status} ${await insRes.text()}`);
    }
  }

  const metaRes = await fetch(`${SUPABASE_URL}/rest/v1/market_meta`, {
    method: "POST",
    headers: {
      ...headers,
      Prefer: "resolution=merge-duplicates,return=minimal",
    },
    body: JSON.stringify(meta),
  });
  if (!metaRes.ok) {
    throw new Error(`Supabase UPSERT market_meta failed: ${metaRes.status} ${await metaRes.text()}`);
  }
}

async function main() {
  console.log("=== BẮT ĐẦU BỘ LỌC TÍN HIỆU IST (SSI FASTCONNECT V3) ===");
  const token = await getSsiAccessToken();
  console.log("Xác thực SSI FastConnect v3 thành công.");

  const now = new Date();
  const from = new Date(now);
  from.setDate(from.getDate() - 150); // ~100 phiên giao dịch đủ tính RSI(14) + khoảng cách 45 phiên
  const fromDate = formatDateSlash(from);
  const toDate = formatDateSlash(now);

  const meta = await fetchMarketMeta(token, fromDate, toDate);
  console.log(`Phiên dữ liệu: ${meta.trading_date} | VNINDEX: ${meta.vnindex}`);

  // Lấy toàn bộ danh sách cổ phiếu 3 sàn
  const allStocks = [];
  for (const board of BOARDS) {
    const boardStocks = await fetchSymbolsByBoard(board, token);
    console.log(`Sàn ${board}: ${boardStocks.length} cổ phiếu thường`);
    allStocks.push(...boardStocks);
    await sleep(200);
  }

  const results = [];
  let scanned = 0;

  // Quét theo batch nhỏ để đảm bảo tốc độ và tuân thủ Rate Limit SSI
  for (let i = 0; i < allStocks.length; i += CONCURRENCY) {
    const batch = allStocks.slice(i, i + CONCURRENCY);

    const batchOutputs = await Promise.all(
      batch.map(async (stock) => {
        try {
          const candles = await fetchDailyOhlc(stock.symbol, fromDate, toDate, token);
          if (candles.length < 30) return [];

          const latest = candles[candles.length - 1];
          const prev = candles[candles.length - 2];

          // Kiểm tra vốn hóa > 2.000 tỷ đồng (nếu API có trả listedShares)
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
          const latestRsi = rsiValues[rsiValues.length - 1];
          const changePct = prev.close > 0 ? ((latest.close - prev.close) / prev.close) * 100 : 0;

          const pe = null;
          const pb = null;
          const valuation = classifyValuation(pe, pb);

          const matched = [];

          // Mục 1: Tìm kiếm cơ hội (Phân kỳ dương RSI 14, Đáy RSI 1 < 30, ẩn thanh khoản Rất yếu)
          const bull = detectBullishDivergence(candles, rsiValues);
          if (bull && !liq.hideInSec1) {
            matched.push({
              section: "sec1",
              symbol: stock.symbol,
              board: stock.board,
              company_name: stock.name,
              price: latest.close,
              change_percent: Number(changePct.toFixed(2)),
              rsi: latestRsi !== null ? Number(latestRsi.toFixed(2)) : null,
              signal_type: "Phân kỳ dương RSI (14)",
              signal_detail: `Đáy giá ${bull.price1} (${bull.date1}) -> ${bull.price2} (${bull.date2}) | RSI ${bull.rsi1} -> ${bull.rsi2} (${bull.distance} phiên)`,
              avg_vol_10d_billion: Number(avg10dBillion.toFixed(2)),
              liquidity: liq.label,
              max_buy_limit: liq.maxBuy,
              pe,
              pb,
              valuation,
              market_cap_billion: marketCapBillion !== null ? Number(marketCapBillion.toFixed(0)) : null,
              trading_date: meta.trading_date,
            });
          }

          // Mục 2: Cảnh báo rủi ro (Phân kỳ âm RSI 14, Đỉnh RSI 1 > 70)
          const bear = detectBearishDivergence(candles, rsiValues);
          if (bear) {
            matched.push({
              section: "sec2",
              symbol: stock.symbol,
              board: stock.board,
              company_name: stock.name,
              price: latest.close,
              change_percent: Number(changePct.toFixed(2)),
              rsi: latestRsi !== null ? Number(latestRsi.toFixed(2)) : null,
              signal_type: "Phân kỳ âm RSI (14)",
              signal_detail: `Đỉnh giá ${bear.price1} (${bear.date1}) -> ${bear.price2} (${bear.date2}) | RSI ${bear.rsi1} -> ${bear.rsi2} (${bear.distance} phiên)`,
              avg_vol_10d_billion: Number(avg10dBillion.toFixed(2)),
              liquidity: liq.label,
              max_buy_limit: liq.maxBuy,
              pe,
              pb,
              valuation,
              market_cap_billion: marketCapBillion !== null ? Number(marketCapBillion.toFixed(0)) : null,
              trading_date: meta.trading_date,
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
    if (scanned % 90 === 0 || scanned === allStocks.length) {
      console.log(`Đã quét ${scanned}/${allStocks.length} mã | Tín hiệu đạt chuẩn: ${results.length}`);
    }

    await sleep(BATCH_DELAY_MS);
  }

  const sec1Count = results.filter((r) => r.section === "sec1").length;
  const sec2Count = results.filter((r) => r.section === "sec2").length;
  console.log(`Tổng kết: Mục 1 (Cơ hội) = ${sec1Count} mã | Mục 2 (Cảnh báo rủi ro) = ${sec2Count} mã`);

  await syncToSupabase(results, meta);
  console.log("=== ĐỒNG BỘ SUPABASE THÀNH CÔNG ===");
}

main().catch((err) => {
  console.error("LỖI NGHIÊM TRỌNG:", err);
  process.exit(1);
});
