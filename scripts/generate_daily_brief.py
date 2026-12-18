import calendar
import email.utils
import json
import os
import re
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MACRO_EVENTS_PATH = ROOT / "data" / "macro_events.json"
FOUR_DIM_MANUAL_PATH = ROOT / "data" / "four_dimensions_manual.json"
JSON_OUT = ROOT / "data" / "daily_brief.json"
JS_OUT = ROOT / "daily-brief.js"
TST = timezone(timedelta(hours=8))

SCHEMA_VERSION = "2.0.0"

FIELD_LABEL_MAP = {
    "tradeDate": "早報日期",
    "briefDate": "早報日期",
    "marketAsOfDate": "市場資料基準日",
    "anchorLabel": "基準標的",
    "anchorClose": "基準收盤價",
    "keyLine": "多空關鍵線",
    "firstTargetUp": "第一上檔目標",
    "firstTargetDown": "第一下檔防線",
    "nearestSupport": "最近支撐",
    "nearestResistance": "最近壓力",
    "invalidationLevel": "結構失效防守線",
    "taifexNight": "台指期夜盤",
    "twii": "加權指數",
    "usMarkets": "隔夜美股與匯率",
    "upcomingEvents": "近期事件",
    "newsHeadlines": "焦點新聞",
}

CAMEL_CASE_RE = re.compile(r"\b[a-z]+[A-Z][a-zA-Z0-9]*\b")
SNAKE_CASE_RE = re.compile(r"\b[a-z]+_[a-z]+\b")
DATE_ISO_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

WHITELIST_TOKENS = {
    "0050",
    "00631L",
    "00685L",
    "RSI",
    "MACD",
    "FOMC",
    "ETF",
    "PDF",
    "AI",
    "TWSE",
    "TAIEX",
    "TA-Calc",
}

RSS_QUERIES = [
    ("美股／費半", "美股 費半 OR 台積電 ADR"),
    ("台指期／台股", "台股 台指期 夜盤"),
    ("總經／聯準會", "聯準會 OR 非農 OR CPI 美債"),
]

NEWS_KEYWORDS = [
    ("台積電", 3),
    ("費半", 3),
    ("輝達", 3),
    ("NVIDIA", 3),
    ("台指期", 3),
    ("夜盤", 3),
    ("聯準會", 2.5),
    ("Fed", 2.5),
    ("FOMC", 3),
    ("非農", 2.5),
    ("CPI", 2.5),
    ("美債", 2),
    ("AI", 2),
    ("外資", 2),
]

YAHOO_SYMBOLS = [
    ("^SOX", "費城半導體", "SOX", "點"),
    ("^IXIC", "那斯達克", "IXIC", "點"),
    ("^GSPC", "標普 500", "GSPC", "點"),
    ("TSM", "台積電 ADR", "TSM", "美元"),
    ("TWD=X", "美元兌台幣", "USD/TWD", "元"),
]

TW_ETF_SYMBOLS = [
    ("0050.TW", "元大台灣 50", "0050", "元"),
    ("00631L.TW", "元大台灣 50 正 2", "00631L", "元"),
    ("00685L.TW", "群益臺灣加權正 2", "00685L", "元"),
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
        return {"dif": 0.0, "dea": 0.0, "hist": 0.0, "status": "樣本不足"}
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


def strip_dashes(text: str) -> str:
    if not text:
        return ""
    cleaned = text.replace("—", "：").replace("–", "：")
    cleaned = re.sub(r"\s{2,}", " ", cleaned).strip()
    return cleaned


def _bigrams(text: str) -> set[str]:
    norm = re.sub(r"[\W_]+", "", text.lower())
    if len(norm) < 2:
        return {norm} if norm else set()
    return {norm[i : i + 2] for i in range(len(norm) - 1)}


def _is_similar_title(title_a: str, title_b: str, threshold: float = 0.55) -> bool:
    bg_a = _bigrams(title_a)
    bg_b = _bigrams(title_b)
    if not bg_a or not bg_b:
        return False
    return (len(bg_a & bg_b) / len(bg_a | bg_b)) >= threshold


def _news_age_adjustment(age_hours: float) -> float:
    """新聞時效分數：18 小時內加分，超過 18 小時陡降，超過 24 小時大幅降權。

    2026-12-18 事故中，12/17 06:53 的舊聞（產出時約 22.9 小時）
    靠關鍵字分數排到第一，標題中的舊夜盤點數污染了 AI 摘要。
    """
    if age_hours <= 18:
        return max(0.0, 18.0 - max(0.0, age_hours)) * 0.25
    if age_hours <= 24:
        return -(age_hours - 18.0) * 1.5
    return -9.0 - (age_hours - 24.0) * 0.5


def _select_news_candidates(candidates: list[dict], max_items: int = 5) -> list[dict]:
    """依分數選新聞；24 小時內候選足夠時，完全排除更舊的新聞。"""
    recent_24 = [c for c in candidates if c["ageHours"] <= 24]
    pool = recent_24 if len(recent_24) >= max_items else list(candidates)
    pool.sort(key=lambda x: (x["score"], x["ts"]), reverse=True)

    selected = []
    selected_links = set()
    for tag, _ in RSS_QUERIES:
        for item in [c for c in pool if c["tag"] == tag]:
            if any(_is_similar_title(item["title"], sel["title"]) for sel in selected):
                continue
            selected.append({k: item[k] for k in ("tag", "title", "source", "publishedAt", "link")})
            selected_links.add(item["link"])
            break
    for item in pool:
        if len(selected) >= max_items:
            break
        if item["link"] in selected_links or any(_is_similar_title(item["title"], sel["title"]) for sel in selected):
            continue
        selected.append({k: item[k] for k in ("tag", "title", "source", "publishedAt", "link")})
        selected_links.add(item["link"])
    return selected


def fetch_rss_news(now_tst: datetime, max_items: int = 5) -> list[dict]:
    candidates = []
    for tag, query in RSS_QUERIES:
        url = (
            "https://news.google.com/rss/search?q="
            + urllib.parse.quote(query)
            + "&hl=zh-TW&gl=TW&ceid=TW:zh-Hant"
        )
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=10) as resp:
                xml_bytes = resp.read()
            root = ET.fromstring(xml_bytes)
        except Exception:
            continue

        for item in root.findall("./channel/item"):
            raw_title = (item.findtext("title") or "").strip()
            link = (item.findtext("link") or "").strip()
            pub_raw = (item.findtext("pubDate") or "").strip()
            source = (item.findtext("source") or "").strip()
            if not raw_title or not link or not pub_raw:
                continue
            try:
                dt = email.utils.parsedate_to_datetime(pub_raw)
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone.utc)
                dt_tst = dt.astimezone(TST)
            except Exception:
                continue
            age_hours = (now_tst - dt_tst).total_seconds() / 3600.0
            if age_hours < -2 or age_hours > 72:
                continue
            clean_title = raw_title
            if source and clean_title.endswith(" - " + source):
                clean_title = clean_title[: -len(" - " + source)].strip()
            else:
                clean_title = re.sub(r"\s+-\s+[^-]+$", "", clean_title).strip()
            clean_title = strip_dashes(clean_title)
            source_clean = strip_dashes(source) or "財經媒體"
            if not clean_title:
                continue
            kw_score = sum(w for kw, w in NEWS_KEYWORDS if kw.lower() in clean_title.lower())
            freshness = _news_age_adjustment(age_hours)
            candidates.append({
                "tag": tag,
                "title": clean_title,
                "source": source_clean,
                "publishedAt": dt_tst.strftime("%m/%d %H:%M"),
                "link": link,
                "ageHours": age_hours,
                "score": kw_score + freshness,
                "ts": dt_tst.timestamp(),
            })

    return _select_news_candidates(candidates, max_items=max_items)


def _third_wednesday(year: int, month: int) -> date:
    days_in_month = calendar.monthrange(year, month)[1]
    weds = [date(year, month, d) for d in range(1, days_in_month + 1) if date(year, month, d).weekday() == 2]
    return weds[2]


