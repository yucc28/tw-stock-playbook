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
            "macro": {"status": "caution", "label": "中性偏緊", "summary": "留意美債利率變化", "mode": "manual", "asOfDate": "2026-12-15", "staleAfterDays": 7},
            "valuation": {"status": "caution", "label": "高檔警戒", "summary": "P/B 位於歷史偏高區", "mode": "manual", "asOfDate": "2026-12-15", "staleAfterDays": 7},
            "chips": {"status": "neutral", "label": "法人分歧", "summary": "內資承接外資偏保守", "mode": "manual", "asOfDate": "2026-12-16", "staleAfterDays": 5},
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
