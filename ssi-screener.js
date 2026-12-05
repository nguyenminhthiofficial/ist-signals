// Tự động lọc cổ phiếu cuối phiên qua SSI FastConnect API v3 và đồng bộ lên Supabase (IST)
const SSI_BASE_URL = "https://api.ssi.com.vn";
const SSI_API_KEY = process.env.SSI_API_KEY;
const SSI_API_SECRET = process.env.SSI_API_SECRET;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

// Ngưỡng lọc cơ bản (áp dụng khi API trả về đủ dữ liệu tài chính)
const FUNDAMENTAL_RULES = {
  maxPE: 10,
  maxPB: 1.5,
  minROE: 12,
  minMarketCapBillion: 500, // tỷ VNĐ
};

// Phân loại 5 bậc thanh khoản (GTGD trung bình 10 phiên) & hạn mức mua
function classifyLiquidity(avgValueVnd) {
  const billion = avgValueVnd / 1e9;
  if (billion >= 100) return { level: "Rất cao", limit: "Tối đa 30 tỷ" };
  if (billion >= 20) return { level: "Cao", limit: "Tối đa 5 tỷ" };
  if (billion >= 5) return { level: "Trung bình", limit: "Tối đa 1 tỷ" };
  if (billion >= 1) return { level: "Yếu", limit: "Tối đa 200tr" };
  return { level: "Rất yếu", limit: "0 đồng" };
}

// Phân loại mức định giá dựa trên P/E và P/B
function classifyValuation(pe, pb) {
  if (!Number.isFinite(pe) || pe <= 0) return "Hợp lý";
  if (pe < 7 && (!Number.isFinite(pb) || pb < 1.1)) return "Rất thấp";
  if (pe < 10 && (!Number.isFinite(pb) || pb < 1.5)) return "Thấp";
  if (pe <= 16) return "Hợp lý";
  if (pe <= 25) return "Cao";
  return "Rất cao";
}

// Định dạng ngày DD/MM/YYYY theo giờ Việt Nam
function getVietnamDateStr(daysOffset = 0) {
  const now = new Date(Date.now() + 7 * 3600 * 1000 + daysOffset * 86400 * 1000);
  const dd = String(now.getUTCDate()).padStart(2, "0");
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const yyyy = now.getUTCFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

// 1. Lấy Access Token từ SSI FastConnect API v3
async function getSsiAccessToken() {
  const res = await fetch(`${SSI_BASE_URL}/api/v3/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      consumerID: SSI_API_KEY,
      consumerSecret: SSI_API_SECRET,
    }),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Lỗi đăng nhập SSI (${res.status}): ${text}`);
  }

  const json = JSON.parse(text);
  const token = json?.data?.accessToken || json?.accessToken;
  if (!token) {
    throw new Error(`Không tìm thấy accessToken trong phản hồi SSI: ${text}`);
  }
  return token;
}

// 2. Lấy danh sách cổ phiếu đang niêm yết theo từng sàn (HOSE, HNX, UPCOM)
async function getSymbolsByExchange(token, exchange) {
  const url = `${SSI_BASE_URL}/api/v3/data/securitiesByBoard?exchange=${exchange}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    console.warn(`Không lấy được danh sách sàn ${exchange}: HTTP ${res.status}`);
    return [];
  }
  const json = await res.json();
  const list = Array.isArray(json?.data) ? json.data : [];
  return list
    .map((item) => ({
      symbol: String(item.symbol || item.Symbol || "").trim().toUpperCase(),
      exchange,
      pe: Number(item.pe ?? item.PE),
      pb: Number(item.pb ?? item.PB),
      roe: Number(item.roe ?? item.ROE),
      marketCap: Number(item.marketCap ?? item.MarketCap),
    }))
    .filter((item) => /^[A-Z0-9]{3}$/.test(item.symbol));
}

// 3. Lấy dữ liệu nến ngày (OHLCV) trong 90 ngày gần nhất
async function getDailyOhlc(token, symbol) {
  const fromDate = getVietnamDateStr(-110);
  const toDate = getVietnamDateStr(0);
  const url = `${SSI_BASE_URL}/api/v3/data/ohlc?symbol=${symbol}&resolution=1D&fromDate=${fromDate}&toDate=${toDate}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return [];
  const json = await res.json();
  const rows = Array.isArray(json?.data) ? json.data : [];
  return rows
    .map((r) => ({
      open: Number(r.open ?? r.Open),
      high: Number(r.high ?? r.High),
      low: Number(r.low ?? r.Low),
      close: Number(r.close ?? r.Close),
      volume: Number(r.volume ?? r.Volume ?? 0),
    }))
    .filter((r) => Number.isFinite(r.close) && r.close > 0 && Number.isFinite(r.low));
}