def _tw_recurring_events(today: date) -> list[dict]:
    events = []
    for offset in (0, 1):
        m = today.month + offset
        y = today.year + (m - 1) // 12
        m = ((m - 1) % 12) + 1
        events.append({
            "date": _third_wednesday(y, m).isoformat(),
            "title": "台指期與選擇權月結算",
            "impact": "high",
            "note": "壓低或拉高結算波動放大，衛星短線降低槓桿",
        })
        events.append({
            "date": date(y, m, 10).isoformat(),
            "title": "台積電與上市櫃月營收公告截止",
            "impact": "medium",
            "note": "檢視權值股營收年增率與 AI 訂單動能",
        })
        events.append({
            "date": date(y, m, 27).isoformat(),
            "title": "國發會景氣對策燈號公布",
            "impact": "medium",
            "note": "核對景氣位置與 0050／正二核心倉位配比",
        })
    return events


def build_upcoming_events(today: date, horizon_days: int = 14) -> list[dict]:
    raw_events = []
    if MACRO_EVENTS_PATH.exists():
        try:
            loaded = json.loads(MACRO_EVENTS_PATH.read_text(encoding="utf-8"))
            if isinstance(loaded, list):
                raw_events.extend(loaded)
        except Exception:
            pass
    raw_events.extend(_tw_recurring_events(today))

    impact_rank = {"high": 0, "medium": 1, "low": 2}
    upcoming = []
    seen_keys = set()
    for ev in raw_events:
        d_str = str(ev.get("date", "")).strip()
        title = strip_dashes(str(ev.get("title", "")).strip())
        if not d_str or not title:
            continue
        try:
            ev_date = date.fromisoformat(d_str)
        except ValueError:
            continue
        days_left = (ev_date - today).days
        if days_left < 0 or days_left > horizon_days:
            continue
        key = (d_str, title)
        if key in seen_keys:
            continue
        seen_keys.add(key)
        impact = ev.get("impact", "medium")
        if impact not in impact_rank:
            impact = "medium"
        upcoming.append({
            "date": d_str,
            "dateLabel": ev_date.strftime("%m/%d"),
            "daysLeft": days_left,
            "countdown": "今日" if days_left == 0 else f"D-{days_left}",
            "title": title,
            "impact": impact,
            "note": strip_dashes(str(ev.get("note", "")).strip()),
        })

    upcoming.sort(key=lambda e: (e["daysLeft"], impact_rank.get(e["impact"], 9), e["title"]))
    return upcoming


def build_radar_v2(anchor_price: float, candidates: list[dict], window_pct: float = 5.0) -> dict:
    """組裝 v2.0.0 雷達結構：嚴格依距離百分比切分 nearLevels (正負 windowPct 內) 與 farLevels。"""
    deduped = []
    # 依優先序保留語意，再依價格排序
    for item in candidates:
        p = round(float(item["price"]))
        if p <= 0:
            continue
        if any(abs(p - d["price"]) < 45 for d in deduped):
            continue
        dist_pct = round(((p - anchor_price) / anchor_price) * 100.0, 2) if anchor_price else 0.0
        lvl_type = "support" if p < anchor_price else "resistance"
        deduped.append({
            "price": p,
            "distancePct": dist_pct,
            "type": lvl_type,
            "title": strip_dashes(item["title"]),
            "meaning": strip_dashes(item["meaning"]),
            "action": strip_dashes(item["action"]),
        })

    within = [lvl for lvl in deduped if abs(lvl["distancePct"]) <= window_pct]
    above = sorted([lvl for lvl in within if lvl["price"] >= anchor_price], key=lambda x: abs(x["distancePct"]))[:3]
    below = sorted([lvl for lvl in within if lvl["price"] < anchor_price], key=lambda x: abs(x["distancePct"]))[:3]
    near_set = {lvl["price"] for lvl in (above + below)}
    near_levels = sorted(above + below, key=lambda x: x["price"])
    far_levels = sorted([lvl for lvl in deduped if lvl["price"] not in near_set], key=lambda x: x["price"])

    return {
        "anchorPrice": round(anchor_price, 2),
        "windowPct": window_pct,
        "nearLevels": near_levels,
        "farLevels": far_levels,
    }


def build_four_dimensions(twii: dict, us_markets: list[dict], market_as_of: str) -> dict:
    manual = {}
    if FOUR_DIM_MANUAL_PATH.exists():
        try:
            manual = json.loads(FOUR_DIM_MANUAL_PATH.read_text(encoding="utf-8"))
        except Exception:
            manual = {}

    rsi14 = float(twii.get("rsi14") or 50.0)
    ma20 = float(twii.get("ma20") or 0.0)
    ma60 = float(twii.get("ma60") or 0.0)
    price = float(twii.get("price") or 0.0)
    macd = twii.get("macd") or {}
    dif = float(macd.get("dif") or 0.0)

    if price >= ma20 and dif > 0:
        tech_status, tech_label = "bullish", "多頭結構"
    elif price >= ma20 or (dif <= 0 and float(macd.get("hist") or 0.0) > 0):
        tech_status, tech_label = "caution", "震盪築底測試"
    elif price >= ma60:
        tech_status, tech_label = "caution", "回測季線防線"
    else:
        tech_status, tech_label = "bearish", "空方弱勢整理"

    tech_summary = (
        f"加權收 {price:,.2f} 點，月線 {ma20:,.0f}、季線 {ma60:,.0f}，"
        f"RSI(14) 為 {rsi14}，MACD 呈{macd.get('status', '整理')}。"
    )

    fx = next((m for m in us_markets if m.get("symbol") == "TWD=X"), None)
    fx_note = f"美元兌台幣 {fx['price']} 元" if fx else "匯率觀察中"

    default_manual = {
        "macro": {
            "status": "caution",
            "label": "中性偏緊（人工校準）",
            "summary": f"總經景氣與利率政策待每月數據更新校準；目前{fx_note}。",
            "mode": "manual",
            "asOfDate": "2026-12-02",
            "staleAfterDays": 7,
        },
        "valuation": {
            "status": "caution",
            "label": "高檔警戒（人工校準）",
            "summary": "大盤估值位階須對照證交所最新每月本益比與淨值比校準。",
            "mode": "manual",
            "asOfDate": "2026-12-02",
            "staleAfterDays": 7,
        },
        "chips": {
            "status": "neutral",
            "label": "法人分歧（人工校準）",
            "summary": "外資期現貨未平倉與上市融資維持率須每日盤後人工核對。",
            "mode": "manual",
            "asOfDate": "2026-12-02",
            "staleAfterDays": 5,
        },
    }

    out = {}
    for k in ("macro", "valuation", "chips"):
        src = manual.get(k) or default_manual[k]
        as_of = src.get("asOfDate", "2026-12-02")
        out[k] = {
            "status": src.get("status", "neutral"),
            "label": strip_dashes(src.get("label", "待校準")),
            "summary": strip_dashes(src.get("summary", "")),
            "mode": "manual",
            "asOfDate": as_of,
            "calibrationDate": src.get("calibrationDate", as_of),
            "source": src.get("source", "人工校準（data/four_dimensions_manual.json）"),
            "staleAfterDays": int(src.get("staleAfterDays", 7)),
        }

    out["technical"] = {
        "status": tech_status,
        "label": tech_label,
        "summary": strip_dashes(tech_summary),
        "mode": "auto",
        "asOfDate": market_as_of,
        "calibrationDate": market_as_of,
        "source": "TA-Calc / Yahoo Finance",
        "staleAfterDays": 3,
    }
    return out
