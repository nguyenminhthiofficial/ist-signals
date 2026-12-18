"""Fetch ~400 recent OHLCV sessions via vnstock 6.0.2 (fhsc) and export charts_data.json.

Read-only Supabase GET for active symbols across 4 tables (screener_items, trade_signals,
trade_history, scenario_strategies), plus optional --symbols CLI flag.
Outputs compact UTF-8 (no BOM) JSON to charts_data.json alongside this script.
"""

from __future__ import annotations

import argparse
import json
import logging
import math
import os
import re
import statistics
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pandas as pd
from vnstock import Market

OUTPUT_FILE = Path(__file__).resolve().parent / "charts_data.json"
VN_TZ = timezone(timedelta(hours=7))
SUPABASE_URL = "https://qcysiyycrmwsxfztljdj.supabase.co"
SUPABASE_PUBLISHABLE_KEY = "sb_publishable_vlLbNTBR_IXLqEWJoLB6pw_4-ZgB0J2"
SOURCE = "fhsc"
LOOKBACK_DAYS = 640
MAX_SESSIONS = 400
MIN_SUCCESS_RATIO = 0.70
REQUEST_DELAY_SEC = 0.25
MAX_RETRIES = 3
RETRY_BACKOFF_SEC = 2.0
SYMBOL_RE = re.compile(r"^[A-Z][A-Z0-9]{2}$")

SUPABASE_ENDPOINTS = (
    "screener_items?select=symbol,exchange&is_active=eq.true",
    "trade_signals?select=symbol,exchange",
    "trade_history?select=symbol,exchange",
    "scenario_strategies?select=symbol,exchange",
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
)
logger = logging.getLogger(__name__)


def now_vn() -> datetime:
    """Return current timezone-aware datetime in Vietnam time (UTC+7)."""
    return datetime.now(VN_TZ)


def load_existing_symbols(path: Path) -> dict[str, dict[str, Any]]:
    """Load previously saved symbol chart data so transient failures don't erase charts."""
    if not path.is_file():
        return {}
    try:
        with open(path, "r", encoding="utf-8-sig") as f:
            raw = json.load(f)
        symbols = raw.get("symbols") if isinstance(raw, dict) else None
        if not isinstance(symbols, dict):
            return {}
        valid: dict[str, dict[str, Any]] = {}
        for sym, entry in symbols.items():
            if (
                isinstance(sym, str)
                and isinstance(entry, dict)
                and isinstance(entry.get("ohlcv"), list)
                and len(entry["ohlcv"]) > 0
            ):
                valid[sym] = entry
        logger.info("Loaded %d cached symbols from existing %s", len(valid), path.name)
        return valid
    except Exception as exc:
        logger.warning("Could not read existing %s (%s); proceeding without cache", path.name, exc)
        return {}


