import copy
import json
import sys
from datetime import date
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import generate_daily_brief as gdb
from render_brief_a4 import build_a4_html


def make_valid_brief(brief_date: str = "2026-12-17") -> dict:
    return {
        "schemaVersion": "2.0.0",
        "meta": {
            "briefDate": brief_date,
            "generatedAt": f"{brief_date}T06:00:00+08:00",
            "marketAsOfDate": "2026-12-16",
            "sourceLabel": "期交所夜盤 / Yahoo Finance / Google News",
            "pdfPath": f"reports/daily/{brief_date}.pdf",
        },
        "generatedAt": f"{brief_date} 06:00:00 TST",
        "tradeDate": brief_date,
        "headline": "台指期夜盤收 37,500（+120 / +0.32%）｜ 費半 +0.85%",
        "anchorLabel": "臺指期近月夜盤",
        "anchorClose": 37500.0,
        "keyLine": 37480,
        "keyLineNote": "站上看多、跌破看空，今日先看這條線守不守得住",
        "supports": [37100, 37320],
        "pressures": [37680, 37950],
        "firstTargetUp": 37950,
        "firstTargetDown": 37100,
        "metrics": [
            {
                "id": "taiex",
                "label": "加權指數收盤",
                "ticker": "TAIEX",
                "timeframe": "日線",
                "asOfDate": "2026-12-16",
                "value": 37420.5,
                "unit": "點",
                "changePct": 0.45,
                "source": "TWSE",
            }
        ],
        "fourDimensions": {
            "macro": {"status": "caution", "label": "中性偏緊", "summary": "留意美債利率變化", "mode": "manual", "asOfDate": "2026-12-15", "calibrationDate": "2026-12-15", "source": "人工校準（測試）", "staleAfterDays": 7},
            "valuation": {"status": "caution", "label": "高檔警戒", "summary": "P/B 位於歷史偏高區", "mode": "manual", "asOfDate": "2026-12-15", "calibrationDate": "2026-12-15", "source": "人工校準（測試）", "staleAfterDays": 7},
            "chips": {"status": "neutral", "label": "法人分歧", "summary": "內資承接外資偏保守", "mode": "manual", "asOfDate": "2026-12-16", "calibrationDate": "2026-12-16", "source": "人工校準（測試）", "staleAfterDays": 5},
            "technical": {"status": "caution", "label": "關鍵線拉鋸", "summary": "站穩月線觀察量能", "mode": "auto", "asOfDate": "2026-12-16", "staleAfterDays": 3},
        },
        "playbook": {
            "regime": "高檔區間換手",
            "watchZone": {"low": 37320, "high": 37500, "label": "高勝率觀察區", "summary": "回測止跌再切入"},
            "invalidationLevel": {"price": 37100, "label": "結構失效防守線", "rule": "跌破且站不回即止損"},
            "firstTargetUp": {"price": 37950, "label": "第一上檔目標"},
            "summaryBullets": ["守穩多空關鍵線再看第一上檔目標。"],
        },
        "radar": gdb.build_radar_v2(
            37500.0,
            [
                {"price": 37100, "title": "月線支撐", "meaning": "波段防線", "action": "跌破減碼"},
                {"price": 37680, "title": "第一壓力", "meaning": "短線反壓", "action": "觀察量能"},
                {"price": 42655, "title": "遠期波段高點", "meaning": "歷史結構壓力", "action": "遠期參考"},
            ],
            window_pct=5.0,
        ),
        "events": [
            {"date": "2026-12-27", "dateLabel": "12/27", "daysLeft": 10, "countdown": "D-10", "title": "國發會景氣對策燈號公布", "impact": "medium", "note": "核對景氣位置"}
        ],
        "summary": {
            "mode": "rule",
            "catalysts": ["隔夜美股半導體偏強", "大盤維持區間整理", "近期事件正常"],
            "coreReminder": "核心倉位依週線持有。",
            "satelliteReminder": "衛星短線守住 37,320 點再看 37,950 點。",
        },
        "news": [{"tag": "台指期／台股", "title": "台積電與 0050 及 00631L 受 RSI 與 MACD 關注", "source": "財經媒體", "publishedAt": "12/17 05:30", "link": "https://example.com"}],
    }