def build_playbook(anchor_close: float, key_line: int, supports: list[int], pressures: list[int], twii: dict, first_up: int, first_down: int) -> dict:
    ma20 = float(twii.get("ma20") or 0.0)
    ma60 = float(twii.get("ma60") or 0.0)
    rsi14 = float(twii.get("rsi14") or 50.0)
    nearest_sup = supports[-1] if supports else first_down
    nearest_res = pressures[0] if pressures else first_up
    inv_price = round(min(nearest_sup, ma20)) if ma20 > 0 and anchor_close >= ma20 else nearest_sup

    if anchor_close >= key_line and rsi14 >= 50:
        regime = "偏多震盪格局（站穩多空關鍵線）"
    elif anchor_close >= ma60:
        regime = "高檔區間換手（關鍵線附近拉鋸）"
    else:
        regime = "空方弱勢整理（反彈遇壓警戒）"

    watch_low = min(nearest_sup, key_line)
    watch_high = max(key_line, round(anchor_close))
    bullets = [
        f"多空分水嶺鎖定 {key_line:,} 點，站穩才看上檔第一目標 {first_up:,} 點。",
        f"高勝率觀察區間為 {watch_low:,} 至 {watch_high:,} 點，不於半空中盲目追價。",
        f"結構失效防守線設於 {inv_price:,} 點，帶量跌破且站不回須依紀律減碼止損。",
    ]

    return {
        "regime": strip_dashes(regime),
        "watchZone": {
            "low": watch_low,
            "high": watch_high,
            "label": "高勝率觀察區",
            "summary": f"回測 {watch_low:,} 至 {watch_high:,} 點止跌收腳再切入，盈虧比須達 2 比 1 以上。",
        },
        "invalidationLevel": {
            "price": inv_price,
            "label": "結構失效防守線",
            "rule": f"若帶量跌破 {inv_price:,} 點且無法於收盤前站回，衛星部位無條件止損、核心檢視降槓桿。",
        },
        "firstTargetUp": {
            "price": first_up,
            "label": "第一上檔目標",
        },
        "summaryBullets": [strip_dashes(b) for b in bullets],
    }


def localize_prompt_context(raw_ctx: dict) -> dict:
    """將送入 AI 摘要的欄位鍵名全面轉為中文對照標籤，從源頭杜絕英文變數外漏。"""
    localized = {}
    for k, v in raw_ctx.items():
        zh_key = FIELD_LABEL_MAP.get(k, k)
        if k == "twii" and isinstance(v, dict):
            localized[zh_key] = {
                "收盤價": v.get("price"),
                "漲跌點數": v.get("change"),
                "漲跌幅百分比": v.get("changePct"),
                "資料日": v.get("date"),
                "月線": v.get("ma20"),
                "季線": v.get("ma60"),
                "RSI指標": v.get("rsi14"),
                "技術狀態": v.get("rsiNote"),
                "MACD狀態": (v.get("macd") or {}).get("status"),
            }
        elif k == "taifexNight" and isinstance(v, dict):
            localized[zh_key] = {
                "名稱": v.get("name"),
                "收盤價": v.get("close"),
                "最高": v.get("high"),
                "最低": v.get("low"),
                "漲跌點數": v.get("diff"),
                "漲跌幅百分比": v.get("diffRate"),
                "資料日": v.get("date"),
                "時間": v.get("time"),
            }
        else:
            localized[zh_key] = v
    return localized


# --- AI 摘要數字守衛 ---
_CN_NUMERAL = "零一二三四五六七八九十百千萬億兩點"
_CN_POINT_RE = re.compile(rf"[{_CN_NUMERAL}]{{2,}}點")
_CN_PCT_RE = re.compile(rf"百分之[{_CN_NUMERAL}]+")
_ARABIC_NUM = r"[+-]?\d[\d,]*(?:\.\d+)?"
_NIGHT_DIFF_RE = re.compile(
    rf"夜盤[^。；，,]{{0,12}}?(大漲|上漲|漲|大跌|下跌|跌)\s*({_ARABIC_NUM})\s*點"
)
_NIGHT_CLOSE_RE = re.compile(
    rf"夜盤收\s*({_ARABIC_NUM})(?:\s*[（(]\s*({_ARABIC_NUM})\s*(?:點|/))?"
)
_TWII_CLOSE_RE = re.compile(
    rf"(?:加權(?:指數)?|大盤)[^。；，,]{{0,10}}?(?:收盤價在|收盤|收|站回|站上)\s*({_ARABIC_NUM})\s*點"
)


def _to_float(text: str) -> float:
    return float(str(text).replace(",", ""))


def _find_repeated_phrase(text: str, min_len: int = 8) -> str | None:
    """偵測同一段文字內重複出現的實質片語。"""
    norm = re.sub(r"[^0-9A-Za-z\u4e00-\u9fff]+", "", text or "")
    seen: dict[str, int] = {}
    for i in range(len(norm) - min_len + 1):
        frag = norm[i : i + min_len]
        if frag.isdigit():
            continue
        if frag in seen and i >= seen[frag] + min_len:
            return frag
        seen.setdefault(frag, i)
    return None


def summary_guard_errors(summary: dict, brief_core: dict) -> list[str]:
    """交叉驗算摘要數字與結構化資料；回傳錯誤清單，空清單代表通過。"""
    errors: list[str] = []
    if not isinstance(summary, dict):
        return ["summary is not an object"]
    texts = [str(c) for c in (summary.get("catalysts") or [])]
    for k in ("coreReminder", "satelliteReminder"):
        if summary.get(k):
            texts.append(str(summary[k]))
    tx = brief_core.get("taifexNight") or {}
    twii = brief_core.get("twii") or {}
    tx_diff = tx.get("diff")
    tx_close = tx.get("close")
    twii_price = twii.get("price")
    for text in texts:
        if _CN_POINT_RE.search(text) or _CN_PCT_RE.search(text):
            errors.append(f"summary uses Chinese-numeral market numbers: {text[:60]}")
        repeated = _find_repeated_phrase(text)
        if repeated:
            errors.append(f"summary repeats phrase '{repeated}': {text[:60]}")
        if tx_diff is not None:
            for direction, num in _NIGHT_DIFF_RE.findall(text):
                claimed = _to_float(num)
                if direction in ("大跌", "下跌", "跌"):
                    claimed = -abs(claimed)
                if abs(claimed - float(tx_diff)) > 0.5:
                    errors.append(
                        f"summary night-session diff {claimed:g} != taifexNight.diff {float(tx_diff):g}"
                    )
        if tx_close is not None:
            for close_num, diff_num in _NIGHT_CLOSE_RE.findall(text):
                if abs(_to_float(close_num) - float(tx_close)) > 0.5:
                    errors.append(
                        f"summary night-session close {_to_float(close_num):g} != taifexNight.close {float(tx_close):g}"
                    )
                if diff_num and tx_diff is not None and abs(_to_float(diff_num) - float(tx_diff)) > 0.5:
                    errors.append(
                        f"summary night-session diff {_to_float(diff_num):g} != taifexNight.diff {float(tx_diff):g}"
                    )
        if twii_price:
            for num in _TWII_CLOSE_RE.findall(text):
                if abs(_to_float(num) - float(twii_price)) > 1.0:
                    errors.append(
                        f"summary TAIEX close {_to_float(num):g} != twii.price {float(twii_price):g}"
                    )
    return errors


def _sanitize_news_title_for_summary(title: str) -> str:
    """規則摘要引用新聞標題前，剝除標題中的漲跌點數宣稱。"""
    cleaned = re.sub(rf"(大漲|上漲|大跌|下跌|漲|跌)\s*{_ARABIC_NUM}\s*點", r"\1", title or "")
    cleaned = re.sub(rf"[{_CN_NUMERAL}]{{2,}}點", "", cleaned)
    return re.sub(r"\s{2,}", " ", cleaned).strip()



