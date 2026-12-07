const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error('[Lỗi] Thiếu SUPABASE_URL hoặc SUPABASE_SERVICE_ROLE_KEY trong GitHub Secrets.');
  process.exit(1);
}

const HEADERS = {
  'Content-Type': 'application/json',
  apikey: SUPABASE_KEY,
  Authorization: `Bearer ${SUPABASE_KEY}`,
  Prefer: 'resolution=merge-duplicates,return=minimal',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function toNum(val) {
  const n = Number(val);
  return Number.isFinite(n) && n !== 0 ? n : null;
}

async function fetchFromSimplize() {
  // Nguồn dữ liệu tài chính tổng hợp công khai toàn thị trường (HOSE, HNX, UPCOM)
  const url = 'https://api.simplize.vn/api/company/se/market?page=0&size=2000';
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      Accept: 'application/json',
    },
  });

  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }

  const json = await res.json();
  const list = Array.isArray(json.data) ? json.data : [];
  const results = [];

  for (const item of list) {
    const sym = String(item.ticker || '').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(sym)) continue;

    const pe = toNum(item.peRatio);
    const pb = toNum(item.pbRatio);
    const roe = toNum(item.roe);
    const eps = toNum(item.eps);
    const bvps = toNum(item.bookValuePerShare);

    if (pe !== null || pb !== null || eps !== null || bvps !== null) {
      results.push({
        symbol: sym,
        pe,
        pb,
        roe,
        eps_ttm: eps !== null && Math.abs(eps) < 1000 ? eps * 1000 : eps,
        bvps: bvps !== null && Math.abs(bvps) < 1000 ? bvps * 1000 : bvps,
      });
    }
  }

  return results;
}

async function fetchFromTcbsFallback(symbols) {
  // Nguồn dự phòng trực tiếp từ TCBS cho từng mã nếu nguồn chính bảo trì
  const results = [];
  for (let i = 0; i < symbols.length; i += 10) {
    const batch = symbols.slice(i, i + 10);
    const settled = await Promise.all(
      batch.map(async (sym) => {
        try {
          const res = await fetch(
            `https://apipubaws.tcbs.com.vn/tcanalysis/v1/finance/${sym}/financialratio?yearly=0&isAll=false`,
            { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } }
          );
          if (!res.ok) return null;
          const arr = await res.json();
          const latest = Array.isArray(arr) && arr.length > 0 ? arr[0] : null;
          if (!latest) return null;

          const pe = toNum(latest.priceToEarning);
          const pb = toNum(latest.priceToBook);
          const roe = toNum(latest.roe);
          const eps = toNum(latest.earningPerShare);
          const bvps = toNum(latest.bookValuePerShare);

          if (pe === null && pb === null && eps === null && bvps === null) return null;
          return {
            symbol: sym,
            pe,
            pb,
            roe,
            eps_ttm: eps !== null && Math.abs(eps) < 1000 ? eps * 1000 : eps,
            bvps: bvps !== null && Math.abs(bvps) < 1000 ? bvps * 1000 : bvps,
          };
        } catch {
          return null;
        }
      })
    );
    for (const r of settled) {
      if (r) results.push(r);
    }
    await sleep(150);
  }
  return results;
}

async function getActiveSymbolsFromSupabase() {
  // Lấy danh sách mã từ bảng screener_items & stock_fundamentals để đảm bảo có dữ liệu dự phòng
  const res = await fetch(`${SUPABASE_URL}/rest/v1/screener_items?select=symbol`, {
    headers: HEADERS,
  });
  if (!res.ok) return [];
  const rows = await res.json();
  return [...new Set(rows.map((r) => String(r.symbol || '').trim().toUpperCase()).filter(Boolean))];
}

async function upsertBatch(rows) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/stock_fundamentals?on_conflict=symbol`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify(rows),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Lỗi ghi Supabase (HTTP ${res.status}): ${errText}`);
  }
}

async function main() {
  console.log('[1] Đang tải chỉ số định giá (P/E, P/B, ROE, EPS, BVPS)...');
  let records = [];

  try {
    records = await fetchFromSimplize();
    console.log(`    -> Nguồn 1 thành công: lấy được ${records.length} mã.`);
  } catch (err) {
    console.warn(`    -> Nguồn 1 tạm gián đoạn (${err.message}), tự động chuyển sang nguồn dự phòng TCBS...`);
    const syms = await getActiveSymbolsFromSupabase();
    records = await fetchFromTcbsFallback(syms);
    console.log(`    -> Nguồn dự phòng TCBS thành công: lấy được ${records.length} mã.`);
  }

  if (records.length === 0) {
    console.error('[Lỗi] Không lấy được dữ liệu từ cả 2 nguồn.');
    process.exit(1);
  }

  const nowIso = new Date().toISOString();
  const batchSize = 200;

  for (let i = 0; i < records.length; i += batchSize) {
    const batch = records.slice(i, i + batchSize).map((r) => ({
      ...r,
      updated_at: nowIso,
    }));
    await upsertBatch(batch);
    console.log(`    Đã đồng bộ ${Math.min(i + batchSize, records.length)}/${records.length} mã lên Supabase...`);
    await sleep(150);
  }

  console.log('=== HOÀN TẤT ĐỒNG BỘ DỮ LIỆU ĐỊNH GIÁ ===');
}

main().catch((err) => {
  console.error('[Lỗi hệ thống]:', err.message || err);
  process.exit(1);
});
