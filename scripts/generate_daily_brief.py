import json
import urllib.parse
import urllib.request
from datetime import datetime, timezone, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
JSON_OUT = ROOT / "data" / "daily_brief.json"
JS_OUT = ROOT / "daily-brief.js"
TST = timezone(timedelta(hours=8))

YAHOO_SYMBOLS = [
    ("^SOX", "費城半導體"),
    ("^IXIC", "那斯達克"),
    ("^GSPC", "標普 500"),
    ("TSM", "台積電 ADR"),
    ("^TWII", "加權指數"),
    ("TWD=X", "美元兌台幣"),
]


def fetch_json(url: str, data: bytes | None = None, headers: dict | None = None, timeout: int = 12):
    req_headers = {"User-Agent": "Mozilla/5.0"}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, data=data, headers=req_headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def fetch_yahoo_chart(symbol: str) -> dict:
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(symbol)}?range=3mo&interval=1d"
    payload = fetch_json(url)
    res = payload["chart"]["result"][0]
    meta = res["meta"]
    q = res["indicators"]["quote"][0]
    bars = []
    timestamps = res.get("timestamp", [])
    opens = q.get("open", [])
    highs = q.get("high", [])
    lows = q.get("low", [])
    closes = q.get("close", [])
    for i in range(len(closes)):
        if closes[i] is None or highs[i] is None or lows[i] is None:
            continue
        dt_str = datetime.fromtimestamp(timestamps[i], tz=TST).strftime("%Y-%m-%d") if i < len(timestamps) else ""
        bars.append({
            "date": dt_str,
            "open": float(opens[i]) if opens[i] is not None else float(closes[i]),
            "high": float(highs[i]),
            "low": float(lows[i]),
            "close": float(closes[i]),
        })
    last_close = bars[-1]["close"] if bars else float(meta.get("regularMarketPrice") or 0)
    prev_close = bars[-2]["close"] if len(bars) >= 2 else float(meta.get("chartPreviousClose") or last_close)
    chg = last_close - prev_close
    pct = (chg / prev_close * 100.0) if prev_close else 0.0
    return {
        "symbol": symbol,
        "price": round(last_close, 2),
        "prevClose": round(prev_close, 2),
        "change": round(chg, 2),
        "changePct": round(pct, 2),
        "lastDate": bars[-1]["date"] if bars else "",
        "bars": bars,
    }


def fetch_taifex_tx(market_type: str) -> dict | None:
    url = "https://mis.taifex.com.tw/futures/api/getQuoteList"
    body = json.dumps({
        "MarketType": market_type,
        "SymbolType": "F",
        "KindID": "1",
        "CID": "TXF",
        "ExpireMonth": "",
        "PageNo": "",
        "SortColumn": "",
        "AscDesc": "A",
    }).encode("utf-8")
    try:
        res = fetch_json(url, data=body, headers={"Content-Type": "application/json"}, timeout=10)
        qlist = res.get("RtData", {}).get("QuoteList", [])
        for item in qlist:
            sid = item.get("SymbolID", "")
            if sid.startswith("TXF") and not sid.endswith("-P") and item.get("CLastPrice"):
                return {
                    "symbolId": sid,
                    "name": item.get("DispCName", "臺指期近月"),
                    "open": float(item.get("COpenPrice") or 0),
                    "high": float(item.get("CHighPrice") or 0),
                    "low": float(item.get("CLowPrice") or 0),
                    "close": float(item.get("CLastPrice") or 0),
                    "ref": float(item.get("CRefPrice") or 0),
                    "diff": float(item.get("CDiff") or 0),
                    "diffRate": float(item.get("CDiffRate") or 0),
                    "volume": int(float(item.get("CTotalVolume") or 0)),
                    "date": item.get("CDate", ""),
                    "time": item.get("CTime", ""),
                }
    except Exception:
        return None
    return None


def calc_ema(values: list[float], period: int) -> list[float]:
    if not values:
        return []
    k = 2.0 / (period + 1)
    ema_list = [values[0]]
    for v in values[1:]:
        ema_list.append(v * k + ema_list[-1] * (1.0 - k))
    return ema_list