def build_rule_summary(brief_core: dict, news: list[dict], events: list[dict]) -> dict:
    us = {m["symbol"]: m for m in brief_core.get("usMarkets", [])}
    sox = us.get("^SOX")
    tsm = us.get("TSM")
    tx = brief_core.get("taifexNight")
    twii = brief_core.get("twii", {})
    key_line = brief_core["keyLine"]
    anchor_close = brief_core["anchorClose"]
    supports = brief_core.get("supports", [])
    first_up = brief_core["firstTargetUp"]

    us_parts = []
    if sox:
        us_parts.append(f"費半 {sox['changePct']:+.2f}%")
    if tsm:
        us_parts.append(f"台積電 ADR {tsm['changePct']:+.2f}%")
    us_text = "、".join(us_parts) if us_parts else "美股數據更新中"

    if tx:
        bias = "站上關鍵線偏強開出" if tx["close"] >= key_line else "位於關鍵線下方震盪觀察"
        cat1 = f"隔夜半導體與夜盤：{us_text}，台指期夜盤收 {int(round(tx['close'])):,}（{tx['diffRate']:+.2f}%），開盤預計{bias}。"
    else:
        cat1 = f"隔夜半導體與現貨：{us_text}，加權前日收 {twii.get('price', 0):,.2f}，盤前以多空關鍵線 {key_line:,} 作為多空分水嶺。"

    ma20 = twii.get("ma20", 0)
    ma60 = twii.get("ma60", 0)
    rsi14 = twii.get("rsi14", 50)
    macd = twii.get("macd", {})
    trend_rel = (
        "站穩月線與季線之上" if anchor_close >= ma20 and anchor_close >= ma60 else
        "站上月線、挑戰季線反壓" if anchor_close >= ma20 and anchor_close < ma60 else
        "守住季線於月線附近換手" if anchor_close >= ma60 else
        "位於月線與季線下方整理"
    )
    cat2 = f"波段與動能結構：大盤{trend_rel}，RSI(14) 為 {rsi14}（{twii.get('rsiNote', '')}），MACD 呈現{macd.get('status', '整理')}。"

    if events and news:
        ev0, nw0 = events[0], news[0]
        cat3 = f"事件與新聞催化：最近焦點為 {ev0['countdown']}（{ev0['dateLabel']}）{ev0['title']}；隔夜焦點新聞追蹤【{nw0['source']}】{_sanitize_news_title_for_summary(nw0['title'])}。"
    elif events:
        ev0 = events[0]
        cat3 = f"事件節點倒數：最近重大節點為 {ev0['countdown']}（{ev0['dateLabel']}）{ev0['title']}（{ev0['note']}）。"
    elif news:
        nw0 = news[0]
        cat3 = f"隔夜新聞脈動：近兩週無重大總經排程，盤前焦點鎖定【{nw0['source']}】{_sanitize_news_title_for_summary(nw0['title'])}。"
    else:
        cat3 = "消息面平靜：近期無重大排程事件，開盤回歸量價與關鍵點位紀律。"

    has_near_high = any(e["impact"] == "high" and e["daysLeft"] <= 3 for e in events)
    if has_near_high:
        near_ev = next(e for e in events if e["impact"] == "high" and e["daysLeft"] <= 3)
        core_rem = f"核心倉（0050／00685L）：因 {near_ev['countdown']} 將面臨「{near_ev['title']}」，維持既定週線部位與整戶維持率緩衝，不在數據公布前追高加槓桿。"
    elif rsi14 >= 70:
        core_rem = "核心倉（0050／00685L）：RSI 進入過熱警戒區，既有部位續抱守月線，新資金暫緩單筆追高並保留現金緩衝。"
    elif anchor_close >= ma20:
        core_rem = f"核心倉（0050／00685L）：價格穩於月線 {ma20:,.0f} 之上，按週線與四維度紀律續抱，等待回測支撐再執行分批。"
    else:
        core_rem = f"核心倉（0050／00685L）：現價低於月線 {ma20:,.0f}，優先檢視維持率安全墊，嚴格分批不搶反彈。"

    nearest_sup = supports[-1] if supports else brief_core["firstTargetDown"]
    sat_rem = f"衛星倉（短線）：早盤緊盯多空關鍵線 {key_line:,}，站穩往第一上檔目標 {first_up:,} 推演；跌破結構支撐 {nearest_sup:,} 則無條件止損。"

    return {
        "mode": "rule",
        "catalysts": [strip_dashes(cat1), strip_dashes(cat2), strip_dashes(cat3)],
        "coreReminder": strip_dashes(core_rem),
        "satelliteReminder": strip_dashes(sat_rem),
    }


def try_gemini_summary(brief_core: dict, news: list[dict], events: list[dict]) -> dict | None:
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        return None

    raw_context = {
        "tradeDate": brief_core["tradeDate"],
        "anchorLabel": brief_core["anchorLabel"],
        "anchorClose": brief_core["anchorClose"],
        "keyLine": brief_core["keyLine"],
        "firstTargetUp": brief_core["firstTargetUp"],
        "nearestSupport": brief_core["supports"][-1] if brief_core.get("supports") else brief_core["firstTargetDown"],
        "taifexNight": brief_core.get("taifexNight"),
        "twii": brief_core.get("twii"),
        "usMarkets": [{"名稱": m["label"], "價格": m["price"], "漲跌幅百分比": m["changePct"]} for m in (brief_core.get("usMarkets") or [])],
        "upcomingEvents": [{"日期": e["date"], "標題": e["title"], "倒數": e["countdown"]} for e in events],
        "newsHeadlines": [{"分類": n["tag"], "來源": n["source"], "發布時間": n.get("publishedAt", ""), "標題": n["title"]} for n in news],
    }
    zh_context = localize_prompt_context(raw_context)

    prompt = (
        "你是專業台股買方盤前分析師。請嚴格根據以下提供的真實 JSON 數據、事件與新聞標題，"
        "產出純繁體中文盤前摘要 JSON。嚴格規定："
        "1. 只能引用 JSON 內實際出現的數字、事件與新聞，絕對不可編造未提供的數值或消息。"
        "2. 禁止使用任何英文駝峰或底線程式碼欄位名（例如禁止出現 nearestSupport、firstTargetUp 等字樣），一律使用中文名稱。"
        "3. 禁止使用任何破折號（包含 — 與 –），改用冒號或頓號分隔。"
        "4. 所有價格、點數與百分比一律使用阿拉伯數字（例如 40,075、+1,538 點、+3.99%），"
        "嚴禁中文數字（例如九三五點、百分之八點六五）。"
        "5. 新聞標題僅供背景參考，嚴禁引用新聞標題中的點數或價格；"
        "夜盤漲跌點數只能使用 JSON 中台指期夜盤的漲跌點數欄位。"
        "6. 同一片語或句子不得重複出現。"
        "7. 回傳格式必須是單一 JSON 物件，欄位為："
        "catalysts（固定 3 條字串陣列，分別涵蓋隔夜美股半導體／夜盤、台股技術結構、近期事件與新聞催化）、"
        "coreReminder（1 句給 0050／00685L 核心長線倉的提醒）、"
        "satelliteReminder（1 句給衛星短線操作關鍵線與目標點位的提醒）。\n\n"
        + json.dumps(zh_context, ensure_ascii=False)
    )

    body = json.dumps({
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {"responseMimeType": "application/json", "temperature": 0.2},
    }).encode("utf-8")
    headers = {"Content-Type": "application/json", "x-goog-api-key": api_key}

    for model in ("gemini-3.5-flash-lite", "gemini-3.8-flash"):
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
        try:
            res = fetch_json(url, data=body, headers=headers, timeout=25)
            text = res["candidates"][0]["content"]["parts"][0]["text"]
            parsed = json.loads(text)
            catalysts = parsed.get("catalysts", [])
            core_rem = parsed.get("coreReminder", "")
            sat_rem = parsed.get("satelliteReminder", "")
            if (
                not isinstance(catalysts, list)
                or len(catalysts) != 3
                or not all(isinstance(c, str) and c.strip() for c in catalysts)
                or not isinstance(core_rem, str) or not core_rem.strip()
                or not isinstance(sat_rem, str) or not sat_rem.strip()
            ):
                continue
            cand = {
                "mode": "gemini",
                "catalysts": [strip_dashes(c) for c in catalysts],
                "coreReminder": strip_dashes(core_rem),
                "satelliteReminder": strip_dashes(sat_rem),
            }
            leaks = find_leaked_tokens("\n".join(cand["catalysts"] + [cand["coreReminder"], cand["satelliteReminder"]]))
            if leaks:
                print(f"Gemini {model} leaked tokens {leaks}, fallback")
                continue
            guard_errors = summary_guard_errors(cand, brief_core)
            if guard_errors:
                print(f"Gemini {model} summary guard failed {guard_errors}, fallback to rule summary")
                continue
            return cand
        except Exception as err:
            msg = str(err).replace(api_key, "[REDACTED]")[:200]
            print(f"Gemini {model} error: {type(err).__name__}: {msg}")
    return None