def test_valid_brief_and_pdf_html_pass_gate():
    brief = make_valid_brief()
    html_text = build_a4_html(brief)
    out = gdb.validate_and_sanitize(brief, html_text=html_text)
    assert out["schemaVersion"] == "2.0.0"


def test_blocks_nearest_support_and_camel_or_snake_leak():
    brief = make_valid_brief()
    brief["summary"]["satelliteReminder"] = "若逢回守穩 nearestSupport 37492 點再觀察"
    with pytest.raises(ValueError, match="nearestSupport"):
        gdb.validate_and_sanitize(brief)

    brief2 = make_valid_brief()
    brief2["summary"]["coreReminder"] = "注意 anchor_close 防線"
    with pytest.raises(ValueError, match="anchor_close"):
        gdb.validate_and_sanitize(brief2)


def test_blocks_expired_fomc_event_and_filters_builder():
    upcoming = gdb.build_upcoming_events(date(2026, 12, 17), horizon_days=14)
    assert all(ev["date"] >= "2026-12-17" for ev in upcoming)
    assert not any("2026-12-09" in ev["date"] for ev in upcoming)

    brief = make_valid_brief("2026-12-17")
    brief["events"].append({
        "date": "2026-12-09",
        "dateLabel": "12/09",
        "daysLeft": -8,
        "countdown": "D--8",
        "title": "美國 FOMC 利率決議",
        "impact": "high",
        "note": "已過期測試",
    })
    with pytest.raises(ValueError, match="Expired event"):
        gdb.validate_and_sanitize(brief)


def test_radar_splits_far_levels_above_5_pct():
    brief = make_valid_brief()
    near_prices = [lvl["price"] for lvl in brief["radar"]["nearLevels"]]
    far_prices = [lvl["price"] for lvl in brief["radar"]["farLevels"]]
    assert 37100 in near_prices
    assert 37680 in near_prices
    assert 42655 in far_prices
    assert 42655 not in near_prices


def test_atomic_write_preserves_existing_on_failure(tmp_path):
    target = tmp_path / "daily_brief.json"
    target.write_text('{"ok": true}', encoding="utf-8")
    bad_brief = make_valid_brief()
    bad_brief["summary"]["satelliteReminder"] = "firstTargetUp 38622"
    with pytest.raises(ValueError):
        gdb.validate_and_sanitize(bad_brief)
        gdb.atomic_write_text(target, json.dumps(bad_brief))
    assert target.read_text(encoding="utf-8") == '{"ok": true}'

def test_radar_near_levels_capped_at_3_above_and_3_below():
    anchor = 38000.0
    cands = [
        {"price": 37900, "title": "支1", "meaning": "近支撐", "action": "觀察"},
        {"price": 37750, "title": "支2", "meaning": "次支撐", "action": "觀察"},
        {"price": 37600, "title": "支3", "meaning": "三支撐", "action": "觀察"},
        {"price": 37400, "title": "支4", "meaning": "四支撐", "action": "收合"},
        {"price": 37200, "title": "支5", "meaning": "五支撐", "action": "收合"},
        {"price": 38100, "title": "壓1", "meaning": "近壓力", "action": "觀察"},
        {"price": 38250, "title": "壓2", "meaning": "次壓力", "action": "觀察"},
        {"price": 38400, "title": "壓3", "meaning": "三壓力", "action": "觀察"},
        {"price": 38600, "title": "壓4", "meaning": "四壓力", "action": "收合"},
        {"price": 42655, "title": "遠壓", "meaning": "遠期壓力", "action": "收合"},
    ]
    radar = gdb.build_radar_v2(anchor, cands, window_pct=5.0)
    near = radar["nearLevels"]
    far = radar["farLevels"]
    above = [x for x in near if x["price"] >= anchor]
    below = [x for x in near if x["price"] < anchor]
    assert len(above) <= 3
    assert len(below) <= 3
    assert len(near) <= 6
    assert [x["price"] for x in below] == [37600, 37750, 37900]
    assert [x["price"] for x in above] == [38100, 38250, 38400]
    far_prices = {x["price"] for x in far}
    assert {37200, 37400, 38600, 42655}.issubset(far_prices)


