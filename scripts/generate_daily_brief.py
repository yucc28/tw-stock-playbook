import calendar
import email.utils
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MACRO_EVENTS_PATH = ROOT / "data" / "macro_events.json"
JSON_OUT = ROOT / "data" / "daily_brief.json"
JS_OUT = ROOT / "daily-brief.js"
TST = timezone(timedelta(hours=8))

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
    inter = len(bg_a & bg_b)
    union = len(bg_a | bg_b)
    return (inter / union) >= threshold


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
            freshness = max(0.0, 48.0 - max(0.0, age_hours)) * 0.15
            total_score = kw_score + freshness

            candidates.append({
                "tag": tag,
                "title": clean_title,
                "source": source_clean,
                "publishedAt": dt_tst.strftime("%m/%d %H:%M"),
                "link": link,
                "ageHours": age_hours,
                "score": total_score,
                "ts": dt_tst.timestamp(),
            })

    recent_48 = [c for c in candidates if c["ageHours"] <= 48]
    pool = recent_48 if len(recent_48) >= 3 else candidates
    pool.sort(key=lambda x: (x["score"], x["ts"]), reverse=True)

    selected = []
    selected_tags = set()
    # 先從三大主題各挑選 1 則高分不重複新聞，確保美股／台指／總經兼顧
    for tag, _ in RSS_QUERIES:
        tag_items = [c for c in pool if c["tag"] == tag]
        for item in tag_items:
            if any(_is_similar_title(item["title"], s["title"]) for s in selected):
                continue
            selected.append({
                "tag": item["tag"],
                "title": item["title"],
                "source": item["source"],
                "publishedAt": item["publishedAt"],
                "link": item["link"],
            })
            selected_tags.add(item["link"])
            break

    for item in pool:
        if len(selected) >= max_items:
            break
        if item["link"] in selected_tags:
            continue
        if any(_is_similar_title(item["title"], s["title"]) for s in selected):
            continue
        selected.append({
            "tag": item["tag"],
            "title": item["title"],
            "source": item["source"],
            "publishedAt": item["publishedAt"],
            "link": item["link"],
        })
        selected_tags.add(item["link"])
    return selected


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


def build_upcoming_events(today: date, horizon_days: int = 7) -> list[dict]:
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

    # 催化劑 1：隔夜美股半導體與夜盤表現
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

    # 催化劑 2：技術結構與均線動能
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

    # 催化劑 3：近期事件節點與焦點新聞
    if events and news:
        ev0 = events[0]
        nw0 = news[0]
        cat3 = f"事件與新聞催化：最近焦點為 {ev0['countdown']}（{ev0['dateLabel']}）{ev0['title']}；隔夜焦點新聞追蹤【{nw0['source']}】{nw0['title']}。"
    elif events:
        ev0 = events[0]
        cat3 = f"事件節點倒數：最近重大節點為 {ev0['countdown']}（{ev0['dateLabel']}）{ev0['title']}（{ev0['note']}）。"
    elif news:
        nw0 = news[0]
        cat3 = f"隔夜新聞脈動：近 7 日無重大總經排程，盤前焦點鎖定【{nw0['source']}】{nw0['title']}。"
    else:
        cat3 = "消息面平靜：近 7 日無重大排程事件且新聞更新中，開盤回歸量價與關鍵點位紀律。"

    # 雙週期提醒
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
    sat_rem = f"衛星倉（短線）：早盤緊盯關鍵線 {key_line:,}，站穩往第一關滿足點 {first_up:,} 推演；跌破且無力站回則看支撐 {nearest_sup:,} 嚴守停損。"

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

    context_payload = {
        "tradeDate": brief_core["tradeDate"],
        "anchorLabel": brief_core["anchorLabel"],
        "anchorClose": brief_core["anchorClose"],
        "keyLine": brief_core["keyLine"],
        "firstTargetUp": brief_core["firstTargetUp"],
        "nearestSupport": brief_core["supports"][-1] if brief_core.get("supports") else brief_core["firstTargetDown"],
        "taifexNight": brief_core.get("taifexNight"),
        "twii": brief_core.get("twii"),
        "usMarkets": brief_core.get("usMarkets"),
        "upcomingEvents": events,
        "newsHeadlines": [{"tag": n["tag"], "source": n["source"], "title": n["title"]} for n in news],
    }

    prompt = (
        "你是專業台股買方盤前分析師。請嚴格根據以下提供的真實 JSON 數據、事件與新聞標題，"
        "產出繁體中文盤前摘要 JSON。嚴格規定："
        "1. 只能引用 JSON 內實際出現的數字、事件與新聞，絕對不可編造未提供的數值或消息。"
        "2. 禁止使用任何破折號（包含 — 與 –），改用冒號或頓號分隔。"
        "3. 回傳格式必須是單一 JSON 物件，欄位為："
        "catalysts（固定 3 條字串陣列，分別涵蓋隔夜美股半導體／夜盤、台股技術結構、近期事件與新聞催化）、"
        "coreReminder（1 句給 0050／00685L 核心長線倉的提醒）、"
        "satelliteReminder（1 句給衛星短線操作關鍵線與目標點位的提醒）。\n\n"
        + json.dumps(context_payload, ensure_ascii=False)
    )

    body = json.dumps({
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {
            "responseMimeType": "application/json",
            "temperature": 0.2,
        },
    }).encode("utf-8")

    headers = {
        "Content-Type": "application/json",
        "x-goog-api-key": api_key,
    }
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
                print(f"Gemini {model} invalid JSON schema, fallback")
                continue
            print(f"Gemini summary succeeded via {model}")
            return {
                "mode": "gemini",
                "catalysts": [strip_dashes(c) for c in catalysts],
                "coreReminder": strip_dashes(core_rem),
                "satelliteReminder": strip_dashes(sat_rem),
            }
        except urllib.error.HTTPError as err:
            try:
                err_body = err.read().decode("utf-8", errors="replace")[:240]
            except Exception:
                err_body = ""
            err_body = err_body.replace(api_key, "[REDACTED]")
            print(f"Gemini {model} HTTPError {err.code}: {err_body}")
        except Exception as err:
            msg = str(err).replace(api_key, "[REDACTED]")[:240]
            print(f"Gemini {model} error: {type(err).__name__}: {msg}")
    return None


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

    brief = {
        "generatedAt": now_tst.strftime("%Y-%m-%d %H:%M:%S TST"),
        "tradeDate": now_tst.strftime("%Y-%m-%d"),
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

    news = fetch_rss_news(now_tst, max_items=5)
    upcoming_events = build_upcoming_events(now_tst.date(), horizon_days=7)
    summary = try_gemini_summary(brief, news, upcoming_events) or build_rule_summary(brief, news, upcoming_events)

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
    print(f"Events (7d): {len(brief['upcomingEvents'])} | News: {len(brief['news'])} | SummaryMode: {brief['summary']['mode']}")

    from render_brief_a4 import render_brief_pdf

    render_brief_pdf(brief)


if __name__ == "__main__":
    main()