// Tính chỉ báo RSI(14) chuẩn Wilder
function calcRSI(closes, period = 14) {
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

// Tính EMA
function calcEMA(values, period) {
  const k = 2 / (period + 1);
  const ema = [values[0]];
  for (let i = 1; i < values.length; i++) {
    ema.push(values[i] * k + ema[i - 1] * (1 - k));
  }
  return ema;
}

// Tính MACD (12, 26, 9)
function calcMACD(closes) {
  const ema12 = calcEMA(closes, 12);
  const ema26 = calcEMA(closes, 26);
  const macdLine = closes.map((_, i) => ema12[i] - ema26[i]);
  const signalLine = calcEMA(macdLine, 9);
  const histogram = macdLine.map((v, i) => v - signalLine[i]);
  return { macdLine, signalLine, histogram };
}

// Tính Bollinger Bands (20, 2)
function calcBollinger(closes, period = 20, mult = 2) {
  const n = closes.length;
  if (n < period) return null;
  const slice = closes.slice(n - period);
  const mean = slice.reduce((a, b) => a + b, 0) / period;
  const variance = slice.reduce((a, b) => a + (b - mean) ** 2, 0) / period;
  const std = Math.sqrt(variance);
  return { middle: mean, upper: mean + mult * std, lower: mean - mult * std };
}

// Tính Parabolic SAR (0.02, 0.02, 0.2)
function calcPSAR(candles, step = 0.02, maxStep = 0.2) {
  if (candles.length < 5) return null;
  let isUp = candles[1].close >= candles[0].close;
  let af = step;
  let ep = isUp ? candles[1].high : candles[1].low;
  let sar = isUp ? candles[0].low : candles[0].high;

  for (let i = 2; i < candles.length; i++) {
    sar = sar + af * (ep - sar);
    if (isUp) {
      if (candles[i].low < sar) {
        isUp = false;
        sar = ep;
        ep = candles[i].low;
        af = step;
      } else if (candles[i].high > ep) {
        ep = candles[i].high;
        af = Math.min(af + step, maxStep);
      }
    } else {
      if (candles[i].high > sar) {
        isUp = true;
        sar = ep;
        ep = candles[i].high;
        af = step;
      } else if (candles[i].low < ep) {
        ep = candles[i].low;
        af = Math.min(af + step, maxStep);
      }
    }
  }
  return { sar, isBullish: isUp };
}

// Phân tích kỹ thuật & cơ bản cho từng cổ phiếu
function analyzeStock(stock, candles) {
  if (candles.length < 35) return null;

  const closes = candles.map((c) => c.close);
  const lows = candles.map((c) => c.low);
  const highs = candles.map((c) => c.high);
  const n = candles.length;
  const lastIdx = n - 1;

  // Tính thanh khoản trung bình 10 phiên gần nhất
  const recent10 = candles.slice(n - 10);
  const avgTurnoverVnd =
    recent10.reduce((sum, c) => sum + c.close * 1000 * c.volume, 0) / 10;
  const liq = classifyLiquidity(avgTurnoverVnd);

  // Bỏ qua cổ phiếu thanh khoản quá thấp (< 1 tỷ/phiên)
  if (liq.level === "Rất yếu") return null;

  // Kiểm tra bộ lọc cơ bản (nếu API có trả về số liệu)
  if (Number.isFinite(stock.pe) && stock.pe > FUNDAMENTAL_RULES.maxPE) return null;
  if (Number.isFinite(stock.pb) && stock.pb > FUNDAMENTAL_RULES.maxPB) return null;
  if (Number.isFinite(stock.roe) && stock.roe > 0 && stock.roe < FUNDAMENTAL_RULES.minROE) {
    return null;
  }
  if (
    Number.isFinite(stock.marketCap) &&
    stock.marketCap > 0 &&
    stock.marketCap / 1e9 < FUNDAMENTAL_RULES.minMarketCapBillion
  ) {
    return null;
  }

  const rsi = calcRSI(closes, 14);
  const { histogram } = calcMACD(closes);
  const bb = calcBollinger(closes, 20, 2);
  const psar = calcPSAR(candles, 0.02, 0.2);

  // Tìm các đáy cục bộ theo giá thấp nhất (low) trong 30 phiên gần đây
  const troughs = [];
  for (let i = Math.max(15, n - 32); i <= lastIdx - 1; i++) {
    if (lows[i] <= lows[i - 1] && lows[i] <= lows[i + 1] && rsi[i] !== null) {
      troughs.push(i);
    }
  }

  // Kiểm tra phân kỳ dương RSI(14): Đáy giá 2 < Đáy giá 1 (dùng low), Đáy RSI 1 < 30, Đáy RSI 2 > Đáy RSI 1
  let hasBullishDiv = false;
  if (troughs.length >= 2) {
    const t2 = troughs[troughs.length - 1];
    const t1 = troughs[troughs.length - 2];
    if (
      lastIdx - t2 <= 6 &&
      t2 - t1 >= 4 &&
      lows[t2] < lows[t1] &&
      rsi[t1] < 30 &&
      rsi[t2] > rsi[t1]
    ) {
      hasBullishDiv = true;
    }
  }

  const macdImproving = histogram[lastIdx] > histogram[lastIdx - 1];
  const volRatio =
    candles[lastIdx].volume /
    Math.max(1, recent10.reduce((s, c) => s + c.volume, 0) / 10);

  if (hasBullishDiv && (macdImproving || psar?.isBullish)) {
    const notes = ["Chạm hỗ trợ"];
    if (volRatio >= 1.2) notes.push("Dòng tiền vào tốt");
    else notes.push("Cần xác nhận thêm");
    if (liq.level === "Yếu" || liq.level === "Trung bình") notes.push("Chia nhỏ lệnh");

    return {
      symbol: stock.symbol,
      exchange: stock.exchange,
      bucket: "opportunity",
      liquidity: liq.level,
      buy_limit: liq.limit,
      valuation: classifyValuation(stock.pe, stock.pb),
      note: notes,
    };
  }

  // Kiểm tra cảnh báo rủi ro (RSI quá mua > 75 hoặc phân kỳ âm)
  const peaks = [];
  for (let i = Math.max(15, n - 30); i <= lastIdx - 1; i++) {
    if (highs[i] >= highs[i - 1] && highs[i] >= highs[i + 1] && rsi[i] !== null) {
      peaks.push(i);
    }
  }

  let hasBearishDiv = false;
  if (peaks.length >= 2) {
    const p2 = peaks[peaks.length - 1];
    const p1 = peaks[peaks.length - 2];
    if (
      lastIdx - p2 <= 5 &&
      p2 - p1 >= 4 &&
      highs[p2] > highs[p1] &&
      rsi[p1] > 70 &&
      rsi[p2] < rsi[p1]
    ) {
      hasBearishDiv = true;
    }
  }

  if (hasBearishDiv || (rsi[lastIdx] > 76 && !macdImproving)) {
    const notes = ["Động lượng hạ nhiệt"];
    if (bb && closes[lastIdx] >= bb.upper * 0.99) notes.push("Gần kháng cự");
    else notes.push("Theo dõi sát");

    return {
      symbol: stock.symbol,
      exchange: stock.exchange,
      bucket: "risk",
      liquidity: liq.level,
      buy_limit: liq.limit,
      valuation: classifyValuation(stock.pe, stock.pb),
      note: notes,
    };
  }

  return null;
}

// 4. Đồng bộ kết quả lên Supabase (bảng screener_items và market_meta)
async function syncToSupabase(results) {
  const headers = {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    "Content-Type": "application/json",
    Prefer: "return=minimal",
  };

  // Đọc danh sách mã đang hiển thị trước đó để gắn nhãn "Mới xuất hiện" vs "Tiếp tục duy trì"
  const oldRes = await fetch(
    `${SUPABASE_URL}/rest/v1/screener_items?select=symbol,bucket&is_active=eq.true`,
    { headers }
  );
  const oldRows = oldRes.ok ? await oldRes.json() : [];
  const oldSet = new Set(oldRows.map((r) => `${r.bucket}:${r.symbol}`));

  const payload = results.map((item) => {
    const existed = oldSet.has(`${item.bucket}:${item.symbol}`);
    let status = "";
    if (item.bucket === "opportunity") {
      status = existed ? "Tiếp tục duy trì" : "Mới xuất hiện";
    } else {
      status = existed ? "Đang trong nhịp điều chỉnh" : "Rủi ro mới xuất hiện";
    }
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

  // Xóa dữ liệu cũ đang active và chèn dữ liệu phiên mới
  await fetch(`${SUPABASE_URL}/rest/v1/screener_items?is_active=eq.true`, {
    method: "DELETE",
    headers,
  });

  if (payload.length > 0) {
    const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/screener_items`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    if (!insertRes.ok) {
      const errText = await insertRes.text();
      throw new Error(`Lỗi ghi screener_items lên Supabase: ${errText}`);
    }
  }

  // Cập nhật ngày phiên giao dịch mới nhất vào market_meta
  const sessionDate = getVietnamDateStr(0);
  await fetch(`${SUPABASE_URL}/rest/v1/market_meta?id=not.is.null`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ session_date: sessionDate }),
  });

  console.log(`Đã đồng bộ ${payload.length} mã lên Supabase cho phiên ${sessionDate}.`);
}

async function main() {
  if (!SSI_API_KEY || !SSI_API_SECRET || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("Thiếu biến môi trường SSI hoặc Supabase trong GitHub Secrets.");
  }

  console.log("Đang kết nối SSI FastConnect API v3...");
  const token = await getSsiAccessToken();
  console.log("Đăng nhập SSI thành công!");

  const exchanges = ["HOSE", "HNX", "UPCOM"];
  let allStocks = [];
  for (const ex of exchanges) {
    const list = await getSymbolsByExchange(token, ex);
    console.log(`Sàn ${ex}: ${list.length} mã`);
    allStocks = allStocks.concat(list);
  }

  const matched = [];
  const batchSize = 15;
  for (let i = 0; i < allStocks.length; i += batchSize) {
    const batch = allStocks.slice(i, i + batchSize);
    const batchResults = await Promise.all(
      batch.map(async (stock) => {
        try {
          const candles = await getDailyOhlc(token, stock.symbol);
          return analyzeStock(stock, candles);
        } catch {
          return null;
        }
      })
    );
    for (const r of batchResults) {
      if (r) matched.push(r);
    }
  }

  console.log(`Tổng số mã đạt tiêu chí sau lọc: ${matched.length}`);
  await syncToSupabase(matched);
}

main().catch((err) => {
  console.error("LỖI CHẠY BỘ LỌC:", err.message);
  process.exit(1);
});
