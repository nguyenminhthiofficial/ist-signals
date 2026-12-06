require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');

// Kiểm tra biến môi trường
const SSI_API_KEY = process.env.SSI_API_KEY;
const SSI_API_SECRET = process.env.SSI_API_SECRET;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SSI_API_KEY || !SSI_API_SECRET || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('❌ Thiếu biến môi trường! Vui lòng kiểm tra SSI_API_KEY, SSI_API_SECRET, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
const SSI_BASE_URL = 'https://api.ssi.com.vn';

// ==========================================
// 1. XÁC THỰC & LẤY DỮ LIỆU TỪ SSI
// ==========================================

async function getSSIToken() {
  const res = await fetch(`${SSI_BASE_URL}/api/v3/auth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      apiKey: SSI_API_KEY,
      apiSecret: SSI_API_SECRET,
    }),
  });

  const data = await res.json();
  if (!res.ok || !data.accessToken) {
    throw new Error(`Lỗi lấy token SSI: ${JSON.stringify(data)}`);
  }
  return data.accessToken;
}

async function getAllSymbols(token) {
  const boards = ['HOSE', 'HNX', 'UPCOM'];
  const allSymbols = [];

  for (const board of boards) {
    const res = await fetch(`${SSI_BASE_URL}/api/v3/data/securitiesByBoard?board=${board}`, {
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
    });

    if (!res.ok) {
      console.warn(`⚠️ Không lấy được danh sách sàn ${board}: ${res.status}`);
      continue;
    }

    const data = await res.json();
    const items = Array.isArray(data) ? data : (data.data || []);

    for (const item of items) {
      const sym = (item.symbol || item.code || '').trim();
      // Chỉ lấy cổ phiếu phổ thông (mã đúng 3 ký tự, loại bỏ chứng quyền, trái phiếu, phái sinh)
      if (sym && sym.length === 3) {
        allSymbols.push({ symbol: sym, exchange: board });
      }
    }
  }

  return allSymbols;
}

let debugPrinted = false;

async function getOHLC(token, symbol, from, to, retryCount = 0) {
  const params = new URLSearchParams({
    symbol,
    from,
    to,
    timeFrame: '1d',
    pageIndex: '1',
    pageSize: '200',
  });

  const res = await fetch(`${SSI_BASE_URL}/api/v3/data/ohlc?${params.toString()}`, {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
  });

  if (res.status === 429 && retryCount < 2) {
    await sleep(2500);
    return getOHLC(token, symbol, from, to, retryCount + 1);
  }

  if (!res.ok) {
    if (!debugPrinted) {
      const text = await res.text();
      console.error(`[DEBUG] Sample error for ${symbol}: HTTP ${res.status} - ${text.slice(0, 300)}`);
      debugPrinted = true;
    }
    return null;
  }

  const data = await res.json();
  const rows = (data.data || [])
    .map((r) => ({
      date: String(r.tradingDate || r.date || r.time || ''),
      open: Number(r.open || r.openPrice),
      high: Number(r.high || r.highPrice),
      low: Number(r.low || r.lowPrice),
      close: Number(r.close || r.closePrice),
      volume: Number(r.volume || r.totalMatch || 0),
    }))
    .filter((r) => r.date && r.close > 0)
    .sort((a, b) => a.date.localeCompare(b.date));

  return rows;
}

// ==========================================
// 2. TÍNH TOÁN CHỈ BÁO KỸ THUẬT
// ==========================================

function calcSMA(values, period) {
  const result = new Array(values.length).fill(null);
  for (let i = period - 1; i < values.length; i++) {
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += values[j];
    result[i] = sum / period;
  }
  return result;
}

function calcEMA(values, period) {
  const result = new Array(values.length).fill(null);
  if (values.length < period) return result;

  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  result[period - 1] = sum / period;

  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    result[i] = values[i] * k + result[i - 1] * (1 - k);
  }
  return result;
}

function calcRSI(closes, period = 14) {
  const rsi = new Array(closes.length).fill(null);
  if (closes.length <= period) return rsi;

  let gainSum = 0;
  let lossSum = 0;

  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gainSum += diff;
    else lossSum += Math.abs(diff);
  }

  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;

  rsi[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;

    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;

    rsi[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }

  return rsi;
}

function calcMACD(closes) {
  const ema12 = calcEMA(closes, 12);
  const ema26 = calcEMA(closes, 26);
  const macdLine = closes.map((_, i) =>
    ema12[i] !== null && ema26[i] !== null ? ema12[i] - ema26[i] : null
  );

  const validMacd = [];
  const validIndices = [];
  macdLine.forEach((v, i) => {
    if (v !== null) {
      validMacd.push(v);
      validIndices.push(i);
    }
  });

  const signalRaw = calcEMA(validMacd, 9);
  const signalLine = new Array(closes.length).fill(null);
  const histogram = new Array(closes.length).fill(null);

  validIndices.forEach((origIdx, idx) => {
    if (signalRaw[idx] !== null) {
      signalLine[origIdx] = signalRaw[idx];
      histogram[origIdx] = macdLine[origIdx] - signalRaw[idx];
    }
  });

  return { macdLine, signalLine, histogram };
}

function calcBollinger(closes, period = 20, mult = 2) {
  const middle = calcSMA(closes, period);
  const upper = new Array(closes.length).fill(null);
  const lower = new Array(closes.length).fill(null);

  for (let i = period - 1; i < closes.length; i++) {
    let variance = 0;
    for (let j = i - period + 1; j <= i; j++) {
      variance += Math.pow(closes[j] - middle[i], 2);
    }
    const stdDev = Math.sqrt(variance / period);
    upper[i] = middle[i] + mult * stdDev;
    lower[i] = middle[i] - mult * stdDev;
  }

  return { upper, middle, lower };
}

function calcPSAR(highs, lows, step = 0.02, maxStep = 0.2) {
  const len = highs.length;
  const psar = new Array(len).fill(null);
  if (len < 2) return psar;

  let isUpTrend = highs[1] > highs[0];
  let af = step;
  let ep = isUpTrend ? highs[0] : lows[0];
  psar[0] = isUpTrend ? lows[0] : highs[0];

  for (let i = 1; i < len; i++) {
    let prevSar = psar[i - 1];
    let sar = prevSar + af * (ep - prevSar);

    if (isUpTrend) {
      if (i >= 2) sar = Math.min(sar, lows[i - 1], lows[i - 2]);
      else sar = Math.min(sar, lows[i - 1]);

      if (lows[i] < sar) {
        isUpTrend = false;
        sar = ep;
        ep = lows[i];
        af = step;
      } else if (highs[i] > ep) {
        ep = highs[i];
        af = Math.min(af + step, maxStep);
      }
    } else {
      if (i >= 2) sar = Math.max(sar, highs[i - 1], highs[i - 2]);
      else sar = Math.max(sar, highs[i - 1]);

      if (highs[i] > sar) {
        isUpTrend = true;
        sar = ep;
        ep = highs[i];
        af = step;
      } else if (lows[i] < ep) {
        ep = lows[i];
        af = Math.min(af + step, maxStep);
      }
    }

    psar[i] = sar;
  }

  return psar;
}

// ==========================================
// 3. LOGIC QUÉT TÍN HIỆU ĐỘC QUYỀN
// ==========================================

function detectRSIDivergence(rows, rsiArr) {
  const n = rows.length;
  if (n < 35) return null;

  const lookback = Math.min(60, n - 1);
  const startIdx = n - lookback;
  const lows = rows.map((r) => r.low);

  // Tìm các đáy cục bộ của giá (ưu tiên giá thấp nhất)
  const priceTroughs = [];
  for (let i = startIdx + 2; i <= n - 3; i++) {
    if (rsiArr[i] === null) continue;
    if (
      lows[i] <= lows[i - 1] &&
      lows[i] <= lows[i - 2] &&
      lows[i] <= lows[i + 1] &&
      lows[i] <= lows[i + 2]
    ) {
      // Tìm đáy RSI tương ứng quanh vùng ±2 nến
      let minRsi = rsiArr[i];
      for (let k = Math.max(startIdx, i - 2); k <= Math.min(n - 1, i + 2); k++) {
        if (rsiArr[k] !== null && rsiArr[k] < minRsi) {
          minRsi = rsiArr[k];
        }
      }
      priceTroughs.push({ idx: i, price: lows[i], rsi: minRsi, date: rows[i].date });
    }
  }

  if (priceTroughs.length < 2) return null;

  // Đáy 2 là đáy gần nhất
  const trough2 = priceTroughs[priceTroughs.length - 1];
  // Đáy 2 phải xuất hiện trong vòng 12 phiên gần nhất
  if (n - 1 - trough2.idx > 12) return null;

  // Tìm Đáy 1 có RSI thấp nhất trước Đáy 2 (cách nhau ít nhất 5 phiên)
  let trough1 = null;
  for (let i = 0; i < priceTroughs.length - 1; i++) {
    const candidate = priceTroughs[i];
    if (trough2.idx - candidate.idx >= 5) {
      if (!trough1 || candidate.rsi < trough1.rsi) {
        trough1 = candidate;
      }
    }
  }

  if (!trough1) return null;

  // Quy tắc bắt buộc: Đáy RSI 1 < 30, Giá đáy 2 < Giá đáy 1, RSI đáy 2 > RSI đáy 1
  if (trough1.rsi >= 30) return null;
  if (trough2.price >= trough1.price) return null;
  if (trough2.rsi <= trough1.rsi + 1.5) return null;

  return {
    trough1,
    trough2,
  };
}

function analyzeStock(symbol, exchange, rows) {
  const n = rows.length;
  if (n < 40) return null;

  const closes = rows.map((r) => r.close);
  const highs = rows.map((r) => r.high);
  const lows = rows.map((r) => r.low);
  const volumes = rows.map((r) => r.volume);

  const latest = rows[n - 1];
  const prev = rows[n - 2];

  // Lọc thanh khoản tối thiểu: giá trị giao dịch trung bình 20 phiên >= 2 tỷ VNĐ
  // (Giá trên SSI tính theo nghìn đồng nên nhân 1000)
  let avgVal20 = 0;
  for (let i = n - 20; i < n; i++) {
    avgVal20 += closes[i] * volumes[i] * 1000;
  }
  avgVal20 /= 20;
  if (avgVal20 < 2_000_000_000) return null;

  const rsiArr = calcRSI(closes, 14);
  const { macdLine, signalLine, histogram } = calcMACD(closes);
  const bb = calcBollinger(closes, 20, 2);
  const psar = calcPSAR(highs, lows, 0.02, 0.2);
  const volSMA20 = calcSMA(volumes, 20);

  const curRsi = rsiArr[n - 1];
  const curMacd = macdLine[n - 1];
  const curSig = signalLine[n - 1];
  const prevMacd = macdLine[n - 2];
  const prevSig = signalLine[n - 2];
  const curHist = histogram[n - 1];
  const prevHist = histogram[n - 2];
  const curBBLower = bb.lower[n - 1];
  const curBBMid = bb.middle[n - 1];
  const curBBUpper = bb.upper[n - 1];
  const curPsar = psar[n - 1];
  const avgVol = volSMA20[n - 1];

  if (!curRsi || !curMacd || !curSig || !curBBLower || !curPsar || !avgVol) return null;

  const priceChangePct = ((latest.close - prev.close) / prev.close) * 100;
  const volumeRatio = latest.volume / avgVol;
  const isBullishCandle = latest.close > latest.open && latest.close > prev.close;

  const reasons = [];
  let score = 0;

  // 1. Phân kỳ dương RSI (Đáy 1 < 30)
  const divergence = detectRSIDivergence(rows, rsiArr);
  if (divergence) {
    score += 35;
    reasons.push(
      `Phân kỳ dương RSI (Đáy 1: ${divergence.trough1.rsi.toFixed(1)} tại giá ${divergence.trough1.price}, Đáy 2: ${divergence.trough2.rsi.toFixed(1)} tại giá ${divergence.trough2.price})`
    );
  }

  // 2. MACD cắt lên Signal hoặc Histogram chuyển dương / thu hẹp đà giảm mạnh
  const macdBullishCross = prevMacd <= prevSig && curMacd > curSig;
  const macdMomentumUp = curMacd > curSig && curHist > prevHist;
  if (macdBullishCross) {
    score += 25;
    reasons.push('MACD (12,26,9) cắt lên đường Signal xác nhận đảo chiều tăng');
  } else if (macdMomentumUp) {
    score += 15;
    reasons.push('MACD nằm trên Signal với Histogram mở rộng tích cực');
  }

  // 3. Bollinger Bands (20,2): bật tăng từ dải dưới hoặc vượt lên trên đường trung tâm MA20
  const nearOrBounceLowerBB =
    (lows[n - 1] <= curBBLower * 1.02 || lows[n - 2] <= bb.lower[n - 2] * 1.02) &&
    latest.close > curBBLower &&
    isBullishCandle;
  const crossMidBB = prev.close <= bb.middle[n - 2] && latest.close > curBBMid;

  if (nearOrBounceLowerBB) {
    score += 20;
    reasons.push('Giá bật tăng trở lại từ vùng biên dưới Bollinger Bands (20,2)');
  } else if (crossMidBB) {
    score += 15;
    reasons.push('Giá vượt lên đường trung tâm SMA20 của Bollinger Bands');
  }

  // 4. Parabolic SAR (0.02, 0.02, 0.2): chấm SAR nằm dưới giá (xu hướng tăng)
  const psarBullish = curPsar < latest.close;
  const psarJustFlipped = psar[n - 2] > prev.close && curPsar < latest.close;
  if (psarJustFlipped) {
    score += 20;
    reasons.push('Parabolic SAR đảo chiều chuyển xuống dưới đường giá');
  } else if (psarBullish) {
    score += 10;
    reasons.push('Parabolic SAR duy trì tín hiệu hỗ trợ xu hướng tăng');
  }

  // 5. Đột biến khối lượng mua chủ động
  if (volumeRatio >= 1.5 && isBullishCandle) {
    score += 20;
    reasons.push(`Dòng tiền mua đột biến (KL gấp ${volumeRatio.toFixed(2)}x trung bình 20 phiên)`);
  } else if (volumeRatio >= 1.2 && isBullishCandle) {
    score += 10;
    reasons.push(`Khối lượng tăng tốt (${volumeRatio.toFixed(2)}x trung bình 20 phiên)`);
  }

  // Điều kiện lọc tín hiệu chất lượng cao:
  // Phải có Phân kỳ dương RSI HOẶC đạt tối thiểu 60 điểm hợp lưu kỹ thuật kèm nến tăng
  const isQualified = (divergence && score >= 55) || (score >= 65 && isBullishCandle);
  if (!isQualified) return null;

  let signalType = 'MUA HỢP LƯU KỸ THUẬT';
  if (divergence && macdBullishCross) {
    signalType = 'ĐẢO CHIỀU MẠNH (PHÂN KỲ RSI + MACD)';
  } else if (divergence) {
    signalType = 'PHÂN KỲ DƯƠNG RSI ĐÁY < 30';
  } else if (macdBullishCross && volumeRatio >= 1.5) {
    signalType = 'BÙNG NỔ ĐÀ TĂNG (MACD + VOL)';
  }

  return {
    symbol,
    exchange,
    price: Number(latest.close.toFixed(2)),
    price_change_pct: Number(priceChangePct.toFixed(2)),
    volume: latest.volume,
    volume_ratio: Number(volumeRatio.toFixed(2)),
    rsi14: Number(curRsi.toFixed(2)),
    macd_status: macdBullishCross ? 'Cắt lên Signal' : curMacd > curSig ? 'Trên Signal' : 'Dưới Signal',
    bb_status: nearOrBounceLowerBB
      ? 'Bật từ biên dưới'
      : crossMidBB
      ? 'Vượt MA20'
      : latest.close > curBBMid
      ? 'Nửa trên BB'
      : 'Nửa dưới BB',
    psar_status: psarJustFlipped ? 'Vừa đảo chiều tăng' : psarBullish ? 'Hỗ trợ tăng' : 'Kháng cự giảm',
    signal_type: signalType,
    score: Math.min(score, 100),
    reasons,
  };
}

// ==========================================
// 4. CHẠY QUÉT TOÀN THỊ TRƯỜNG & LƯU DB
// ==========================================

function getVietnamDateParts(d) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  // en-CA trả về đúng dạng YYYY-MM-DD theo giờ Việt Nam
  const iso = formatter.format(d);
  return {
    iso, // YYYY-MM-DD (dùng cho Supabase)
    ssi: iso.replace(/-/g, '/'), // YYYY/MM/DD (bắt buộc cho SSI API)
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  console.log('🚀 Bắt đầu phiên quét tín hiệu thị trường từ SSI FastConnect...');

  const token = await getSSIToken();
  console.log('✅ Xác thực SSI thành công.');

  const symbols = await getAllSymbols(token);
  console.log(`📊 Tổng số mã cổ phiếu cần quét: ${symbols.length}`);

  const now = new Date();
  const past = new Date();
  past.setDate(now.getDate() - 180);

  const fromDate = getVietnamDateParts(past).ssi;
  const toParts = getVietnamDateParts(now);
  const toDate = toParts.ssi;
  const todayIso = toParts.iso;

  const matchedSignals = [];
  const BATCH_SIZE = 5;

  for (let i = 0; i < symbols.length; i += BATCH_SIZE) {
    const batch = symbols.slice(i, i + BATCH_SIZE);

    const results = await Promise.all(
      batch.map(async ({ symbol, exchange }) => {
        try {
          const rows = await getOHLC(token, symbol, fromDate, toDate);
          if (!rows || rows.length === 0) return null;
          return analyzeStock(symbol, exchange, rows);
        } catch {
          return null;
        }
      })
    );

    for (const sig of results) {
      if (sig) matchedSignals.push(sig);
    }

    if ((i + BATCH_SIZE) % 100 === 0 || i + BATCH_SIZE >= symbols.length) {
      console.log(
        `⏳ Đã quét ${Math.min(i + BATCH_SIZE, symbols.length)}/${symbols.length} mã — Tìm thấy ${matchedSignals.length} tín hiệu`
      );
    }

    await sleep(1200);
  }

  matchedSignals.sort((a, b) => b.score - a.score);
  console.log(`🎯 Hoàn tất quét! Tổng tín hiệu đạt chuẩn: ${matchedSignals.length}`);

  if (matchedSignals.length > 0) {
    const payload = matchedSignals.map((item) => ({
      ...item,
      signal_date: todayIso,
    }));

    const { error } = await supabase
      .from('daily_signals')
      .upsert(payload, { onConflict: 'symbol,signal_date' });

    if (error) {
      throw new Error(`Lỗi lưu dữ liệu vào Supabase: ${error.message}`);
    }

    console.log(`💾 Đã lưu ${payload.length} tín hiệu vào Supabase cho ngày ${todayIso}.`);
  } else {
    console.log('ℹ️ Hôm nay không có mã nào thỏa mãn bộ lọc kỹ thuật.');
  }

  // Xóa dữ liệu tín hiệu cũ hơn 30 ngày để giữ database gọn nhẹ
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - 30);
  await supabase.from('daily_signals').delete().lt('signal_date', getVietnamDateParts(cutoff).iso);
}

main().catch((err) => {
  console.error('❌ Lỗi nghiêm trọng:', err);
  process.exit(1);
});
