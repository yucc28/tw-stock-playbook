import html
import json
import shutil
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_JSON = ROOT / "data" / "daily_brief.json"
ARCHIVE_DIR = ROOT / "reports" / "daily"
INDEX_PATH = ARCHIVE_DIR / "index.json"


def _esc(val) -> str:
    return html.escape(str(val or ""), quote=True)


def _fmt_num(val, decimals: int = 0) -> str:
    try:
        num = float(val)
        if decimals == 0:
            return f"{int(round(num)):,}"
        return f"{num:,.{decimals}f}"
    except Exception:
        return _esc(val)


def find_browser_bin() -> str | None:
    for name in ("google-chrome", "chromium", "chromium-browser", "chrome", "msedge"):
        path = shutil.which(name)
        if path:
            return path
    for win_path in (
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    ):
        if Path(win_path).exists():
            return win_path
    return None


def build_a4_html(brief: dict) -> str:
    trade_date = _esc(brief.get("tradeDate", ""))
    generated_at = _esc(brief.get("generatedAt", ""))
    headline = _esc(brief.get("headline", ""))
    anchor_label = _esc(brief.get("anchorLabel", ""))
    key_line = _fmt_num(brief.get("keyLine"))
    key_note = _esc(brief.get("keyLineNote", ""))
    pb = brief.get("playbook") or {}
    up_target = _fmt_num((pb.get("firstTargetUp") or {}).get("price") or brief.get("firstTargetUp"))
    inv = pb.get("invalidationLevel") or {}
    down_target = _fmt_num(inv.get("price") or brief.get("firstTargetDown"))

    tx = brief.get("taifexNight") or {}
    if tx:
        diff_val = float(tx.get("diff") or 0)
        rate_val = float(tx.get("diffRate") or 0)
        tx_summary = (
            f"收 {_fmt_num(tx.get('close'))}（{diff_val:+.0f} / {rate_val:+.2f}%）"
            f" · 高 {_fmt_num(tx.get('high'))} / 低 {_fmt_num(tx.get('low'))}"
        )
    else:
        tx_summary = "夜盤資料暫缺（使用加權現貨基準）"

    twii = brief.get("twii") or {}
    macd = twii.get("macd") or {}
    twii_chg = float(twii.get("changePct") or 0)
    twii_summary = (
        f"加權 {_fmt_num(twii.get('price'), 2)}（{twii_chg:+.2f}%）"
        f" · RSI(14) {_esc(twii.get('rsi14'))}（{_esc(twii.get('rsiNote'))}）"
        f" · MACD {_esc(macd.get('status'))}"
    )

    supports_html = "".join(
        f'<span class="chip chip-sup">{_fmt_num(v)}</span>'
        for v in (brief.get("supports") or [])
    )
    pressures_html = "".join(
        f'<span class="chip chip-res">{_fmt_num(v)}</span>'
        for v in (brief.get("pressures") or [])
    )

    us_rows = ""
    for m in (brief.get("usMarkets") or []):
        pct = float(m.get("changePct") or 0)
        cls = "pos" if pct >= 0 else "neg"
        us_rows += (
            "<tr>"
            f"<td>{_esc(m.get('label'))}</td>"
            f'<td class="num">{_fmt_num(m.get("price"), 2)}</td>'
            f'<td class="num {cls}">{pct:+.2f}%</td>'
            f'<td class="num muted">{_esc(m.get("date"))}</td>'
            "</tr>"
        )

    summary = brief.get("summary") or {}
    mode_label = "AI 摘要" if summary.get("mode") == "gemini" else "規則引擎"
    catalysts_html = "".join(
        f"<li>{_esc(c)}</li>" for c in (summary.get("catalysts") or [])
    )
    core_rem = _esc(summary.get("coreReminder", ""))
    sat_rem = _esc(summary.get("satelliteReminder", ""))

    events_html = ""
    for ev in (brief.get("events") or brief.get("upcomingEvents") or [])[:5]:
        events_html += (
            "<li>"
            f'<span class="ev-date">{_esc(ev.get("date"))}</span> '
            f'<span class="ev-title">{_esc(ev.get("title"))}</span>'
            f'<span class="ev-note">：{_esc(ev.get("note") or "")}</span>'
            "</li>"
        )
    if not events_html:
        events_html = '<li class="muted">未來 7 日無重大排程事件</li>'

    news_html = ""
    for n in (brief.get("news") or [])[:5]:
        news_html += (
            "<li>"
            f'<span class="tag">{_esc(n.get("tag"))}</span> '
            f'<span class="news-title">{_esc(n.get("title"))}</span> '
            f'<span class="muted">({_esc(n.get("source"))})</span>'
            "</li>"
        )
    if not news_html:
        news_html = '<li class="muted">暫無隔夜關鍵新聞</li>'

    return f"""<!DOCTYPE html>
<html lang="zh-Hant">
<head>
  <meta charset="UTF-8" />
  <title>台股盤前早報 {trade_date}</title>
  <style>
    @page {{
      size: A4;
      margin: 11mm 13mm;
    }}
    * {{
      box-sizing: border-box;
    }}
    body {{
      margin: 0;
      font-family: "Noto Sans CJK TC", "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", sans-serif;
      color: #182026;
      background: #ffffff;
      font-size: 9.5pt;
      line-height: 1.42;
      font-variant-numeric: tabular-nums;
    }}
    .header {{
      border-bottom: 2px solid #182026;
      padding-bottom: 6px;
      margin-bottom: 10px;
      display: flex;
      justify-content: space-between;
      align-items: flex-end;
      gap: 12px;
    }}
    .header h1 {{
      margin: 0;
      font-size: 15pt;
      letter-spacing: 0.02em;
    }}
    .header-sub {{
      font-size: 8.5pt;
      color: #5c6b77;
      margin-top: 2px;
    }}
    .header-meta {{
      text-align: right;
      font-size: 8.5pt;
      color: #465460;
      white-space: nowrap;
    }}
    .headline-bar {{
      background: #f5f7f9;
      border-left: 3.5px solid #1d4ed8;
      padding: 6px 10px;
      font-weight: 600;
      font-size: 9.5pt;
      margin-bottom: 10px;
    }}
    .hero-grid {{
      display: grid;
      grid-template-columns: 1.25fr 1fr 1fr;
      gap: 8px;
      margin-bottom: 10px;
    }}
    .box {{
      border: 1px solid #d5dce2;
      border-radius: 5px;
      padding: 8px 10px;
      background: #ffffff;
    }}
    .box-accent {{
      border-color: #182026;
      background: #fafbfc;
    }}
    .label {{
      font-size: 8pt;
      color: #5c6b77;
      margin-bottom: 2px;
    }}
    .big-num {{
      font-size: 18pt;
      font-weight: 700;
      line-height: 1.15;
      color: #111827;
    }}
    .mid-num {{
      font-size: 13pt;
      font-weight: 700;
      line-height: 1.2;
    }}
    .pos {{ color: #b91c1c; }}
    .neg {{ color: #15803d; }}
    .muted {{ color: #64748b; }}
    .num {{ font-variant-numeric: tabular-nums; }}
    .metrics-strip {{
      border: 1px solid #e2e8f0;
      border-radius: 5px;
      padding: 6px 10px;
      font-size: 8.6pt;
      margin-bottom: 10px;
      background: #fcfcfd;
    }}
    .cols-2 {{
      display: grid;
      grid-template-columns: 1fr 1.15fr;
      gap: 10px;
      margin-bottom: 10px;
    }}
    .section-title {{
      font-size: 9.5pt;
      font-weight: 700;
      border-bottom: 1px solid #e2e8f0;
      padding-bottom: 3px;
      margin: 0 0 6px 0;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }}
    .chips {{
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      margin-bottom: 8px;
    }}
    .chip {{
      display: inline-block;
      padding: 2px 6px;
      border-radius: 3px;
      font-size: 8.5pt;
      font-weight: 600;
      border: 1px solid #d5dce2;
    }}
    .chip-sup {{
      color: #15803d;
      background: #f0fdf4;
      border-color: #bbf7d0;
    }}
    .chip-res {{
      color: #b91c1c;
      background: #fef2f2;
      border-color: #fecaca;
    }}
    table {{
      width: 100%;
      border-collapse: collapse;
      font-size: 8.4pt;
    }}
    th, td {{
      padding: 3.5px 4px;
      border-bottom: 1px solid #edf2f7;
      text-align: left;
    }}
    th {{
      color: #5c6b77;
      font-weight: 600;
      font-size: 8pt;
    }}
    td.num, th.num {{
      text-align: right;
    }}
    ul {{
      margin: 0;
      padding-left: 16px;
    }}
    li {{
      margin-bottom: 4px;
      font-size: 8.7pt;
    }}
    .reminder-box {{
      margin-top: 7px;
      padding: 6px 8px;
      background: #f8fafc;
      border-radius: 4px;
      border: 1px solid #e2e8f0;
      font-size: 8.5pt;
    }}
    .reminder-box div + div {{
      margin-top: 4px;
      padding-top: 4px;
      border-top: 1px dashed #cbd5e1;
    }}
    .tag {{
      display: inline-block;
      padding: 0 5px;
      border-radius: 3px;
      background: #eff6ff;
      color: #1d4ed8;
      font-size: 7.5pt;
      font-weight: 600;
    }}
    .ev-date {{
      font-weight: 700;
      color: #0f172a;
    }}
    .footer {{
      margin-top: 6px;
      padding-top: 4px;
      border-top: 1px solid #e2e8f0;
      font-size: 7.8pt;
      color: #64748b;
      display: flex;
      justify-content: space-between;
    }}
  </style>
</head>
<body>
  <header class="header">
    <div>
      <h1>台股實戰終端 · 盤前作戰早報</h1>
      <div class="header-sub">{trade_date} · {anchor_label}（A4 每日歸檔版）</div>
    </div>
    <div class="header-meta">產出時間：{generated_at}</div>
  </header>

  <div class="headline-bar">{headline}</div>

  <section class="hero-grid">
    <div class="box box-accent">
      <div class="label">多空關鍵線</div>
      <div class="big-num num">{key_line}</div>
      <div class="label" style="margin-top:3px;margin-bottom:0;">{key_note}</div>
    </div>
    <div class="box">
      <div class="label">第一上檔目標</div>
      <div class="mid-num pos num">{up_target}</div>
      <div class="label" style="margin-top:4px;margin-bottom:0;">站穩關鍵線後優先觀察目標</div>
    </div>
    <div class="box">
      <div class="label">結構失效防守線</div>
      <div class="mid-num neg num">{down_target}</div>
      <div class="label" style="margin-top:4px;margin-bottom:0;">帶量跌破且站不回即執行防守減碼</div>
    </div>
  </section>

  <div class="metrics-strip">
    <strong>台指期夜盤：</strong>{_esc(tx_summary)}<br />
    <strong>大盤技術面：</strong>{_esc(twii_summary)}
  </div>

  <section class="cols-2">
    <div class="box">
      <h2 class="section-title">支撐與壓力點位 · 隔夜美股</h2>
      <div class="label">支撐點位列（由低到高）</div>
      <div class="chips">{supports_html}</div>
      <div class="label">壓力點位列（由近到遠）</div>
      <div class="chips">{pressures_html}</div>
      <table>
        <thead>
          <tr><th>市場</th><th class="num">收盤</th><th class="num">漲跌</th><th class="num">日期</th></tr>
        </thead>
        <tbody>{us_rows}</tbody>
      </table>
    </div>

    <div class="box">
      <h2 class="section-title">
        <span>盤前催化與操作提醒</span>
        <span class="tag">{_esc(mode_label)}</span>
      </h2>
      <ul>{catalysts_html}</ul>
      <div class="reminder-box">
        <div><strong>核心長線倉：</strong>{core_rem}</div>
        <div><strong>衛星短線倉：</strong>{sat_rem}</div>
      </div>
    </div>
  </section>

  <section class="cols-2" style="margin-bottom:4px;">
    <div class="box">
      <h2 class="section-title">近 7 日總經與法說雷達</h2>
      <ul>{events_html}</ul>
    </div>
    <div class="box">
      <h2 class="section-title">隔夜關鍵新聞</h2>
      <ul>{news_html}</ul>
    </div>
  </section>

  <footer class="footer">
    <span>來源：期交所夜盤 / Yahoo Finance / Google News / Gemini 摘要</span>
    <span>yucc28.github.io/tw-stock-playbook</span>
  </footer>
</body>
</html>
"""


