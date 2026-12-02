(function (root) {
  function parseNum(text) {
    if (text === null || text === undefined) return 0;
    const cleaned = String(text).replace(/,/g, "").replace(/[^\d.\-]/g, "");
    if (!cleaned || cleaned === "-" || cleaned === ".") return 0;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : 0;
  }

  function parseMaTriple(text) {
    const parts = String(text || "")
      .split("/")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 3) {
      return {
        ma5: parseNum(parts[0]),
        ma20: parseNum(parts[1]),
        ma60: parseNum(parts[2])
      };
    }
    return { ma5: 0, ma20: 0, ma60: 0 };
  }

  function cellAt(row, idx) {
    if (!Array.isArray(row) || idx >= row.length || row[idx] === undefined || row[idx] === null) {
      return "";
    }
    return String(row[idx]).trim();
  }

  function findRow(rows, keyword, start) {
    const from = start || 0;
    for (let i = from; i < rows.length; i++) {
      const r = rows[i];
      if (!Array.isArray(r)) continue;
      for (let j = 0; j < r.length; j++) {
        if (String(r[j] || "").includes(keyword)) return i;
      }
    }
    return -1;
  }

  function extractSpreadsheetId(input) {
    const raw = String(input || "").trim();
    if (!raw) return "";
    const match = raw.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
    if (match && match[1]) return match[1];
    if (/^[a-zA-Z0-9-_]{20,}$/.test(raw)) return raw;
    return "";
  }

  function parseSheetValues(values, spreadsheetId) {
    const rows = Array.isArray(values) ? values : [];

    // 1. 個人現金流與固定支出 (左側 A 至 G 欄)
    const expenses = [];
    for (let i = 1; i < Math.min(7, rows.length); i++) {
      const name = cellAt(rows[i], 0);
      const amt = parseNum(cellAt(rows[i], 4));
      if (name && amt > 0) {
        expenses.push({ name, amount: Math.round(amt) });
      }
    }
    const monthlyExpenseTotal =
      rows.length > 7 && cellAt(rows[7], 0)
        ? Math.round(parseNum(cellAt(rows[7], 0)))
        : expenses.reduce((s, x) => s + x.amount, 0);
    const monthlySalary = rows.length > 8 ? Math.round(parseNum(cellAt(rows[8], 4))) : 0;
    const monthlySurplus =
      rows.length > 8 && cellAt(rows[8], 6)
        ? Math.round(parseNum(cellAt(rows[8], 6)))
        : monthlySalary - monthlyExpenseTotal;
    const emergencyFund = rows.length > 10 ? Math.round(parseNum(cellAt(rows[10], 4))) : 0;

    // 選填：試算表內的加權指數參照值
    const idxMarket = findRow(rows, "IX0001");
    const marketIndex = idxMarket !== -1 ? parseNum(cellAt(rows[idxMarket], 2)) : 0;

    // 2. 個人核心持倉
    const idxHold = findRow(rows, "原始購入");
    const holdings = [];
    if (idxHold !== -1) {
      for (let i = idxHold + 2; i < Math.min(idxHold + 7, rows.length); i++) {
        const code = cellAt(rows[i], 0);
        if (code === "總計") break;
        if (/^[0-9A-Za-z]{4,7}$/.test(code)) {
          const avgCost = parseNum(cellAt(rows[i], 1));
          const price = parseNum(cellAt(rows[i], 2));
          const shares = Math.round(parseNum(cellAt(rows[i], 3)));
          const marketValue = Math.round(parseNum(cellAt(rows[i], 4)));
          const totalCost = Math.round(parseNum(cellAt(rows[i], 5)));
          const ma = parseMaTriple(cellAt(rows[i], 6));
          holdings.push({
            code,
            avgCost,
            price,
            shares,
            marketValue,
            totalCost,
            pnl: marketValue - totalCost,
            ma
          });
        }
      }
    }

    // 3. 質押與保險借款
    const pledge = [];
    const idxPledge = findRow(rows, "未還本金");
    if (idxPledge !== -1) {
      for (let i = idxPledge + 1; i < Math.min(idxPledge + 8, rows.length); i++) {
        const rowText = (rows[i] || []).join(" ");
        if (rowText.includes("保險借款")) break;
        const dt = cellAt(rows[i], 0);
        if (/^\d{4}\/\d+\/\d+$/.test(dt)) {
          pledge.push({
            date: dt,
            type: "股票質押 (3.88%)",
            rate: 0.0388,
            principal: Math.round(parseNum(cellAt(rows[i], 1))),
            annualInterest: Math.round(parseNum(cellAt(rows[i], 4)))
          });
        }
      }
    }

    const policy = [];
    const idxPolicy = findRow(rows, "保險借款");
    if (idxPolicy !== -1) {
      for (let i = idxPolicy + 1; i < Math.min(idxPolicy + 4, rows.length); i++) {
        const dt = cellAt(rows[i], 0);
        if (/^\d{4}\/\d+\/\d+$/.test(dt)) {
          policy.push({
            date: dt,
            type: "保險借款 (3.75%)",
            rate: 0.0375,
            principal: Math.round(parseNum(cellAt(rows[i], 1))),
            annualInterest: Math.round(parseNum(cellAt(rows[i], 4)))
          });
        }
      }
    }

    const idxTotInt = findRow(rows, "年度總利息");
    const annualInterestTotal = idxTotInt !== -1 ? Math.round(parseNum(cellAt(rows[idxTotInt], 4))) : 0;

    // 4. 共同擔保品與維持率
    const idxMargin = findRow(rows, "維持率");
    const collateralItems = [];
    let maintenanceRatioPct = 0;
    let totalCollateralValue = 0;
    if (idxMargin !== -1) {
      maintenanceRatioPct = parseNum(cellAt(rows[idxMargin + 1], 0));
      for (let i = idxMargin + 2; i < Math.min(idxMargin + 10, rows.length); i++) {
        const code = cellAt(rows[i], 0);
        if (code === "總計") {
          totalCollateralValue = Math.round(parseNum(cellAt(rows[i], 4)));
          break;
        }
        if (/^[0-9A-Za-z]{4,7}$/.test(code)) {
          const isPersonal = holdings.some((h) => h.code === code);
          collateralItems.push({
            code,
            owner: isPersonal ? "個人" : "家人擔保品",
            price: parseNum(cellAt(rows[i], 1)),
            shares: Math.round(parseNum(cellAt(rows[i], 2))),
            value: Math.round(parseNum(cellAt(rows[i], 4))),
            weightPct: parseNum(cellAt(rows[i], 6))
          });
        }
      }
    }

    // 5. 個人總結數字
    function findSummaryVal(label) {
      const idx = findRow(rows, label);
      if (idx === -1) return 0;
      const r = rows[idx] || [];
      for (let j = 1; j < r.length; j++) {
        const c = cellAt(r, j);
        if (c) return parseNum(c);
      }
      return 0;
    }

    const stockAssets = Math.round(findSummaryVal("股票總資產"));
    const stockCost = Math.round(findSummaryVal("股票總成本"));
    const stockUnrealizedPnl = Math.round(findSummaryVal("股票未實現損益"));
    const totalDebt = Math.round(findSummaryVal("總負債"));
    const netWorth = Math.round(findSummaryVal("真實淨資產"));
    const idxDebtRatio = findRow(rows, "負債比");
    const debtRatioPct = idxDebtRatio !== -1 ? parseNum(cellAt(rows[idxDebtRatio], 4)) : 0;

    // 6. 家人被動收入帳戶（獨立區隔，不計入個人淨資產）
    const grandmaHoldings = [];
    for (let i = 3; i < Math.min(7, rows.length); i++) {
      const code = cellAt(rows[i], 7);
      if (/^[0-9A-Za-z]{4,7}$/.test(code)) {
        grandmaHoldings.push({
          code,
          avgCost: parseNum(cellAt(rows[i], 8)),
          price: parseNum(cellAt(rows[i], 9)),
          shares: Math.round(parseNum(cellAt(rows[i], 10))),
          marketValue: Math.round(parseNum(cellAt(rows[i], 11))),
          totalCost: Math.round(parseNum(cellAt(rows[i], 12)))
        });
      }
    }

    let estimatedAnnualDividend = 0;
    const idxDiv = findRow(rows, "預計年配息");
    if (idxDiv !== -1) {
      for (let i = idxDiv + 1; i < Math.min(idxDiv + 6, rows.length); i++) {
        if (cellAt(rows[i], 7) === "總計") {
          estimatedAnnualDividend = Math.round(parseNum(cellAt(rows[i], 12)));
          break;
        }
      }
    }

    const nowStr = new Date().toISOString().slice(0, 19).replace("T", " ");
    const pledgeTotal = pledge.reduce((s, x) => s + x.principal, 0);
    const policyTotal = policy.reduce((s, x) => s + x.principal, 0);

    const idxGrandmaCap = findRow(rows, "總資金");
    let grandmaPrincipal = 0;
    if (idxGrandmaCap !== -1) {
      const capRow = rows[idxGrandmaCap] || [];
      for (let j = 8; j < capRow.length; j++) {
        if (cellAt(capRow, j)) {
          grandmaPrincipal = Math.round(parseNum(cellAt(capRow, j)));
          break;
        }
      }
    }

    return {
      updatedAt: nowStr,
      sourceSpreadsheetId: spreadsheetId || "",
      marketIndex,
      cashflow: {
        monthlySalary,
        monthlyExpenseTotal,
        monthlySurplus,
        emergencyFund,
        expenses
      },
      holdings,
      loans: {
        pledge,
        policy,
        pledgeTotal,
        policyTotal,
        totalDebt,
        annualInterestTotal
      },
      collateralAndMargin: {
        maintenanceRatioPct,
        totalCollateralValue,
        items: collateralItems
      },
      grandmaPassive: {
        excludedFromPersonalNetWorth: true,
        totalPrincipal: grandmaPrincipal,
        holdings: grandmaHoldings,
        cashRemaining: rows.length > 7 ? Math.round(parseNum(cellAt(rows[7], 11))) : 0,
        estimatedAnnualDividend
      },
      summary: {
        stockAssets,
        stockCost,
        stockUnrealizedPnl,
        totalDebt,
        netWorth,
        debtRatioPct
      }
    };
  }

  const api = { parseSheetValues, extractSpreadsheetId };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.TWPlaybookSheetParser = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
