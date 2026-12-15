(function () {
  const OWNER_EMAIL = "cty0906873007@gmail.com";
  const STORAGE_PLAYBOOK_KEY = "tw_stock_playbook_state_v2";
  const STORAGE_FINANCE_KEY = "tw_stock_playbook_finance_local_v1";
  const STORAGE_SHEET_ID_KEY = "tw_stock_playbook_sheet_id_v1";
  const SESSION_SHEETS_TOKEN_KEY = "tw_playbook_gsheets_token";
  const SESSION_SHEETS_EXP_KEY = "tw_playbook_gsheets_exp";
  const SHEETS_RANGE = "工作表1!A1:P55";
  const THEME_KEY = "twplaybook_theme";
  const data = window.PLAYBOOK_DATA;

  let fbAuth = null;
  let fbDb = null;
  let currentUser = null;
  let isSyncingSheet = false;
  let checklistMode = "weeklyCore";
  let showRubric = false;
  let showLessonModalId = "1-1";
  let lessonSlideIndex = 0;
  let expandedChapterId = null;

  // 壓力測試狀態
  let stressMarketPct = 0;
  let stressExtraRepay = 0;
  let stressBeta2x = true;

  function defaultPlaybookState() {
    const statusMap = {};
    data.curriculum.forEach((ch) => {
      ch.lessons.forEach((l) => {
        statusMap[l.id] = l.defaultStatus || "todo";
      });
    });
    return {
      lessonStatus: statusMap,
      lessonNotes: {},
      reviewLogs: [],
      exerciseAnswers: {},
      updatedAt: null
    };
  }

  function loadLocalPlaybook() {
    const base = defaultPlaybookState();
    try {
      const raw = localStorage.getItem(STORAGE_PLAYBOOK_KEY);
      if (!raw) return base;
      const p = JSON.parse(raw);
      return {
        lessonStatus: Object.assign({}, base.lessonStatus, p.lessonStatus || {}),
        lessonNotes: p.lessonNotes || {},
        reviewLogs: Array.isArray(p.reviewLogs) ? p.reviewLogs : [],
        exerciseAnswers: p.exerciseAnswers || {},
        updatedAt: p.updatedAt || null
      };
    } catch (e) {
      return base;
    }
  }

  function loadLocalFinance() {
    try {
      const raw = localStorage.getItem(STORAGE_FINANCE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  let playbookState = loadLocalPlaybook();
  let financeData = loadLocalFinance();

  function setSyncLabel(text) {
    const el = document.getElementById("sync-status");
    if (el) el.textContent = text;
  }

  function showToast(msg) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.remove("show"), 2400);
  }

  function fmtNTD(n) {
    const num = Math.round(Number(n) || 0);
    return (num < 0 ? "-NT$" : "NT$") + Math.abs(num).toLocaleString("zh-TW");
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      Object.entries(attrs).forEach(([k, v]) => {
        if (k === "className") node.className = v;
        else if (k === "textContent") node.textContent = v;
        else if (k.startsWith("on") && typeof v === "function") {
          node.addEventListener(k.slice(2).toLowerCase(), v);
        } else if (v !== undefined && v !== null) {
          node.setAttribute(k, v);
        }
      });
    }
    if (Array.isArray(children)) {
      children.forEach((c) => {
        if (c != null) node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
      });
    }
    return node;
  }

  function svgEl(tag, attrs, children) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    if (attrs) {
      Object.entries(attrs).forEach(([k, v]) => {
        if (k === "textContent") node.textContent = v;
        else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
      });
    }
    if (Array.isArray(children)) {
      children.forEach((c) => {
        if (c != null) node.appendChild(c);
      });
    }
    return node;
  }

  function recomputeFinanceMetrics(fin) {
    if (!fin) return null;
    const holdings = (fin.holdings || []).map((h) => {
      const mv = Math.round(Number(h.price) * Number(h.shares));
      const tc = Number(h.totalCost) || Math.round(Number(h.avgCost) * Number(h.shares));
      return Object.assign({}, h, { marketValue: mv, totalCost: tc, pnl: mv - tc });
    });

    const stockAssets = holdings.reduce((s, h) => s + h.marketValue, 0);
    const stockCost = holdings.reduce((s, h) => s + h.totalCost, 0);
    const stockUnrealizedPnl = stockAssets - stockCost;

    const pledgeTotal = (fin.loans?.pledge || []).reduce((s, l) => s + Number(l.principal || 0), 0);
    const policyTotal = (fin.loans?.policy || []).reduce((s, l) => s + Number(l.principal || 0), 0);
    const totalDebt = pledgeTotal + policyTotal;

    const emergencyFund = Number(fin.cashflow?.emergencyFund || 0);
    const netWorth = stockAssets + emergencyFund - totalDebt;
    const grossPersonal = stockAssets + emergencyFund;
    const debtRatioPct = grossPersonal > 0 ? Number(((totalDebt / grossPersonal) * 100).toFixed(2)) : 0;

    // 共同擔保品維持率計算（個人槓桿標的 ＋ 家人共同擔保品）
    const holdingPriceMap = {};
    holdings.forEach((h) => { holdingPriceMap[h.code] = h.price; });
    const items = (fin.collateralAndMargin?.items || []).map((c) => {
      const p = holdingPriceMap[c.code] > 0 ? holdingPriceMap[c.code] : Number(c.price);
      const val = Math.round(p * Number(c.shares));
      return Object.assign({}, c, { price: p, value: val });
    });
    const totalCollateralValue = items.reduce((s, c) => s + c.value, 0);
    items.forEach((c) => {
      c.weightPct = totalCollateralValue > 0 ? Number(((c.value / totalCollateralValue) * 100).toFixed(2)) : 0;
    });

    const maintenanceRatioPct = pledgeTotal > 0 ? Number(((totalCollateralValue / pledgeTotal) * 100).toFixed(2)) : 0;

    return Object.assign({}, fin, {
      holdings,
      loans: Object.assign({}, fin.loans, { pledgeTotal, policyTotal, totalDebt }),
      collateralAndMargin: {
        maintenanceRatioPct,
        totalCollateralValue,
        items
      },
      summary: {
        stockAssets,
        stockCost,
        stockUnrealizedPnl,
        totalDebt,
        netWorth,
        debtRatioPct
      }
    });
  }

  function savePlaybook(msg) {
    playbookState.updatedAt = new Date().toISOString();
    try {
      localStorage.setItem(STORAGE_PLAYBOOK_KEY, JSON.stringify(playbookState));
    } catch (e) {}
    updateHud();

    if (fbDb && currentUser) {
      setSyncLabel("雲端同步中");
      fbDb
        .collection("users")
        .doc(currentUser.uid)
        .collection("playbook")
        .doc("state")
        .set(playbookState)
        .then(() => setSyncLabel("雲端已同步"))
        .catch(() => setSyncLabel("本機已存（雲端待權限）"));
    }
    if (msg) showToast(msg);
  }

  function saveFinance(nextFinance, msg) {
    financeData = recomputeFinanceMetrics(nextFinance);
    try {
      localStorage.setItem(STORAGE_FINANCE_KEY, JSON.stringify(financeData));
    } catch (e) {}
    updateHud();

    if (fbDb && currentUser) {
      setSyncLabel("雲端寫入資產");
      fbDb
        .collection("users")
        .doc(currentUser.uid)
        .collection("finance")
        .doc("latest")
        .set(financeData)
        .then(() => {
          setSyncLabel("雲端已同步");
          if (msg) showToast(msg + "（已寫入 Firestore）");
        })
        .catch((err) => {
          setSyncLabel("本機已存（雲端待權限）");
          showToast((msg || "已暫存本機") + "：Firestore 尚未開放或需部署規則 (" + err.code + ")");
        });
    } else if (msg) {
      showToast(msg);
    }
  }

  function updateHud() {
    const all = data.curriculum.flatMap((c) => c.lessons);
    const done = all.filter((l) => playbookState.lessonStatus[l.id] === "done").length;
    const pct = Math.round((done / all.length) * 100);
    document.getElementById("hud-progress-text").textContent = done + "/" + all.length;
    document.getElementById("hud-progress-fill").style.width = pct + "%";

    const badge = document.getElementById("hud-margin-badge");
    if (financeData && (currentUser || financeData.summary)) {
      const m = financeData.collateralAndMargin?.maintenanceRatioPct || 0;
      badge.hidden = false;
      badge.textContent = "維持率 " + m.toFixed(1) + "%";
      badge.style.color = m >= 200 ? "var(--bear)" : m >= 145 ? "var(--amber)" : "var(--bull)";
    } else {
      badge.hidden = true;
    }
  }

  function switchTab(tabId) {
    document.querySelectorAll(".tab-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === tabId);
    });
    document.querySelectorAll(".panel").forEach((p) => {
      p.classList.toggle("active", p.id === "panel-" + tabId);
    });
  }

  function renderAuthArea() {
    const wrap = document.getElementById("auth-area");
    wrap.innerHTML = "";
    if (currentUser) {
      const pill = el("div", { className: "auth-pill" }, [
        currentUser.photoURL
          ? el("img", { className: "avatar", src: currentUser.photoURL, alt: "頭像" })
          : null,
        el("span", { textContent: currentUser.displayName || OWNER_EMAIL }),
        el("button", {
          className: "btn ghost sm",
          type: "button",
          textContent: "登出",
          onClick: () => fbAuth && fbAuth.signOut()
        })
      ]);
      wrap.appendChild(pill);
    } else {
      wrap.appendChild(
        el("button", {
          className: "btn sm",
          id: "btn-login",
          type: "button",
          textContent: "Google 登入",
          onClick: () => signInWithGoogle(false)
        })
      );
    }
  }

  function saveSheetsToken(token) {
    if (!token) return;
    try {
      sessionStorage.setItem(SESSION_SHEETS_TOKEN_KEY, token);
      sessionStorage.setItem(SESSION_SHEETS_EXP_KEY, String(Date.now() + 50 * 60 * 1000));
    } catch (e) {}
  }

  function clearSheetsToken() {
    try {
      sessionStorage.removeItem(SESSION_SHEETS_TOKEN_KEY);
      sessionStorage.removeItem(SESSION_SHEETS_EXP_KEY);
    } catch (e) {}
  }

  function getValidSheetsToken() {
    try {
      const token = sessionStorage.getItem(SESSION_SHEETS_TOKEN_KEY);
      const exp = Number(sessionStorage.getItem(SESSION_SHEETS_EXP_KEY) || 0);
      if (token && Date.now() < exp) return token;
    } catch (e) {}
    return "";
  }

  function getSavedSpreadsheetId() {
    if (financeData?.sourceSpreadsheetId) return financeData.sourceSpreadsheetId;
    try {
      return localStorage.getItem(STORAGE_SHEET_ID_KEY) || "";
    } catch (e) {
      return "";
    }
  }

  function setSavedSpreadsheetId(rawInput) {
    const parser = window.TWPlaybookSheetParser;
    const id = parser ? parser.extractSpreadsheetId(rawInput) : String(rawInput || "").trim();
    if (!id) return "";
    try {
      localStorage.setItem(STORAGE_SHEET_ID_KEY, id);
    } catch (e) {}
    return id;
  }

  function buildGoogleProvider(forceConsent) {
    const provider = new firebase.auth.GoogleAuthProvider();
    provider.addScope("https://www.googleapis.com/auth/spreadsheets.readonly");
    provider.setCustomParameters(forceConsent ? { prompt: "consent select_account" } : { prompt: "select_account" });
    return provider;
  }

  async function signInWithGoogle(forceConsent) {
    if (!fbAuth) {
      showToast("Firebase SDK 未載入或處於離線狀態");
      return null;
    }
    if (location.protocol === "file:") {
      showToast("file:// 本地開啟不支援 Google OAuth 彈窗，請使用線上網址");
      return null;
    }
    try {
      const res = await fbAuth.signInWithPopup(buildGoogleProvider(forceConsent));
      if (res.user && res.user.email !== OWNER_EMAIL) {
        await fbAuth.signOut();
        clearSheetsToken();
        showToast("僅限擁有者帳號登入：" + OWNER_EMAIL);
        return null;
      }
      const token = res.credential?.accessToken || "";
      if (token) saveSheetsToken(token);
      return token;
    } catch (err) {
      showToast("登入未完成：" + (err.message || err.code));
      return null;
    }
  }

  async function syncFromGoogleSheets(options) {
    const opts = options || {};
    const interactive = opts.interactive !== false;
    const parser = window.TWPlaybookSheetParser;
    if (!parser) {
      showToast("試算表解析模組尚未載入");
      return false;
    }

    const sheetId = opts.spreadsheetId || getSavedSpreadsheetId();
    if (!sheetId) {
      if (interactive) showToast("請先貼上你的 Google 試算表網址或 ID");
      return false;
    }

    let token = getValidSheetsToken();
    if (!token) {
      if (!interactive) return false;
      token = await signInWithGoogle(false);
      if (!token) return false;
    }

    isSyncingSheet = true;
    setSyncLabel("擷取試算表中");
    renderAssets();

    try {
      const apiUrl =
        "https://sheets.googleapis.com/v4/spreadsheets/" +
        encodeURIComponent(sheetId) +
        "/values/" +
        encodeURIComponent(SHEETS_RANGE);

      let resp = await fetch(apiUrl, {
        headers: { Authorization: "Bearer " + token }
      });

      if ((resp.status === 401 || resp.status === 403) && interactive) {
        clearSheetsToken();
        const freshToken = await signInWithGoogle(true);
        if (!freshToken) {
          isSyncingSheet = false;
          renderAssets();
          return false;
        }
        resp = await fetch(apiUrl, {
          headers: { Authorization: "Bearer " + freshToken }
        });
      }

      if (!resp.ok) {
        const errBody = await resp.text();
        throw new Error("Sheets API " + resp.status + "：" + errBody.slice(0, 120));
      }

      const json = await resp.json();
      const parsed = parser.parseSheetValues(json.values || [], sheetId);
      setSavedSpreadsheetId(sheetId);
      saveFinance(parsed, "已自動擷取最新 Google 試算表");
      isSyncingSheet = false;
      renderAll();
      return true;
    } catch (err) {
      isSyncingSheet = false;
      setSyncLabel(currentUser ? "雲端已連線（試算表同步失敗）" : "未登入");
      if (interactive) showToast("試算表擷取失敗：" + err.message);
      renderAssets();
      return false;
    }
  }

  function initFirebase() {
    if (typeof firebase === "undefined" || !window.FIREBASE_CONFIG) {
      setSyncLabel("離線模式");
      return;
    }
    try {
      if (!firebase.apps.length) firebase.initializeApp(window.FIREBASE_CONFIG);
      fbAuth = firebase.auth();
      fbDb = firebase.firestore();

      fbAuth.onAuthStateChanged(async (user) => {
        if (user && user.email !== OWNER_EMAIL) {
          await fbAuth.signOut();
          clearSheetsToken();
          currentUser = null;
          showToast("僅限擁有者帳號登入：" + OWNER_EMAIL);
          renderAll();
          return;
        }
        currentUser = user || null;
        renderAuthArea();

        if (currentUser) {
          setSyncLabel("讀取雲端中");
          try {
            const pbSnap = await fbDb.collection("users").doc(currentUser.uid).collection("playbook").doc("state").get();
            if (pbSnap.exists) {
              const cloud = pbSnap.data();
              playbookState = Object.assign(defaultPlaybookState(), cloud);
              localStorage.setItem(STORAGE_PLAYBOOK_KEY, JSON.stringify(playbookState));
            }
            const finSnap = await fbDb.collection("users").doc(currentUser.uid).collection("finance").doc("latest").get();
            if (finSnap.exists) {
              financeData = recomputeFinanceMetrics(finSnap.data());
              localStorage.setItem(STORAGE_FINANCE_KEY, JSON.stringify(financeData));
              if (financeData.sourceSpreadsheetId) setSavedSpreadsheetId(financeData.sourceSpreadsheetId);
            }
            setSyncLabel("雲端已同步");
            if (getValidSheetsToken() && getSavedSpreadsheetId()) {
              syncFromGoogleSheets({ interactive: false });
            }
          } catch (err) {
            setSyncLabel("已登入（Firestore 待啟用）");
          }
        } else {
          clearSheetsToken();
          setSyncLabel(location.protocol === "file:" ? "本機模式" : "未登入");
        }
        renderAll();
      });
    } catch (e) {
      setSyncLabel("本機模式");
    }
  }

  /* 互動式 SVG 台指期價位雷達尺 */
  function buildPriceLadderSvg(brief) {
    const sups = (brief.supports || []).slice(-4);
    const ress = (brief.pressures || []).slice(0, 4);
    const keyLine = Number(brief.keyLine || 0);
    const anchor = Number(brief.anchorClose || keyLine);
    const allVals = [...sups, ...ress, keyLine, anchor].filter((n) => n > 0);
    if (!allVals.length) return null;

    const rawMin = Math.min(...allVals);
    const rawMax = Math.max(...allVals);
    const span = Math.max(200, rawMax - rawMin);
    const minV = rawMin - span * 0.1;
    const maxV = rawMax + span * 0.1;
    const mapX = (v) => 36 + ((v - minV) / (maxV - minV)) * 608;

    const svg = svgEl("svg", {
      class: "ladder-svg",
      viewBox: "0 0 680 128",
      role: "img",
      "aria-label": "台指期多空關鍵線與支撐壓力價位雷達尺"
    });

    // 主軸線
    svg.appendChild(svgEl("line", {
      x1: 30, y1: 64, x2: 650, y2: 64,
      stroke: "var(--line)", "stroke-width": 2
    }));

    // 最接近支撐與壓力之間的多空交戰區間底帶
    const nearSup = sups.length ? sups[sups.length - 1] : rawMin;
    const nearRes = ress.length ? ress[0] : rawMax;
    const zoneX1 = mapX(nearSup);
    const zoneX2 = mapX(nearRes);
    svg.appendChild(svgEl("rect", {
      x: Math.min(zoneX1, zoneX2),
      y: 59,
      width: Math.max(4, Math.abs(zoneX2 - zoneX1)),
      height: 10,
      rx: 2,
      fill: "var(--accent-bg)",
      stroke: "var(--accent)",
      "stroke-width": 0.7,
      "stroke-opacity": 0.45
    }));

    // 繪製支撐與壓力點位（上下錯開防重疊）
    const nodes = [
      ...sups.map((v) => ({ val: v, kind: "sup", color: "var(--bear)", prefix: "支撐" })),
      ...ress.map((v) => ({ val: v, kind: "res", color: "var(--bull)", prefix: "壓力" }))
    ].sort((a, b) => a.val - b.val);

    let lastTopX = -999;
    let lastBotX = -999;
    nodes.forEach((n, idx) => {
      const cx = mapX(n.val);
      const diff = Math.round(n.val - keyLine);
      const diffTxt = (diff >= 0 ? "+" : "") + diff.toLocaleString("zh-TW");
      const g = svgEl("g", { class: "ladder-node" }, [
        svgEl("title", { textContent: `${n.prefix} ${Number(n.val).toLocaleString("zh-TW")}（距關鍵線 ${diffTxt} 點）` }),
        svgEl("circle", { cx, cy: 64, r: 5, fill: n.color, stroke: "var(--surface)", "stroke-width": 1.5 })
      ]);

      const useTop = idx % 2 === 0;
      const canDrawTop = cx - lastTopX >= 52;
      const canDrawBot = cx - lastBotX >= 52;
      if (useTop && canDrawTop) {
        g.appendChild(svgEl("text", {
          x: cx, y: 46, "text-anchor": "middle",
          fill: n.color, "font-size": 11, "font-weight": 600,
          textContent: Number(n.val).toLocaleString("zh-TW")
        }));
        lastTopX = cx;
      } else if (!useTop && canDrawBot) {
        g.appendChild(svgEl("text", {
          x: cx, y: 90, "text-anchor": "middle",
          fill: n.color, "font-size": 11, "font-weight": 600,
          textContent: Number(n.val).toLocaleString("zh-TW")
        }));
        lastBotX = cx;
      } else if (canDrawTop) {
        g.appendChild(svgEl("text", {
          x: cx, y: 46, "text-anchor": "middle",
          fill: n.color, "font-size": 11, "font-weight": 600,
          textContent: Number(n.val).toLocaleString("zh-TW")
        }));
        lastTopX = cx;
      }
      svg.appendChild(g);
    });

    // 多空關鍵線（金銅色垂直標尺）
    if (keyLine > 0) {
      const kx = mapX(keyLine);
      const clampedKx = Math.max(66, Math.min(614, kx));
      svg.appendChild(svgEl("g", { class: "ladder-node" }, [
        svgEl("title", { textContent: `多空關鍵線 ${keyLine.toLocaleString("zh-TW")}（站上看多、跌破看空）` }),
        svgEl("line", { x1: kx, y1: 22, x2: kx, y2: 102, stroke: "var(--accent)", "stroke-width": 2, "stroke-dasharray": "4 3" }),
        svgEl("circle", { cx: kx, cy: 64, r: 6.5, fill: "var(--accent)", stroke: "var(--bg)", "stroke-width": 2 }),
        svgEl("text", {
          x: clampedKx, y: 15, "text-anchor": "middle",
          fill: "var(--accent)", "font-size": 11.5, "font-weight": 700,
          textContent: "關鍵線 " + keyLine.toLocaleString("zh-TW")
        })
      ]));
    }

    // 夜盤／基準現價指標
    if (anchor > 0) {
      const ax = mapX(anchor);
      const clampedAx = Math.max(58, Math.min(622, ax));
      const diffA = Math.round(anchor - keyLine);
      svg.appendChild(svgEl("g", { class: "ladder-node" }, [
        svgEl("title", { textContent: `${brief.anchorLabel} ${Math.round(anchor).toLocaleString("zh-TW")}（距關鍵線 ${diffA >= 0 ? "+" : ""}${diffA} 點）` }),
        svgEl("polygon", {
          points: `${ax},52 ${ax + 6},64 ${ax},76 ${ax - 6},64`,
          fill: "var(--fg)", stroke: "var(--bg)", "stroke-width": 1.5
        }),
        svgEl("text", {
          x: clampedAx, y: 118, "text-anchor": "middle",
          fill: "var(--fg)", "font-size": 11.5, "font-weight": 700,
          textContent: "現價 " + Math.round(anchor).toLocaleString("zh-TW")
        })
      ]));
    }

    return svg;
  }

  /* 頁籤 1：今日總覽 */
  function renderOverview() {
    const root = document.getElementById("panel-overview");
    root.innerHTML = "";
    const rep = data.baselineReport;
    const brief = window.TW_DAILY_BRIEF || null;
    const allLessons = data.curriculum.flatMap((c) => c.lessons);
    const doneCount = allLessons.filter((l) => playbookState.lessonStatus[l.id] === "done").length;

    // 編輯式報頭 ＋ 隔夜美股與匯率行情條
    const mastheadLeft = el("div", null, [
      el("h1", { className: "masthead-title", textContent: "台股四維度實戰終端 · 今日作戰台" }),
      el("p", {
        className: "masthead-meta",
        textContent: brief
          ? ("06:00 盤前早報更新：" + brief.generatedAt + " ｜ " + brief.headline)
          : (rep.dateLabel + " ｜ " + rep.headline)
      })
    ]);

    const tickerStrip = brief && (brief.usMarkets || []).length
      ? el("div", { className: "ticker-strip", "aria-label": "隔夜美股與匯率快照" },
          brief.usMarkets.map((m) =>
            el("div", { className: "ticker-cell" }, [
              el("span", { className: "ticker-name", textContent: m.label }),
              el("span", { className: "ticker-price", textContent: Number(m.price).toLocaleString("zh-TW") }),
              el("span", {
                className: "ticker-chg " + (m.changePct >= 0 ? "text-bull" : "text-bear"),
                textContent: (m.changePct >= 0 ? "+" : "") + m.changePct + "%"
              })
            ])
          )
        )
      : null;

    root.appendChild(el("div", { className: "masthead" }, [mastheadLeft, tickerStrip]));

    if (brief) {
      const macd = brief.twii?.macd || {};
      const tx = brief.taifexNight;
      const ladderSvg = buildPriceLadderSvg(brief);

      const leftStage = el("div", { className: "stage-col" }, [
        el("div", { className: "stage-head" }, [
          el("h2", { textContent: "今日 06:00 台指期與美股盤前早報" }),
          el("div", { style: "display:flex;align-items:center;gap:8px;flex-wrap:wrap;" }, [
            el("span", { className: "tag tone-gold num", textContent: brief.tradeDate + " · " + brief.anchorLabel }),
            el("a", {
              className: "btn ghost sm",
              href: "./reports/daily/" + encodeURIComponent(brief.tradeDate) + ".pdf",
              target: "_blank",
              rel: "noopener",
              textContent: "下載今日 A4 PDF"
            })
          ])
        ]),
        el("div", { className: "keyline-hero" }, [
          el("div", { className: "keyline-main" }, [
            el("span", { className: "keyline-label", textContent: "多空關鍵線" }),
            el("strong", { className: "keyline-number", textContent: Number(brief.keyLine).toLocaleString("zh-TW") }),
            el("span", { className: "keyline-note", textContent: brief.keyLineNote })
          ]),
          el("span", { className: "tag tone-red num", textContent: "往上第一關滿足點 " + Number(brief.firstTargetUp).toLocaleString("zh-TW") })
        ]),
        el("div", { className: "keyline-metrics" }, [
          tx
            ? `台指期夜盤收 ${Math.round(tx.close).toLocaleString("zh-TW")}（${tx.diff >= 0 ? "+" : ""}${tx.diff} / ${tx.diffRate >= 0 ? "+" : ""}${tx.diffRate}% · 高 ${Math.round(tx.high).toLocaleString("zh-TW")} / 低 ${Math.round(tx.low).toLocaleString("zh-TW")}）`
            : `加權收盤 ${Number(brief.twii.price).toLocaleString("zh-TW")}`,
          ` ｜ RSI(14)：${brief.twii.rsi14}（${brief.twii.rsiNote}）`,
          ` ｜ MACD：DIF ${macd.dif} / DEA ${macd.dea}（${macd.status}）`
        ]),
        ladderSvg
          ? el("div", { className: "ladder-wrap" }, [
              el("div", { className: "ladder-head" }, [
                el("strong", { textContent: "台指期近身價位雷達尺" }),
                el("span", { className: "muted-text", style: "font-size:12px;", textContent: "移動游標至節點查看距關鍵線點數差" })
              ]),
              ladderSvg,
              el("div", { className: "ladder-legend" }, [
                el("span", null, [el("i", { className: "ladder-dot", style: "background:var(--bear);" }), "綠點：支撐防線"]),
                el("span", null, [el("i", { className: "ladder-dot", style: "background:var(--accent);" }), "金線：多空分水嶺"]),
                el("span", null, [el("i", { className: "ladder-dot", style: "background:var(--fg);" }), "菱形：夜盤／基準現價"]),
                el("span", null, [el("i", { className: "ladder-dot", style: "background:var(--bull);" }), "紅點：上檔壓力"])
              ])
            ])
          : null,
        el("div", { className: "level-matrix" }, [
          el("div", null, [
            el("strong", { className: "text-bear", style: "font-size:13px;", textContent: "支撐點位列（由低到高）" }),
            el("div", { className: "level-row" },
              (brief.supports || []).map((v) => el("span", { className: "level-chip text-bear", textContent: Number(v).toLocaleString("zh-TW") }))
            )
          ]),
          el("div", null, [
            el("strong", { className: "text-bull", style: "font-size:13px;", textContent: "壓力點位列（由近到遠）" }),
            el("div", { className: "level-row" },
              (brief.pressures || []).map((v) => el("span", { className: "level-chip text-bull", textContent: Number(v).toLocaleString("zh-TW") }))
            )
          ])
        ]),
        brief.summary
          ? el("div", { className: "ai-summary-panel" }, [
              el("div", { className: "stage-head", style: "margin-bottom:8px;" }, [
                el("strong", { style: "font-size:14px;", textContent: "盤前催化劑與雙週期提醒" }),
                el("span", {
                  className: "tag " + (brief.summary.mode === "gemini" ? "tone-blue" : "tone-amber"),
                  textContent: brief.summary.mode === "gemini" ? "AI 摘要" : "規則引擎"
                })
              ]),
              el("ul", { className: "ai-quote-list" },
                (brief.summary.catalysts || []).map((c) => el("li", { textContent: c }))
              ),
              el("div", { className: "dual-reminders" }, [
                el("div", { className: "reminder-cell", textContent: brief.summary.coreReminder }),
                el("div", { className: "reminder-cell", textContent: brief.summary.satelliteReminder })
              ])
            ])
          : null
      ]);

      const rightStage = el("div", { className: "stage-col stage-col-right" }, [
        el("div", { className: "wire-block" }, [
          el("div", { className: "stage-head", style: "margin-bottom:6px;" }, [
            el("h2", { style: "font-size:1.02rem;", textContent: "近 7 日重大事件節點雷達" }),
            el("span", {
              className: "muted-text num",
              style: "font-size:12px;",
              textContent: (brief.upcomingEvents || []).length ? ("共 " + brief.upcomingEvents.length + " 項") : "無重大排程"
            })
          ]),
          (brief.upcomingEvents || []).length
            ? el("div", { className: "event-timeline" },
                brief.upcomingEvents.map((ev) =>
                  el("div", { className: "event-row" }, [
                    el("span", {
                      className: "tag num " + (ev.impact === "high" ? "tone-red" : "tone-amber"),
                      textContent: ev.countdown
                    }),
                    el("div", { className: "event-body" }, [
                      el("div", { className: "event-title", textContent: ev.dateLabel + " · " + ev.title }),
                      el("div", { className: "event-note", textContent: ev.note })
                    ])
                  ])
                )
              )
            : el("p", { className: "muted-text", style: "font-size:12.5px;", textContent: "未來 7 日無 FOMC／CPI／非農／月結算／營收截止或景氣燈號公布，操作回歸量價結構與關鍵點位。" })
        ]),
        (brief.news || []).length
          ? el("div", { className: "wire-block" }, [
              el("div", { className: "stage-head", style: "margin-bottom:6px;" }, [
                el("h2", { style: "font-size:1.02rem;", textContent: "隔夜關鍵新聞（" + brief.news.length + " 則）" }),
                el("span", { className: "muted-text", style: "font-size:12px;", textContent: "點擊開啟原文" })
              ]),
              el("div", { className: "news-wire" },
                brief.news.map((n) =>
                  el("a", {
                    className: "news-wire-row",
                    href: n.link,
                    target: "_blank",
                    rel: "noopener noreferrer"
                  }, [
                    el("div", { className: "news-wire-top" }, [
                      el("span", { className: "tag tone-blue", style: "font-size:11px; padding:1px 6px;", textContent: n.tag }),
                      el("span", { className: "news-meta", textContent: n.source + " · " + n.publishedAt })
                    ]),
                    el("span", { className: "news-wire-title", textContent: n.title })
                  ])
                )
              )
            ])
          : null
      ]);

      root.appendChild(el("section", { className: "brief-stage", "aria-label": "每日盤前作戰簡報" }, [leftStage, rightStage]));
    }

    const hasFin = Boolean(financeData && financeData.summary);
    const twii = brief?.twii || null;
    const twiiUp = (twii?.change || 0) >= 0;
    const twiiDateLabel = twii?.date ? twii.date.slice(5).replace("-", "/") : "最新";
    const kpiGrid = el("div", { className: "grid-4" }, [
      el("div", { className: "kpi-card hover-lift" }, [
        el("div", { className: "kpi-label", textContent: "加權指數收盤 (" + twiiDateLabel + ")" }),
        el("div", {
          className: "kpi-val " + (twii ? (twiiUp ? "text-bull" : "text-bear") : "text-bear"),
          textContent: twii ? Number(twii.price).toLocaleString("zh-TW", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "41,252.01"
        }),
        el("div", {
          className: "kpi-sub num",
          textContent: twii
            ? ((twii.change >= 0 ? "+" : "") + twii.change + " (" + (twii.changePct >= 0 ? "+" : "") + twii.changePct + "%) · RSI14 " + twii.rsi14)
            : "-288.03 (-0.69%)"
        })
      ]),
      el("div", { className: "kpi-card hover-lift" }, [
        el("div", { className: "kpi-label", textContent: "目前適用主劇本" }),
        el("div", { className: "kpi-val text-amber", textContent: "劇本 B：高檔震盪" }),
        el("div", { className: "kpi-sub", textContent: "守 40,884 防線 · 靜待 12/9 FOMC" })
      ]),
      el("div", { className: "kpi-card hover-lift" }, [
        el("div", { className: "kpi-label", textContent: "個人真實淨資產" }),
        el("div", { className: "kpi-val", textContent: hasFin ? fmtNTD(financeData.summary.netWorth) : "登入或匯入解鎖" }),
        el("div", { className: "kpi-sub num", textContent: hasFin ? "整戶維持率 " + financeData.collateralAndMargin.maintenanceRatioPct.toFixed(2) + "%" : "私密財務不寫死於公開程式碼" })
      ]),
      el("div", { className: "kpi-card hover-lift" }, [
        el("div", { className: "kpi-label", textContent: "28 堂系統學習進度" }),
        el("div", { className: "kpi-val", textContent: doneCount + " / " + allLessons.length + " 堂" }),
        el("div", { className: "kpi-sub", textContent: "下一堂重點：1-2 景氣循環與美林時鐘" })
      ])
    ]);
    root.appendChild(kpiGrid);

    const actionGrid = el("div", { className: "grid-2" }, [
      el("div", { className: "card" }, [
        el("h2", { textContent: "雙週期今日執行紀律" }),
        ...data.meta.dualCycleSummary.map((d) =>
          el("div", { className: "quote-box", style: "font-weight:500;" }, [
            el("div", { style: "font-weight:700; margin-bottom:4px;", textContent: d.name }),
            el("div", { className: "muted-text", textContent: d.cadence + " · " + d.focus })
          ])
        ),
        el("div", { className: "lesson-actions", style: "margin-top:12px;" }, [
          el("button", { className: "btn", type: "button", textContent: isSyncingSheet ? "同步中..." : "一鍵同步 Google 試算表", disabled: isSyncingSheet ? "" : null, onClick: () => syncFromGoogleSheets({ interactive: true }) }),
          el("button", { className: "btn ghost", type: "button", textContent: "前往資產與維持率壓測", onClick: () => switchTab("assets") }),
          el("button", { className: "btn ghost", type: "button", textContent: "填寫今日盤後檢核", onClick: () => switchTab("checklist") })
        ])
      ]),
      el("div", { className: "card" }, [
        el("h2", { textContent: "四維度即時燈號摘要" }),
        ...rep.signals.map((s) =>
          el("div", { style: "padding:8px 0; border-bottom:1px solid var(--line2);" }, [
            el("div", { className: "signal-head", style: "margin-bottom:4px;" }, [
              el("strong", { textContent: s.dimension }),
              el("span", { className: "tag tone-" + s.tone, textContent: s.status })
            ]),
            el("p", { className: "muted-text", textContent: s.summary })
          ])
        )
      ])
    ]);
    root.appendChild(actionGrid);

    if (data.systemCharter) {
      const ch = data.systemCharter;
      root.appendChild(
        el("div", { className: "card" }, [
          el("div", { className: "signal-head" }, [
            el("h2", { style: "margin:0;", textContent: ch.title }),
            el("button", {
              className: "btn ghost sm",
              type: "button",
              textContent: "閱讀波浪 / 斐波 / MACD / RSI 教材",
              onClick: () => {
                showLessonModalId = "2-3";
                renderCurriculum();
                switchTab("curriculum");
              }
            })
          ]),
          el("div", { className: "grid-2", style: "margin-bottom:0;" }, [
            el("div", null, [
              el("h3", { textContent: "核心倉位憲章（0050／正二，週線為主）" }),
              el("ul", { style: "margin:6px 0 0; padding-left:18px;" }, ch.coreRules.map((r) => el("li", { className: "muted-text", textContent: r })))
            ]),
            el("div", null, [
              el("h3", { textContent: "衛星小部位憲章（早報關鍵線＋60分K）" }),
              el("ul", { style: "margin:6px 0 0; padding-left:18px;" }, ch.satelliteRules.map((r) => el("li", { className: "muted-text", textContent: r })))
            ])
          ])
        ])
      );
    }
  }

  /* 頁籤 2：資產與風控 */
  function handleSeedFileImport(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        if (!parsed.summary || !Array.isArray(parsed.holdings)) {
          throw new Error("格式不符 local_assets_seed.json 結構");
        }
        saveFinance(parsed, "已載入資產紀錄表資料");
        renderAll();
      } catch (err) {
        showToast("匯入失敗：" + err.message);
      }
    };
    reader.readAsText(file);
  }

  function renderAssets() {
    const root = document.getElementById("panel-assets");
    root.innerHTML = "";

    const fileInput = el("input", {
      type: "file",
      accept: "application/json",
      hidden: "",
      onChange: (e) => handleSeedFileImport(e.target.files?.[0])
    });

    const savedId = getSavedSpreadsheetId();
    const sheetUrlInput = el("input", {
      type: "text",
      value: savedId,
      placeholder: "貼上 Google 試算表網址或 ID（僅存於你的雲端空間）",
      style: "min-width:280px; flex:1;"
    });

    if (!financeData) {
      const lock = el("div", { className: "lock-box" }, [
        el("span", { className: "tag tone-blue", textContent: "隱私隔離與自動擷取" }),
        el("h2", { style: "margin-top:12px;", textContent: "個人資產與質押維持率資料已鎖定" }),
        el("p", {
          className: "muted-text",
          textContent: "為確保 GitHub 公開頁面完全不包含個人財務數字，登入 Google 後可直接從你的試算表自動擷取，或自 Firestore 讀取雲端紀錄。"
        }),
        el("div", { style: "margin-top:14px; display:flex; gap:8px; flex-wrap:wrap;" }, [sheetUrlInput]),
        el("div", { className: "lock-actions" }, [
          el("button", {
            className: "btn",
            type: "button",
            textContent: isSyncingSheet ? "同步中..." : "登入並直接擷取 Google 試算表",
            disabled: isSyncingSheet ? "" : null,
            onClick: () => {
              const id = setSavedSpreadsheetId(sheetUrlInput.value);
              if (id) syncFromGoogleSheets({ interactive: true, spreadsheetId: id });
              else signInWithGoogle(false);
            }
          }),
          el("label", { className: "btn ghost" }, ["備援：匯入本機 JSON", fileInput])
        ])
      ]);
      root.appendChild(lock);
      return;
    }

    const fin = financeData;
    const sum = fin.summary;
    const col = fin.collateralAndMargin;
    const cf = fin.cashflow;

    // 頂部同步工具列
    root.appendChild(
      el("div", { className: "hero-head" }, [
        el("div", { className: "signal-head", style: "flex-wrap:wrap;" }, [
          el("div", null, [
            el("h1", { textContent: "個人資產與質押維持率風控台" }),
            el("p", { textContent: "資料更新：" + (fin.updatedAt || "未標註") + " ｜ 家人擔保品已獨立分區，僅計維持率不計入個人淨資產" })
          ]),
          el("div", { className: "lesson-actions" }, [
            el("button", {
              className: "btn sm",
              type: "button",
              textContent: isSyncingSheet ? "同步擷取中..." : "一鍵同步 Google 試算表",
              disabled: isSyncingSheet ? "" : null,
              onClick: () => {
                const id = setSavedSpreadsheetId(sheetUrlInput.value) || savedId;
                syncFromGoogleSheets({ interactive: true, spreadsheetId: id });
              }
            }),
            el("label", { className: "btn ghost sm" }, ["備援匯入 JSON", fileInput]),
            el("button", {
              className: "btn danger sm",
              type: "button",
              textContent: "清除本機快取",
              onClick: () => {
                financeData = null;
                localStorage.removeItem(STORAGE_FINANCE_KEY);
                renderAll();
                showToast("已清除本機快取的資產資料");
              }
            })
          ])
        ]),
        el("div", { style: "margin-top:12px; display:flex; gap:8px; align-items:center; flex-wrap:wrap;" }, [
          el("span", { className: "muted-text", textContent: "試算表來源：" }),
          sheetUrlInput,
          el("button", {
            className: "btn ghost sm",
            type: "button",
            textContent: "儲存來源並同步",
            onClick: () => {
              const id = setSavedSpreadsheetId(sheetUrlInput.value);
              if (!id) {
                showToast("無法識別試算表網址或 ID");
                return;
              }
              syncFromGoogleSheets({ interactive: true, spreadsheetId: id });
            }
          })
        ])
      ])
    );

    // 4 個核心 KPI
    root.appendChild(
      el("div", { className: "grid-4" }, [
        el("div", { className: "kpi-card" }, [
          el("div", { className: "kpi-label", textContent: "真實淨資產（股票＋備用金－負債）" }),
          el("div", { className: "kpi-val", textContent: fmtNTD(sum.netWorth) }),
          el("div", { className: "kpi-sub num", textContent: "負債比 " + sum.debtRatioPct + "% · 備用金 " + fmtNTD(cf.emergencyFund) })
        ]),
        el("div", { className: "kpi-card" }, [
          el("div", { className: "kpi-label", textContent: "個人股票現值／未實現損益" }),
          el("div", { className: "kpi-val " + (sum.stockUnrealizedPnl >= 0 ? "text-bull" : "text-bear"), textContent: fmtNTD(sum.stockAssets) }),
          el("div", { className: "kpi-sub num", textContent: "損益 " + fmtNTD(sum.stockUnrealizedPnl) + "（成本 " + fmtNTD(sum.stockCost) + "）" })
        ]),
        el("div", { className: "kpi-card" }, [
          el("div", { className: "kpi-label", textContent: "總負債（質押＋保險借款）" }),
          el("div", { className: "kpi-val text-amber", textContent: fmtNTD(sum.totalDebt) }),
          el("div", { className: "kpi-sub num", textContent: "年利息 " + fmtNTD(fin.loans.annualInterestTotal) + " · 質押 " + fmtNTD(fin.loans.pledgeTotal) })
        ]),
        el("div", { className: "kpi-card" }, [
          el("div", { className: "kpi-label", textContent: "整戶擔保維持率" }),
          el("div", { className: "kpi-val " + (col.maintenanceRatioPct >= 200 ? "text-bear" : "text-amber"), textContent: col.maintenanceRatioPct.toFixed(2) + "%" }),
          el("div", { className: "kpi-sub num", textContent: "總擔保品 " + fmtNTD(col.totalCollateralValue) + "（距 130% 追繳線餘裕充足）" })
        ])
      ])
    );

    // 互動即時壓力測試區
    const price00685Item = fin.holdings.find((h) => h.code === "00685L");
    const stressValEl = el("div", { className: "grid-3", style: "margin-top:12px; margin-bottom:0;" });
    const pctLabel = el("strong", { className: "num", textContent: (stressMarketPct >= 0 ? "+" : "") + stressMarketPct + "%" });
    const repayLabel = el("strong", { className: "num", textContent: fmtNTD(stressExtraRepay) });

    function updateStressView() {
      const pct = stressMarketPct / 100;
      const factor00685 = stressBeta2x ? Math.max(0.05, 1 + pct * 2) : Math.max(0.05, 1 + pct);
      const factorETF = Math.max(0.1, 1 + pct);

      let simCol = 0;
      col.items.forEach((c) => {
        if (c.code === "00685L") simCol += c.value * factor00685;
        else simCol += c.value * factorETF;
      });
      let simPersonalStock = 0;
      fin.holdings.forEach((h) => {
        if (h.code === "00685L") simPersonalStock += h.marketValue * factor00685;
        else simPersonalStock += h.marketValue * factorETF;
      });

      const simPledgeDebt = Math.max(1, fin.loans.pledgeTotal - stressExtraRepay);
      const simTotalDebt = Math.max(0, sum.totalDebt - stressExtraRepay);
      const simRatio = (simCol / simPledgeDebt) * 100;
      const simNetWorth = simPersonalStock + cf.emergencyFund - simTotalDebt;
      const sim00685Price = price00685Item ? price00685Item.price * factor00685 : 0;

      stressValEl.innerHTML = "";
      stressValEl.appendChild(
        el("div", { className: "kpi-card" }, [
          el("div", { className: "kpi-label", textContent: "模擬後維持率（警戒 140% / 追繳 130%）" }),
          el("div", { className: "kpi-val " + (simRatio >= 200 ? "text-bear" : simRatio >= 140 ? "text-amber" : "text-bull"), textContent: simRatio.toFixed(2) + "%" }),
          el("div", { className: "kpi-sub num", textContent: "模擬擔保品 " + fmtNTD(simCol) })
        ])
      );
      stressValEl.appendChild(
        el("div", { className: "kpi-card" }, [
          el("div", { className: "kpi-label", textContent: "模擬 00685L 價格" }),
          el("div", { className: "kpi-val", textContent: sim00685Price.toFixed(2) + " 元" }),
          el("div", { className: "kpi-sub num", textContent: stressBeta2x ? "以加權 2 倍單向估算" : "以 1 倍直接估算" })
        ])
      );
      stressValEl.appendChild(
        el("div", { className: "kpi-card" }, [
          el("div", { className: "kpi-label", textContent: "模擬後個人真實淨資產" }),
          el("div", { className: "kpi-val", textContent: fmtNTD(simNetWorth) }),
          el("div", { className: "kpi-sub num", textContent: "模擬總負債 " + fmtNTD(simTotalDebt) })
        ])
      );
    }
    updateStressView();

    root.appendChild(
      el("div", { className: "card" }, [
        el("h2", { textContent: "質押維持率與極端下跌壓力測試" }),
        el("div", { className: "stress-box" }, [
          el("div", { className: "grid-2", style: "margin-bottom:8px;" }, [
            el("div", { className: "field" }, [
              el("label", null, ["模擬大盤漲跌幅：", pctLabel]),
              el("input", {
                type: "range",
                min: "-40",
                max: "30",
                step: "1",
                value: String(stressMarketPct),
                onInput: (e) => {
                  stressMarketPct = Number(e.target.value);
                  pctLabel.textContent = (stressMarketPct >= 0 ? "+" : "") + stressMarketPct + "%";
                  updateStressView();
                }
              })
            ]),
            el("div", { className: "field" }, [
              el("label", null, ["模擬額外還款（降低質押本金）：", repayLabel]),
              el("input", {
                type: "range",
                min: "0",
                max: "200000",
                step: "5000",
                value: String(stressExtraRepay),
                onInput: (e) => {
                  stressExtraRepay = Number(e.target.value);
                  repayLabel.textContent = fmtNTD(stressExtraRepay);
                  updateStressView();
                }
              })
            ])
          ]),
          el("label", { className: "check-item", style: "margin:0;" }, [
            el("input", {
              type: "checkbox",
              checked: stressBeta2x ? "" : null,
              onChange: (e) => {
                stressBeta2x = e.target.checked;
                updateStressView();
              }
            }),
            el("span", { textContent: "槓桿型 ETF（代號含 L）以大盤漲跌幅 2 倍連動估算（一般原型 ETF 以 1 倍估算）" })
          ]),
          stressValEl
        ])
      ])
    );

    // 個人持倉與現場更新現價（同步寫入 Firestore）
    const priceInputs = {};
    const holdRows = fin.holdings.map((h) => {
      const inp = el("input", { type: "number", step: "0.01", value: String(h.price), style: "width:100px;" });
      priceInputs[h.code] = inp;
      return el("tr", null, [
        el("td", { className: "num", style: "font-weight:700;", textContent: h.code }),
        el("td", { className: "num", textContent: h.shares.toLocaleString("zh-TW") }),
        el("td", { className: "num", textContent: h.avgCost.toFixed(2) }),
        el("td", null, [inp]),
        el("td", { className: "num", textContent: fmtNTD(h.marketValue) }),
        el("td", { className: "num " + (h.pnl >= 0 ? "text-bull" : "text-bear"), textContent: fmtNTD(h.pnl) }),
        el("td", { className: "num", textContent: `${h.ma.ma5} / ${h.ma.ma20} / ${h.ma.ma60}` })
      ]);
    });

    root.appendChild(
      el("div", { className: "card" }, [
        el("div", { className: "signal-head" }, [
          el("h2", { style: "margin:0;", textContent: "個人核心持倉明細與均線位階" }),
          el("button", {
            className: "btn sm",
            type: "button",
            textContent: "儲存新現價並重算",
            onClick: () => {
              const updated = JSON.parse(JSON.stringify(fin));
              updated.holdings.forEach((h) => {
                const v = parseFloat(priceInputs[h.code].value);
                if (!Number.isNaN(v) && v > 0) h.price = v;
              });
              updated.updatedAt = new Date().toISOString().slice(0, 19).replace("T", " ");
              saveFinance(updated, "已重算持倉與維持率");
              renderAssets();
            }
          })
        ]),
        el("div", { className: "table-wrap" }, [
          el("table", null, [
            el("thead", null, [
              el("tr", null, ["代號", "股數", "均價", "現價（可編輯）", "現值", "未實現損益", "5MA / 20MA / 60MA"].map((x) => el("th", { textContent: x })))
            ]),
            el("tbody", null, holdRows)
          ])
        ])
      ])
    );

    // 借款明細與每月現金流 ＋ 阿嬤獨立區
    root.appendChild(
      el("div", { className: "grid-2" }, [
        el("div", { className: "card" }, [
          el("h3", { textContent: "月現金流與借款明細" }),
          el("p", { className: "muted-text num", style: "margin-bottom:10px;", textContent: `本月薪資 ${fmtNTD(cf.monthlySalary)} ｜ 固定支出 ${fmtNTD(cf.monthlyExpenseTotal)} ｜ 月結餘 ${fmtNTD(cf.monthlySurplus)}` }),
          el("div", { className: "table-wrap" }, [
            el("table", null, [
              el("thead", null, [el("tr", null, ["借款日期", "類型", "未還本金", "年利息"].map((x) => el("th", { textContent: x })))]),
              el("tbody", null, [
                ...fin.loans.pledge.map((l) => el("tr", null, [el("td", { className: "num", textContent: l.date }), el("td", { textContent: l.type }), el("td", { className: "num", textContent: fmtNTD(l.principal) }), el("td", { className: "num", textContent: fmtNTD(l.annualInterest) })])),
                ...fin.loans.policy.map((l) => el("tr", null, [el("td", { className: "num", textContent: l.date }), el("td", { textContent: l.type }), el("td", { className: "num", textContent: fmtNTD(l.principal) }), el("td", { className: "num", textContent: fmtNTD(l.annualInterest) })]))
              ])
            ])
          ])
        ]),
        el("div", { className: "card" }, [
          el("div", { className: "signal-head" }, [
            el("h3", { style: "margin:0;", textContent: "家人被動收入帳戶（共同擔保品）" }),
            el("span", { className: "tag tone-amber", textContent: "不計入個人淨資產" })
          ]),
          el("p", { className: "muted-text num", style: "margin-bottom:10px;", textContent: `總資金 ${fmtNTD(fin.grandmaPassive.totalPrincipal)} ｜ 預計年配息 ${fmtNTD(fin.grandmaPassive.estimatedAnnualDividend)} ｜ 剩餘現金 ${fmtNTD(fin.grandmaPassive.cashRemaining)}` }),
          el("div", { className: "table-wrap" }, [
            el("table", null, [
              el("thead", null, [el("tr", null, ["代號", "股數", "成本均價", "現價", "擔保現值"].map((x) => el("th", { textContent: x })))]),
              el("tbody", null,
                (fin.grandmaPassive.holdings || []).map((g) =>
                  el("tr", null, [
                    el("td", { className: "num", style: "font-weight:700;", textContent: g.code }),
                    el("td", { className: "num", textContent: g.shares.toLocaleString("zh-TW") }),
                    el("td", { className: "num", textContent: g.avgCost.toFixed(2) }),
                    el("td", { className: "num", textContent: g.price.toFixed(2) }),
                    el("td", { className: "num", textContent: fmtNTD(g.marketValue) })
                  ])
                )
              )
            ])
          ])
        ])
      ])
    );
  }

  /* 頁籤 3：四維度報告 */
  function renderReport() {
    const root = document.getElementById("panel-report");
    root.innerHTML = "";
    const rep = data.baselineReport;

    root.appendChild(
      el("div", { className: "hero-head" }, [
        el("h1", { textContent: rep.dateLabel + " 四維度實戰基準報告" }),
        el("p", { textContent: rep.headline })
      ])
    );

    root.appendChild(
      el("div", { className: "grid-4" },
        rep.signals.map((s) =>
          el("div", { className: "signal-card hover-lift" }, [
            el("div", { className: "signal-head" }, [
              el("strong", { style: "font-size:13.5px;", textContent: s.dimension }),
              el("span", { className: "tag tone-" + s.tone, textContent: s.status })
            ]),
            el("p", { className: "muted-text", textContent: s.summary })
          ])
        )
      )
    );

    rep.tables.forEach((tbl) => {
      root.appendChild(
        el("div", { className: "card" }, [
          el("h2", { textContent: tbl.title }),
          el("div", { className: "table-wrap" }, [
            el("table", null, [
              el("thead", null, [
                el("tr", null, ["指標／標的", "最新數值", "資料日期", "來源", "判讀重點"].map((h) => el("th", { textContent: h })))
              ]),
              el("tbody", null,
                tbl.rows.map((r) =>
                  el("tr", null, r.map((cell, idx) => el("td", { className: idx === 1 ? "num" : "", textContent: cell })))
                )
              )
            ])
          ])
        ])
      );
    });

    root.appendChild(
      el("div", { className: "card" }, [
        el("h2", { textContent: "未來 1 至 4 週走勢三劇本推演" }),
        el("div", { className: "grid-3", style: "margin-bottom:0;" },
          rep.scenarios.map((sc) =>
            el("div", { className: "scenario-card" }, [
              el("div", { className: "signal-head" }, [
                el("strong", { textContent: sc.name }),
                el("span", { className: "tag tone-" + sc.tone, textContent: "劇本 " + sc.id })
              ]),
              el("p", { className: "muted-text", style: "margin-bottom:8px;", textContent: "觸發條件：" + sc.trigger }),
              el("p", { className: "muted-text", style: "margin-bottom:8px;", textContent: "核心倉位：" + sc.coreAction }),
              el("p", { className: "muted-text", style: "margin-bottom:8px;", textContent: "衛星部位：" + sc.satelliteAction }),
              el("p", { className: "muted-text", textContent: "失效界線：" + sc.invalidation })
            ])
          )
        )
      ])
    );
  }

  const LESSON_DIAGRAMS = {
  "merrill_clock": "<svg viewBox=\"0 0 560 220\" role=\"img\" aria-label=\"美林投資時鐘四象限：復甦買股、過熱原物料、停滯抱現金、衰退買長債\"><rect x=\"10\" y=\"10\" width=\"260\" height=\"92\" rx=\"10\" fill=\"var(--sunk)\" stroke=\"var(--good)\" stroke-width=\"1.5\"/><text x=\"26\" y=\"40\" fill=\"var(--good)\" font-size=\"15\" font-weight=\"700\">1. 復甦期（成長↑ 通膨↓）</text><text x=\"26\" y=\"66\" fill=\"var(--fg)\" font-size=\"13\">首選：0050 ／ 正二順風布局</text><text x=\"26\" y=\"86\" fill=\"var(--fg2)\" font-size=\"12\">企業獲利修復，估值擴張空間大</text><rect x=\"290\" y=\"10\" width=\"260\" height=\"92\" rx=\"10\" fill=\"var(--sunk)\" stroke=\"var(--accent)\" stroke-width=\"2\"/><text x=\"306\" y=\"40\" fill=\"var(--accent)\" font-size=\"15\" font-weight=\"700\">2. 過熱期（成長↑ 通膨↑）★ 目前</text><text x=\"306\" y=\"66\" fill=\"var(--fg)\" font-size=\"13\">首選：原物料 ／ 股市波動放大</text><text x=\"306\" y=\"86\" fill=\"var(--fg2)\" font-size=\"12\">過熱後段禁追正二，嚴守週線</text><rect x=\"290\" y=\"118\" width=\"260\" height=\"92\" rx=\"10\" fill=\"var(--sunk)\" stroke=\"var(--bad)\" stroke-width=\"1.5\"/><text x=\"306\" y=\"148\" fill=\"var(--bad)\" font-size=\"15\" font-weight=\"700\">3. 停滯通膨（成長↓ 通膨↑）</text><text x=\"306\" y=\"174\" fill=\"var(--fg)\" font-size=\"13\">首選：現金為王、大幅降槓桿</text><text x=\"306\" y=\"194\" fill=\"var(--fg2)\" font-size=\"12\">股債雙殺風險高，保留防守銀彈</text><rect x=\"10\" y=\"118\" width=\"260\" height=\"92\" rx=\"10\" fill=\"var(--sunk)\" stroke=\"var(--line)\" stroke-width=\"1.5\"/><text x=\"26\" y=\"148\" fill=\"var(--fg)\" font-size=\"15\" font-weight=\"700\">4. 衰退期（成長↓ 通膨↓）</text><text x=\"26\" y=\"174\" fill=\"var(--fg)\" font-size=\"13\">首選：長天期公債、等股市落底</text><text x=\"26\" y=\"194\" fill=\"var(--fg2)\" font-size=\"12\">降息循環啟動，維持率清洗後接回</text></svg>",
  "candlestick_sr": "<svg viewBox=\"0 0 560 210\" role=\"img\" aria-label=\"K線結構與支撐壓力區間圖解：箱體上緣壓力 42291 至 42655、下緣支撐 40884 至 41118\"><rect x=\"20\" y=\"22\" width=\"520\" height=\"34\" rx=\"6\" fill=\"rgba(217,83,79,0.14)\" stroke=\"var(--bad)\" stroke-dasharray=\"4 3\"/><text x=\"34\" y=\"44\" fill=\"var(--bad)\" font-size=\"13\" font-weight=\"700\">壓力帶 42,291 至 42,655（高檔長黑／長上影賣壓區）</text><rect x=\"20\" y=\"88\" width=\"520\" height=\"34\" rx=\"6\" fill=\"none\" stroke=\"var(--line)\" stroke-dasharray=\"3 3\"/><text x=\"34\" y=\"110\" fill=\"var(--fg2)\" font-size=\"13\">半空中（41,800 附近）：離支撐遠、離壓力近，盈虧比差 → 觀望</text><rect x=\"20\" y=\"152\" width=\"520\" height=\"38\" rx=\"6\" fill=\"rgba(60,179,113,0.14)\" stroke=\"var(--good)\" stroke-dasharray=\"4 3\"/><text x=\"34\" y=\"176\" fill=\"var(--good)\" font-size=\"13\" font-weight=\"700\">支撐帶 40,884 至 41,118（止跌收腳切入，跌破止損）</text></svg>",
  "macd_zero": "<svg viewBox=\"0 0 560 210\" role=\"img\" aria-label=\"MACD 零軸多空與背離圖解：零軸以上多頭慣性，零軸以下金叉先視為反彈\"><rect x=\"20\" y=\"16\" width=\"520\" height=\"72\" rx=\"8\" fill=\"rgba(60,179,113,0.10)\"/><text x=\"36\" y=\"42\" fill=\"var(--good)\" font-size=\"14\" font-weight=\"700\">DIF &gt; 0（零軸上多頭區）：回檔金叉優先做多；創高 DIF 創低＝頂背離</text><text x=\"36\" y=\"68\" fill=\"var(--fg2)\" font-size=\"13\">核心可順風持有，頂背離時分批降正二槓桿</text><line x1=\"20\" y1=\"104\" x2=\"540\" y2=\"104\" stroke=\"var(--accent)\" stroke-width=\"2.5\"/><text x=\"415\" y=\"98\" fill=\"var(--accent)\" font-size=\"12\" font-weight=\"700\">零軸 DIF = 0 分水嶺</text><rect x=\"20\" y=\"120\" width=\"520\" height=\"74\" rx=\"8\" fill=\"rgba(217,83,79,0.10)\"/><text x=\"36\" y=\"146\" fill=\"var(--bad)\" font-size=\"14\" font-weight=\"700\">DIF &lt; 0（零軸下空頭區）：金叉先視為反彈（現況 DIF -1395）</text><text x=\"36\" y=\"172\" fill=\"var(--fg2)\" font-size=\"13\">核心不因零軸下金叉追正二；衛星須配合關鍵線短打</text></svg>",
  "rsi_zones": "<svg viewBox=\"0 0 560 200\" role=\"img\" aria-label=\"RSI 牛熊區間圖解：多頭看 40 至 80、空頭看 20 至 60、50 為中軸分水嶺\"><text x=\"20\" y=\"34\" fill=\"var(--good)\" font-size=\"14\" font-weight=\"700\">多頭慣性區間（40 至 80）</text><rect x=\"20\" y=\"46\" width=\"520\" height=\"32\" rx=\"6\" fill=\"var(--sunk)\" stroke=\"var(--line)\"/><rect x=\"200\" y=\"46\" width=\"240\" height=\"32\" rx=\"6\" fill=\"rgba(60,179,113,0.35)\" stroke=\"var(--good)\"/><text x=\"212\" y=\"67\" fill=\"var(--fg)\" font-size=\"13\" font-weight=\"700\">40 支撐 ─── 50 ─── 80 鈍化</text><line x1=\"270\" y1=\"38\" x2=\"270\" y2=\"176\" stroke=\"var(--accent)\" stroke-width=\"2\" stroke-dasharray=\"4 3\"/><text x=\"278\" y=\"106\" fill=\"var(--accent)\" font-size=\"13\" font-weight=\"700\">50 中軸（目前 49.60 測試中）</text><text x=\"20\" y=\"132\" fill=\"var(--bad)\" font-size=\"14\" font-weight=\"700\">空頭慣性區間（20 至 60）</text><rect x=\"20\" y=\"144\" width=\"520\" height=\"32\" rx=\"6\" fill=\"var(--sunk)\" stroke=\"var(--line)\"/><rect x=\"100\" y=\"144\" width=\"220\" height=\"32\" rx=\"6\" fill=\"rgba(217,83,79,0.30)\" stroke=\"var(--bad)\"/><text x=\"112\" y=\"165\" fill=\"var(--fg)\" font-size=\"13\" font-weight=\"700\">20 超賣 ─── 50 ─── 60 壓力</text></svg>",
  "fibonacci_levels": "<svg viewBox=\"0 0 560 220\" role=\"img\" aria-label=\"斐波那契黃金分割圖解：回檔看 0.382、0.500、0.618，滿足看 1.272 與 1.618\"><line x1=\"30\" y1=\"30\" x2=\"530\" y2=\"30\" stroke=\"var(--accent)\" stroke-width=\"1.5\" stroke-dasharray=\"5 3\"/><text x=\"36\" y=\"24\" fill=\"var(--accent)\" font-size=\"13\" font-weight=\"700\">1.618 / 1.272 波段擴展滿足（短線看早報 R2: 41,998）</text><line x1=\"30\" y1=\"74\" x2=\"530\" y2=\"74\" stroke=\"var(--fg2)\" stroke-width=\"1.5\"/><text x=\"36\" y=\"68\" fill=\"var(--fg)\" font-size=\"13\">0.000 前波高點（突破後轉支撐）</text><line x1=\"30\" y1=\"114\" x2=\"530\" y2=\"114\" stroke=\"var(--good)\" stroke-width=\"1.5\"/><text x=\"36\" y=\"108\" fill=\"var(--good)\" font-size=\"13\" font-weight=\"700\">0.382 強勢回檔支撐</text><line x1=\"30\" y1=\"150\" x2=\"530\" y2=\"150\" stroke=\"var(--good)\" stroke-width=\"1.5\"/><text x=\"36\" y=\"144\" fill=\"var(--good)\" font-size=\"13\" font-weight=\"700\">0.500 多空折衷中值</text><line x1=\"30\" y1=\"188\" x2=\"530\" y2=\"188\" stroke=\"var(--bad)\" stroke-width=\"2\"/><text x=\"36\" y=\"182\" fill=\"var(--bad)\" font-size=\"13\" font-weight=\"700\">0.618 最後防線（帶量跌破＝結構失敗）</text></svg>",
  "elliott_wave": "<svg viewBox=\"0 0 560 210\" role=\"img\" aria-label=\"艾略特波浪 1 至 5 推升浪與 A-B-C 修正浪結構圖解\"><polyline points=\"24,175 95,120 140,148 255,44 300,82 375,30 430,118 475,78 536,158\" fill=\"none\" stroke=\"var(--accent)\" stroke-width=\"3\" stroke-linejoin=\"round\"/><text x=\"86\" y=\"110\" fill=\"var(--fg)\" font-size=\"14\" font-weight=\"700\">1</text><text x=\"135\" y=\"168\" fill=\"var(--good)\" font-size=\"14\" font-weight=\"700\">2 (0.5–0.618)</text><text x=\"245\" y=\"34\" fill=\"var(--good)\" font-size=\"14\" font-weight=\"700\">3 主升最長</text><text x=\"295\" y=\"102\" fill=\"var(--fg2)\" font-size=\"14\" font-weight=\"700\">4</text><text x=\"368\" y=\"22\" fill=\"var(--bad)\" font-size=\"14\" font-weight=\"700\">5 背離減槓桿</text><text x=\"424\" y=\"138\" fill=\"var(--bad)\" font-size=\"14\" font-weight=\"700\">A</text><text x=\"468\" y=\"68\" fill=\"var(--bad)\" font-size=\"14\" font-weight=\"700\">B 誘多陷阱</text><text x=\"528\" y=\"178\" fill=\"var(--bad)\" font-size=\"14\" font-weight=\"700\">C</text></svg>",
  "macro_matrix": "<svg viewBox=\"0 0 560 210\" role=\"img\" aria-label=\"景氣與估值四象限矩陣圖解：目前位於景氣過熱且估值偏貴的象限三\"><rect x=\"16\" y=\"12\" width=\"256\" height=\"86\" rx=\"8\" fill=\"var(--sunk)\" stroke=\"var(--good)\" stroke-width=\"1.8\"/><text x=\"30\" y=\"40\" fill=\"var(--good)\" font-size=\"14\" font-weight=\"700\">象限一：景氣低檔 ＋ 估值便宜</text><text x=\"30\" y=\"68\" fill=\"var(--fg)\" font-size=\"13\">黃金重擊區：積極配置 0050／正二</text><rect x=\"288\" y=\"12\" width=\"256\" height=\"86\" rx=\"8\" fill=\"var(--sunk)\" stroke=\"var(--line)\" stroke-width=\"1.5\"/><text x=\"302\" y=\"40\" fill=\"var(--fg)\" font-size=\"14\" font-weight=\"700\">象限二：景氣擴張 ＋ 估值合理</text><text x=\"302\" y=\"68\" fill=\"var(--fg2)\" font-size=\"13\">順風持有區：沿週線結構抱牢</text><rect x=\"16\" y=\"112\" width=\"256\" height=\"86\" rx=\"8\" fill=\"var(--sunk)\" stroke=\"var(--accent)\" stroke-width=\"2.2\"/><text x=\"30\" y=\"140\" fill=\"var(--accent)\" font-size=\"14\" font-weight=\"700\">象限三：景氣過熱 ＋ 估值偏貴 ★</text><text x=\"30\" y=\"168\" fill=\"var(--fg)\" font-size=\"13\">高檔防守：不追正二、盯緊週 20MA</text><rect x=\"288\" y=\"112\" width=\"256\" height=\"86\" rx=\"8\" fill=\"var(--sunk)\" stroke=\"var(--bad)\" stroke-width=\"1.8\"/><text x=\"302\" y=\"140\" fill=\"var(--bad)\" font-size=\"14\" font-weight=\"700\">象限四：景氣轉弱 ＋ 估值偏貴</text><text x=\"302\" y=\"168\" fill=\"var(--fg)\" font-size=\"13\">逆風防禦：大幅降槓桿、拉高現金</text></svg>",
  "expectancy_rr": "<svg viewBox=\"0 0 560 190\" role=\"img\" aria-label=\"盈虧比與期望值對比圖解：勝率 40% 配 2.5 倍盈虧比為正期望值，高勝率凹單為負期望值\"><rect x=\"20\" y=\"18\" width=\"520\" height=\"70\" rx=\"8\" fill=\"rgba(60,179,113,0.12)\" stroke=\"var(--good)\"/><text x=\"36\" y=\"46\" fill=\"var(--good)\" font-size=\"14\" font-weight=\"700\">紀律系統型：勝率 40% ｜ 平均賺 +2.5R ／ 嚴守止損 -1.0R</text><text x=\"36\" y=\"72\" fill=\"var(--fg)\" font-size=\"13\">期望值 E = (0.4×2.5) - (0.6×1.0) = +0.40R（長期穩健複利）</text><rect x=\"20\" y=\"104\" width=\"520\" height=\"70\" rx=\"8\" fill=\"rgba(217,83,79,0.12)\" stroke=\"var(--bad)\"/><text x=\"36\" y=\"132\" fill=\"var(--bad)\" font-size=\"14\" font-weight=\"700\">散戶凹單型：勝率 75% ｜ 賺 +0.5R 急跑 ／ 凹單砍 -3.0R</text><text x=\"36\" y=\"158\" fill=\"var(--fg)\" font-size=\"13\">期望值 E = (0.75×0.5) - (0.25×3.0) = -0.375R（越做越虧）</text></svg>"
};

  /* 頁籤 4：學習地圖（簡報閃卡 ＋ SVG 圖解 ＋ 極簡目錄） */
  function renderLessonDiagram(key) {
    const svg = LESSON_DIAGRAMS[key];
    if (!svg) return null;
    const box = el("div", { className: "lesson-svg-box" });
    box.innerHTML = svg;
    return box;
  }

  function renderStructuredBullets(sec) {
    const type = sec.visualType || "cards";
    if (type === "steps") {
      return el("div", { className: "step-strip" }, sec.bullets.map((b, idx) => {
        const parts = b.split(/：|→/);
        const title = parts.length > 1 ? parts[0] : "步驟 " + (idx + 1);
        const body = parts.length > 1 ? b.slice(parts[0].length + 1).trim() : b;
        return el("div", { className: "step-card" }, [
          el("span", { className: "step-num num", textContent: "步驟 " + (idx + 1) }),
          el("strong", { textContent: title }),
          el("p", { textContent: body })
        ]);
      }));
    }
    const gridClass = type === "compare" ? "compare-grid" : "flash-card-grid";
    return el("div", { className: gridClass }, sec.bullets.map((b) => {
      const idx = b.indexOf("：");
      const hasHead = idx > 0 && idx <= 18;
      const head = hasHead ? b.slice(0, idx) : "";
      const body = hasHead ? b.slice(idx + 1).trim() : b;
      return el("div", { className: "mini-concept-card" }, [
        head ? el("strong", { textContent: head }) : null,
        el("p", { textContent: body })
      ]);
    }));
  }
  function renderCurriculum() {
    const root = document.getElementById("panel-curriculum");
    root.innerHTML = "";
    const allFlat = data.curriculum.flatMap((c) => c.lessons);
    if (!expandedChapterId) {
      const firstTodo = data.curriculum.find((ch) => ch.lessons.some((l) => (playbookState.lessonStatus[l.id] || "todo") !== "done"));
      expandedChapterId = (firstTodo || data.curriculum[0]).id;
    }

    root.appendChild(
      el("div", { className: "hero-head" }, [
        el("h1", { textContent: "台股大盤與指數型 ETF 學習地圖（28 堂）" }),
        el("p", { textContent: "閃卡式核心重點＋專屬 SVG 圖解＋實戰演練，所有進度與筆記皆自動同步。" })
      ])
    );

    const activeLesson = showLessonModalId && data.lessonsMap ? data.lessonsMap[showLessonModalId] : null;
    if (activeLesson) {
      const les = activeLesson;
      const metaLesson = allFlat.find((x) => x.id === les.id) || {};
      const totalSlides = 1 + les.sections.length + 1;
      if (lessonSlideIndex < 0) lessonSlideIndex = 0;
      if (lessonSlideIndex >= totalSlides) lessonSlideIndex = totalSlides - 1;
      const curIdx = allFlat.findIndex((x) => x.id === les.id);
      const prevL = curIdx > 0 ? allFlat[curIdx - 1] : null;
      const nextL = curIdx >= 0 && curIdx < allFlat.length - 1 ? allFlat[curIdx + 1] : null;

      const lessonSelect = el("select", {
        "aria-label": "快速切換課程",
        className: "lesson-picker",
        onChange: (e) => { showLessonModalId = e.target.value; lessonSlideIndex = 0; showRubric = false; renderCurriculum(); }
      }, data.curriculum.map((ch) =>
        el("optgroup", { label: ch.chapterTitle }, ch.lessons.map((l) => {
          const opt = el("option", { value: l.id, textContent: l.id + " " + l.title });
          if (l.id === les.id) opt.selected = true;
          return opt;
        }))
      ));

      const slideLabels = ["核心破題", ...les.sections.map((_, i) => "重點 " + (i + 1)), "實戰演練"];
      const pct = Math.round(((lessonSlideIndex + 1) / totalSlides) * 100);

      let slideBody = null;
      if (lessonSlideIndex === 0) {
        slideBody = el("div", { className: "flashcard-slide" }, [
          el("div", { className: "quote-box", textContent: "核心破題：" + les.coreQuote }),
          les.metrics?.length ? el("div", { className: "metric-line num" }, les.metrics.map((m) => el("span", { textContent: m }))) : null,
          metaLesson.painPoint ? el("div", { className: "mini-concept-card", style: "margin-top:12px;" }, [
            el("strong", { textContent: "解決的實戰痛點" }),
            el("p", { textContent: metaLesson.painPoint })
          ]) : null
        ]);
      } else if (lessonSlideIndex <= les.sections.length) {
        const sec = les.sections[lessonSlideIndex - 1];
        slideBody = el("div", { className: "flashcard-slide" }, [
          el("h3", { style: "margin:0 0 12px;", textContent: sec.heading }),
          sec.diagramKey ? renderLessonDiagram(sec.diagramKey) : null,
          renderStructuredBullets(sec)
        ]);
      } else {
        const answerBox = el("textarea", { rows: "4", placeholder: "在這裡寫下本堂課實戰題作答..." });
        answerBox.value = playbookState.exerciseAnswers[les.id] || "";
        answerBox.addEventListener("change", (e) => {
          playbookState.exerciseAnswers[les.id] = e.target.value;
          savePlaybook("已儲存 " + les.id + " 作答");
        });

        const noteBox = el("textarea", { rows: "2", placeholder: "寫下本堂心得或疑問..." });
        noteBox.value = playbookState.lessonNotes[les.id] || "";
        noteBox.addEventListener("change", (e) => {
          playbookState.lessonNotes[les.id] = e.target.value;
          savePlaybook("已儲存 " + les.id + " 筆記");
        });

        const rubricDiv = el("div", {
          className: "stress-box",
          style: showRubric ? "display:block;" : "display:none;"
        }, [
          el("strong", { textContent: "客觀評分標準（滿分 100 分）" }),
          el("ol", { style: "margin:8px 0 0; padding-left:20px;" }, les.exercise.rubric.map((r) => el("li", { textContent: r })))
        ]);

        const isDone = playbookState.lessonStatus[les.id] === "done";
        slideBody = el("div", { className: "flashcard-slide" }, [
          el("h3", { style: "margin:0 0 8px;", textContent: "實戰演練題" }),
          el("p", { style: "white-space:pre-line; margin:0 0 10px;", textContent: les.exercise.prompt }),
          answerBox,
          el("div", { className: "lesson-actions", style: "margin:10px 0 14px;" }, [
            el("button", { className: "btn sm", type: "button", textContent: "儲存作答", onClick: () => { playbookState.exerciseAnswers[les.id] = answerBox.value; savePlaybook("已儲存 " + les.id + " 實戰作答"); } }),
            el("button", { className: "btn ghost sm", type: "button", textContent: showRubric ? "隱藏評分標準" : "顯示評分標準", onClick: () => { showRubric = !showRubric; renderCurriculum(); } }),
            el("button", { className: "btn ghost sm", type: "button", textContent: "複製作答", onClick: () => {
              const payload = "【" + les.title + " 實戰作答】\n" + (answerBox.value.trim() || "（尚未填寫）");
              if (navigator.clipboard?.writeText) navigator.clipboard.writeText(payload).then(() => showToast("已複製到剪貼簿"));
            }}),
            el("button", { className: "btn sm " + (isDone ? "ghost" : ""), type: "button", textContent: isDone ? "已完成 ✓" : "標記為已完成", onClick: () => {
              playbookState.lessonStatus[les.id] = isDone ? "doing" : "done";
              savePlaybook("已更新 " + les.id + " 狀態");
              renderCurriculum();
            }})
          ]),
          rubricDiv,
          el("h4", { style: "margin:14px 0 6px; font-size:14px;", textContent: "本堂心得筆記" }),
          noteBox,
          el("div", { className: "lesson-actions", style: "margin-top:8px;" }, [
            el("button", { className: "btn ghost sm", type: "button", textContent: "儲存筆記", onClick: () => { playbookState.lessonNotes[les.id] = noteBox.value; savePlaybook("已儲存 " + les.id + " 筆記"); } })
          ])
        ]);
      }
      root.appendChild(
        el("div", { className: "flashcard-stage", id: "lesson-reader-box" }, [
          el("div", { className: "signal-head", style: "flex-wrap:wrap; gap:10px;" }, [
            el("h2", { style: "margin:0;", textContent: les.title }),
            el("div", { className: "lesson-actions" }, [
              lessonSelect,
              el("button", { className: "btn ghost sm", type: "button", disabled: !prevL ? "" : null, textContent: "上一堂", onClick: () => { if (prevL) { showLessonModalId = prevL.id; lessonSlideIndex = 0; showRubric = false; renderCurriculum(); } } }),
              el("button", { className: "btn ghost sm", type: "button", disabled: !nextL ? "" : null, textContent: "下一堂", onClick: () => { if (nextL) { showLessonModalId = nextL.id; lessonSlideIndex = 0; showRubric = false; renderCurriculum(); } } }),
              el("button", { className: "btn ghost sm", type: "button", textContent: "收合", onClick: () => { showLessonModalId = null; renderCurriculum(); } })
            ])
          ]),
          el("div", { className: "flashcard-meta-bar" }, [
            el("div", { className: "slide-segmented", role: "tablist", "aria-label": "閃卡分頁" }, slideLabels.map((lbl, idx) =>
              el("button", { className: "slide-tab" + (idx === lessonSlideIndex ? " active" : ""), type: "button", role: "tab", "aria-selected": idx === lessonSlideIndex ? "true" : "false", textContent: lbl, onClick: () => { lessonSlideIndex = idx; renderCurriculum(); } })
            )),
            el("span", { className: "slide-counter num", textContent: (lessonSlideIndex + 1) + " / " + totalSlides })
          ]),
          el("div", { className: "flashcard-progress" }, [
            el("div", { className: "flashcard-progress-fill", style: "width:" + pct + "%;" })
          ]),
          slideBody,
          el("div", { className: "flashcard-nav" }, [
            el("button", { className: "btn ghost sm", type: "button", disabled: lessonSlideIndex === 0 ? "" : null, textContent: "← 上一張", onClick: () => { if (lessonSlideIndex > 0) { lessonSlideIndex--; renderCurriculum(); } } }),
            el("span", { className: "muted-text", textContent: "支援鍵盤 ← / → 翻頁" }),
            el("button", { className: "btn sm", type: "button", disabled: lessonSlideIndex >= totalSlides - 1 ? "" : null, textContent: "下一張 →", onClick: () => { if (lessonSlideIndex < totalSlides - 1) { lessonSlideIndex++; renderCurriculum(); } } })
          ])
        ])
      );
    }

    data.curriculum.forEach((chapter) => {
      const doneInCh = chapter.lessons.filter((l) => playbookState.lessonStatus[l.id] === "done").length;
      const isExpanded = expandedChapterId === chapter.id;
      const listEl = el("div", { className: "lesson-list", style: isExpanded ? "display:block;" : "display:none;" });
      const header = el("div", {
        className: "chapter-header",
        onClick: () => { expandedChapterId = isExpanded ? "__none__" : chapter.id; renderCurriculum(); }
      }, [
        el("div", null, [el("h3", { textContent: chapter.chapterTitle }), el("p", { textContent: chapter.coreThesis })]),
        el("span", { className: "tag tone-blue num", textContent: doneInCh + " / " + chapter.lessons.length + " 完成" })
      ]);

      chapter.lessons.forEach((lesson) => {
        const st = playbookState.lessonStatus[lesson.id] || "todo";
        const sel = el("select", {
          "aria-label": lesson.title + " 狀態",
          onChange: (e) => { playbookState.lessonStatus[lesson.id] = e.target.value; savePlaybook("已更新 " + lesson.id + " 狀態"); renderCurriculum(); }
        }, [
          el("option", { value: "todo", textContent: "待上課" }),
          el("option", { value: "doing", textContent: "學習中" }),
          el("option", { value: "done", textContent: "已完成" })
        ]);
        sel.value = st;
        const actions = [sel];
        if (lesson.hasContent) {
          actions.push(el("button", {
            className: "btn sm",
            type: "button",
            textContent: showLessonModalId === lesson.id ? "閱讀中" : "進入閃卡",
            onClick: () => {
              showLessonModalId = lesson.id; lessonSlideIndex = 0; showRubric = false; expandedChapterId = chapter.id;
              renderCurriculum();
              document.getElementById("lesson-reader-box")?.scrollIntoView({ behavior: "smooth" });
            }
          }));
        }
        listEl.appendChild(
          el("div", { className: "lesson-row" }, [
            el("div", { className: "lesson-top" }, [
              el("div", { className: "lesson-title-wrap" }, [
                el("span", { className: "num", style: "font-weight:700; color:var(--accent);", textContent: lesson.id }),
                el("strong", { textContent: lesson.title }),
                el("span", { className: "lesson-dim-text", textContent: "· " + lesson.dimension })
              ]),
              el("div", { className: "lesson-actions" }, actions)
            ]),
            el("p", { className: "muted-text", style: "margin:4px 0 0;", textContent: lesson.thesis })
          ])
        );
      });
      root.appendChild(el("div", { className: "chapter-block" }, [header, listEl]));
    });
  }
  /* 頁籤 5：復盤日誌與備份 */
  function renderChecklist() {
    const root = document.getElementById("panel-checklist");
    root.innerHTML = "";
    const tpl = data.checklists[checklistMode];
    const todayStr = new Date().toISOString().slice(0, 10);

    const importPlaybookInput = el("input", {
      type: "file",
      accept: "application/json",
      hidden: "",
      onChange: (e) => {
        const f = e.target.files?.[0];
        if (!f) return;
        const r = new FileReader();
        r.onload = () => {
          try {
            const parsed = JSON.parse(String(r.result));
            playbookState = Object.assign(defaultPlaybookState(), parsed);
            savePlaybook("已還原學習進度與復盤備份");
            renderAll();
          } catch (err) {
            showToast("備份檔 JSON 格式錯誤");
          }
        };
        r.readAsText(f);
      }
    });

    root.appendChild(
      el("div", { className: "hero-head" }, [
        el("div", { className: "signal-head" }, [
          el("div", null, [
            el("h1", { textContent: "實戰檢核與交易復盤日誌" }),
            el("p", { textContent: "嚴格分流核心週線復盤與衛星盤後短線檢核，未完成止損與 1:2 盈虧比檢核不開倉。" })
          ]),
          el("div", { className: "lesson-actions" }, [
            el("button", {
              className: "btn ghost sm",
              type: "button",
              textContent: "匯出學習與復盤 JSON",
              onClick: () => {
                const blob = new Blob([JSON.stringify(playbookState, null, 2)], { type: "application/json" });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = "tw-stock-playbook-backup-" + todayStr + ".json";
                a.click();
                URL.revokeObjectURL(url);
                showToast("已下載 JSON 備份");
              }
            }),
            el("label", { className: "btn ghost sm" }, ["匯入備份", importPlaybookInput])
          ])
        ])
      ])
    );

    root.appendChild(
      el("div", { className: "lesson-actions", style: "margin-bottom:14px;" }, [
        el("button", {
          className: "btn " + (checklistMode === "weeklyCore" ? "" : "ghost"),
          type: "button",
          textContent: "每週核心倉位復盤",
          onClick: () => { checklistMode = "weeklyCore"; renderChecklist(); }
        }),
        el("button", {
          className: "btn " + (checklistMode === "dailySatellite" ? "" : "ghost"),
          type: "button",
          textContent: "每日衛星盤後檢核",
          onClick: () => { checklistMode = "dailySatellite"; renderChecklist(); }
        })
      ])
    );

    const dateIn = el("input", { type: "date", value: todayStr });
    const closeIn = el("input", { type: "text", placeholder: "例：41,252.01 (-0.69%)" });
    const scenSel = el("select", null, [
      el("option", { value: "劇本 B：高檔區間震盪", textContent: "劇本 B：高檔區間震盪" }),
      el("option", { value: "劇本 A：強勢化解賣壓", textContent: "劇本 A：強勢化解賣壓" }),
      el("option", { value: "劇本 C：估值修正偏空防禦", textContent: "劇本 C：估值修正偏空防禦" })
    ]);
    const planIn = el("input", { type: "text", placeholder: "例：跌破 40,884 減碼／止損，盈虧比 >= 2:1" });
    const noteIn = el("textarea", { rows: "3", placeholder: "寫下本週或今日最關鍵的一句話檢討與下期觀察變數..." });
    const checks = tpl.items.map((txt) => ({ txt, cb: el("input", { type: "checkbox" }) }));

    root.appendChild(
      el("div", { className: "card" }, [
        el("h2", { textContent: tpl.title }),
        el("p", { className: "muted-text", style: "margin-bottom:12px;", textContent: tpl.subtitle }),
        el("div", { className: "grid-3", style: "margin-bottom:12px;" }, [
          el("div", { className: "field" }, [el("label", { textContent: "復盤日期" }), dateIn]),
          el("div", { className: "field" }, [el("label", { textContent: "加權指數收盤" }), closeIn]),
          el("div", { className: "field" }, [el("label", { textContent: "適用劇本" }), scenSel])
        ]),
        el("div", { className: "field", style: "margin-bottom:12px;" }, [
          el("label", { textContent: checklistMode === "weeklyCore" ? "核心減碼防線與槓桿界線" : "衛星進場條件、止損點與盈虧比" }),
          planIn
        ]),
        el("div", { className: "check-items" }, checks.map((c) => el("label", { className: "check-item" }, [c.cb, el("span", { textContent: c.txt })]))),
        el("div", { className: "field", style: "margin-bottom:12px;" }, [el("label", { textContent: "復盤結論與紀律自評" }), noteIn]),
        el("button", {
          className: "btn",
          type: "button",
          textContent: "儲存本次復盤紀錄",
          onClick: () => {
            playbookState.reviewLogs.unshift({
              id: Date.now(),
              mode: checklistMode === "weeklyCore" ? "每週核心復盤" : "每日衛星盤後",
              date: dateIn.value || todayStr,
              indexClose: closeIn.value.trim() || "未填寫點位",
              scenario: scenSel.value,
              plan: planIn.value.trim(),
              checkedCount: checks.filter((c) => c.cb.checked).length,
              totalCount: checks.length,
              note: noteIn.value.trim()
            });
            savePlaybook("已儲存復盤紀錄");
            renderChecklist();
          }
        })
      ])
    );

    const histCard = el("div", { className: "card" }, [
      el("h2", { textContent: "歷史復盤紀錄（" + playbookState.reviewLogs.length + " 筆）" })
    ]);
    if (!playbookState.reviewLogs.length) {
      histCard.appendChild(el("p", { className: "muted-text", textContent: "尚無紀錄，完成上方檢核後儲存即可累積跨裝置復盤日誌。" }));
    } else {
      playbookState.reviewLogs.forEach((log) => {
        histCard.appendChild(
          el("div", { className: "log-entry" }, [
            el("div", { className: "signal-head" }, [
              el("strong", { className: "num", textContent: `[${log.mode}] ${log.date} ｜ 指數：${log.indexClose}` }),
              el("div", { className: "lesson-actions" }, [
                el("span", { className: "tag tone-blue num", textContent: `完成 ${log.checkedCount}/${log.totalCount}` }),
                el("button", {
                  className: "btn danger sm",
                  type: "button",
                  textContent: "刪除",
                  onClick: () => {
                    playbookState.reviewLogs = playbookState.reviewLogs.filter((x) => x.id !== log.id);
                    savePlaybook("已刪除紀錄");
                    renderChecklist();
                  }
                })
              ])
            ]),
            el("p", { className: "muted-text", textContent: "劇本：" + log.scenario + (log.plan ? " ｜ 防線與計畫：" + log.plan : "") }),
            log.note ? el("p", { style: "margin:6px 0 0;", textContent: log.note }) : null
          ])
        );
      });
    }
    root.appendChild(histCard);
  }

  function renderAll() {
    updateHud();
    renderAuthArea();
    renderOverview();
    renderAssets();
    renderReport();
    renderCurriculum();
    renderChecklist();
  }

  function setupEvents() {
    document.querySelectorAll(".tab-btn").forEach((b) => {
      b.addEventListener("click", () => switchTab(b.dataset.tab));
    });
    document.getElementById("brand-link").addEventListener("click", (e) => {
      e.preventDefault();
      switchTab("overview");
    });
    document.getElementById("btn-theme").addEventListener("click", () => {
      const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
      document.documentElement.dataset.theme = next;
      try {
        localStorage.setItem(THEME_KEY, next);
      } catch (e) {}
      showToast(next === "dark" ? "已切換為金融終端深色模式" : "已切換為筆記本淺色模式");
    });

    document.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      const activeTag = document.activeElement?.tagName;
      if (["INPUT", "TEXTAREA", "SELECT"].includes(activeTag)) return;
      const panel = document.getElementById("panel-curriculum");
      if (!panel || !panel.classList.contains("active") || !showLessonModalId) return;
      const les = data.lessonsMap?.[showLessonModalId];
      if (!les) return;
      const totalSlides = 1 + les.sections.length + 1;
      if (e.key === "ArrowLeft" && lessonSlideIndex > 0) {
        lessonSlideIndex--;
        renderCurriculum();
      } else if (e.key === "ArrowRight" && lessonSlideIndex < totalSlides - 1) {
        lessonSlideIndex++;
        renderCurriculum();
      }
    });
  }

  async function loadBriefArchive() {
    try {
      const resp = await fetch("./reports/daily/index.json?t=" + Date.now(), { cache: "no-store" });
      if (!resp.ok) return;
      const items = await resp.json();
      if (!Array.isArray(items) || !items.length) return;
      const root = document.getElementById("panel-overview");
      if (!root) return;
      const existing = root.querySelector(".a4-archive-card");
      if (existing) existing.remove();

      const list = el("div", { className: "archive-list" },
        items.slice(0, 14).map((item) =>
          el("div", { className: "archive-row" }, [
            el("div", { className: "archive-info" }, [
              el("strong", { className: "num", textContent: item.tradeDate }),
              el("span", { className: "muted-text", textContent: " · 關鍵線 " + Number(item.keyLine || 0).toLocaleString("zh-TW") + " · " + (item.headline || "") })
            ]),
            el("a", {
              className: "btn ghost sm",
              href: "./" + item.pdfPath,
              target: "_blank",
              rel: "noopener",
              textContent: "開啟 A4 PDF"
            })
          ])
        )
      );

      root.appendChild(el("div", { className: "card a4-archive-card" }, [
        el("div", { className: "stage-head" }, [
          el("h2", { textContent: "歷史 A4 盤前早報歸檔" }),
          el("span", { className: "tag tone-blue num", textContent: "共 " + items.length + " 份" })
        ]),
        list
      ]));
    } catch (e) {}
  }

  async function refreshLatestBrief() {
    try {
      const resp = await fetch("./data/daily_brief.json?t=" + Date.now(), { cache: "no-store" });
      if (!resp.ok) return;
      const latest = await resp.json();
      const currentGen = (window.TW_DAILY_BRIEF && window.TW_DAILY_BRIEF.generatedAt) || "";
      if (latest && latest.generatedAt && latest.generatedAt > currentGen) {
        window.TW_DAILY_BRIEF = latest;
        renderOverview();
      }
    } catch (e) {}
    loadBriefArchive();
  }

  setupEvents();
  try {
    const qp = new URLSearchParams(location.search);
    const qTab = qp.get("tab");
    const qLesson = qp.get("lesson");
    const qSlide = qp.get("slide");
    if (qLesson && data.lessonsMap?.[qLesson]) showLessonModalId = qLesson;
    if (qSlide !== null && !Number.isNaN(Number(qSlide))) lessonSlideIndex = Number(qSlide);
    if (qTab && document.getElementById("panel-" + qTab)) switchTab(qTab);
  } catch (e) {}
  renderAll();
  refreshLatestBrief();
  initFirebase();
})();
