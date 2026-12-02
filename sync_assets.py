import json
import re
import subprocess
from datetime import datetime
from pathlib import Path

SPREADSHEET_ID = "1gr3TgXbRbIK9S8ZS6MzaIJiXADoTSJ5ogphYUvCAHRI"
RANGE_NAME = "工作表1!A1:P55"
OUT_PATH = Path(__file__).resolve().parent / "local_assets_seed.json"


def parse_num(text: str) -> float:
    if not text:
        return 0.0
    cleaned = re.sub(r"[^\d.\-]", "", text.replace(",", ""))
    if not cleaned or cleaned in ("-", "."):
        return 0.0
    return float(cleaned)


def parse_ma_triple(text: str) -> dict:
    parts = [p.strip() for p in text.split("/") if p.strip()]
    if len(parts) == 3:
        return {
            "ma5": parse_num(parts[0]),
            "ma20": parse_num(parts[1]),
            "ma60": parse_num(parts[2]),
        }
    return {"ma5": 0.0, "ma20": 0.0, "ma60": 0.0}


def read_sheet_rows() -> list[list[str]]:
    res = subprocess.run(
        f'gsheets readonly read {SPREADSHEET_ID} "{RANGE_NAME}"',
        capture_output=True,
        text=True,
        encoding="utf-8",
        shell=True,
        check=True,
    )
    rows = []
    for line in res.stdout.splitlines():
        rows.append(line.split("\t"))
    return rows


def find_row(rows: list[list[str]], keyword: str, start: int = 0) -> int:
    for idx in range(start, len(rows)):
        if any(keyword in cell for cell in rows[idx]):
            return idx
    return -1