def fetch_symbols_from_supabase() -> dict[str, str]:
    """Read-only GET across 4 Supabase tables to collect unique 3-char stock symbols."""
    base_url = (os.environ.get("SUPABASE_URL") or SUPABASE_URL).rstrip("/")
    api_key = os.environ.get("SUPABASE_KEY") or SUPABASE_PUBLISHABLE_KEY
    headers = {"apikey": api_key}
    symbol_map: dict[str, str] = {}

    for endpoint in SUPABASE_ENDPOINTS:
        url = f"{base_url}/rest/v1/{endpoint}"
        req = urllib.request.Request(url, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                rows = json.loads(resp.read().decode("utf-8"))
                count = 0
                if isinstance(rows, list):
                    for row in rows:
                        sym = str(row.get("symbol") or "").strip().upper()
                        if not SYMBOL_RE.match(sym):
                            continue
                        exch = str(row.get("exchange") or "").strip().upper()
                        if sym not in symbol_map or (not symbol_map[sym] and exch):
                            symbol_map[sym] = exch or "HOSE"
                        count += 1
                logger.info("Supabase GET %-55s -> %d rows", endpoint, count)
        except urllib.error.HTTPError as exc:
            logger.warning("Supabase GET %s skipped (HTTP %d %s)", endpoint, exc.code, exc.reason)
        except Exception as exc:
            logger.warning("Supabase GET %s failed (%s)", endpoint, exc)

    return dict(sorted(symbol_map.items()))


def parse_cli_symbols(raw: str) -> dict[str, str]:
    """Parse comma-separated --symbols flag into a sorted symbol -> exchange dict."""
    symbol_map: dict[str, str] = {}
    for token in raw.split(","):
        sym = token.strip().upper()
        if SYMBOL_RE.match(sym):
            symbol_map[sym] = "HOSE"
    return dict(sorted(symbol_map.items()))


def fetch_ohlcv_with_retry(market: Market, symbol: str, start_str: str, end_str: str) -> pd.DataFrame | None:
    last_exc: Exception | None = None
    for attempt in range(1, MAX_RETRIES + 1):
        try:
            return market.equity(symbol).ohlcv(start=start_str, end=end_str)
        except Exception as exc:
            last_exc = exc
            if attempt == MAX_RETRIES:
                break
            sleep_sec = RETRY_BACKOFF_SEC * (2 ** (attempt - 1))
            logger.warning("[%s] Attempt %d/%d failed (%s); retrying in %.1fs", symbol, attempt, MAX_RETRIES, exc, sleep_sec)
            time.sleep(sleep_sec)
    raise RuntimeError(f"OHLCV fetch failed for {symbol}: {last_exc}") from last_exc


def normalize_ohlcv(df: pd.DataFrame) -> list[list[Any]]:
    """Clean, sort, deduplicate OHLCV bars and return up to MAX_SESSIONS rows."""
    if df is None or df.empty:
        return []

    cols_lower = {str(c).lower(): c for c in df.columns}
    time_col = cols_lower.get("time") or cols_lower.get("date") or cols_lower.get("trading_date")
    o_col = cols_lower.get("open")
    h_col = cols_lower.get("high")
    l_col = cols_lower.get("low")
    c_col = cols_lower.get("close")
    v_col = cols_lower.get("volume")

    if not all([time_col, o_col, h_col, l_col, c_col]):
        raise KeyError(f"Missing OHLCV columns: {list(df.columns)}")

    by_date: dict[str, list[Any]] = {}
    for _, row in df.iterrows():
        raw_t = row[time_col]
        if pd.isna(raw_t):
            continue
        ts = pd.to_datetime(raw_t, errors="coerce")
        if pd.isna(ts):
            continue
        date_str = ts.strftime("%Y-%m-%d")

        try:
            o_val = float(row[o_col])
            h_val = float(row[h_col])
            l_val = float(row[l_col])
            c_val = float(row[c_col])
        except (TypeError, ValueError):
            continue

        if not all(math.isfinite(x) and x > 0 for x in (o_val, h_val, l_val, c_val)):
            continue

        vol_raw = row[v_col] if v_col else 0
        try:
            vol_f = float(vol_raw) if pd.notna(vol_raw) else 0.0
            vol_int = max(0, int(round(vol_f))) if math.isfinite(vol_f) else 0
        except (TypeError, ValueError):
            vol_int = 0

        by_date[date_str] = [
            date_str,
            round(o_val, 2),
            round(h_val, 2),
            round(l_val, 2),
            round(c_val, 2),
            vol_int,
        ]

    ordered = [by_date[d] for d in sorted(by_date.keys())]
    return ordered[-MAX_SESSIONS:]


def detect_price_unit(symbols_data: dict[str, dict[str, Any]]) -> str:
    """Detect whether prices are in thousand VND (e.g. 24.5) or VND (e.g. 24500)."""
    closes: list[float] = []
    for entry in symbols_data.values():
        ohlcv = entry.get("ohlcv") or []
        if ohlcv:
            closes.append(float(ohlcv[-1][4]))
    if not closes:
        return "thousand_vnd"
    return "thousand_vnd" if statistics.median(closes) < 1000.0 else "vnd"


def main() -> None:
    parser = argparse.ArgumentParser(description="Fetch OHLCV chart data for IST Signals.")
    parser.add_argument(
        "--symbols",
        type=str,
        default="",
        help="Optional comma-separated list of symbols (e.g. MBB,FPT,SSI) to bypass Supabase lookup.",
    )
    args = parser.parse_args()

    t0 = time.time()
    is_subset_run = bool(args.symbols.strip())
    if is_subset_run:
        symbol_map = parse_cli_symbols(args.symbols)
        logger.info("Loaded %d symbols from --symbols flag", len(symbol_map))
    else:
        symbol_map = fetch_symbols_from_supabase()
        logger.info("Collected %d unique valid symbols from Supabase", len(symbol_map))

    if not symbol_map:
        logger.error("No valid symbols found to fetch; keeping existing %s untouched.", OUTPUT_FILE.name)
        sys.exit(1)

    existing_symbols = load_existing_symbols(OUTPUT_FILE)

    today = now_vn()
    start_str = (today - timedelta(days=LOOKBACK_DAYS)).strftime("%Y-%m-%d")
    end_str = today.strftime("%Y-%m-%d")
    logger.info("Fetching OHLCV from %s to %s (source=%s)...", start_str, end_str, SOURCE)

    market = Market(source=SOURCE)
    fetched_symbols: dict[str, dict[str, Any]] = {}
    failed: list[str] = []

    total = len(symbol_map)
    for idx, (sym, exch) in enumerate(symbol_map.items(), start=1):
        try:
            df = fetch_ohlcv_with_retry(market, sym, start_str, end_str)
            bars = normalize_ohlcv(df)
            if not bars:
                logger.warning("[%d/%d] %s returned 0 valid OHLCV bars; skipped.", idx, total, sym)
                failed.append(sym)
            else:
                fetched_symbols[sym] = {
                    "exchange": exch or "HOSE",
                    "ohlcv": bars,
                }
                logger.info("[%d/%d] %s (%s): %d bars (%s -> %s)", idx, total, sym, exch, len(bars), bars[0][0], bars[-1][0])
        except Exception as exc:
            logger.error("[%d/%d] %s error: %s", idx, total, sym, exc)
            failed.append(sym)

        if idx < total:
            time.sleep(REQUEST_DELAY_SEC)

    success_count = len(fetched_symbols)
    success_ratio = success_count / total if total > 0 else 0.0
    if success_count == 0 or success_ratio < MIN_SUCCESS_RATIO:
        logger.error(
            "ABORT: Only %d/%d symbols succeeded (%.1f%% < %.0f%% minimum). "
            "Existing %s was NOT overwritten.",
            success_count,
            total,
            success_ratio * 100.0,
            MIN_SUCCESS_RATIO * 100.0,
            OUTPUT_FILE.name,
        )
        if failed:
            logger.error("Failed symbols (%d): %s", len(failed), ", ".join(failed))
        sys.exit(1)

    kept_from_cache: list[str] = []
    if is_subset_run:
        symbols_out: dict[str, dict[str, Any]] = dict(existing_symbols)
        symbols_out.update(fetched_symbols)
        for sym in failed:
            if sym in existing_symbols:
                kept_from_cache.append(sym)
        symbols_out = dict(sorted(symbols_out.items()))
    else:
        symbols_out = {}
        for sym in symbol_map:
            if sym in fetched_symbols:
                symbols_out[sym] = fetched_symbols[sym]
            elif sym in existing_symbols:
                symbols_out[sym] = existing_symbols[sym]
                kept_from_cache.append(sym)
        symbols_out = dict(sorted(symbols_out.items()))

    if not symbols_out:
        logger.error("ABORT: Resulting symbols map is empty; existing %s was NOT overwritten.", OUTPUT_FILE.name)
        sys.exit(1)

    payload = {
        "updated_at": now_vn().strftime("%Y-%m-%d %H:%M"),
        "price_unit": detect_price_unit(symbols_out),
        "symbols": symbols_out,
    }

    tmp_file = OUTPUT_FILE.with_suffix(".json.tmp")
    with open(tmp_file, "w", encoding="utf-8", newline="\n") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp_file, OUTPUT_FILE)

    elapsed = time.time() - t0
    size_bytes = OUTPUT_FILE.stat().st_size
    logger.info(
        "DONE in %.1fs | Fresh: %d/%d (%.1f%%) | Kept from cache: %d | Total written: %d | "
        "updated_at=%s | price_unit=%s | Size: %.1f KB (%d bytes)",
        elapsed,
        success_count,
        total,
        success_ratio * 100.0,
        len(kept_from_cache),
        len(symbols_out),
        payload["updated_at"],
        payload["price_unit"],
        size_bytes / 1024.0,
        size_bytes,
    )
    if kept_from_cache:
        logger.warning("Kept previous chart data for %d failed symbols: %s", len(kept_from_cache), ", ".join(kept_from_cache))
    unrecovered = [s for s in failed if s not in kept_from_cache]
    if unrecovered:
        logger.warning("Failed symbols with no cached data (%d): %s", len(unrecovered), ", ".join(unrecovered))


if __name__ == "__main__":
    main()