def test_localize_prompt_context_includes_night_diff():
    ctx = gdb.localize_prompt_context({
        "taifexNight": {
            "name": "臺指期017", "close": 40075.0, "high": 40111.0, "low": 38533.0,
            "diff": 1538.0, "diffRate": 3.99, "date": "20261217", "time": "045952",
        }
    })
    night = ctx["台指期夜盤"]
    assert night["漲跌點數"] == 1538.0
    assert night["收盤價"] == 40075.0
    assert night["漲跌幅百分比"] == 3.99


def test_news_age_adjustment_penalises_old_news():
    assert gdb._news_age_adjustment(2) > gdb._news_age_adjustment(17)
    assert gdb._news_age_adjustment(17) > gdb._news_age_adjustment(23)
    assert gdb._news_age_adjustment(23) > gdb._news_age_adjustment(30)
    assert gdb._news_age_adjustment(30) < -9


def test_old_news_headline_does_not_outrank_fresh_news():
    def cand(tag, title, age_hours, kw_score, ts):
        return {
            "tag": tag, "title": title, "source": "測試媒體",
            "publishedAt": "12/17 06:53" if age_hours > 18 else "12/17 23:21",
            "link": f"https://example.com/{ts}", "ageHours": age_hours,
            "score": kw_score + gdb._news_age_adjustment(age_hours), "ts": ts,
        }

    candidates = [
        # 2026-12-18 事故型態：約 22.9 小時舊聞、關鍵字分高、標題含舊點數
        cand("美股／費半", "輝達與台積電ADR強彈 美股全面收紅 台指期夜盤大漲935點", 22.9, 9, 1),
        cand("美股／費半", "美股早盤 費半噴5% 輝達強彈 夜盤收復3萬9", 7.0, 9, 2),
        cand("台指期／台股", "美股4大指數開紅盤 費半飆近5% 台指期夜盤站回39K", 6.5, 9, 3),
        cand("總經／聯準會", "聯準會官員談話 美債殖利率走揚", 5.0, 6.5, 4),
        cand("台指期／台股", "台指期夜盤飆上39K 美股開盤齊揚", 7.1, 6, 5),
        cand("美股／費半", "台積電ADR盤後走勢整理", 8.0, 3, 6),
    ]
    selected = gdb._select_news_candidates(candidates, max_items=5)
    titles = [n["title"] for n in selected]
    assert not any("935" in t for t in titles)
    assert selected[0]["publishedAt"] == "12/17 23:21" or "935" not in selected[0]["title"]


def _core_2026_12_18() -> dict:
    return {
        "taifexNight": {"close": 40075.0, "diff": 1538.0, "diffRate": 3.99},
        "twii": {"price": 38267.23, "date": "2026-12-17", "ma20": 38858.0, "ma60": 43561.0,
                 "rsi14": 38.45, "rsiNote": "空方弱勢區", "macd": {"status": "零軸下偏空整理"}},
        "keyLine": 39573, "anchorClose": 40075.0, "supports": [39035, 39673],
        "firstTargetUp": 41151, "firstTargetDown": 38858,
        "usMarkets": [
            {"symbol": "^SOX", "label": "費城半導體", "price": 10180.03, "changePct": 8.65},
            {"symbol": "TSM", "label": "台積電 ADR", "price": 357.07, "changePct": 7.10},
        ],
    }