def parse_assets(rows: list[list[str]]) -> dict:
    # 1. 個人現金流與固定支出 (左側 A-G 欄)
    expense_items = []
    for r in rows[1:7]:
        name = r[0].strip() if len(r) > 0 else ""
        amt = parse_num(r[4]) if len(r) > 4 else 0.0
        if name and amt > 0:
            expense_items.append({"name": name, "amount": round(amt)})

    monthly_expense_total = round(parse_num(rows[7][0])) if len(rows) > 7 else sum(x["amount"] for x in expense_items)
    monthly_salary = round(parse_num(rows[8][4])) if len(rows) > 8 and len(rows[8]) > 4 else 0
    monthly_surplus = round(parse_num(rows[8][6])) if len(rows) > 8 and len(rows[8]) > 6 else (monthly_salary - monthly_expense_total)
    emergency_fund = round(parse_num(rows[10][4])) if len(rows) > 10 and len(rows[10]) > 4 else 0

    # 2. 個人核心持倉 (00685L, 2330)
    idx_hold = find_row(rows, "原始購入")
    holdings = []
    if idx_hold != -1:
        for r in rows[idx_hold + 2 : idx_hold + 6]:
            code = r[0].strip() if len(r) > 0 else ""
            if code in ("00685L", "2330"):
                avg_cost = parse_num(r[1])
                price = parse_num(r[2])
                shares = round(parse_num(r[3]))
                market_val = round(parse_num(r[4]))
                total_cost = round(parse_num(r[5]))
                ma = parse_ma_triple(r[6]) if len(r) > 6 else {"ma5": 0.0, "ma20": 0.0, "ma60": 0.0}
                holdings.append({
                    "code": code,
                    "avgCost": avg_cost,
                    "price": price,
                    "shares": shares,
                    "marketValue": market_val,
                    "totalCost": total_cost,
                    "pnl": market_val - total_cost,
                    "ma": ma,
                })

    # 3. 質押與保險借款
    pledge_loans = []
    idx_pledge = find_row(rows, "未還本金")
    if idx_pledge != -1:
        for r in rows[idx_pledge + 1 : idx_pledge + 6]:
            dt = r[0].strip() if len(r) > 0 else ""
            if re.match(r"\d{4}/\d+/\d+", dt):
                principal = round(parse_num(r[1]))
                interest = round(parse_num(r[4])) if len(r) > 4 else 0
                pledge_loans.append({
                    "date": dt,
                    "type": "股票質押 (3.88%)",
                    "rate": 0.0388,
                    "principal": principal,
                    "annualInterest": interest,
                })

    policy_loans = []
    idx_policy = find_row(rows, "保險借款")
    if idx_policy != -1:
        for r in rows[idx_policy + 1 : idx_policy + 3]:
            dt = r[0].strip() if len(r) > 0 else ""
            if re.match(r"\d{4}/\d+/\d+", dt):
                principal = round(parse_num(r[1]))
                interest = round(parse_num(r[4])) if len(r) > 4 else 0
                policy_loans.append({
                    "date": dt,
                    "type": "保險借款 (3.75%)",
                    "rate": 0.0375,
                    "principal": principal,
                    "annualInterest": interest,
                })

    idx_tot_int = find_row(rows, "年度總利息")
    annual_interest_total = round(parse_num(rows[idx_tot_int][4])) if idx_tot_int != -1 and len(rows[idx_tot_int]) > 4 else 0

    # 4. 共同擔保品與維持率
    idx_margin = find_row(rows, "維持率")
    collateral_items = []
    reported_margin_ratio = 0.0
    reported_collateral_total = 0
    if idx_margin != -1:
        reported_margin_ratio = parse_num(rows[idx_margin + 1][0])
        for r in rows[idx_margin + 2 : idx_margin + 8]:
            code = r[0].strip() if len(r) > 0 else ""
            if code == "總計":
                reported_collateral_total = round(parse_num(r[4]))
                break
            if re.match(r"^[0-9A-Za-z]{4,7}$", code):
                collateral_items.append({
                    "code": code,
                    "owner": "個人" if any(h["code"] == code for h in holdings) else "家人擔保品",
                    "price": parse_num(r[1]),
                    "shares": round(parse_num(r[2])),
                    "value": round(parse_num(r[4])),
                    "weightPct": parse_num(r[6]) if len(r) > 6 else 0.0,
                })

    # 5. 個人總結數字
    def find_summary_val(label: str) -> float:
        idx = find_row(rows, label)
        if idx == -1:
            return 0.0
        for cell in rows[idx][1:]:
            if cell.strip():
                return parse_num(cell)
        return 0.0

    stock_assets = round(find_summary_val("股票總資產"))
    stock_cost = round(find_summary_val("股票總成本"))
    stock_pnl = round(find_summary_val("股票未實現損益"))
    total_debt = round(find_summary_val("總負債"))
    net_worth = round(find_summary_val("真實淨資產"))
    debt_ratio_pct = parse_num(rows[find_row(rows, "負債比")][4]) if find_row(rows, "負債比") != -1 else 0.0

    # 6. 家人被動收入（獨立區隔，不計入個人淨資產）
    grandma_holdings = []
    for r in rows[3:7]:
        if len(r) >= 13 and re.match(r"^[0-9A-Za-z]{4,7}$", r[7].strip()):
            grandma_holdings.append({
                "code": r[7].strip(),
                "avgCost": parse_num(r[8]),
                "price": parse_num(r[9]),
                "shares": round(parse_num(r[10])),
                "marketValue": round(parse_num(r[11])),
                "totalCost": round(parse_num(r[12])),
            })

    grandma_annual_div = 0
    idx_div = find_row(rows, "預計年配息")
    if idx_div != -1:
        for r in rows[idx_div + 1 : idx_div + 5]:
            if len(r) >= 13 and r[7].strip() == "總計":
                grandma_annual_div = round(parse_num(r[12]))

    return {
        "updatedAt": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "sourceSpreadsheetId": SPREADSHEET_ID,
        "cashflow": {
            "monthlySalary": monthly_salary,
            "monthlyExpenseTotal": monthly_expense_total,
            "monthlySurplus": monthly_surplus,
            "emergencyFund": emergency_fund,
            "expenses": expense_items,
        },
        "holdings": holdings,
        "loans": {
            "pledge": pledge_loans,
            "policy": policy_loans,
            "pledgeTotal": sum(x["principal"] for x in pledge_loans),
            "policyTotal": sum(x["principal"] for x in policy_loans),
            "totalDebt": total_debt,
            "annualInterestTotal": annual_interest_total,
        },
        "collateralAndMargin": {
            "maintenanceRatioPct": reported_margin_ratio,
            "totalCollateralValue": reported_collateral_total,
            "items": collateral_items,
        },
        "grandmaPassive": {
            "excludedFromPersonalNetWorth": True,
            "totalPrincipal": 1000000,
            "holdings": grandma_holdings,
            "cashRemaining": round(parse_num(rows[7][11])) if len(rows) > 7 and len(rows[7]) > 11 else 0,
            "estimatedAnnualDividend": grandma_annual_div,
        },
        "summary": {
            "stockAssets": stock_assets,
            "stockCost": stock_cost,
            "stockUnrealizedPnl": stock_pnl,
            "totalDebt": total_debt,
            "netWorth": net_worth,
            "debtRatioPct": debt_ratio_pct,
        },
    }


def main():
    rows = read_sheet_rows()
    payload = parse_assets(rows)

    assert payload["summary"]["totalDebt"] > 0, "Missing totalDebt"
    assert payload["collateralAndMargin"]["maintenanceRatioPct"] > 0, "Missing maintenanceRatioPct"
    assert len(payload["holdings"]) > 0, "Missing holdings"

    OUT_PATH.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Synced successfully -> {OUT_PATH}")
    print(f"Summary: stockAssets={payload['summary']['stockAssets']}, totalDebt={payload['summary']['totalDebt']}, netWorth={payload['summary']['netWorth']}, margin={payload['collateralAndMargin']['maintenanceRatioPct']}%")


if __name__ == "__main__":
    main()