def find_leaked_tokens(text: str) -> list[str]:
    if not text:
        return []
    hits = []
    for m in CAMEL_CASE_RE.findall(text):
        if m not in WHITELIST_TOKENS:
            hits.append(m)
    for m in SNAKE_CASE_RE.findall(text):
        if m not in WHITELIST_TOKENS:
            hits.append(m)
    return sorted(set(hits))


def _strip_html_for_text_check(html_text: str) -> str:
    no_style = re.sub(r"<style[^>]*>.*?</style>", " ", html_text, flags=re.DOTALL | re.IGNORECASE)
    no_script = re.sub(r"<script[^>]*>.*?</script>", " ", no_style, flags=re.DOTALL | re.IGNORECASE)
    return re.sub(r"<[^>]+>", " ", no_script)


def _collect_user_facing_strings(brief: dict) -> list[str]:
    texts = []
    for k in ("headline", "anchorLabel", "keyLineNote"):
        if brief.get(k):
            texts.append(str(brief[k]))
    meta = brief.get("meta") or {}
    if meta.get("sourceLabel"):
        texts.append(str(meta["sourceLabel"]))
    for m in (brief.get("metrics") or []):
        for k in ("label", "timeframe", "unit", "source"):
            if m.get(k):
                texts.append(str(m[k]))
    for dim in (brief.get("fourDimensions") or {}).values():
        if isinstance(dim, dict):
            for k in ("label", "summary"):
                if dim.get(k):
                    texts.append(str(dim[k]))
    pb = brief.get("playbook") or {}
    if pb.get("regime"):
        texts.append(str(pb["regime"]))
    for bk in ("watchZone", "invalidationLevel", "firstTargetUp"):
        blk = pb.get(bk) or {}
        for k in ("label", "summary", "rule"):
            if blk.get(k):
                texts.append(str(blk[k]))
    for b in (pb.get("summaryBullets") or []):
        texts.append(str(b))
    radar = brief.get("radar") or {}
    for lvl in (radar.get("nearLevels") or []) + (radar.get("farLevels") or []):
        for k in ("title", "meaning", "action"):
            if lvl.get(k):
                texts.append(str(lvl[k]))
    for ev in (brief.get("events") or []):
        for k in ("title", "note", "countdown", "dateLabel"):
            if ev.get(k):
                texts.append(str(ev[k]))
    summ = brief.get("summary") or {}
    for c in (summ.get("catalysts") or []):
        texts.append(str(c))
    for k in ("coreReminder", "satelliteReminder"):
        if summ.get(k):
            texts.append(str(summ[k]))
    for n in (brief.get("news") or []):
        for k in ("tag", "title", "source"):
            if n.get(k):
                texts.append(str(n[k]))
    return texts


def validate_and_sanitize(brief: dict, html_text: str | None = None) -> dict:
    meta = brief.get("meta")
    if not isinstance(meta, dict):
        raise ValueError("Missing required 'meta' object")
    for req_k in ("briefDate", "generatedAt", "marketAsOfDate", "sourceLabel", "pdfPath"):
        if not str(meta.get(req_k, "")).strip():
            raise ValueError(f"Missing meta.{req_k}")
    for dk in ("briefDate", "marketAsOfDate"):
        if not DATE_ISO_RE.match(str(meta[dk])):
            raise ValueError(f"Invalid date format for meta.{dk}: {meta[dk]}")
    brief_date = meta["briefDate"]

    metrics = brief.get("metrics")
    if not isinstance(metrics, list) or not metrics:
        raise ValueError("metrics must be a non-empty list")
    for idx, m in enumerate(metrics):
        for mk in ("id", "label", "ticker", "timeframe", "asOfDate", "source"):
            if not str(m.get(mk, "")).strip():
                raise ValueError(f"metrics[{idx}] missing {mk}")
        if m.get("value") is None:
            raise ValueError(f"metrics[{idx}] missing value")
        if not DATE_ISO_RE.match(str(m["asOfDate"])):
            raise ValueError(f"metrics[{idx}] invalid asOfDate: {m['asOfDate']}")

    dims = brief.get("fourDimensions")
    if not isinstance(dims, dict):
        raise ValueError("Missing fourDimensions")
    for dk in ("macro", "valuation", "chips", "technical"):
        d = dims.get(dk)
        if not isinstance(d, dict):
            raise ValueError(f"Missing fourDimensions.{dk}")
        if d.get("status") not in {"bullish", "neutral", "caution", "bearish"}:
            raise ValueError(f"Invalid status in fourDimensions.{dk}: {d.get('status')}")
        if d.get("mode") not in ("auto", "manual"):
            raise ValueError(f"Invalid mode in fourDimensions.{dk}: {d.get('mode')}")
        if not str(d.get("label", "")).strip() or not str(d.get("summary", "")).strip():
            raise ValueError(f"Empty label/summary in fourDimensions.{dk}")
        if not DATE_ISO_RE.match(str(d.get("asOfDate", ""))):
            raise ValueError(f"Invalid asOfDate in fourDimensions.{dk}: {d.get('asOfDate')}")
        if d.get("mode") == "manual":
            if not str(d.get("source", "")).strip():
                raise ValueError(f"Missing calibration source in fourDimensions.{dk}")
            if not DATE_ISO_RE.match(str(d.get("calibrationDate", ""))):
                raise ValueError(f"Invalid calibrationDate in fourDimensions.{dk}: {d.get('calibrationDate')}")

    pb = brief.get("playbook")
    if not isinstance(pb, dict) or not str(pb.get("regime", "")).strip():
        raise ValueError("Missing playbook.regime")
    if not (pb.get("invalidationLevel") or {}).get("price") or not (pb.get("invalidationLevel") or {}).get("rule"):
        raise ValueError("Missing playbook.invalidationLevel price/rule")
    if not (pb.get("firstTargetUp") or {}).get("price"):
        raise ValueError("Missing playbook.firstTargetUp.price")
    if not (pb.get("summaryBullets") or []):
        raise ValueError("Missing playbook.summaryBullets")

    radar = brief.get("radar")
    if not isinstance(radar, dict) or not radar.get("anchorPrice"):
        raise ValueError("Missing radar.anchorPrice")
    if not isinstance(radar.get("nearLevels"), list) or not isinstance(radar.get("farLevels"), list):
        raise ValueError("radar.nearLevels and farLevels must be lists")

    events = brief.get("events")
    if not isinstance(events, list):
        raise ValueError("events must be a list")
    for idx, ev in enumerate(events):
        ev_date = str(ev.get("date", "")).strip()
        if not DATE_ISO_RE.match(ev_date):
            raise ValueError(f"events[{idx}] invalid date: {ev_date}")
        if ev_date < brief_date:
            raise ValueError(f"Expired event detected in events[{idx}]: {ev_date} < {brief_date} ({ev.get('title')})")

    guard_errors = summary_guard_errors(brief.get("summary") or {}, brief)
    if guard_errors:
        raise ValueError(f"Quality gate blocked inconsistent summary: {guard_errors}")

    tx_day = brief.get("taifexDay")
    tx_day_date = _parse_market_date((tx_day or {}).get("date"))
    market_date = _parse_market_date(meta["marketAsOfDate"])
    twii_obj = brief.get("twii") or {}
    if (
        _is_spot_quote(tx_day)
        and tx_day_date is not None
        and market_date is not None
        and market_date < tx_day_date
        and not twii_obj.get("isStale")
    ):
        raise ValueError(
            f"Market date regression: marketAsOfDate {meta['marketAsOfDate']} "
            f"< taifexDay spot date {tx_day_date.isoformat()} without isStale flag"
        )
    # taifexDay 抓不到時也不能冒充最新：夜盤 session 日期即前一交易日，
    # 基準日落後夜盤日期就必須標 isStale（2026-12-18 重產漏網情境）。
    night_date = _parse_market_date((brief.get("taifexNight") or {}).get("date"))
    brief_date_obj = _parse_market_date(brief_date)
    if (
        night_date is not None
        and brief_date_obj is not None
        and night_date < brief_date_obj
        and market_date is not None
        and market_date < night_date
        and not twii_obj.get("isStale")
    ):
        raise ValueError(
            f"Market date regression: marketAsOfDate {meta['marketAsOfDate']} "
            f"< taifexNight session date {night_date.isoformat()} without isStale flag"
        )

    leaks = []
    for s in _collect_user_facing_strings(brief):
        leaks.extend(find_leaked_tokens(s))
    if html_text:
        leaks.extend(find_leaked_tokens(_strip_html_for_text_check(html_text)))
    if leaks:
        raise ValueError(f"Quality gate blocked leaked variable/code tokens: {sorted(set(leaks))}")
    return brief

