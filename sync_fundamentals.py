import os
import time
import requests
from datetime import datetime, timezone

SUPABASE_URL = os.environ.get("SUPABASE_URL", "").strip().rstrip("/")
SUPABASE_KEY = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "").strip()

if not SUPABASE_URL or not SUPABASE_KEY:
    raise RuntimeError("Thiếu SUPABASE_URL hoặc SUPABASE_SERVICE_ROLE_KEY trong GitHub Secrets.")

HEADERS = {
    "Content-Type": "application/json",
    "apikey": SUPABASE_KEY,
    "Authorization": f"Bearer {SUPABASE_KEY}",
    "Prefer": "resolution=merge-duplicates,return=minimal",
}


def to_float(val):
    try:
        if val is None or val != val:
            return None
        num = float(val)
        return num if num != 0 else None
    except (ValueError, TypeError):
        return None


def normalize_vnd(val):
    num = to_float(val)
    if num is None:
        return None
    return num * 1000 if abs(num) < 1000 else num


def upsert_batch(rows):
    if not rows:
        return
    url = f"{SUPABASE_URL}/rest/v1/stock_fundamentals?on_conflict=symbol"
    res = requests.post(url, headers=HEADERS, json=rows, timeout=30)
    if not res.ok:
        raise RuntimeError(f"Lỗi ghi Supabase ({res.status_code}): {res.text}")


def main():
    from vnstock import Listing, Finance

    print("[1] Đang lấy danh sách mã cổ phiếu niêm yết...")
    listing = Listing(source="VCI")
    df_symbols = listing.all_symbols()
    symbols = [
        str(s).strip().upper()
        for s in df_symbols["symbol"].dropna().tolist()
        if len(str(s).strip()) == 3 and str(s).strip().isalpha()
    ]
    symbols = sorted(list(set(symbols)))
    print(f"    -> Tổng cộng {len(symbols)} mã cần đồng bộ chỉ số cơ bản.")

    batch = []
    success_count = 0
    now_iso = datetime.now(timezone.utc).isoformat()

    for idx, sym in enumerate(symbols, start=1):
        pe = pb = roe = eps = bvps = None
        for src in ("VCI", "TCBS"):
            try:
                fin = Finance(symbol=sym, source=src)
                ratio_df = fin.ratio(period="quarter", lang="vi")
                if ratio_df is not None and not ratio_df.empty:
                    latest = ratio_df.iloc[0]
                    for col in ratio_df.columns:
                        col_name = str(col[-1] if isinstance(col, tuple) else col).lower()
                        val = latest[col]
                        if pe is None and ("p/e" in col_name or col_name == "pe"):
                            pe = to_float(val)
                        elif pb is None and ("p/b" in col_name or col_name == "pb"):
                            pb = to_float(val)
                        elif roe is None and "roe" in col_name:
                            roe = to_float(val)
                        elif eps is None and "eps" in col_name:
                            eps = normalize_vnd(val)
                        elif bvps is None and ("bvps" in col_name or "giá trị sổ sách" in col_name):
                            bvps = normalize_vnd(val)
                if any(v is not None for v in (pe, pb, eps, bvps)):
                    break
            except Exception:
                continue

        if any(v is not None for v in (pe, pb, roe, eps, bvps)):
            batch.append({
                "symbol": sym,
                "eps_ttm": eps,
                "bvps": bvps,
                "pe": pe,
                "pb": pb,
                "roe": roe,
                "updated_at": now_iso,
            })
            success_count += 1

        if len(batch) >= 50:
            upsert_batch(batch)
            batch = []

        if idx % 100 == 0 or idx == len(symbols):
            print(f"    Đã xử lý {idx}/{len(symbols)} mã | Có dữ liệu cơ bản: {success_count}")

        time.sleep(0.25)

    if batch:
        upsert_batch(batch)

    print(f"=== HOÀN TẤT ĐỒNG BỘ {success_count} MÃ LÊN SUPABASE ===")


if __name__ == "__main__":
    main()