def test_summary_guard_blocks_chinese_numerals_and_repetition():
    bad = {"mode": "gemini", "catalysts": [
        "費城半導體大漲百分之八點六五，輝達與台積電ADR強彈，輝達與台積電ADR強彈，帶動台指期夜盤大漲九三五點。",
        "加權收三萬八千二百六十七點。", "近期事件正常。",
    ], "coreReminder": "核心守紀律。", "satelliteReminder": "衛星守關鍵線。"}
    errors = gdb.summary_guard_errors(bad, _core_2026_12_18())
    assert any("Chinese-numeral" in e for e in errors)
    assert any("repeats phrase" in e for e in errors)


def test_summary_guard_cross_checks_arabic_numbers():
    core = _core_2026_12_18()
    wrong = {"catalysts": ["台指期夜盤大漲 935 點，加權收 36,866.52 點。"]}
    errors = gdb.summary_guard_errors(wrong, core)
    assert any("night-session diff 935" in e for e in errors)
    assert any("TAIEX close" in e for e in errors)

    right = {"catalysts": ["台指期夜盤收 40,075（+1,538 / +3.99%），加權收 38,267.23 點。"]}
    assert gdb.summary_guard_errors(right, core) == []


def test_rule_summary_fallback_passes_guard_and_strips_news_points():
    core = _core_2026_12_18()
    news = [{"tag": "美股／費半", "title": "輝達與台積電ADR強彈 台指期夜盤大漲935點",
             "source": "知新聞", "publishedAt": "12/17 06:53", "link": "https://example.com"}]
    events = [{"date": "2026-12-27", "dateLabel": "12/27", "daysLeft": 9, "countdown": "D-9",
               "title": "國發會景氣對策燈號公布", "impact": "medium", "note": "核對景氣位置"}]
    rule = gdb.build_rule_summary(core, news, events)
    assert "935" not in "".join(rule["catalysts"])
    assert gdb.summary_guard_errors(rule, core) == []


def test_validate_blocks_inconsistent_summary():
    brief = make_valid_brief()
    brief["taifexNight"] = {"close": 40075.0, "diff": 1538.0, "diffRate": 3.99}
    brief["twii"] = {"price": 38267.23, "date": "2026-12-17"}
    brief["summary"]["catalysts"][0] = "台指期夜盤大漲 935 點。"
    with pytest.raises(ValueError, match="inconsistent summary"):
        gdb.validate_and_sanitize(brief)


def test_monotonic_guard_corrects_twii_from_taifex_spot():
    twii_data = {"price": 36866.52, "change": 764.46, "changePct": 2.12,
                 "lastDate": "2026-12-16",
                 "bars": [{"date": "2026-12-16", "open": 1, "high": 1, "low": 1, "close": 36866.52}]}
    tx_day = {"symbolId": "TXF-S", "name": "臺指現貨", "close": 38267.23, "ref": 36866.52,
              "diff": 1400.71, "diffRate": 3.8, "high": 38411.45, "date": "20261217"}
    etfs = [{"ticker": "0050", "label": "元大台灣 50", "unit": "元",
             "item": {"price": 86.5, "changePct": 1.76, "lastDate": "2026-12-16"}}]
    out, etf_out, info = gdb.apply_date_monotonic_guard(
        twii_data, etfs, tx_day, existing_brief={}, reference_date=date(2026, 12, 18))
    assert out["price"] == 38267.23
    assert out["lastDate"] == "2026-12-17"
    assert out["bars"][-1]["close"] == 38267.23
    assert info["twiiCorrectedFromTaifexDay"] is True
    assert info["twiiIsStale"] is False
    # ETF 無法由指數推算，落後現貨日期必須明示延遲
    assert etf_out[0]["item"]["isStale"] is True