def calc_rsi(closes: list[float], period: int = 14) -> float:
    if len(closes) <= period:
        return 50.0
    gains = []
    losses = []
    for i in range(1, len(closes)):
        diff = closes[i] - closes[i - 1]
        gains.append(max(diff, 0.0))
        losses.append(max(-diff, 0.0))
    avg_gain = sum(gains[:period]) / period
    avg_loss = sum(losses[:period]) / period
    for i in range(period, len(gains)):
        avg_gain = (avg_gain * (period - 1) + gains[i]) / period
        avg_loss = (avg_loss * (period - 1) + losses[i]) / period
    if avg_loss == 0:
        return 100.0
    rs = avg_gain / avg_loss
    return round(100.0 - (100.0 / (1.0 + rs)), 2)


def calc_macd(closes: list[float]) -> dict:
    if len(closes) < 30:
        return {"dif": 0.0, "dea": 0.0, "hist": 0.0, "signal": "樣本不足"}
    ema12 = calc_ema(closes, 12)
    ema26 = calc_ema(closes, 26)
    dif_series = [a - b for a, b in zip(ema12, ema26)]
    dea_series = calc_ema(dif_series, 9)
    dif = dif_series[-1]
    dea = dea_series[-1]
    hist = dif - dea
    prev_hist = dif_series[-2] - dea_series[-2]

    if dif > 0 and hist > 0:
        status = "零軸上多方動能擴張" if hist >= prev_hist else "零軸上多方動能收斂"
    elif dif > 0 and hist <= 0:
        status = "零軸上轉弱死亡交叉警戒"
    elif dif <= 0 and hist > 0:
        status = "零軸下反彈黃金交叉"
    else:
        status = "零軸下偏空整理"

    return {
        "dif": round(dif, 2),
        "dea": round(dea, 2),
        "hist": round(hist, 2),
        "status": status,
    }


def dedup_levels(levels: list[int], min_gap: int = 35) -> list[int]:
    sorted_vals = sorted(set(levels))
    kept = []
    for v in sorted_vals:
        if not kept or abs(v - kept[-1]) >= min_gap:
            kept.append(v)
    return kept