def update_archive_index(brief: dict, pdf_rel_path: str) -> list[dict]:
    entries_by_date: dict[str, dict] = {}
    if INDEX_PATH.exists():
        try:
            existing = json.loads(INDEX_PATH.read_text(encoding="utf-8"))
            if isinstance(existing, list):
                for item in existing:
                    td = item.get("tradeDate")
                    rel = item.get("pdfPath")
                    if td and rel and (ROOT / rel).exists():
                        entries_by_date[td] = item
        except Exception:
            pass

    trade_date = brief.get("tradeDate")
    if trade_date:
        entries_by_date[trade_date] = {
            "tradeDate": trade_date,
            "generatedAt": brief.get("generatedAt", ""),
            "headline": brief.get("headline", ""),
            "keyLine": brief.get("keyLine"),
            "anchorClose": brief.get("anchorClose"),
            "pdfPath": pdf_rel_path,
        }

    ordered = sorted(entries_by_date.values(), key=lambda x: x.get("tradeDate", ""), reverse=True)
    INDEX_PATH.write_text(json.dumps(ordered, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return ordered


def render_brief_pdf(brief: dict) -> Path | None:
    trade_date = brief.get("tradeDate")
    if not trade_date:
        raise ValueError("brief missing tradeDate")

    browser = find_browser_bin()
    if not browser:
        raise RuntimeError("No Chromium/Google Chrome binary found to render A4 PDF.")

    ARCHIVE_DIR.mkdir(parents=True, exist_ok=True)
    pdf_path = ARCHIVE_DIR / f"{trade_date}.pdf"
    html_text = build_a4_html(brief)

    with tempfile.NamedTemporaryFile("w", suffix=".html", encoding="utf-8", delete=False) as tmp:
        tmp.write(html_text)
        tmp_html = Path(tmp.name)

    try:
        cmd = [
            browser,
            "--headless",
            "--disable-gpu",
            "--no-sandbox",
            "--disable-dev-shm-usage",
            "--no-pdf-header-footer",
            f"--print-to-pdf={pdf_path}",
            tmp_html.as_uri(),
        ]
        subprocess.run(cmd, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=45)
    finally:
        tmp_html.unlink(missing_ok=True)

    update_archive_index(brief, f"reports/daily/{trade_date}.pdf")
    print(f"Saved A4 PDF archive: {pdf_path.relative_to(ROOT)}")
    return pdf_path


def main():
    brief = json.loads(DEFAULT_JSON.read_text(encoding="utf-8"))
    render_brief_pdf(brief)


if __name__ == "__main__":
    main()