def test_monotonic_guard_retains_newer_existing_values():
    twii_data = {"price": 36866.52, "change": 764.46, "changePct": 2.12,
                 "lastDate": "2026-12-16",
                 "bars": [{"date": "2026-12-16", "open": 1, "high": 1, "low": 1, "close": 36866.52}]}
    existing = {
        "meta": {"marketAsOfDate": "2026-12-17"},
        "twii": {"price": 38267.23, "change": 1400.71, "changePct": 3.8, "date": "2026-12-17"},
        "metrics": [{"ticker": "0050", "asOfDate": "2026-12-17", "value": 89.0, "changePct": 2.9}],
    }
    etfs = [{"ticker": "0050", "label": "元大台灣 50", "unit": "元",
             "item": {"price": 86.5, "changePct": 1.76, "lastDate": "2026-12-16"}}]
    out, etf_out, info = gdb.apply_date_monotonic_guard(
        twii_data, etfs, None, existing_brief=existing, reference_date=date(2026, 12, 18))
    assert out["price"] == 38267.23
    assert out["lastDate"] == "2026-12-17"
    assert info["twiiIsStale"] is True
    assert etf_out[0]["item"]["price"] == 89.0
    assert etf_out[0]["item"]["lastDate"] == "2026-12-17"
    assert etf_out[0]["item"]["isStale"] is True


def _twii_2026_12_16() -> dict:
    return {"price": 36866.52, "change": 764.46, "changePct": 2.12,
            "lastDate": "2026-12-16",
            "bars": [{"date": "2026-12-16", "open": 1, "high": 1, "low": 1, "close": 36866.52}]}


def _spot_2026_12_17() -> dict:
    return {"symbolId": "TXF-S", "name": "臺指現貨", "close": 38267.23, "ref": 36866.52,
            "diff": 1400.71, "diffRate": 3.8, "high": 38411.45, "date": "20261217"}


def _night_2026_12_17() -> dict:
    return {"symbolId": "TXFA7-M", "name": "臺指期017", "close": 40075.0,
            "diff": 1538.0, "diffRate": 3.99, "date": "20261217", "time": "045952"}


def test_monotonic_guard_falls_back_to_existing_taifex_day():
    # 2026-12-18 08:30 重產漏網型態：本次 taifexDay=null，舊版 twii 停 12/16，
    # 但舊版 taifexDay 已有 12/17 現貨，必須回退補齊而非停在 12/16。
    existing = {
        "meta": {"briefDate": "2026-12-18", "marketAsOfDate": "2026-12-16"},
        "twii": {"price": 36866.52, "change": 764.46, "changePct": 2.12, "date": "2026-12-16"},
        "taifexDay": _spot_2026_12_17(),
    }
    out, _, info = gdb.apply_date_monotonic_guard(
        _twii_2026_12_16(), [], None,
        existing_brief=existing, reference_date=date(2026, 12, 18),
        tx_night=_night_2026_12_17())
    assert out["price"] == 38267.23
    assert out["lastDate"] == "2026-12-17"
    assert info["taifexDayFromExisting"] is True
    assert info["effectiveTaifexDay"]["close"] == 38267.23
    assert info["twiiIsStale"] is False


def test_monotonic_guard_marks_stale_when_no_fallback_available():
    # taifexDay=null 且舊版無 taifexDay 可回退：twii 落後夜盤日必須標 stale，
    # 不得 isStale=false 冒充最新。
    existing = {
        "meta": {"briefDate": "2026-12-18", "marketAsOfDate": "2026-12-16"},
        "twii": {"price": 36866.52, "change": 764.46, "changePct": 2.12, "date": "2026-12-16"},
        "taifexDay": None,
    }
    out, _, info = gdb.apply_date_monotonic_guard(
        _twii_2026_12_16(), [], None,
        existing_brief=existing, reference_date=date(2026, 12, 18),
        tx_night=_night_2026_12_17())
    assert out["lastDate"] == "2026-12-16"
    assert info["expectedMarketDate"] == "2026-12-17"
    assert info["twiiIsStale"] is True
    assert out["isStale"] is True