def build_brief() -> dict:
    now_tst = datetime.now(TST)
    us_markets = []
    twii_data = None
    for sym, label in YAHOO_SYMBOLS:
        item = fetch_yahoo_chart(sym)
        if sym == "^TWII":
            twii_data = item
        else:
            us_markets.append({
                "symbol": sym,
                "label": label,
                "price": item["price"],
                "change": item["change"],
                "changePct": item["changePct"],
                "date": item["lastDate"],
            })

    tx_night = fetch_taifex_tx("1")
    tx_day = fetch_taifex_tx("0")

    bars = twii_data["bars"] if twii_data else []
    closes = [b["close"] for b in bars]
    highs = [b["high"] for b in bars]
    lows = [b["low"] for b in bars]

    ma5 = round(sum(closes[-5:]) / 5, 2) if len(closes) >= 5 else 0.0
    ma20 = round(sum(closes[-20:]) / 20, 2) if len(closes) >= 20 else 0.0
    ma60 = round(sum(closes[-60:]) / 60, 2) if len(closes) >= 60 else 0.0
    rsi14 = calc_rsi(closes, 14)
    macd = calc_macd(closes)

    # 基準點位優先取台指期夜盤，若期交所 API 暫時無法連線則降級使用加權日 K
    if tx_night and tx_night["close"] > 0 and tx_night["high"] > 0 and tx_night["low"] > 0:
        anchor_high = tx_night["high"]
        anchor_low = tx_night["low"]
        anchor_close = tx_night["close"]
        anchor_label = f"{tx_night['name']}夜盤"
    else:
        last_bar = bars[-1]
        anchor_high = last_bar["high"]
        anchor_low = last_bar["low"]
        anchor_close = last_bar["close"]
        anchor_label = "加權現貨 (夜盤備援)"

    pivot = (anchor_high + anchor_low + anchor_close) / 3.0
    r1 = 2 * pivot - anchor_low
    s1 = 2 * pivot - anchor_high
    r2 = pivot + (anchor_high - anchor_low)
    s2 = pivot - (anchor_high - anchor_low)
    r3 = anchor_high + 2 * (pivot - anchor_low)
    s3 = anchor_low - 2 * (anchor_high - pivot)

    # 20 日與 60 日波段斐波那契
    h20, l20 = (max(highs[-20:]), min(lows[-20:])) if len(highs) >= 20 else (anchor_high, anchor_low)
    h60, l60 = (max(highs[-60:]), min(lows[-60:])) if len(highs) >= 60 else (h20, l20)
    span20 = max(1.0, h20 - l20)
    span60 = max(1.0, h60 - l60)

    fib_candidates = [
        h20 - span20 * 0.382,
        h20 - span20 * 0.5,
        h20 - span20 * 0.618,
        l20 + span20 * 1.272,
        l20 + span20 * 1.618,
        h60 - span60 * 0.382,
        h60 - span60 * 0.5,
        h60 - span60 * 0.618,
        l60 + span60 * 1.272,
        h20,
        l20,
    ]

    raw_levels = [r1, r2, r3, s1, s2, s3, ma5, ma20, ma60] + fib_candidates
    all_levels = dedup_levels([round(x) for x in raw_levels if x > 0], min_gap=45)

    key_line = round(pivot)
    supports = sorted([v for v in all_levels if v < anchor_close], reverse=True)[:10]
    supports_asc = sorted(supports)
    pressures = sorted([v for v in all_levels if v > anchor_close])[:10]

    # 今日往上第一關滿足點：取 Classic R2 與近 3 道壓力中合理之日內目標，另保留波段斐波 1.272
    first_target_up = round(r2) if r2 > anchor_close else (pressures[1] if len(pressures) > 1 else round(r2))
    first_target_down = round(s2) if s2 < anchor_close else (supports_asc[-2] if len(supports_asc) >= 2 else round(s2))

    sox = next((m for m in us_markets if m["symbol"] == "^SOX"), None)
    sox_note = f"費半 {sox['changePct']:+.2f}%" if sox else "費半待更新"
    tx_note = (
        f"台指期夜盤收 {int(round(tx_night['close'])):,}（{tx_night['diff']:+.0f} / {tx_night['diffRate']:+.2f}%）"
        if tx_night
        else f"加權前日收 {twii_data['price']:,.2f}"
    )

    rsi_note = (
        "超買過熱警戒 (>70)" if rsi14 >= 70 else
        "多頭強勢區 (50 至 70)" if rsi14 >= 50 else
        "空方弱勢區 (30 至 50)" if rsi14 >= 30 else
        "超賣反彈觀察 (<30)"
    )

    return {
        "generatedAt": now_tst.strftime("%Y-%m-%d %H:%M:%S TST"),
        "tradeDate": now_tst.strftime("%Y-%m-%d"),
        "headline": f"{tx_note} ｜ {sox_note}",
        "anchorLabel": anchor_label,
        "anchorClose": round(anchor_close, 2),
        "keyLine": key_line,
        "keyLineNote": "站上看多、跌破看空，今日先看這條線守不守得住",
        "supports": supports_asc,
        "pressures": pressures,
        "firstTargetUp": first_target_up,
        "firstTargetDown": first_target_down,
        "taifexNight": tx_night,
        "taifexDay": tx_day,
        "twii": {
            "price": twii_data["price"] if twii_data else 0,
            "change": twii_data["change"] if twii_data else 0,
            "changePct": twii_data["changePct"] if twii_data else 0,
            "date": twii_data["lastDate"] if twii_data else "",
            "ma5": ma5,
            "ma20": ma20,
            "ma60": ma60,
            "rsi14": rsi14,
            "rsiNote": rsi_note,
            "macd": macd,
        },
        "usMarkets": us_markets,
    }


def main():
    brief = build_brief()
    JSON_OUT.parent.mkdir(parents=True, exist_ok=True)
    JSON_OUT.write_text(json.dumps(brief, ensure_ascii=False, indent=2), encoding="utf-8")
    JS_OUT.write_text(
        "window.TW_DAILY_BRIEF = " + json.dumps(brief, ensure_ascii=False, indent=2) + ";\n",
        encoding="utf-8",
    )
    print(f"Generated daily brief at {brief['generatedAt']}")
    print(f"Headline: {brief['headline']}")
    print(f"KeyLine: {brief['keyLine']} | UpTarget: {brief['firstTargetUp']} | RSI14: {brief['twii']['rsi14']} | MACD: {brief['twii']['macd']}")


if __name__ == "__main__":
    main()
