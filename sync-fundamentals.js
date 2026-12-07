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

async function fetchRatiosFromVndirect() {
  // Lấy các chỉ số cơ bản (P/E, P/B, ROE, EPS, BVPS) từ API công khai của VNDIRECT
  // Mã chỉ tiêu VNDIRECT: 51003 (P/E), 51004 (P/B), 52005 (ROE), 53007 (EPS), 53008 (BVPS)
  const codes = '51003,51004,52005,53007,53008';
  const url = `https://api-finfo.vndirect.com.vn/v4/ratios/latest?filter=itemCode:${codes}&size=10000`;

  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0',
      Accept: 'application/json',
    },
  });

  if (!res.ok) {
    throw new Error(`Lỗi gọi API VNDIRECT (HTTP ${res.status})`);
  }

  const json = await res.json();
  const rows = Array.isArray(json.data) ? json.data : [];
  const map = new Map();

  for (const r of rows) {
    const sym = String(r.code || '').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(sym)) continue;

    if (!map.has(sym)) {
      map.set(sym, { symbol: sym, pe: null, pb: null, roe: null, eps_ttm: null, bvps: null });
    }
    const item = map.get(sym);
    const val = toNum(r.value);
    const itemCode = String(r.itemCode || '');

    if (itemCode === '51003') item.pe = val;
    else if (itemCode === '51004') item.pb = val;
    else if (itemCode === '52005') item.roe = val;
    else if (itemCode === '53007') item.eps_ttm = val !== null && Math.abs(val) < 1000 ? val * 1000 : val;
    else if (itemCode === '53008') item.bvps = val !== null && Math.abs(val) < 1000 ? val * 1000 : val;
  }

  return Array.from(map.values()).filter(
    (x) => x.pe !== null || x.pb !== null || x.eps_ttm !== null || x.bvps !== null
  );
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
  console.log('[1] Đang tải chỉ số định giá (P/E, P/B, ROE, EPS, BVPS) toàn thị trường...');
  const records = await fetchRatiosFromVndirect();
  console.log(`    -> Lấy được dữ liệu cơ bản của ${records.length} mã cổ phiếu.`);

  if (records.length === 0) {
    console.warn('[Cảnh báo] Không lấy được bản ghi nào từ nguồn dữ liệu.');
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
    console.log(`    Đã đồng bộ ${Math.min(i + batchSize, records.length)}/${records.length} mã...`);
    await sleep(200);
  }

  console.log('=== ĐỒNG BỘ DỮ LIỆU ĐỊNH GIÁ LÊN SUPABASE THÀNH CÔNG ===');
}

main().catch((err) => {
  console.error('[Lỗi hệ thống]:', err.message || err);
  process.exit(1);
});