def test_monotonic_guard_rejects_unreasonably_old_existing_spot():
    # 舊版現貨超過合理時效（早報日前 7 天以上）不得拿來補齊，改標 stale。
    existing = {
        "meta": {"briefDate": "2026-12-10", "marketAsOfDate": "2026-12-09"},
        "twii": {"price": 36000.0, "date": "2026-12-09"},
        "taifexDay": {"symbolId": "TXF-S", "name": "臺指現貨", "close": 36500.0,
                      "diff": 500.0, "diffRate": 1.39, "high": 36600.0, "date": "20261210"},
    }
    out, _, info = gdb.apply_date_monotonic_guard(
        _twii_2026_12_16(), [], None,
        existing_brief=existing, reference_date=date(2026, 12, 18),
        tx_night=_night_2026_12_17())
    assert out["price"] == 36866.52
    assert out["lastDate"] == "2026-12-16"
    assert info["taifexDayFromExisting"] is False
    assert info["twiiIsStale"] is True


def test_monotonic_guard_normal_fresh_data_not_marked_stale():
    twii_data = {"price": 38267.23, "change": 1400.71, "changePct": 3.8,
                 "lastDate": "2026-12-17",
                 "bars": [{"date": "2026-12-17", "open": 1, "high": 1, "low": 1, "close": 38267.23}]}
    out, _, info = gdb.apply_date_monotonic_guard(
        twii_data, [], _spot_2026_12_17(),
        existing_brief={}, reference_date=date(2026, 12, 18),
        tx_night=_night_2026_12_17())
    assert out["lastDate"] == "2026-12-17"
    assert info["twiiIsStale"] is False
    assert info["taifexDayFromExisting"] is False


def test_validate_blocks_stale_market_date_behind_night_session():
    # taifexDay=null 時 gate 仍須擋：基準日落後夜盤 session 日且未標 stale。
    brief = make_valid_brief("2026-12-18")
    brief["taifexDay"] = None
    brief["taifexNight"] = _night_2026_12_17()
    brief["twii"] = {"price": 36866.52, "date": "2026-12-16", "isStale": False}
    with pytest.raises(ValueError, match="taifexNight session date"):
        gdb.validate_and_sanitize(brief)
    brief["twii"]["isStale"] = True
    assert gdb.validate_and_sanitize(brief)["schemaVersion"] == "2.0.0"


def test_validate_blocks_market_date_regression_without_stale_flag():
    brief = make_valid_brief()
    brief["taifexDay"] = {"symbolId": "TXF-S", "name": "臺指現貨", "close": 38267.23, "date": "20261217"}
    brief["twii"] = {"price": 37420.5, "date": "2026-12-16", "isStale": False}
    with pytest.raises(ValueError, match="Market date regression"):
        gdb.validate_and_sanitize(brief)
    brief["twii"]["isStale"] = True
    assert gdb.validate_and_sanitize(brief)["schemaVersion"] == "2.0.0"


def test_manual_dimensions_carry_calibration_source_and_date():
    dims = gdb.build_four_dimensions(
        {"price": 38267.23, "ma20": 38858.0, "ma60": 43561.0, "rsi14": 38.45,
         "macd": {"dif": -1.0, "hist": -1.0, "status": "零軸下偏空整理"}},
        [{"symbol": "TWD=X", "price": 33.11}],
        "2026-12-17",
    )
    for key in ("macro", "valuation", "chips"):
        assert dims[key]["mode"] == "manual"
        assert dims[key]["source"]
        assert dims[key]["calibrationDate"] == dims[key]["asOfDate"]
    assert dims["technical"]["source"]


def test_validate_requires_manual_calibration_source():
    brief = make_valid_brief()
    del brief["fourDimensions"]["macro"]["source"]
    with pytest.raises(ValueError, match="calibration source"):
        gdb.validate_and_sanitize(brief)