def atomic_write_text(target: Path, content: str) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=target.name + ".", suffix=".tmp", dir=str(target.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(content)
        os.replace(tmp_path, target)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


# --- 日期防倒退（Monotonic Guard） ---
def _parse_market_date(value) -> date | None:
    text = str(value or "").strip()
    for fmt in ("%Y-%m-%d", "%Y%m%d"):
        try:
            return datetime.strptime(text, fmt).date()
        except ValueError:
            continue
    return None


def _is_spot_quote(tx_day: dict | None) -> bool:
    if not tx_day:
        return False
    return str(tx_day.get("symbolId", "")).endswith("-S") or "現貨" in str(tx_day.get("name", ""))


def _load_existing_brief() -> dict:
    try:
        if JSON_OUT.exists():
            loaded = json.loads(JSON_OUT.read_text(encoding="utf-8"))
            return loaded if isinstance(loaded, dict) else {}
    except Exception:
        pass
    return {}


def _previous_weekday(reference_date: date) -> date:
    """前一個平日（不含國定假日判斷，僅作無夜盤日期時的預期基準日下限）。"""
    candidate = reference_date - timedelta(days=1)
    while candidate.weekday() >= 5:
        candidate -= timedelta(days=1)
    return candidate


# 回退使用既有 taifexDay 的合理時效：現貨日期須在早報日前 7 個日曆天內
# （涵蓋連假），更舊視為不可信，不拿來補齊。
_EXISTING_SPOT_MAX_AGE_DAYS = 7


def apply_date_monotonic_guard(
    twii_data: dict,
    etf_items: list[dict],
    tx_day: dict | None,
    existing_brief: dict | None = None,
    reference_date: date | None = None,
    tx_night: dict | None = None,
) -> tuple[dict, list[dict], dict]:
    """防止清晨抓到舊 K 棒讓市場基準日倒退。

    順序：(0) 本次 taifexDay 抓不到時，回退既有 daily_brief.json 中較新
    且在合理時效內的 taifexDay 現貨；(1) 期交所現貨日期較新且為已收盤日，
    採其收盤補齊加權日線；(2) 仍比現有早報舊，保留現有較新值並標
    isStale；(3) 補齊後仍落後預期現貨日（夜盤日期所代表的前一交易日，
    無夜盤時以前一平日估計）則標 isStale，不得冒充最新；(4) ETF 比現有
    值舊則保留現有值，落後現貨日期則標 isStale。
    回傳 (twii_data, etf_items, guard_info)，guard_info 含 effectiveTaifexDay
    供呼叫端輸出（回退時為既有現貨，否則為本次抓到的 taifexDay）。
    """
    existing = existing_brief or {}
    info: dict = {
        "twiiIsStale": False,
        "twiiCorrectedFromTaifexDay": False,
        "taifexDayFromExisting": False,
        "effectiveTaifexDay": tx_day,
        "expectedMarketDate": None,
        "etfStaleTickers": [],
    }
    twii_data = dict(twii_data or {})
    bars = [dict(b) for b in (twii_data.get("bars") or [])]
    twii_data["bars"] = bars
    twii_date = _parse_market_date(twii_data.get("lastDate"))
    tx_date = _parse_market_date((tx_day or {}).get("date"))
    existing_twii = existing.get("twii") or {}
    existing_twii_date = _parse_market_date(existing_twii.get("date")) or _parse_market_date(
        (existing.get("meta") or {}).get("marketAsOfDate")
    )

    # 預期現貨日：夜盤 session 日期即前一交易日（夜盤於該日收盤後開盤）；
    # 無夜盤日期時退而以前一平日估計。
    night_date = _parse_market_date((tx_night or {}).get("date"))
    if night_date is not None and (reference_date is None or night_date < reference_date):
        expected_date = night_date
    elif reference_date is not None:
        expected_date = _previous_weekday(reference_date)
    else:
        expected_date = None
    info["expectedMarketDate"] = expected_date.isoformat() if expected_date else None

    # (0) 本次 taifexDay 抓不到（null／非現貨）：回退既有早報的 taifexDay。
    # 2026-12-18 08:30 重產即此情境：舊版 twii 本身停在 12/16，但舊版
    # taifexDay 已有 12/17 現貨，只看舊版 twii 會漏補且不標 stale。
    if not _is_spot_quote(tx_day):
        prev_day = existing.get("taifexDay")
        prev_date = _parse_market_date((prev_day or {}).get("date"))
        if (
            _is_spot_quote(prev_day)
            and prev_date is not None
            and float(prev_day.get("close") or 0) > 0
            and (twii_date is None or prev_date > twii_date)
            and (
                reference_date is None
                or 0 < (reference_date - prev_date).days <= _EXISTING_SPOT_MAX_AGE_DAYS
            )
        ):
            tx_day = dict(prev_day)
            tx_date = prev_date
            info["taifexDayFromExisting"] = True
            info["effectiveTaifexDay"] = tx_day

    # (1) 以期交所現貨收盤補齊較新的加權日線（僅限已收盤的日期，避免盤中誤用）
    if (
        _is_spot_quote(tx_day)
        and tx_date is not None
        and float(tx_day.get("close") or 0) > 0
        and (twii_date is None or tx_date > twii_date)
        and (reference_date is None or tx_date < reference_date)
    ):
        close = float(tx_day["close"])
        ref = float(tx_day.get("ref") or 0)
        high = max(float(tx_day.get("high") or 0), close)
        bar = {"date": tx_date.isoformat(), "open": close, "high": high, "low": close, "close": close}
        if bars and _parse_market_date(bars[-1].get("date")) == tx_date:
            bars[-1] = bar
        else:
            bars.append(bar)
        twii_data.update({
            "price": round(close, 2),
            "change": round(float(tx_day.get("diff") or (close - ref if ref else 0)), 2),
            "changePct": round(float(tx_day.get("diffRate") or 0), 2),
            "lastDate": tx_date.isoformat(),
        })
        twii_date = tx_date
        info["twiiCorrectedFromTaifexDay"] = True

    # (2) 仍比現有早報舊：保留現有較新值並標記延遲，嚴禁開倒車
    if existing_twii_date is not None and (twii_date is None or twii_date < existing_twii_date):
        if existing_twii.get("price"):
            price = float(existing_twii["price"])
            if not bars or _parse_market_date(bars[-1].get("date")) != existing_twii_date:
                bars.append({
                    "date": existing_twii_date.isoformat(),
                    "open": price, "high": price, "low": price, "close": price,
                })
            twii_data.update({
                "price": price,
                "change": float(existing_twii.get("change") or 0),
                "changePct": float(existing_twii.get("changePct") or 0),
                "lastDate": existing_twii_date.isoformat(),
            })
            twii_date = existing_twii_date
        info["twiiIsStale"] = True
    elif twii_date is not None and (
        (tx_date is not None and twii_date < tx_date)
        or (expected_date is not None and twii_date < expected_date)
    ):
        # 無法補齊且落後期交所現貨日／預期前一交易日：明示延遲而非假裝即時。
        # 含 taifexDay 抓不到又無舊版可回退、twii 與舊版同日的漏網情境。
        info["twiiIsStale"] = True

    # (3) ETF：比現有指標舊則保留現有值；落後現貨日期標 isStale
    existing_metrics = {
        str(m.get("ticker")): m for m in (existing.get("metrics") or []) if isinstance(m, dict)
    }
    guarded_etfs = []
    for etf in etf_items or []:
        etf = dict(etf)
        item = dict(etf.get("item") or {})
        etf["item"] = item
        item_date = _parse_market_date(item.get("lastDate"))
        prev = existing_metrics.get(str(etf.get("ticker"))) or {}
        prev_date = _parse_market_date(prev.get("asOfDate"))
        if prev_date is not None and (item_date is None or item_date < prev_date) and prev.get("value") is not None:
            item.update({
                "price": prev["value"],
                "changePct": prev.get("changePct"),
                "lastDate": prev_date.isoformat(),
                "isStale": True,
            })
            item_date = prev_date
            info["etfStaleTickers"].append(etf.get("ticker"))
        elif item_date is not None and (
            (tx_date is not None and item_date < tx_date)
            or (expected_date is not None and item_date < expected_date)
        ):
            item["isStale"] = True
            info["etfStaleTickers"].append(etf.get("ticker"))
        guarded_etfs.append(etf)

    twii_data["isStale"] = info["twiiIsStale"]
    return twii_data, guarded_etfs, info



def build_brief() -> dict:
    now_tst = datetime.now(TST)
    us_markets = []
    for sym, label, ticker, unit in YAHOO_SYMBOLS:
        item = fetch_yahoo_chart(sym)
        us_markets.append({
            "symbol": sym,
            "ticker": ticker,
            "label": label,
            "unit": unit,
            "price": item["price"],
            "change": item["change"],
            "changePct": item["changePct"],
            "date": item["lastDate"],
        })

    twii_data = fetch_yahoo_chart("^TWII")
    etf_items = []
    for sym, label, ticker, unit in TW_ETF_SYMBOLS:
        try:
            it = fetch_yahoo_chart(sym)
            etf_items.append({"ticker": ticker, "label": label, "unit": unit, "item": it})
        except Exception:
            continue

    tx_night = fetch_taifex_tx("1")
    tx_day = fetch_taifex_tx("0")

    twii_data, etf_items, date_guard = apply_date_monotonic_guard(
        twii_data, etf_items, tx_day,
        existing_brief=_load_existing_brief(),
        reference_date=now_tst.date(),
        tx_night=tx_night,
    )
    # 本次 taifexDay 抓不到而回退既有現貨時，輸出也帶回退值，
    # 避免 brief.taifexDay=null 與補齊後的基準日互相矛盾。
    if date_guard.get("effectiveTaifexDay") is not None:
        tx_day = date_guard["effectiveTaifexDay"]

    bars = twii_data["bars"] if twii_data else []
    closes = [b["close"] for b in bars]
    highs = [b["high"] for b in bars]
    lows = [b["low"] for b in bars]

    ma5 = round(sum(closes[-5:]) / 5, 2) if len(closes) >= 5 else 0.0
    ma20 = round(sum(closes[-20:]) / 20, 2) if len(closes) >= 20 else 0.0
    ma60 = round(sum(closes[-60:]) / 60, 2) if len(closes) >= 60 else 0.0
    rsi14 = calc_rsi(closes, 14)
    macd = calc_macd(closes)

    if tx_night and tx_night["close"] > 0 and tx_night["high"] > 0 and tx_night["low"] > 0:
        anchor_high, anchor_low, anchor_close = tx_night["high"], tx_night["low"], tx_night["close"]
        anchor_label = f"{tx_night['name']}夜盤"
    else:
        last_bar = bars[-1]
        anchor_high, anchor_low, anchor_close = last_bar["high"], last_bar["low"], last_bar["close"]
        anchor_label = "加權現貨（夜盤備援）"

    pivot = (anchor_high + anchor_low + anchor_close) / 3.0
    r1, s1 = 2 * pivot - anchor_low, 2 * pivot - anchor_high
    r2, s2 = pivot + (anchor_high - anchor_low), pivot - (anchor_high - anchor_low)
    r3, s3 = anchor_high + 2 * (pivot - anchor_low), anchor_low - 2 * (anchor_high - pivot)

    h20, l20 = (max(highs[-20:]), min(lows[-20:])) if len(highs) >= 20 else (anchor_high, anchor_low)
    h60, l60 = (max(highs[-60:]), min(lows[-60:])) if len(highs) >= 60 else (h20, l20)
    span20, span60 = max(1.0, h20 - l20), max(1.0, h60 - l60)

    candidates = [
        {"price": pivot, "title": "多空關鍵樞軸線", "meaning": "今日盤前多空分水嶺", "action": "站穩偏多操作、跌破轉保守防守"},
        {"price": r1, "title": "樞軸第一壓力", "meaning": "短線強勢突破試金石", "action": "帶量站穩可觀察回測切入"},
        {"price": r2, "title": "樞軸第二壓力（第一上檔目標）", "meaning": "今日多方優先滿足目標", "action": "接近時勿追高，檢視盈虧比"},
        {"price": r3, "title": "樞軸第三壓力", "meaning": "極端強勢擴展區", "action": "達標可分批獲利調節衛星倉"},
        {"price": s1, "title": "樞軸第一支撐", "meaning": "短線回測首道承接區", "action": "觀察 60 分K止跌收腳反應"},
        {"price": s2, "title": "樞軸第二支撐", "meaning": "盤中弱勢防線", "action": "跌破須嚴守衛星止損"},
        {"price": s3, "title": "樞軸第三支撐", "meaning": "極端下殺防守區", "action": "未見止跌結構禁止接刀"},
        {"price": ma20, "title": "20日均線（月線）", "meaning": "波段生命線與成本區", "action": "有效跌破且 3 日站不回啟動減碼"},
        {"price": ma60, "title": "60日均線（季線）", "meaning": "中期法人趨勢防線", "action": "核心倉位重要防守依據"},
        {"price": ma5, "title": "5日均線", "meaning": "短線強弱慣性線", "action": "沿線走強續抱、跌破降溫"},
        {"price": h20, "title": "20日波段前高", "meaning": "近期密集套牢與解套壓區", "action": "觀察是否放量突破轉支撐"},
        {"price": l20, "title": "20日波段前低", "meaning": "近期多方防守底線", "action": "跌破代表短波段結構轉弱"},
        {"price": h60, "title": "60日波段高點", "meaning": "季線級結構壓力", "action": "遠期波段觀察目標"},
        {"price": l60, "title": "60日波段低點", "meaning": "季線級結構支撐", "action": "遠期波段最終防守區"},
        {"price": h20 - span20 * 0.382, "title": "20日斐波 0.382 回撤", "meaning": "強勢回檔首道支撐", "action": "守穩代表多方買盤積極"},
        {"price": h20 - span20 * 0.5, "title": "20日斐波 0.500 中值", "meaning": "多空均衡折衷位置", "action": "配合量縮止跌評估試單"},
        {"price": h20 - span20 * 0.618, "title": "20日斐波 0.618 黃金防線", "meaning": "波段多頭最後支撐防線", "action": "帶量跌破視為結構失效"},
        {"price": l20 + span20 * 1.272, "title": "20日斐波 1.272 擴展", "meaning": "突破前高後第一波段滿足", "action": "衛星短單分批停利區"},
        {"price": l20 + span20 * 1.618, "title": "20日斐波 1.618 擴展", "meaning": "強勢主升滿足目標", "action": "留意高檔背離降槓桿"},
        {"price": h60 - span60 * 0.618, "title": "60日斐波 0.618 黃金防線", "meaning": "大波段關鍵支撐", "action": "核心倉位中線觀察點"},
    ]

    radar = build_radar_v2(anchor_close, candidates, window_pct=5.0)
    all_prices = [x["price"] for x in radar["nearLevels"] + radar["farLevels"]]
    supports_asc = sorted([p for p in all_prices if p < anchor_close])[-10:]
    pressures = sorted([p for p in all_prices if p > anchor_close])[:10]

    key_line = round(pivot)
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

    twii_obj = {
        "price": twii_data["price"] if twii_data else 0,
        "change": twii_data["change"] if twii_data else 0,
        "changePct": twii_data["changePct"] if twii_data else 0,
        "date": twii_data["lastDate"] if twii_data else now_tst.strftime("%Y-%m-%d"),
        "ma5": ma5,
        "ma20": ma20,
        "ma60": ma60,
        "rsi14": rsi14,
        "rsiNote": rsi_note,
        "macd": macd,
        "isStale": bool(date_guard.get("twiiIsStale")),
        "source": (
            "期交所現貨（既有早報回退補齊）" if date_guard.get("taifexDayFromExisting")
            else "期交所現貨（日期防倒退補齊）" if date_guard.get("twiiCorrectedFromTaifexDay")
            else "TWSE / Yahoo Finance"
        ),
    }

    brief_date = now_tst.strftime("%Y-%m-%d")
    market_as_of = twii_obj["date"] or brief_date
    pdf_rel = f"reports/daily/{brief_date}.pdf"

    metrics = [
        {"id": "taiex", "label": "加權指數收盤", "ticker": "TAIEX", "timeframe": "日線", "asOfDate": market_as_of, "value": twii_obj["price"], "unit": "點", "changePct": twii_obj["changePct"], "source": twii_obj["source"], "isStale": twii_obj["isStale"]},
        {"id": "taiex_rsi14", "label": "大盤日線強弱指標", "ticker": "TAIEX", "timeframe": "日線", "asOfDate": market_as_of, "value": rsi14, "unit": "", "changePct": None, "source": "TA-Calc"},
    ]
    if tx_night:
        metrics.append({"id": "tx_night", "label": "台指期夜盤收盤", "ticker": tx_night["symbolId"], "timeframe": "夜盤", "asOfDate": brief_date, "value": round(tx_night["close"]), "unit": "點", "changePct": tx_night["diffRate"], "source": "期交所夜盤"})
    for etf in etf_items:
        it = etf["item"]
        metrics.append({"id": f"etf_{etf['ticker'].lower()}", "label": etf["label"], "ticker": etf["ticker"], "timeframe": "日線", "asOfDate": it["lastDate"] or market_as_of, "value": it["price"], "unit": etf["unit"], "changePct": it["changePct"], "source": "TWSE / Yahoo Finance", "isStale": bool(it.get("isStale"))})
    for m in us_markets:
        metrics.append({"id": f"us_{m['ticker'].lower().replace('/', '_')}", "label": m["label"], "ticker": m["ticker"], "timeframe": "日線", "asOfDate": m["date"] or market_as_of, "value": m["price"], "unit": m["unit"], "changePct": m["changePct"], "source": "Yahoo Finance"})

    four_dims = build_four_dimensions(twii_obj, us_markets, market_as_of)
    playbook = build_playbook(anchor_close, key_line, supports_asc, pressures, twii_obj, first_target_up, first_target_down)

    brief = {
        "schemaVersion": SCHEMA_VERSION,
        "meta": {"briefDate": brief_date, "generatedAt": now_tst.isoformat(timespec="seconds"), "marketAsOfDate": market_as_of, "sourceLabel": "期交所夜盤 / Yahoo Finance / Google News", "pdfPath": pdf_rel},
        "generatedAt": now_tst.strftime("%Y-%m-%d %H:%M:%S TST"),
        "tradeDate": brief_date,
        "headline": strip_dashes(f"{tx_note} ｜ {sox_note}"),
        "anchorLabel": strip_dashes(anchor_label),
        "anchorClose": round(anchor_close, 2),
        "keyLine": key_line,
        "keyLineNote": "站上看多、跌破看空，今日先看這條線守不守得住",
        "supports": supports_asc,
        "pressures": pressures,
        "firstTargetUp": first_target_up,
        "firstTargetDown": first_target_down,
        "taifexNight": tx_night,
        "taifexDay": tx_day,
        "twii": twii_obj,
        "usMarkets": us_markets,
        "metrics": metrics,
        "fourDimensions": four_dims,
        "playbook": playbook,
        "radar": radar,
    }

    news = fetch_rss_news(now_tst, max_items=5)
    upcoming_events = build_upcoming_events(now_tst.date(), horizon_days=14)
    summary = try_gemini_summary(brief, news, upcoming_events) or build_rule_summary(brief, news, upcoming_events)
    guard_errors = summary_guard_errors(summary, brief)
    if guard_errors:
        print(f"Summary guard failed {guard_errors}, downgrading to rule summary")
        summary = build_rule_summary(brief, news, upcoming_events)
    brief["events"] = upcoming_events
    brief["upcomingEvents"] = upcoming_events
    brief["summary"] = summary
    brief["news"] = news
    return brief


def is_brief_fresh_for_today(now_tst: datetime) -> bool:
    if not JSON_OUT.exists():
        return False
    try:
        existing = json.loads(JSON_OUT.read_text(encoding="utf-8"))
        today_str = now_tst.strftime("%Y-%m-%d")
        if existing.get("tradeDate") != today_str:
            return False
        gen_raw = (existing.get("generatedAt") or "").replace(" TST", "").strip()
        gen_dt = datetime.strptime(gen_raw, "%Y-%m-%d %H:%M:%S").replace(tzinfo=TST)
        cutoff = now_tst.replace(hour=5, minute=30, second=0, microsecond=0)
        return gen_dt >= cutoff
    except Exception:
        return False


def main():
    import sys
    skip_if_fresh = "--skip-if-fresh" in sys.argv[1:]
    now_tst = datetime.now(TST)
    if skip_if_fresh and is_brief_fresh_for_today(now_tst):
        print(f"Daily brief for {now_tst.strftime('%Y-%m-%d')} is already fresh (>= 05:30 TST); skipping.")
        return

    from render_brief_a4 import build_a4_html, render_brief_pdf
    brief = build_brief()
    a4_html = build_a4_html(brief)
    validate_and_sanitize(brief, html_text=a4_html)

    atomic_write_text(JSON_OUT, json.dumps(brief, ensure_ascii=False, indent=2) + "\n")
    atomic_write_text(JS_OUT, "window.TW_DAILY_BRIEF = " + json.dumps(brief, ensure_ascii=False, indent=2) + ";\n")
    render_brief_pdf(brief)

    print(f"Generated daily brief v{SCHEMA_VERSION} at {brief['meta']['generatedAt']}")
    print(f"Headline: {brief['headline']}")
    print(f"KeyLine: {brief['keyLine']} | UpTarget: {brief['playbook']['firstTargetUp']['price']} | Invalid: {brief['playbook']['invalidationLevel']['price']}")
    print(f"NearLevels: {len(brief['radar']['nearLevels'])} | FarLevels: {len(brief['radar']['farLevels'])} | Events: {len(brief['events'])}")


if __name__ == "__main__":
    main()