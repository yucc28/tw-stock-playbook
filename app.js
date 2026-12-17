(function () {
  const OWNER_EMAIL = "cty0906873007@gmail.com";
  const STORAGE_PLAYBOOK_KEY = "tw_stock_playbook_state_v2";
  const STORAGE_FINANCE_KEY = "tw_stock_playbook_finance_local_v1";
  const STORAGE_RISK_LOCAL_KEY = "tw_stock_playbook_risk_local_v2";
  const STORAGE_SHEET_ID_KEY = "tw_stock_playbook_sheet_id_v1";
  const SESSION_SHEETS_TOKEN_KEY = "tw_playbook_gsheets_token";
  const SESSION_SHEETS_EXP_KEY = "tw_playbook_gsheets_exp";
  const SHEETS_RANGE = "工作表1!A1:P55";
  const THEME_KEY = "twplaybook_theme";
  const data = window.PLAYBOOK_DATA;

  let fbAuth = null;
  let fbDb = null;
  let currentUser = null;
  let isAuthenticating = false;
  let isSyncingCloud = false;
  let isSyncingSheet = false;
  let syncStatusText = "本機模式";
  let lastSyncAt = null;
  let checklistMode = "weeklyCore";
  let showRubric = false;
  let showLessonModalId = "1-1";
  let lessonSlideIndex = 0;
  let expandedChapterId = null;
  let selectedRadarPrice = null;
  let radarRangeScope = "near";
  let radarSimPrice = null;

  // Local-First 風控試算與真實持倉壓測狀態
  let stressMarketPct = -10;
  let stressExtraRepay = 0;
  let stressBeta2x = true;
  let syncedStressPct = -10;
  let syncedStressRepay = 0;
  let syncedStressBeta2x = true;
  let riskSimOpenOverride = null;

  function defaultRiskSim() {
    return {
      stockWan: "",
      cashWan: "",
      debtWan: "",
      lev2xPct: "0",
      isSample: false,
      updatedAt: null
    };
  }

  function loadLocalRiskSim() {
    try {
      const raw = localStorage.getItem(STORAGE_RISK_LOCAL_KEY);
      if (!raw) return defaultRiskSim();
      return Object.assign(defaultRiskSim(), JSON.parse(raw));
    } catch (e) {
      return defaultRiskSim();
    }
  }

  function saveLocalRiskSim(sim) {
    sim.updatedAt = new Date().toISOString();
    try {
      localStorage.setItem(STORAGE_RISK_LOCAL_KEY, JSON.stringify(sim));
    } catch (e) {}
  }

  let riskSim = loadLocalRiskSim();

  function getTaipeiParts(nowInput) {
    const d = nowInput instanceof Date ? nowInput : new Date();
    const tpe = new Date(d.getTime() + 8 * 3600000);
    return {
      dateObj: tpe,
      year: tpe.getUTCFullYear(),
      month: tpe.getUTCMonth(),
      dayOfMonth: tpe.getUTCDate(),
      weekday: tpe.getUTCDay(), // 0=Sun..6=Sat
      hour: tpe.getUTCHours(),
      minute: tpe.getUTCMinutes()
    };
  }

  function formatIsoFromTaipei(tpeDateObj) {
    const y = tpeDateObj.getUTCFullYear();
    const m = String(tpeDateObj.getUTCMonth() + 1).padStart(2, "0");
    const day = String(tpeDateObj.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function getSmartTradeDate(nowInput) {
    const p = getTaipeiParts(nowInput);
    const out = new Date(p.dateObj.getTime());
    const afterClose = p.hour > 13 || (p.hour === 13 && p.minute >= 30);
    if (p.weekday === 0) {
      out.setUTCDate(out.getUTCDate() - 2);
    } else if (p.weekday === 6) {
      out.setUTCDate(out.getUTCDate() - 1);
    } else if (!afterClose) {
      out.setUTCDate(out.getUTCDate() - (p.weekday === 1 ? 3 : 1));
    }
    return formatIsoFromTaipei(out);
  }

  function getTaipeiTodayIso(nowInput) {
    return formatIsoFromTaipei(getTaipeiParts(nowInput).dateObj);
  }

  function formatHHMM(isoInput) {
    const d = isoInput ? new Date(isoInput) : new Date();
    const p = getTaipeiParts(Number.isNaN(d.getTime()) ? new Date() : d);
    return String(p.hour).padStart(2, "0") + ":" + String(p.minute).padStart(2, "0");
  }

  function sanitizeForFirestore(val) {
    if (val === undefined) return undefined;
    if (val === null) return null;
    if (typeof val === "number") return Number.isFinite(val) ? val : null;
    if (typeof val === "string" || typeof val === "boolean") return val;
    if (Array.isArray(val)) {
      return val.map((item) => sanitizeForFirestore(item)).filter((item) => item !== undefined);
    }
    if (typeof val === "object") {
      const out = {};
      Object.keys(val).forEach((k) => {
        const cleaned = sanitizeForFirestore(val[k]);
        if (cleaned !== undefined) out[k] = cleaned;
      });
      return out;
    }
    return String(val);
  }
  function computeDimFreshness(briefDateStr, dim) {
    if (!dim || !dim.asOfDate) {
      return { isStale: true, daysDiff: 999, label: "待校準（缺資料日）" };
    }
    const bMs = Date.parse(briefDateStr + "T00:00:00+08:00");
    const aMs = Date.parse(dim.asOfDate + "T00:00:00+08:00");
    const diffDays = Number.isFinite(bMs) && Number.isFinite(aMs) ? Math.round((bMs - aMs) / 86400000) : 0;
    const ttl = Number(dim.staleAfterDays || 7);
    const isStale = diffDays > ttl;
    const slashDate = String(dim.asOfDate).replace(/-/g, "/");
    return {
      isStale,
      daysDiff: diffDays,
      badgeText: isStale ? `待校準（資料日 ${slashDate}）` : dim.label,
      metaText: `${dim.mode === "auto" ? "自動計算" : "人工校準"} · 資料日 ${slashDate}`
    };
  }

  function mergePlaybookStates(localSt, cloudSt) {
    const base = defaultPlaybookState();
    const loc = localSt || {};
    const cld = cloudSt || {};
    const statusOrder = { todo: 0, doing: 1, done: 2 };
    const mergedStatus = Object.assign({}, base.lessonStatus);
    Object.keys(mergedStatus).forEach((id) => {
      const ls = loc.lessonStatus?.[id] || "todo";
      const cs = cld.lessonStatus?.[id] || "todo";
      mergedStatus[id] = (statusOrder[cs] || 0) >= (statusOrder[ls] || 0) ? cs : ls;
    });

    const mergedNotes = Object.assign({}, loc.lessonNotes || {});
    Object.entries(cld.lessonNotes || {}).forEach(([k, v]) => {
      if (String(v || "").trim() || !(k in mergedNotes)) mergedNotes[k] = v;
    });

    const mergedAnswers = Object.assign({}, loc.exerciseAnswers || {});
    Object.entries(cld.exerciseAnswers || {}).forEach(([k, v]) => {
      if (String(v || "").trim() || !(k in mergedAnswers)) mergedAnswers[k] = v;
    });

    const seenLogs = new Map();
    [...(cld.reviewLogs || []), ...(loc.reviewLogs || [])].forEach((log) => {
      if (!log) return;
      const key = log.id ? String(log.id) : `${log.date}_${log.mode}_${log.indexClose}`;
      if (!seenLogs.has(key)) seenLogs.set(key, log);
    });
    const mergedLogs = Array.from(seenLogs.values()).sort((a, b) => Number(b.id || 0) - Number(a.id || 0));

    return {
      lessonStatus: mergedStatus,
      lessonNotes: mergedNotes,
      exerciseAnswers: mergedAnswers,
      reviewLogs: mergedLogs,
      updatedAt: cld.updatedAt || loc.updatedAt || null
    };
  }

  function defaultPlaybookState() {
    const statusMap = {};
    data.curriculum.forEach((ch) => {
      ch.lessons.forEach((l) => {
        statusMap[l.id] = l.defaultStatus || "todo";
      });
    });
    return { lessonStatus: statusMap, lessonNotes: {}, reviewLogs: [], exerciseAnswers: {}, updatedAt: null };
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
  let financeData = recomputeFinanceMetrics(loadLocalFinance());
  window.__TW_PLAYBOOK_HELPERS__ = {
    getSmartTradeDate,
    getTaipeiTodayIso,
    computeDimFreshness,
    mergePlaybookStates,
    sanitizeForFirestore,
    syncCloudNow: () => syncCloudNow(),
    syncFromGoogleSheets: (o) => syncFromGoogleSheets(o),
    _setTestClients: (auth, db, user) => {
      if (auth !== undefined) fbAuth = auth;
      if (db !== undefined) fbDb = db;
      if (user !== undefined) currentUser = user;
      renderAll();
    }
  };

  function showToast(msg) {
    const elToast = document.getElementById("toast");
    if (!elToast) return;
    elToast.textContent = msg;
    elToast.classList.add("show");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => elToast.classList.remove("show"), 2600);
  }

  function fmtNTD(val) {
    const n = Math.round(Number(val) || 0);
    return (n < 0 ? "-$" : "$") + Math.abs(n).toLocaleString("zh-TW");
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
    (children || []).forEach((c) => {
      if (c === null || c === undefined || c === false) return;
      node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    });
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
    (children || []).forEach((c) => {
      if (c) node.appendChild(c);
    });
    return node;
  }

  function setSyncLabel(text) {
    syncStatusText = text;
    const elSync = document.getElementById("sync-status");
    if (elSync) elSync.textContent = text;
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
      collateralAndMargin: { maintenanceRatioPct, totalCollateralValue, items },
      summary: { stockAssets, stockCost, stockUnrealizedPnl, totalDebt, netWorth, debtRatioPct }
    });
  }

  function savePlaybook(msg) {
    playbookState.updatedAt = new Date().toISOString();
    try {
      localStorage.setItem(STORAGE_PLAYBOOK_KEY, JSON.stringify(playbookState));
    } catch (e) {}
    updateHud();

    if (fbDb && currentUser) {
      setSyncLabel("雲端同步中...");
      const cleanPayload = sanitizeForFirestore(playbookState);
      return fbDb
        .collection("users")
        .doc(currentUser.uid)
        .collection("playbook")
        .doc("state")
        .set(cleanPayload)
        .then(() => {
          lastSyncAt = new Date().toISOString();
          const hhmm = formatHHMM(lastSyncAt);
          setSyncLabel("雲端已同步 " + hhmm);
          showToast((msg ? msg + " · " : "") + "已同步 " + hhmm);
          return true;
        })
        .catch((err) => {
          console.error("savePlaybook Firestore error:", err);
          const code = err?.code || "unknown";
          setSyncLabel("同步失敗 (" + code + ")");
          showToast("雲端同步失敗（" + code + "）：資料已先暫存本機");
          return false;
        });
    }
    if (msg) showToast(msg);
    return Promise.resolve(true);
  }

  function saveFinance(nextFinance, msg) {
    financeData = recomputeFinanceMetrics(nextFinance);
    try {
      localStorage.setItem(STORAGE_FINANCE_KEY, JSON.stringify(financeData));
    } catch (e) {}
    updateHud();

    if (fbDb && currentUser) {
      setSyncLabel("雲端寫入資產中...");
      const cleanFin = sanitizeForFirestore(financeData);
      return fbDb
        .collection("users")
        .doc(currentUser.uid)
        .collection("finance")
        .doc("latest")
        .set(cleanFin)
        .then(() => {
          lastSyncAt = new Date().toISOString();
          const hhmm = formatHHMM(lastSyncAt);
          setSyncLabel("雲端已同步 " + hhmm);
          showToast((msg ? msg + " · " : "") + "已同步 " + hhmm);
          return true;
        })
        .catch((err) => {
          console.error("saveFinance Firestore error:", err);
          const code = err?.code || "unknown";
          setSyncLabel("資產寫入失敗 (" + code + ")");
          showToast("資產雲端同步失敗（" + code + "）：資料已暫存本機");
          return false;
        });
    }
    if (msg) showToast(msg);
    return Promise.resolve(true);
  }
  function updateHud() {
    const all = data.curriculum.flatMap((c) => c.lessons);
    const done = all.filter((l) => playbookState.lessonStatus[l.id] === "done").length;
    const pct = Math.round((done / all.length) * 100);
    const pText = document.getElementById("hud-progress-text");
    const pFill = document.getElementById("hud-progress-fill");
    if (pText) pText.textContent = done + "/" + all.length;
    if (pFill) pFill.style.width = pct + "%";

    const badge = document.getElementById("hud-margin-badge");
    if (badge) {
      if (financeData && financeData.summary) {
        const m = financeData.collateralAndMargin?.maintenanceRatioPct || 0;
        badge.hidden = false;
        badge.textContent = "維持率 " + m.toFixed(1) + "%";
        badge.style.color = m >= 200 ? "var(--bear)" : m >= 140 ? "var(--amber)" : "var(--bull)";
      } else {
        badge.hidden = true;
      }
    }
  }

  function switchTab(tabId) {
    document.querySelectorAll(".tab-btn, .mobile-tab-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === tabId);
    });
    document.querySelectorAll(".panel").forEach((p) => {
      p.classList.toggle("active", p.id === "panel-" + tabId);
    });
  }

  function renderAuthArea() {
    const wrap = document.getElementById("auth-area");
    if (!wrap) return;
    wrap.innerHTML = "";
    if (currentUser) {
      const pill = el("div", { className: "user-pill" }, [
        el("span", { className: "muted-text", textContent: currentUser.displayName || "已登入" }),
        el("button", {
          className: "btn ghost sm",
          id: "btn-sync-header",
          type: "button",
          "data-sync-action": "sync-cloud",
          disabled: (isSyncingCloud || isSyncingSheet) ? "" : null,
          textContent: (isSyncingCloud || isSyncingSheet) ? "同步中..." : "同步"
        }),
        el("button", { className: "btn ghost sm", type: "button", textContent: "登出", onClick: () => fbAuth && fbAuth.signOut() })
      ]);
      wrap.appendChild(pill);
    } else {
      wrap.appendChild(
        el("button", {
          className: "btn sm",
          id: "btn-login",
          type: "button",
          "data-sync-action": "login",
          disabled: isAuthenticating ? "" : null,
          textContent: isAuthenticating ? "登入中..." : "Google 登入"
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
    try { return localStorage.getItem(STORAGE_SHEET_ID_KEY) || ""; } catch (e) { return ""; }
  }

  function setSavedSpreadsheetId(rawInput) {
    const parser = window.TWPlaybookSheetParser;
    const id = parser ? parser.extractSpreadsheetId(rawInput) : String(rawInput || "").trim();
    if (!id) return "";
    try { localStorage.setItem(STORAGE_SHEET_ID_KEY, id); } catch (e) {}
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
      console.error("signInWithGoogle aborted: Firebase Auth SDK unavailable");
      showToast("離線或 Firebase SDK 未載入，無法進行 Google 登入");
      return null;
    }
    if (location.protocol === "file:") {
      showToast("file:// 本地開啟不支援 Google OAuth，請改用線上網址");
      return null;
    }
    isAuthenticating = true;
    renderAuthArea();
    renderAssets();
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
      showToast("登入成功，正在同步雲端資料...");
      return token || "__SIGNED_IN__";
    } catch (err) {
      console.error("signInWithGoogle error:", err);
      const code = err?.code || "unknown";
      if (code === "auth/popup-blocked" || code === "auth/operation-not-supported-in-this-environment") {
        showToast("瀏覽器阻擋登入彈窗，改用跳轉登入...");
        try {
          await fbAuth.signInWithRedirect(buildGoogleProvider(forceConsent));
          return null;
        } catch (redirErr) {
          console.error("signInWithRedirect error:", redirErr);
          showToast("跳轉登入失敗（" + (redirErr?.code || "redirect-error") + "）");
          return null;
        }
      }
      const msgMap = {
        "auth/popup-closed-by-user": "登入視窗已關閉，若在手機端請確認允許彈窗或關閉無痕限制",
        "auth/cancelled-popup-request": "重複觸發登入視窗，請稍候再試",
        "auth/network-request-failed": "網路連線失敗，請確認網路後重試"
      };
      showToast((msgMap[code] || "登入失敗") + "（" + code + "）");
      return null;
    } finally {
      isAuthenticating = false;
      renderAuthArea();
      renderAssets();
    }
  }

  async function syncCloudNow() {
    if (!fbAuth || !fbDb) {
      console.error("syncCloudNow aborted: Firebase unavailable");
      setSyncLabel("離線模式（無法連線雲端）");
      showToast("離線或 Firebase 未載入，資料僅存於本機");
      return false;
    }
    if (!currentUser) {
      showToast("尚未登入，正在啟動 Google 登入...");
      const tok = await signInWithGoogle(false);
      if (!tok) return false;
      if (!currentUser) return false;
    }
    isSyncingCloud = true;
    setSyncLabel("雲端同步中...");
    renderAuthArea();
    renderAssets();
    try {
      const pbRef = fbDb.collection("users").doc(currentUser.uid).collection("playbook").doc("state");
      const pbSnap = await pbRef.get();
      if (pbSnap.exists) {
        playbookState = mergePlaybookStates(playbookState, pbSnap.data());
      }
      playbookState.updatedAt = new Date().toISOString();
      const cleanPb = sanitizeForFirestore(playbookState);
      await pbRef.set(cleanPb);
      try { localStorage.setItem(STORAGE_PLAYBOOK_KEY, JSON.stringify(playbookState)); } catch (e) {}

      const finRef = fbDb.collection("users").doc(currentUser.uid).collection("finance").doc("latest");
      if (financeData && financeData.summary) {
        await finRef.set(sanitizeForFirestore(financeData));
      } else {
        const finSnap = await finRef.get();
        if (finSnap.exists) {
          financeData = recomputeFinanceMetrics(finSnap.data());
          try { localStorage.setItem(STORAGE_FINANCE_KEY, JSON.stringify(financeData)); } catch (e) {}
        }
      }

      lastSyncAt = new Date().toISOString();
      const hhmm = formatHHMM(lastSyncAt);
      setSyncLabel("雲端已同步 " + hhmm);
      showToast("已同步 " + hhmm);
      return true;
    } catch (err) {
      console.error("syncCloudNow error:", err);
      const code = err?.code || "sync-error";
      setSyncLabel("同步失敗 (" + code + ")");
      showToast("雲端同步失敗（" + code + "）：" + (err?.message || "請稍後重試").slice(0, 60));
      return false;
    } finally {
      isSyncingCloud = false;
      renderAll();
    }
  }
  async function syncFromGoogleSheets(options) {
    const opts = options || {};
    const interactive = opts.interactive !== false;
    const parser = window.TWPlaybookSheetParser;
    if (!parser) {
      console.error("syncFromGoogleSheets aborted: parser missing");
      showToast("試算表解析模組尚未載入");
      return false;
    }
    const sheetId = opts.spreadsheetId || getSavedSpreadsheetId();
    if (!sheetId) {
      if (interactive) {
        showToast("請先於下方「連接個人 Google 試算表」貼上網址或 ID");
        document.getElementById("sheet-url-input")?.focus();
      }
      return false;
    }
    if (!fbAuth && !getValidSheetsToken()) {
      console.error("syncFromGoogleSheets aborted: Firebase Auth unavailable");
      if (interactive) showToast("離線或 Firebase 未載入，無法進行試算表授權同步");
      return false;
    }

    isSyncingSheet = true;
    setSyncLabel("同步試算表中...");
    renderAuthArea();
    renderAssets();
    try {
      let token = getValidSheetsToken();
      if (!token) {
        if (!interactive) return false;
        const authRes = await signInWithGoogle(false);
        token = getValidSheetsToken() || (authRes && authRes !== "__SIGNED_IN__" ? authRes : "");
        if (!token) {
          showToast("未取得 Google 試算表授權 Token，若瀏覽器阻擋彈窗請重試登入");
          return false;
        }
      }
      const apiUrl = "https://sheets.googleapis.com/v4/spreadsheets/" + encodeURIComponent(sheetId) + "/values/" + encodeURIComponent(SHEETS_RANGE);
      let resp = await fetch(apiUrl, { headers: { Authorization: "Bearer " + token } });
      if ((resp.status === 401 || resp.status === 403) && interactive) {
        clearSheetsToken();
        const freshRes = await signInWithGoogle(true);
        const freshToken = getValidSheetsToken() || (freshRes && freshRes !== "__SIGNED_IN__" ? freshRes : "");
        if (!freshToken) {
          showToast("試算表權限授權未完成，無法讀取（HTTP " + resp.status + "）");
          return false;
        }
        resp = await fetch(apiUrl, { headers: { Authorization: "Bearer " + freshToken } });
      }
      if (!resp.ok) {
        const errBody = await resp.text().catch(() => "");
        throw new Error("HTTP " + resp.status + (errBody ? " " + errBody.slice(0, 60) : ""));
      }
      const json = await resp.json();
      const parsed = parser.parseSheetValues(json.values || [], sheetId);
      setSavedSpreadsheetId(sheetId);
      await saveFinance(parsed, "已同步試算表");
      return true;
    } catch (err) {
      console.error("syncFromGoogleSheets error:", err);
      const code = err?.code || err?.message || "sheets-error";
      setSyncLabel("試算表同步失敗");
      if (interactive) showToast("試算表同步失敗（" + String(code).slice(0, 60) + "）");
      return false;
    } finally {
      isSyncingSheet = false;
      renderAll();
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

      fbAuth.getRedirectResult()
        .then((res) => {
          if (res && res.user) {
            if (res.user.email !== OWNER_EMAIL) {
              fbAuth.signOut();
              clearSheetsToken();
              showToast("僅限擁有者帳號登入：" + OWNER_EMAIL);
              return;
            }
            const tok = res.credential?.accessToken || "";
            if (tok) saveSheetsToken(tok);
            showToast("跳轉登入成功，正在同步雲端資料...");
          }
        })
        .catch((err) => {
          console.error("getRedirectResult error:", err);
          showToast("跳轉登入回流失敗（" + (err?.code || "redirect-error") + "）");
        });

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
          setSyncLabel("讀取雲端中...");
          try {
            const pbSnap = await fbDb.collection("users").doc(currentUser.uid).collection("playbook").doc("state").get();
            if (pbSnap.exists) {
              playbookState = mergePlaybookStates(playbookState, pbSnap.data());
              localStorage.setItem(STORAGE_PLAYBOOK_KEY, JSON.stringify(playbookState));
            }
            const finSnap = await fbDb.collection("users").doc(currentUser.uid).collection("finance").doc("latest").get();
            if (finSnap.exists) {
              financeData = recomputeFinanceMetrics(finSnap.data());
              localStorage.setItem(STORAGE_FINANCE_KEY, JSON.stringify(financeData));
              if (financeData.sourceSpreadsheetId) setSavedSpreadsheetId(financeData.sourceSpreadsheetId);
            }
            lastSyncAt = new Date().toISOString();
            setSyncLabel("雲端已同步 " + formatHHMM(lastSyncAt));
            if (getValidSheetsToken() && getSavedSpreadsheetId()) {
              syncFromGoogleSheets({ interactive: false });
            }
          } catch (err) {
            console.error("onAuthStateChanged Firestore sync error:", err);
            setSyncLabel("雲端讀取失敗 (" + (err?.code || "err") + ")");
            showToast("讀取雲端資料失敗（" + (err?.code || "unknown") + "）：暫用本機資料");
          }
        } else {
          clearSheetsToken();
          setSyncLabel(location.protocol === "file:" ? "本機模式" : "未登入");
        }
        renderAll();
      });
    } catch (e) {
      console.error("initFirebase error:", e);
      setSyncLabel("本機模式");
    }
  }
  function spreadTrackLabels(items, minGap, minX, maxX) {
    if (!items.length) return;
    items.sort((a, b) => a.ax - b.ax);
    const effGap = items.length > 1 ? Math.min(minGap, Math.floor((maxX - minX) / Math.max(1, items.length - 1))) : minGap;
    items.forEach((it) => { it.lx = Math.max(minX, Math.min(maxX, it.ax)); });
    for (let iter = 0; iter < 28; iter++) {
      for (let i = 0; i < items.length - 1; i++) {
        const gap = items[i + 1].lx - items[i].lx;
        if (gap < effGap) {
          const push = (effGap - gap) * 0.5;
          items[i].lx -= push;
          items[i + 1].lx += push;
        }
      }
      items.forEach((it) => { it.lx = Math.max(minX, Math.min(maxX, it.lx)); });
    }
    for (let i = 1; i < items.length; i++) {
      if (items[i].lx < items[i - 1].lx + effGap) items[i].lx = items[i - 1].lx + effGap;
    }
    if (items[items.length - 1].lx > maxX) {
      items[items.length - 1].lx = maxX;
      for (let i = items.length - 2; i >= 0; i--) {
        if (items[i].lx > items[i + 1].lx - effGap) items[i].lx = Math.max(minX, items[i + 1].lx - effGap);
      }
    }
  }

  function buildRangeChartSvg(cfg) {
    const validNodes = (cfg.levels || [])
      .filter((l) => Number.isFinite(Number(l.price)) && Number(l.price) > 0)
      .slice()
      .sort((a, b) => Number(a.price) - Number(b.price));
    const anchor = Number.isFinite(Number(cfg.anchorPrice)) && Number(cfg.anchorPrice) > 0 ? Number(cfg.anchorPrice) : (validNodes[0]?.price || 0);
    const curPrice = Number.isFinite(Number(cfg.simPrice)) && Number(cfg.simPrice) > 0 ? Number(cfg.simPrice) : anchor;
    const isSimActive = Number.isFinite(Number(cfg.simPrice)) && Number(cfg.simPrice) > 0 && Math.abs(Number(cfg.simPrice) - anchor) >= 0.5;
    const invPrice = Number(cfg.invPrice || 0);
    const watchLow = Number(cfg.watchLow || 0);
    const watchHigh = Number(cfg.watchHigh || 0);
    const firstTargetUp = Number(cfg.firstTargetUp || 0);

    const bounds = [
      ...validNodes.map((l) => Number(l.price)),
      anchor,
      curPrice,
      invPrice,
      watchLow,
      watchHigh,
      cfg.scope === "near" ? firstTargetUp : 0
    ].filter((n) => Number.isFinite(n) && n > 0);

    const svg = svgEl("svg", {
      class: "range-svg",
      viewBox: "0 0 680 268",
      role: "img",
      "aria-label": `台指期比例關鍵價位區間圖（${cfg.scope === "all" ? "全局波段含遠期" : "近身區間正負5%"}，基準現價 ${Math.round(curPrice).toLocaleString("zh-TW")} 點）`
    });

    if (!bounds.length) {
      svg.appendChild(svgEl("text", { x: 340, y: 138, "text-anchor": "middle", fill: "var(--fg2)", "font-size": 14, textContent: "尚無有效價位結構資料" }));
      return svg;
    }

    const rawMin = Math.min(...bounds);
    const rawMax = Math.max(...bounds);
    const span = Math.max(200, rawMax - rawMin);
    const minV = rawMin - span * 0.08;
    const maxV = rawMax + span * 0.08;
    const padL = 44;
    const padR = 636;
    const yAxis = 137;
    const yBandTop = 122;
    const bandH = 30;
    const mapX = (v) => padL + ((Number(v) - minV) / Math.max(1, maxV - minV)) * (padR - padL);
    const clampX = (x) => Math.max(padL, Math.min(padR, x));

    const defs = svgEl("defs");
    const pat = svgEl("pattern", { id: "tw-inv-hatch", width: 8, height: 8, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" });
    pat.appendChild(svgEl("line", { x1: 0, y1: 0, x2: 0, y2: 8, stroke: "var(--bull)", "stroke-width": 2, "stroke-opacity": "0.38" }));
    defs.appendChild(pat);
    svg.appendChild(defs);

    svg.appendChild(svgEl("rect", { x: padL, y: yBandTop, width: padR - padL, height: bandH, rx: 4, fill: "var(--sunk)", stroke: "var(--line2)", "stroke-width": 1 }));

    const invX = invPrice > 0 ? clampX(mapX(invPrice)) : padL;
    const wLowX = watchLow > 0 ? clampX(mapX(watchLow)) : invX;
    const wHighX = watchHigh > 0 ? clampX(mapX(watchHigh)) : Math.max(wLowX, clampX(mapX(anchor)));

    if (invPrice > 0 && invX > padL) {
      svg.appendChild(svgEl("rect", { x: padL, y: yBandTop, width: invX - padL, height: bandH, rx: 3, fill: "var(--bull-bg)" }));
      svg.appendChild(svgEl("rect", { x: padL, y: yBandTop, width: invX - padL, height: bandH, rx: 3, fill: "url(#tw-inv-hatch)" }));
    }
    if (wLowX > invX) {
      svg.appendChild(svgEl("rect", { x: invX, y: yBandTop, width: wLowX - invX, height: bandH, fill: "var(--bear-bg)" }));
    }
    if (wHighX > wLowX) {
      svg.appendChild(svgEl("rect", { x: wLowX, y: yBandTop, width: Math.max(6, wHighX - wLowX), height: bandH, fill: "var(--amber-bg)" }));
      svg.appendChild(svgEl("line", { x1: wLowX, y1: yBandTop, x2: wHighX, y2: yBandTop, stroke: "var(--amber)", "stroke-width": 1.5, "stroke-dasharray": "4 3" }));
      svg.appendChild(svgEl("line", { x1: wLowX, y1: yBandTop + bandH, x2: wHighX, y2: yBandTop + bandH, stroke: "var(--amber)", "stroke-width": 1.5, "stroke-dasharray": "4 3" }));
    }
    if (padR > wHighX) {
      svg.appendChild(svgEl("rect", { x: wHighX, y: yBandTop, width: padR - wHighX, height: bandH, fill: "var(--accent-bg)", opacity: "0.65" }));
    }

    if (invPrice > 0) {
      svg.appendChild(svgEl("line", { x1: invX, y1: yBandTop - 6, x2: invX, y2: yBandTop + bandH + 6, stroke: "var(--bull)", "stroke-width": 2 }));
    }
    svg.appendChild(svgEl("line", { x1: padL, y1: yAxis, x2: padR, y2: yAxis, stroke: "var(--line)", "stroke-width": 1.4 }));

    const useFourTracks = validNodes.length > 8;
    const trackDefs = useFourTracks
      ? [
          { y: 48, side: "top" },
          { y: 196, side: "bot" },
          { y: 78, side: "top" },
          { y: 226, side: "bot" }
        ]
      : [
          { y: 76, side: "top" },
          { y: 198, side: "bot" }
        ];

    const buckets = trackDefs.map(() => []);
    const placed = validNodes.map((lvl, idx) => {
      const tIdx = idx % trackDefs.length;
      const tInfo = trackDefs[tIdx];
      const textStr = Number(lvl.price).toLocaleString("zh-TW");
      const pillW = Math.max(54, textStr.length * 7.2 + 14);
      const item = {
        lvl,
        ax: clampX(mapX(lvl.price)),
        lx: 0,
        ly: tInfo.y,
        side: tInfo.side,
        pillW,
        textStr
      };
      buckets[tIdx].push(item);
      return item;
    });

    buckets.forEach((b) => spreadTrackLabels(b, 64, padL + 22, padR - 22));

    placed.forEach((item) => {
      const { lvl, ax, lx, ly, side, pillW, textStr } = item;
      const isSelected = Number(cfg.activePrice) === Number(lvl.price);
      const isInv = invPrice > 0 && Math.abs(Number(lvl.price) - invPrice) < 1;
      const nodeColor = isInv || lvl.type === "resistance" ? "var(--bull)" : "var(--bear)";
      const dotEdgeY = side === "top" ? yAxis - 6 : yAxis + 6;
      const pillEdgeY = side === "top" ? ly + 10 : ly - 10;
      const midY = side === "top" ? Math.min(dotEdgeY - 8, pillEdgeY + 8) : Math.max(dotEdgeY + 8, pillEdgeY - 8);

      const g = svgEl("g", {
        class: "range-node" + (isSelected ? " is-selected" : ""),
        role: "button",
        tabindex: "0",
        "data-price": String(lvl.price),
        "aria-pressed": isSelected ? "true" : "false",
        "aria-label": `${lvl.title || (lvl.type === "support" ? "支撐" : "壓力")} ${textStr} 點`
      });

      const handlePick = () => cfg.onSelectPrice?.(lvl.price);
      g.addEventListener("click", handlePick);
      g.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          handlePick();
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          cfg.onStepPrice?.(-1, lvl.price);
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          cfg.onStepPrice?.(1, lvl.price);
        }
      });

      g.appendChild(svgEl("polyline", {
        points: `${ax.toFixed(1)},${dotEdgeY} ${ax.toFixed(1)},${midY} ${lx.toFixed(1)},${pillEdgeY}`,
        fill: "none",
        stroke: isSelected ? "var(--accent)" : "var(--line)",
        "stroke-width": isSelected ? 1.5 : 1.1
      }));

      g.appendChild(svgEl("circle", { cx: ax.toFixed(1), cy: yAxis, r: 29, fill: "transparent" }));
      g.appendChild(svgEl("circle", { class: "range-node-ring", cx: ax.toFixed(1), cy: yAxis, r: 10, fill: "none", opacity: "0" }));
      g.appendChild(svgEl("circle", {
        cx: ax.toFixed(1), cy: yAxis, r: isSelected ? 6 : 4.5,
        fill: nodeColor, stroke: "var(--surface)", "stroke-width": 1.8
      }));

      g.appendChild(svgEl("rect", {
        class: "range-node-pill",
        x: (lx - pillW / 2).toFixed(1),
        y: ly - 10,
        width: pillW,
        height: 20,
        rx: 3,
        fill: isSelected ? "var(--accent)" : "var(--surface)",
        stroke: isSelected ? "var(--accent)" : nodeColor,
        "stroke-width": isSelected ? 1.6 : 1
      }));
      g.appendChild(svgEl("text", {
        x: lx.toFixed(1),
        y: ly + 4,
        "text-anchor": "middle",
        fill: isSelected ? "var(--on-accent)" : "var(--fg)",
        "font-size": 11.5,
        "font-weight": 700,
        textContent: textStr
      }));

      svg.appendChild(g);
    });

    if (curPrice > 0) {
      const breached = invPrice > 0 && curPrice < invPrice;
      const nx = clampX(mapX(curPrice));
      const needleColor = breached ? "var(--bull)" : "var(--fg)";
      const flagText = (isSimActive ? "模擬 " : "現價 ") + Math.round(curPrice).toLocaleString("zh-TW");
      const flagW = Math.max(92, flagText.length * 9 + 18);
      const fx = Math.max(padL + flagW / 2, Math.min(padR - flagW / 2, nx));

      svg.appendChild(svgEl("line", { x1: nx.toFixed(1), y1: 26, x2: nx.toFixed(1), y2: 244, stroke: needleColor, "stroke-width": 2.2 }));
      svg.appendChild(svgEl("polygon", {
        points: `${nx.toFixed(1)},${yAxis - 9} ${(nx + 6).toFixed(1)},${yAxis} ${nx.toFixed(1)},${yAxis + 9} ${(nx - 6).toFixed(1)},${yAxis}`,
        fill: needleColor, stroke: "var(--surface)", "stroke-width": 1.5
      }));
      svg.appendChild(svgEl("rect", {
        x: (fx - flagW / 2).toFixed(1), y: 5, width: flagW, height: 22, rx: 4,
        fill: breached ? "var(--bull)" : "var(--fg)"
      }));
      svg.appendChild(svgEl("text", {
        x: fx.toFixed(1), y: 20, "text-anchor": "middle",
        fill: breached ? "#FFFFFF" : "var(--bg)",
        "font-size": 12, "font-weight": 700,
        textContent: flagText
      }));
    }

    svg.appendChild(svgEl("text", { x: padL, y: 259, fill: "var(--fg3)", "font-size": 11, textContent: Math.round(rawMin).toLocaleString("zh-TW") }));
    svg.appendChild(svgEl("text", { x: 340, y: 259, "text-anchor": "middle", fill: "var(--fg3)", "font-size": 11, textContent: cfg.scope === "all" ? "全局波段比例尺（支援點選／← → 切換）" : "近身 ±5% 比例尺（支援點選／← → 切換）" }));
    svg.appendChild(svgEl("text", { x: padR, y: 259, "text-anchor": "end", fill: "var(--fg3)", "font-size": 11, textContent: Math.round(rawMax).toLocaleString("zh-TW") }));

    return svg;
  }

  function renderOverview() {
    const root = document.getElementById("panel-overview");
    if (!root) return;
    root.innerHTML = "";
    const brief = window.TW_DAILY_BRIEF || null;

    if (!brief || !brief.meta || !brief.playbook || !brief.radar || !Array.isArray(brief.metrics)) {
      root.appendChild(
        el("div", { className: "card" }, [
          el("h1", { textContent: "戰情早報載入失敗" }),
          el("p", { className: "muted-text", textContent: "無法取得完整 v2 早報契約資料，請檢查 data/daily_brief.json 或稍後重新整理。系統已停用任何靜態寫死點位備援。" })
        ])
      );
      return;
    }

    const mobDate = document.getElementById("mobile-brief-date");
    const mobPdf = document.getElementById("mobile-pdf-link");
    if (mobDate) mobDate.textContent = "資料日 " + brief.meta.marketAsOfDate;
    if (mobPdf && brief.meta.pdfPath) mobPdf.setAttribute("href", "./" + brief.meta.pdfPath);

    const usTickers = ["SOX", "IXIC", "GSPC", "TSM", "USD/TWD"];
    const tickerMetrics = brief.metrics.filter((m) => usTickers.includes(m.ticker));
    const tickerStrip = tickerMetrics.length
      ? el("div", { className: "ticker-strip", "aria-label": "隔夜美股與匯率快照" },
          tickerMetrics.map((m) =>
            el("div", { className: "ticker-cell" }, [
              el("span", { className: "ticker-name", textContent: m.label + " · " + m.asOfDate.slice(5) }),
              el("span", { className: "ticker-price", textContent: Number(m.value).toLocaleString("zh-TW") + (m.unit ? " " + m.unit : "") }),
              el("span", {
                className: "ticker-chg " + ((m.changePct || 0) >= 0 ? "text-bull" : "text-bear"),
                textContent: ((m.changePct || 0) >= 0 ? "+" : "") + m.changePct + "%"
              })
            ])
          )
        )
      : null;

    root.appendChild(
      el("div", { className: "masthead" }, [
        el("div", null, [
          el("h1", { className: "masthead-title", textContent: "台股四維度實戰終端 · 今日戰情" }),
          el("p", {
            className: "masthead-meta",
            textContent: `早報日 ${brief.meta.briefDate} · 市場基準日 ${brief.meta.marketAsOfDate} ｜ ${brief.headline}`
          })
        ]),
        tickerStrip
      ])
    );

    const coreIds = ["taiex", "etf_0050", "etf_00631l", "etf_00685l", "taiex_rsi14"];
    const topFiveMetrics = coreIds
      .map((id) => brief.metrics.find((m) => m.id === id))
      .filter(Boolean);

    if (topFiveMetrics.length) {
      root.appendChild(
        el("div", { className: "tw-ticker-shell" }, [
          el("div", { className: "tw-ticker-hint", textContent: "← 左右滑動查看 5 大核心指數 →" }),
          el("div", { className: "tw-ticker-strip", role: "region", "aria-label": "每日核心指數橫向速報" },
            topFiveMetrics.map((m) => {
              const chg = m.changePct;
              const hasChg = chg !== null && chg !== undefined;
              const rsiNote = m.id === "taiex_rsi14" ? (brief.twii?.rsiNote || "日線強弱") : "";
              return el("div", { className: "tw-ticker-cell" }, [
                el("div", { className: "tw-ticker-top" }, [
                  el("span", { className: "tw-ticker-code", textContent: m.id === "taiex_rsi14" ? "RSI(14)" : m.ticker }),
                  el("span", { className: "tw-ticker-name", textContent: m.label })
                ]),
                el("div", { className: "tw-ticker-val-row" }, [
                  el("strong", { className: "tw-ticker-val num", textContent: Number(m.value).toLocaleString("zh-TW") + (m.unit ? " " + m.unit : "") }),
                  hasChg
                    ? el("span", { className: "tw-ticker-chg num " + (chg >= 0 ? "text-bull" : "text-bear"), textContent: (chg >= 0 ? "+" : "") + chg + "%" })
                    : el("span", { className: "tw-ticker-chg", style: "color:var(--accent);font-size:13px;", textContent: rsiNote.split(" ")[0] })
                ]),
                el("div", { className: "tw-ticker-sub num", textContent: `${m.timeframe} · ${m.asOfDate}` })
              ]);
            })
          )
        ])
      );
    }

    const nearLvlsPre = brief.radar.nearLevels || [];
    const farLvlsPre = brief.radar.farLevels || [];
    const allLvlsPre = [...nearLvlsPre, ...farLvlsPre];
    const supNearest = nearLvlsPre.filter((l) => l.type === "support").slice(-1)[0] || null;
    const resNearest = nearLvlsPre.filter((l) => l.type === "resistance")[0] || null;

    const stripCapsules = [
      brief.playbook.invalidationLevel?.price > 0 ? { label: "失效防守線", price: brief.playbook.invalidationLevel.price, tone: "is-danger" } : null,
      supNearest ? { label: "最近支撐", price: supNearest.price, tone: "is-good" } : null,
      brief.radar.anchorPrice > 0 ? { label: "當日基準", price: Math.round(brief.radar.anchorPrice), tone: "" } : null,
      resNearest ? { label: "最近壓力", price: resNearest.price, tone: "" } : null,
      brief.playbook.firstTargetUp?.price > 0 ? { label: "第一上檔目標", price: brief.playbook.firstTargetUp.price, tone: "is-danger" } : null
    ].filter(Boolean);

    root.appendChild(
      el("div", { className: "key-levels-strip", id: "key-levels-strip", role: "region", "aria-label": "橫向關鍵位階速掃帶" },
        stripCapsules.map((cap) => {
          const isAct = Number(selectedRadarPrice) === Number(cap.price);
          return el("button", {
            type: "button",
            className: `key-level-pill ${cap.tone}${isAct ? " is-active" : ""}`,
            "data-cap-price": String(cap.price),
            "aria-pressed": isAct ? "true" : "false",
            onClick: () => {
              selectedRadarPrice = cap.price;
              if (typeof window.__twSyncOverviewRadar === "function") {
                window.__twSyncOverviewRadar(false);
              } else {
                renderOverview();
              }
              document.getElementById("radar-detail-panel")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
            }
          }, [
            el("span", { className: "muted-text", style: "font-size:13px;", textContent: cap.label }),
            el("strong", { className: "num", textContent: Number(cap.price).toLocaleString("zh-TW") })
          ]);
        })
      )
    );

    const pb = brief.playbook;
    const inv = pb.invalidationLevel;
    const tgtUp = pb.firstTargetUp;
    const wz = pb.watchZone;

    const playbookCard = el("div", { className: "card" }, [
      el("div", { className: "stage-head" }, [
        el("h2", { textContent: "今日作戰劇本與失效防守線" }),
        el("div", { className: "lesson-actions" }, [
          el("span", { className: "tag tone-gold num", textContent: brief.meta.briefDate + " · " + brief.anchorLabel }),
          el("a", { className: "btn ghost sm", href: "./" + brief.meta.pdfPath, target: "_blank", rel: "noopener", textContent: "下載今日 A4 PDF" })
        ])
      ]),
      el("div", { className: "keyline-hero" }, [
        el("div", { className: "keyline-main" }, [
          el("span", { className: "keyline-label", textContent: "多空關鍵線" }),
          el("strong", { className: "keyline-number", textContent: Number(brief.keyLine).toLocaleString("zh-TW") }),
          el("span", { className: "keyline-note", textContent: brief.keyLineNote })
        ]),
        el("span", { className: "tag tone-red num", textContent: `${tgtUp.label} ${Number(tgtUp.price).toLocaleString("zh-TW")}` })
      ]),
      el("div", { className: "playbook-trio" }, [
        el("div", { className: "playbook-cell" }, [
          el("div", { className: "playbook-cell-label", textContent: "主軸格局" }),
          el("div", { className: "playbook-cell-val", textContent: pb.regime })
        ]),
        el("div", { className: "playbook-cell is-good" }, [
          el("div", { className: "playbook-cell-label", textContent: wz.label }),
          el("div", { className: "playbook-cell-val num", textContent: `${Number(wz.low).toLocaleString("zh-TW")} 至 ${Number(wz.high).toLocaleString("zh-TW")}` }),
          el("div", { className: "playbook-cell-sub", textContent: wz.summary })
        ]),
        el("div", { className: "playbook-cell is-danger" }, [
          el("div", { className: "playbook-cell-label", textContent: inv.label }),
          el("div", { className: "playbook-cell-val num text-bull", textContent: Number(inv.price).toLocaleString("zh-TW") + " 點" }),
          el("div", { className: "playbook-cell-sub", textContent: inv.rule })
        ])
      ]),
      el("ul", { className: "ai-quote-list" }, (pb.summaryBullets || []).map((b) => el("li", { textContent: b })))
    ]);

    const coreMetricIds = new Set(["tx_night", "us_sox", "us_ixic", "us_gspc", "us_tsm", "us_usd_twd"]);
    const coreMetrics = brief.metrics.filter((m) => coreMetricIds.has(m.id));
    const metricsSection = el("div", { className: "card" }, [
      el("div", { className: "stage-head" }, [
        el("h2", { textContent: "夜盤與美股基準數據卡" }),
        el("span", { className: "muted-text num", textContent: "基準日 " + brief.meta.marketAsOfDate })
      ]),
      el("div", { className: "grid-3", style: "margin-bottom:0;" },
        coreMetrics.map((m) => {
          const chg = m.changePct;
          const hasChg = chg !== null && chg !== undefined;
          return el("div", { className: "metric-card-v2" }, [
            el("div", { className: "metric-card-head" }, [
              el("span", { className: "metric-card-label", textContent: m.label }),
              el("span", { className: "metric-card-source", textContent: m.source })
            ]),
            el("div", { className: "metric-card-val-row" }, [
              el("strong", { className: "metric-card-val num", textContent: Number(m.value).toLocaleString("zh-TW") + (m.unit ? " " + m.unit : "") }),
              hasChg ? el("span", { className: "num " + (chg >= 0 ? "text-bull" : "text-bear"), style: "font-weight:700;font-size:13.5px;", textContent: (chg >= 0 ? "+" : "") + chg + "%" }) : null
            ]),
            el("div", { className: "metric-card-meta num", textContent: `${m.ticker} · ${m.timeframe} · ${m.asOfDate}` })
          ]);
        })
      )
    ]);

    const dimMeta = [
      { key: "macro", title: "維度一：總經與資金面" },
      { key: "valuation", title: "維度二：大盤估值與結構" },
      { key: "chips", title: "維度三：大盤籌碼面" },
      { key: "technical", title: "維度四：技術與動能面" }
    ];
    const dimsCard = el("div", { className: "card" }, [
      el("div", { className: "stage-head" }, [
        el("h2", { textContent: "四維度市場環境燈號" }),
        el("span", { className: "muted-text", textContent: "含 TTL 新鮮度檢核" })
      ]),
      ...dimMeta.map((dm) => {
        const d = brief.fourDimensions[dm.key];
        const fresh = computeDimFreshness(brief.meta.briefDate, d);
        const tone = fresh.isStale ? "amber" : (d.status === "bullish" ? "green" : d.status === "bearish" ? "red" : d.status === "caution" ? "amber" : "blue");
        return el("div", { style: "padding:9px 0; border-bottom:1px solid var(--line2);" }, [
          el("div", { className: "signal-head", style: "margin-bottom:4px;" }, [
            el("strong", { textContent: dm.title }),
            el("span", { className: "tag tone-" + tone, textContent: fresh.badgeText })
          ]),
          el("p", { className: "muted-text", textContent: d.summary }),
          el("div", { className: "muted-text num", style: "font-size:13px;margin-top:3px;", textContent: fresh.metaText })
        ]);
      })
    ]);

    const summaryCard = brief.summary
      ? el("div", { className: "card" }, [
          el("div", { className: "stage-head" }, [
            el("h2", { textContent: "盤前催化劑與雙週期提醒" }),
            el("span", { className: "tag " + (brief.summary.mode === "gemini" ? "tone-blue" : "tone-amber"), textContent: brief.summary.mode === "gemini" ? "AI 摘要" : "規則引擎" })
          ]),
          el("ul", { className: "ai-quote-list" }, (brief.summary.catalysts || []).map((c) => el("li", { textContent: c }))),
          el("div", { className: "dual-reminders" }, [
            el("div", { className: "reminder-cell", textContent: brief.summary.coreReminder }),
            el("div", { className: "reminder-cell", textContent: brief.summary.satelliteReminder })
          ])
        ])
      : null;

    // 右欄：v2.5 比例橫向關鍵價位區間圖（SVG）＋ 無縫停靠檢視列 ＋ 盤中模擬滑桿
    const nearLevels = brief.radar.nearLevels || [];
    const farLevels = brief.radar.farLevels || [];
    const allLevelsRaw = [...nearLevels, ...farLevels];

    function buildUniqueSortedLevels(baseList, includeInv) {
      const mapByPrice = new Map();
      baseList.forEach((l) => {
        if (l && Number.isFinite(Number(l.price)) && Number(l.price) > 0) {
          mapByPrice.set(Number(l.price), Object.assign({}, l, { price: Number(l.price) }));
        }
      });
      if (includeInv && inv?.price > 0 && !mapByPrice.has(Number(inv.price))) {
        const invP = Number(inv.price);
        const anchorP = Number(brief.radar.anchorPrice || brief.anchorClose || invP);
        const distPct = anchorP > 0 ? ((invP - anchorP) / anchorP) * 100 : 0;
        mapByPrice.set(invP, {
          price: invP,
          distancePct: Number(distPct.toFixed(2)),
          type: "support",
          title: inv.label || "結構失效防守線",
          meaning: "今日短波段結構失效臨界防守線",
          action: inv.rule || "跌破且無法站回時，衛星無條件止損、核心檢視降槓桿"
        });
      }
      return Array.from(mapByPrice.values()).sort((a, b) => a.price - b.price);
    }

    const nearScopeLevels = buildUniqueSortedLevels(nearLevels, true);
    const allScopeLevels = buildUniqueSortedLevels(allLevelsRaw, true);
    const activeAnchor = Number(brief.radar.anchorPrice || brief.anchorClose || 0);
    const invPriceVal = Number(inv?.price || 0);
    const tgtUpVal = Number(tgtUp?.price || 0);

    if (allScopeLevels.length && !allScopeLevels.some((l) => Number(l.price) === Number(selectedRadarPrice)) && Number(selectedRadarPrice) !== Math.round(activeAnchor)) {
      const closest = nearScopeLevels.slice().sort((a, b) => Math.abs(a.price - activeAnchor) - Math.abs(b.price - activeAnchor))[0] || allScopeLevels[0];
      selectedRadarPrice = closest.price;
    }

    const getScopeLevels = () => (radarRangeScope === "all" ? allScopeLevels : nearScopeLevels);

    const svgScrollHost = el("div", { className: "range-svg-scroll", id: "radar-range-svg-wrap" });
    const dockBox = el("div", { className: "range-dock", id: "radar-detail-panel", "aria-live": "polite" });
    const simReadout = el("span", { className: "range-sim-label", id: "radar-sim-readout" });
    const simAlertBox = el("div", { className: "range-sim-alert", id: "radar-sim-invalidation-alert", hidden: "" });

    const allSimBounds = [
      ...allScopeLevels.map((l) => l.price),
      activeAnchor,
      invPriceVal > 0 ? Math.round(invPriceVal * 0.985) : 0,
      tgtUpVal > 0 ? Math.round(tgtUpVal * 1.015) : 0
    ].filter((n) => Number.isFinite(n) && n > 0);
    const simMin = allSimBounds.length ? Math.floor((Math.min(...allSimBounds) * 0.992) / 10) * 10 : 35000;
    const simMax = allSimBounds.length ? Math.ceil((Math.max(...allSimBounds) * 1.008) / 10) * 10 : 45000;
    const simSlider = el("input", {
      type: "range",
      id: "radar-sim-slider",
      min: String(simMin),
      max: String(Math.max(simMin + 100, simMax)),
      step: "5",
      value: String(Math.round(radarSimPrice ?? activeAnchor)),
      "aria-label": "盤中模擬現價滑桿"
    });

    const scopeBtnNear = el("button", {
      type: "button",
      id: "radar-scope-near",
      role: "tab",
      className: "wave-seg-btn" + (radarRangeScope === "near" ? " active" : ""),
      "aria-selected": radarRangeScope === "near" ? "true" : "false",
      textContent: `近身區間 ±${brief.radar.windowPct}%`,
      onClick: () => { radarRangeScope = "near"; syncRadarUi(false); }
    });
    const scopeBtnAll = el("button", {
      type: "button",
      id: "radar-scope-all",
      role: "tab",
      className: "wave-seg-btn" + (radarRangeScope === "all" ? " active" : ""),
      "aria-selected": radarRangeScope === "all" ? "true" : "false",
      textContent: `全局波段（${allScopeLevels.length} 條）`,
      onClick: () => { radarRangeScope = "all"; syncRadarUi(false); }
    });

    function stepSelectedLevel(dir, focusSvg) {
      const list = getScopeLevels();
      if (!list.length) return;
      let idx = list.findIndex((l) => Number(l.price) === Number(selectedRadarPrice));
      if (idx < 0) idx = 0;
      const nextIdx = (idx + dir + list.length) % list.length;
      selectedRadarPrice = list[nextIdx].price;
      syncRadarUi(focusSvg);
    }

    function syncRadarUi(focusSvgNode) {
      scopeBtnNear.classList.toggle("active", radarRangeScope === "near");
      scopeBtnNear.setAttribute("aria-selected", radarRangeScope === "near" ? "true" : "false");
      scopeBtnAll.classList.toggle("active", radarRangeScope === "all");
      scopeBtnAll.setAttribute("aria-selected", radarRangeScope === "all" ? "true" : "false");

      const currentList = getScopeLevels();
      const effectiveSim = Number.isFinite(Number(radarSimPrice)) && Number(radarSimPrice) > 0 ? Number(radarSimPrice) : activeAnchor;
      const isSimMode = radarSimPrice !== null && Math.abs(effectiveSim - activeAnchor) >= 0.5;

      document.querySelectorAll("#key-levels-strip .key-level-pill").forEach((btn) => {
        const isAct = Number(btn.getAttribute("data-cap-price")) === Number(selectedRadarPrice);
        btn.classList.toggle("is-active", isAct);
        btn.setAttribute("aria-pressed", isAct ? "true" : "false");
      });

      svgScrollHost.innerHTML = "";
      const svgChart = buildRangeChartSvg({
        levels: currentList,
        activePrice: selectedRadarPrice,
        simPrice: effectiveSim,
        anchorPrice: activeAnchor,
        invPrice: invPriceVal,
        watchLow: Number(wz?.low || 0),
        watchHigh: Number(wz?.high || 0),
        firstTargetUp: tgtUpVal,
        scope: radarRangeScope,
        onSelectPrice: (p) => { selectedRadarPrice = p; syncRadarUi(true); },
        onStepPrice: (dir) => { stepSelectedLevel(dir, true); }
      });
      svgScrollHost.appendChild(svgChart);

      if (focusSvgNode && selectedRadarPrice) {
        const targetNode = svgChart.querySelector(`.range-node[data-price="${selectedRadarPrice}"]`);
        targetNode?.focus?.();
      }

      dockBox.innerHTML = "";
      let sel = allScopeLevels.find((l) => Number(l.price) === Number(selectedRadarPrice));
      if (!sel && Number(selectedRadarPrice) === Math.round(activeAnchor)) {
        sel = {
          price: Math.round(activeAnchor),
          type: activeAnchor >= brief.keyLine ? "support" : "resistance",
          title: "當日基準點位（" + brief.anchorLabel + "）",
          meaning: "多空強弱計算基準點，相對多空關鍵線 " + Number(brief.keyLine).toLocaleString("zh-TW") + " 點",
          action: activeAnchor >= brief.keyLine ? "目前站於關鍵線上，守穩觀察第一上檔目標" : "目前位於關鍵線下，須防假突破並守住失效防守線"
        };
      }
      if (!sel) sel = currentList[0] || allScopeLevels[0];
      if (sel) {
        const diffPts = effectiveSim > 0 ? Math.round(sel.price - effectiveSim) : 0;
        const diffPct = effectiveSim > 0 ? ((sel.price - effectiveSim) / effectiveSim) * 100 : 0;
        const isSup = sel.price <= effectiveSim;
        const isInvSel = invPriceVal > 0 && Math.abs(sel.price - invPriceVal) < 1;
        const badgeClass = isInvSel ? "tone-red" : (isSup ? "tone-green" : "tone-red");
        const badgeLabel = isInvSel ? "失效防守線" : (isSup ? "支撐" : "壓力");
        const deltaStr = `${diffPts >= 0 ? "+" : ""}${diffPts.toLocaleString("zh-TW")} 點 (${diffPct >= 0 ? "+" : ""}${diffPct.toFixed(2)}%)`;

        dockBox.appendChild(
          el("div", { className: "range-dock-top" }, [
            el("div", { className: "range-dock-title" }, [
              el("span", { className: "tag " + badgeClass, textContent: badgeLabel }),
              el("strong", { textContent: `${sel.title} · ${Number(sel.price).toLocaleString("zh-TW")} 點` }),
              el("span", { className: "range-dock-delta " + (diffPts >= 0 ? "text-bull" : "text-bear"), textContent: `${isSimMode ? "距模擬現價" : "距現價"} ${deltaStr}` })
            ]),
            el("div", { className: "range-dock-nav" }, [
              el("button", { className: "btn ghost sm", type: "button", "aria-label": "上一個價位點", textContent: "◀ 上一點位", onClick: () => stepSelectedLevel(-1, false) }),
              el("button", { className: "btn ghost sm", type: "button", "aria-label": "下一個價位點", textContent: "下一點位 ▶", onClick: () => stepSelectedLevel(1, false) })
            ])
          ])
        );
        dockBox.appendChild(
          el("div", { className: "range-dock-meta" }, [
            el("div", { className: "muted-text", textContent: "結構意義：" + (sel.meaning || "關鍵轉折位階") }),
            el("div", { style: "font-weight:600; color:var(--fg);", textContent: "操作紀律：" + (sel.action || "依關鍵線與停損紀律執行") })
          ])
        );
      }

      const basePts = activeAnchor > 0 ? Math.round(effectiveSim - activeAnchor) : 0;
      const basePct = activeAnchor > 0 ? ((effectiveSim - activeAnchor) / activeAnchor) * 100 : 0;
      simReadout.textContent = `${isSimMode ? "盤中模擬現價" : "目前基準現價"}：${Math.round(effectiveSim).toLocaleString("zh-TW")} 點（距夜盤基準 ${basePts >= 0 ? "+" : ""}${basePts.toLocaleString("zh-TW")} / ${basePct >= 0 ? "+" : ""}${basePct.toFixed(2)}%）`;
      simSlider.value = String(Math.max(Number(simSlider.min), Math.min(Number(simSlider.max), Math.round(effectiveSim))));

      if (invPriceVal > 0 && effectiveSim < invPriceVal) {
        simAlertBox.hidden = false;
        simAlertBox.textContent = `結構失效警示：模擬現價（${Math.round(effectiveSim).toLocaleString("zh-TW")} 點）已低於當日結構失效防守線（${Math.round(invPriceVal).toLocaleString("zh-TW")} 點），衛星部位無條件止損、核心檢視降槓桿。`;
      } else {
        simAlertBox.hidden = true;
        simAlertBox.textContent = "";
      }
    }

    window.__twSyncOverviewRadar = syncRadarUi;

    simSlider.addEventListener("input", (e) => {
      radarSimPrice = Number(e.target.value);
      syncRadarUi(false);
    });

    const simPresets = el("div", { className: "range-sim-presets" }, [
      invPriceVal > 0
        ? el("button", { className: "btn ghost sm", id: "radar-sim-below-inv", type: "button", textContent: "失效線下 -1%", onClick: () => { radarSimPrice = Math.round(invPriceVal * 0.99); syncRadarUi(false); } })
        : null,
      invPriceVal > 0
        ? el("button", { className: "btn ghost sm", id: "radar-sim-at-inv", type: "button", textContent: "失效防守線", onClick: () => { radarSimPrice = Math.round(invPriceVal); syncRadarUi(false); } })
        : null,
      activeAnchor > 0
        ? el("button", { className: "btn ghost sm", id: "radar-sim-anchor", type: "button", textContent: "夜盤基準", onClick: () => { radarSimPrice = Math.round(activeAnchor); syncRadarUi(false); } })
        : null,
      tgtUpVal > 0
        ? el("button", { className: "btn ghost sm", id: "radar-sim-target1", type: "button", textContent: "第一目標", onClick: () => { radarSimPrice = Math.round(tgtUpVal); syncRadarUi(false); } })
        : null,
      el("button", { className: "btn ghost sm", id: "radar-sim-reset", type: "button", textContent: "重設", onClick: () => { radarSimPrice = null; syncRadarUi(false); } })
    ].filter(Boolean));

    function makeRadarButtons(list) {
      return el("div", { className: "radar-btn-grid" }, list.map((lvl) => {
        const active = Number(lvl.price) === Number(selectedRadarPrice);
        const dist = (lvl.distancePct >= 0 ? "+" : "") + Number(lvl.distancePct || 0).toFixed(2) + "%";
        return el("button", {
          type: "button",
          className: `radar-level-btn is-${lvl.type}${active ? " is-active" : ""}`,
          "aria-pressed": active ? "true" : "false",
          onClick: () => {
            selectedRadarPrice = lvl.price;
            syncRadarUi(false);
          }
        }, [
          el("span", { className: "radar-badge", textContent: lvl.type === "support" ? "支" : "壓" }),
          el("span", { textContent: Number(lvl.price).toLocaleString("zh-TW") }),
          el("span", { className: "muted-text num", style: "font-size:13px;", textContent: dist })
        ]);
      }));
    }

    const radarCard = el("div", { className: "card range-chart-card", id: "radar-range-card" }, [
      el("div", { className: "range-toolbar" }, [
        el("div", { className: "range-title-block" }, [
          el("h2", { textContent: "台指期比例關鍵價位區間圖" }),
          el("div", { className: "range-legend" }, [
            el("span", { className: "range-legend-item" }, [el("span", { className: "range-swatch is-invalid", "aria-hidden": "true" }), el("span", { textContent: "失效警示" })]),
            el("span", { className: "range-legend-item" }, [el("span", { className: "range-swatch is-support", "aria-hidden": "true" }), el("span", { textContent: "支撐區" })]),
            el("span", { className: "range-legend-item" }, [el("span", { className: "range-swatch is-watch", "aria-hidden": "true" }), el("span", { textContent: "觀察區" })]),
            el("span", { className: "range-legend-item" }, [el("span", { className: "range-swatch is-target", "aria-hidden": "true" }), el("span", { textContent: "壓力目標" })])
          ])
        ]),
        el("div", { className: "wave-segmented", role: "tablist", "aria-label": "價位區間圖範圍切換" }, [scopeBtnNear, scopeBtnAll])
      ]),
      el("div", { className: "range-svg-stage" }, [
        el("div", { className: "range-svg-hint", textContent: "← 左右滑動查看比例尺全貌，點選節點或用左右鍵切換 →" }),
        svgScrollHost
      ]),
      dockBox,
      el("div", { className: "range-sim-bar" }, [
        el("div", { className: "range-sim-head" }, [simReadout]),
        el("div", { className: "range-sim-slider-wrap" }, [simSlider]),
        simPresets,
        simAlertBox
      ]),
      farLevels.length
        ? el("details", { className: "range-far-details" }, [
            el("summary", { textContent: `展開所有遠期結構位階（共 ${farLevels.length} 條）` }),
            makeRadarButtons(farLevels)
          ])
        : null
    ]);
    syncRadarUi(false);

    const eventsList = brief.events || [];
    const eventsCard = el("div", { className: "card" }, [
      el("div", { className: "stage-head" }, [
        el("h2", { textContent: "未來事件節點雷達" }),
        el("span", { className: "muted-text num", textContent: eventsList.length ? "共 " + eventsList.length + " 項" : "無排程" })
      ]),
      eventsList.length
        ? el("div", { className: "event-timeline" }, eventsList.map((ev) =>
            el("div", { className: "event-row" }, [
              el("span", { className: "tag num " + (ev.impact === "high" ? "tone-red" : "tone-amber"), textContent: ev.countdown }),
              el("div", { className: "event-body" }, [
                el("div", { className: "event-title", textContent: ev.dateLabel + " · " + ev.title }),
                el("div", { className: "event-note", textContent: ev.note })
              ])
            ])
          ))
        : el("p", { className: "muted-text", textContent: "未來兩週無重大排程事件，操作回歸量價結構與關鍵點位。" })
    ]);

    const newsCard = (brief.news || []).length
      ? el("div", { className: "card" }, [
          el("div", { className: "stage-head" }, [
            el("h2", { textContent: "隔夜關鍵新聞（" + brief.news.length + " 則）" }),
            el("span", { className: "muted-text", textContent: "點擊開啟原文" })
          ]),
          el("div", { className: "news-wire" }, brief.news.map((n) =>
            el("a", { className: "news-wire-row", href: n.link, target: "_blank", rel: "noopener noreferrer" }, [
              el("div", { className: "news-wire-top" }, [
                el("span", { className: "tag tone-blue", textContent: n.tag }),
                el("span", { className: "news-meta", textContent: n.source + " · " + n.publishedAt })
              ]),
              el("span", { className: "news-wire-title", textContent: n.title })
            ])
          ))
        ])
      : null;

    root.appendChild(
      el("div", { className: "v2-dashboard-grid" }, [
        el("div", { className: "v2-col" }, [playbookCard, metricsSection, dimsCard, summaryCard]),
        el("div", { className: "v2-col" }, [radarCard, eventsCard, newsCard])
      ])
    );
  }

  function handleSeedFileImport(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        if (!parsed.summary || !Array.isArray(parsed.holdings)) throw new Error("格式不符 local_assets_seed.json 結構");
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
    if (!root) return;
    root.innerHTML = "";

    const brief = window.TW_DAILY_BRIEF || null;
    const invPrice = Number(brief?.playbook?.invalidationLevel?.price || 0);
    const anchorPrice = Number(brief?.radar?.anchorPrice || brief?.anchorClose || 0);
    const invShockPct = invPrice > 0 && anchorPrice > 0 ? Math.round(((invPrice - anchorPrice) / anchorPrice) * 1000) / 10 : -5.0;
    const hasSyncedFinance = Boolean(financeData && financeData.summary);

    const fileInput = el("input", { type: "file", accept: "application/json", hidden: "", onChange: (e) => handleSeedFileImport(e.target.files?.[0]) });
    const savedId = getSavedSpreadsheetId();
    const sheetUrlInput = el("input", { type: "text", id: "sheet-url-input", value: savedId, "aria-label": "Google 試算表網址或 ID", placeholder: "選填：貼上 Google 試算表網址或 ID（僅存於個人雲端）" });

    root.appendChild(
      el("div", { className: "hero-head" }, [
        el("div", { className: "signal-head", style: "flex-wrap:wrap;" }, [
          el("div", null, [
            el("h1", { textContent: "個人資產與質押維持率風控台" }),
            el("p", {
              textContent: hasSyncedFinance
                ? "已載入同步持倉與借款明細，下方提供真實部位壓測與可折疊假設情境試算。"
                : "免登入即可於本機完成 3 步驟部位試算、極端下跌壓測與減碼紅線檢核。"
            })
          ]),
          el("div", { className: "lesson-actions" }, [
            el("button", {
              className: "btn sm", id: "btn-load-sample-risk", type: "button", textContent: "載入範例部位",
              onClick: () => {
                riskSim = { stockWan: "180", cashWan: "25", debtWan: "50", lev2xPct: "45", isSample: true, updatedAt: null };
                stressMarketPct = -10;
                riskSimOpenOverride = true;
                saveLocalRiskSim(riskSim);
                renderAssets();
                showToast("已載入範例部位至本機暫存");
              }
            }),
            el("button", {
              className: "btn ghost sm", id: "btn-reset-risk", type: "button", textContent: "清空重設",
              onClick: () => {
                riskSim = defaultRiskSim();
                stressMarketPct = -10;
                stressExtraRepay = 0;
                saveLocalRiskSim(riskSim);
                renderAssets();
                showToast("已清空本機試算參數");
              }
            })
          ])
        ])
      ])
    );

    const syncTimeText = lastSyncAt ? "上次同步 " + formatHHMM(lastSyncAt) : (playbookState.updatedAt ? "上次更新 " + formatHHMM(playbookState.updatedAt) : "尚未同步");
    root.appendChild(
      el("div", { className: "sync-banner" }, [
        el("div", null, [
          el("strong", { textContent: currentUser ? "雲端同步模式 · " + syncStatusText : "本機試算模式 · 登入以跨裝置同步" }),
          el("span", { className: "sync-time-chip", textContent: " · " + syncTimeText })
        ]),
        el("div", { className: "lesson-actions" }, [
          !currentUser
            ? el("button", { className: "btn sm", type: "button", "data-sync-action": "login", disabled: isAuthenticating ? "" : null, textContent: isAuthenticating ? "登入中..." : "Google 登入" })
            : el("button", { className: "btn sm", type: "button", "data-sync-action": "sync-cloud", disabled: isSyncingCloud ? "" : null, textContent: isSyncingCloud ? "同步中..." : "立即同步雲端" }),
          el("button", {
            className: "btn ghost sm", type: "button", "data-sync-action": "sync-sheets", disabled: isSyncingSheet ? "" : null,
            textContent: isSyncingSheet ? "同步中..." : "一鍵同步 Google 試算表"
          }),
          el("label", { className: "btn ghost sm" }, ["匯入本機 JSON", fileInput])
        ])
      ])
    );

    function fmtWanSafe(ntdVal) {
      const n = Number(ntdVal);
      if (!Number.isFinite(n)) return "0.0 萬元";
      return (n / 10000).toFixed(1) + " 萬元";
    }

    const isLeveragedHolding = (item) => /(00631L|00685L|00675L|正2|正二)/i.test(String(item?.code || "") + " " + String(item?.name || ""));

    if (hasSyncedFinance) {
      const fin = financeData;
      const sum = fin.summary;
      const col = fin.collateralAndMargin || {};
      const stockNtd = Math.max(0, Number(sum.stockAssets || 0));
      const cashNtd = Math.max(0, Number(fin.cashflow?.emergencyFund || 0));
      const pledgeDebtNtd = Math.max(0, Number(fin.loans?.pledgeTotal || 0));
      const totalDebtNtd = Math.max(0, Number(sum.totalDebt || 0));
      const netWorthNtd = Number(sum.netWorth || (stockNtd + cashNtd - totalDebtNtd));
      const collateralNtd = Math.max(0, Number(col.totalCollateralValue || 0));
      const baseMaintPct = pledgeDebtNtd > 0 && Number.isFinite(col.maintenanceRatioPct) ? Number(col.maintenanceRatioPct) : null;

      const levStockNtd = (fin.holdings || []).reduce((acc, h) => acc + (isLeveragedHolding(h) ? Math.max(0, Number(h.marketValue || 0)) : 0), 0);
      const levSharePct = stockNtd > 0 ? Math.min(100, Math.round((levStockNtd / stockNtd) * 100)) : 0;

      const syncedStressOutBox = el("div", { className: "grid-3", id: "risk-synced-stress-out", style: "margin-top:12px;margin-bottom:0;" });
      const syncedPctLabel = el("strong", { className: "num", textContent: (syncedStressPct >= 0 ? "+" : "") + syncedStressPct + "%" });
      const syncedRepayLabel = el("strong", { className: "num", textContent: syncedStressRepay + " 萬元" });
      const syncedCaliberEl = el("p", { className: "risk-caliber-note", id: "risk-synced-caliber-note" });

      function computeSyncedStress() {
        const mPct = syncedStressPct / 100;
        const f2x = syncedStressBeta2x ? Math.max(0.05, 1 + mPct * 2) : Math.max(0.05, 1 + mPct);
        const f1x = Math.max(0.1, 1 + mPct);

        const base1xNtd = Math.max(0, stockNtd - levStockNtd);
        const simStockNtd = levStockNtd * f2x + base1xNtd * f1x;
        const drawdownNtd = stockNtd - simStockNtd;

        const hasSeparateCollateral = collateralNtd > 0 && pledgeDebtNtd > 0;
        let simCollateralNtd = 0;
        if (hasSeparateCollateral) {
          if (Array.isArray(col.items) && col.items.length) {
            simCollateralNtd = col.items.reduce((acc, item) => {
              const v = Math.max(0, Number(item.value || 0));
              return acc + (isLeveragedHolding(item) ? v * f2x : v * f1x);
            }, 0);
          } else {
            simCollateralNtd = stockNtd > 0 ? collateralNtd * (simStockNtd / stockNtd) : collateralNtd * f1x;
          }
        } else {
          simCollateralNtd = simStockNtd;
        }

        const debtNumeratorBase = hasSeparateCollateral ? pledgeDebtNtd : totalDebtNtd;
        const simDebtNtd = Math.max(0, debtNumeratorBase - syncedStressRepay * 10000);
        const simTotalDebtAllNtd = Math.max(0, totalDebtNtd - syncedStressRepay * 10000);
        const simNetNtd = simStockNtd + cashNtd - simTotalDebtAllNtd;

        const hasDebt = debtNumeratorBase > 0 && simDebtNtd > 0;
        const simRatio = hasDebt ? (simCollateralNtd / simDebtNtd) * 100 : null;
        const ratioValid = simRatio !== null && Number.isFinite(simRatio);

        syncedStressOutBox.innerHTML = "";
        syncedStressOutBox.appendChild(el("div", { className: "kpi-card" }, [
          el("div", { className: "kpi-label", textContent: "真實持倉情境回撤" }),
          el("div", { className: "kpi-val num " + (drawdownNtd > 0 ? "text-bear" : "text-bull"), textContent: (drawdownNtd >= 0 ? "-" : "+") + (Math.abs(drawdownNtd) / 10000).toFixed(1) + " 萬元" }),
          el("div", { className: "kpi-sub num", textContent: `壓測後總市值 ${fmtWanSafe(simStockNtd)}` })
        ]));
        syncedStressOutBox.appendChild(el("div", { className: "kpi-card" }, [
          el("div", { className: "kpi-label", textContent: "壓測後維持率（追繳線 130%）" }),
          el("div", {
            className: "kpi-val num " + (!ratioValid ? "text-bear" : simRatio >= 200 ? "text-bear" : simRatio >= 140 ? "text-amber" : "text-bull"),
            textContent: ratioValid ? simRatio.toFixed(1) + "%" : "無借款／—"
          }),
          el("div", {
            className: "kpi-sub num",
            textContent: ratioValid
              ? `擔保市值 ${fmtWanSafe(simCollateralNtd)} ÷ 借款 ${fmtWanSafe(simDebtNtd)}`
              : "目前無待計算之質押／槓桿借款"
          })
        ]));
        syncedStressOutBox.appendChild(el("div", { className: "kpi-card" }, [
          el("div", { className: "kpi-label", textContent: "壓測後淨資產" }),
          el("div", { className: "kpi-val num", textContent: fmtWanSafe(simNetNtd) }),
          el("div", { className: "kpi-sub num", textContent: `含預備金 ${fmtWanSafe(cashNtd)}` })
        ]));

        const approxNote = syncedStressBeta2x ? "正二部位採大盤漲跌幅 2 倍單向近似估算" : "全持倉暫以大盤 1 倍估算";
        if (totalDebtNtd <= 0) {
          syncedCaliberEl.textContent = `計算口徑：目前總借款為 0（安全顯示「無借款／—」）；${approxNote}。`;
        } else if (hasSeparateCollateral) {
          syncedCaliberEl.textContent = `計算口徑：壓測後擔保品市值 ÷ 質押借款（追繳線 130%）；${approxNote}。`;
        } else {
          syncedCaliberEl.textContent = `計算口徑：此試算表未分拆擔保品，以「壓測後股票總市值 ÷ 總借款」近似估算；${approxNote}。`;
        }
      }

      const syncedRangePct = el("input", {
        type: "range", min: "-40", max: "30", step: "1", value: String(syncedStressPct), "aria-label": "真實持倉模擬大盤漲跌幅",
        onInput: (e) => { syncedStressPct = Number(e.target.value); syncedPctLabel.textContent = (syncedStressPct >= 0 ? "+" : "") + syncedStressPct + "%"; computeSyncedStress(); }
      });

      root.appendChild(
        el("div", { className: "risk-sync-card", id: "risk-synced-overview" }, [
          el("div", { className: "stage-head" }, [
            el("h2", { textContent: "個人已同步資產與維持率即時總覽" }),
            el("span", {
              className: "tag num " + (baseMaintPct === null ? "tone-green" : baseMaintPct >= 200 ? "tone-green" : baseMaintPct >= 140 ? "tone-amber" : "tone-red"),
              textContent: baseMaintPct !== null ? `即時維持率 ${baseMaintPct.toFixed(1)}%` : "無質押借款"
            })
          ]),
          el("div", { className: "grid-4" }, [
            el("div", { className: "kpi-card" }, [
              el("div", { className: "kpi-label", textContent: "股票總市值" }),
              el("div", { className: "kpi-val num", textContent: fmtWanSafe(stockNtd) }),
              el("div", { className: "kpi-sub num", textContent: `正二槓桿佔比 ${levSharePct}%` })
            ]),
            el("div", { className: "kpi-card" }, [
              el("div", { className: "kpi-label", textContent: "現金預備金" }),
              el("div", { className: "kpi-val num", textContent: fmtWanSafe(cashNtd) }),
              el("div", { className: "kpi-sub num", textContent: "緊急防守與補維持率緩衝" })
            ]),
            el("div", { className: "kpi-card" }, [
              el("div", { className: "kpi-label", textContent: "總借款／質押" }),
              el("div", { className: "kpi-val num", textContent: fmtWanSafe(totalDebtNtd) }),
              el("div", { className: "kpi-sub num", textContent: pledgeDebtNtd > 0 ? `質押借款 ${fmtWanSafe(pledgeDebtNtd)}` : "無質押借款" })
            ]),
            el("div", { className: "kpi-card" }, [
              el("div", { className: "kpi-label", textContent: "淨資產與維持率" }),
              el("div", { className: "kpi-val num", textContent: baseMaintPct !== null ? baseMaintPct.toFixed(1) + "%" : "無借款／—" }),
              el("div", { className: "kpi-sub num", textContent: `個人淨資產 ${fmtWanSafe(netWorthNtd)}` })
            ])
          ]),
          el("div", { style: "padding-top:14px; border-top:1px solid var(--line2);" }, [
            el("div", { className: "stage-head" }, [
              el("h2", { style: "margin:0; font-size:1rem;", textContent: "真實持倉情境壓力測試" }),
              el("div", { className: "lesson-actions" }, [
                el("button", { className: "btn ghost sm", type: "button", textContent: "-10%", onClick: () => { syncedStressPct = -10; syncedRangePct.value = "-10"; syncedPctLabel.textContent = "-10%"; computeSyncedStress(); } }),
                el("button", { className: "btn ghost sm", type: "button", textContent: "-20%", onClick: () => { syncedStressPct = -20; syncedRangePct.value = "-20"; syncedPctLabel.textContent = "-20%"; computeSyncedStress(); } }),
                el("button", {
                  className: "btn sm", type: "button", textContent: invPrice > 0 ? `連動今日失效線 (${invShockPct}%)` : "連動今日失效線",
                  onClick: () => { syncedStressPct = invShockPct; syncedRangePct.value = String(Math.max(-40, Math.min(30, Math.round(invShockPct)))); syncedPctLabel.textContent = (syncedStressPct >= 0 ? "+" : "") + syncedStressPct + "%"; computeSyncedStress(); }
                })
              ])
            ]),
            el("div", { className: "grid-2", style: "margin-bottom:8px;" }, [
              el("div", { className: "field" }, [el("label", null, ["模擬大盤漲跌幅：", syncedPctLabel]), syncedRangePct]),
              el("div", { className: "field" }, [
                el("label", null, ["模擬額外還款：", syncedRepayLabel]),
                el("input", { type: "range", min: "0", max: "100", step: "5", value: String(syncedStressRepay), "aria-label": "真實持倉模擬額外還款", onInput: (e) => { syncedStressRepay = Number(e.target.value); syncedRepayLabel.textContent = syncedStressRepay + " 萬元"; computeSyncedStress(); } })
              ])
            ]),
            el("label", { className: "check-item", style: "margin:0;" }, [
              el("input", { type: "checkbox", checked: syncedStressBeta2x ? "" : null, onChange: (e) => { syncedStressBeta2x = e.target.checked; computeSyncedStress(); } }),
              el("span", { textContent: "正二部位採大盤漲跌幅 2 倍單向近似估算（原型部位以 1 倍估算）" })
            ]),
            syncedStressOutBox,
            syncedCaliberEl
          ])
        ])
      );
      computeSyncedStress();

      root.appendChild(
        el("div", { className: "card" }, [
          el("div", { className: "stage-head" }, [
            el("h2", { textContent: "已同步持倉明細（來自試算表／JSON）" }),
            el("span", { className: "tag tone-blue num", textContent: `淨資產 ${fmtNTD(sum.netWorth)} · 維持率 ${pledgeDebtNtd > 0 ? col.maintenanceRatioPct.toFixed(1) + "%" : "無借款／—"}` })
          ]),
          el("div", { className: "table-scroll-shell" }, [
            el("div", { className: "table-scroll-hint", textContent: "← 左右滑動查看完整欄位 →" }),
            el("div", { className: "table-wrap" }, [
              el("table", null, [
                el("thead", null, [el("tr", null, ["代號", "股數", "均價", "現價", "現值", "未實現損益"].map((x) => el("th", { textContent: x })))]),
                el("tbody", null, fin.holdings.map((h) => el("tr", null, [
                  el("td", { className: "num", style: "font-weight:700;", textContent: h.code }),
                  el("td", { className: "num", textContent: h.shares.toLocaleString("zh-TW") }),
                  el("td", { className: "num", textContent: h.avgCost.toFixed(2) }),
                  el("td", { className: "num", textContent: h.price.toFixed(2) }),
                  el("td", { className: "num", textContent: fmtNTD(h.marketValue) }),
                  el("td", { className: "num " + (h.pnl >= 0 ? "text-bull" : "text-bear"), textContent: fmtNTD(h.pnl) })
                ])))
              ])
            ])
          ])
        ])
      );
    }

    const stockIn = el("input", { type: "text", inputmode: "decimal", id: "risk-stock-wan", value: String(riskSim.stockWan || ""), placeholder: "例：180" });
    const cashIn = el("input", { type: "text", inputmode: "decimal", id: "risk-cash-wan", value: String(riskSim.cashWan || ""), placeholder: "例：25" });
    const debtIn = el("input", { type: "text", inputmode: "decimal", id: "risk-debt-wan", value: String(riskSim.debtWan || ""), placeholder: "例：50" });
    const levIn = el("input", { type: "text", inputmode: "decimal", id: "risk-lev-pct", value: String(riskSim.lev2xPct || "0"), placeholder: "例：45" });

    const step3Box = el("div", { id: "risk-step3-output" });
    const stressOutBox = el("div", { className: "grid-3", style: "margin-top:12px;margin-bottom:0;" });
    const pctLabel = el("strong", { className: "num", textContent: (stressMarketPct >= 0 ? "+" : "") + stressMarketPct + "%" });
    const repayLabel = el("strong", { className: "num", textContent: stressExtraRepay + " 萬元" });

    function computeAndRenderRiskOutputs() {
      const stock = Math.max(0, parseFloat(stockIn.value) || 0);
      const cash = Math.max(0, parseFloat(cashIn.value) || 0);
      const debt = Math.max(0, parseFloat(debtIn.value) || 0);
      const levPct = Math.min(100, Math.max(0, parseFloat(levIn.value) || 0));
      const netWan = stock + cash - debt;
      const baseRatio = debt > 0 ? (stock / debt) * 100 : null;

      const mPct = stressMarketPct / 100;
      const levShare = levPct / 100;
      const f2x = stressBeta2x ? Math.max(0.05, 1 + mPct * 2) : Math.max(0.05, 1 + mPct);
      const f1x = Math.max(0.1, 1 + mPct);
      const simStock = stock * (levShare * f2x + (1 - levShare) * f1x);
      const drawdownWan = stock - simStock;
      const simDebt = Math.max(0, debt - stressExtraRepay);
      const simRatio = simDebt > 0 ? (simStock / simDebt) * 100 : null;
      const simRatioValid = simRatio !== null && Number.isFinite(simRatio);
      const simNetWan = simStock + cash - simDebt;

      stressOutBox.innerHTML = "";
      stressOutBox.appendChild(el("div", { className: "kpi-card" }, [
        el("div", { className: "kpi-label", textContent: "情境預估回撤金額" }),
        el("div", { className: "kpi-val num " + (drawdownWan > 0 ? "text-bear" : "text-bull"), textContent: (drawdownWan >= 0 ? "-" : "+") + Math.abs(drawdownWan).toFixed(1) + " 萬元" }),
        el("div", { className: "kpi-sub num", textContent: `壓測後股票市值 ${simStock.toFixed(1)} 萬元` })
      ]));
      stressOutBox.appendChild(el("div", { className: "kpi-card" }, [
        el("div", { className: "kpi-label", textContent: "模擬維持率（追繳線 130%）" }),
        el("div", { className: "kpi-val num " + (!simRatioValid ? "text-bear" : simRatio >= 200 ? "text-bear" : simRatio >= 140 ? "text-amber" : "text-bull"), textContent: simRatioValid ? simRatio.toFixed(1) + "%" : "無借款／—" }),
        el("div", { className: "kpi-sub num", textContent: simDebt > 0 ? `模擬負債 ${simDebt.toFixed(1)} 萬元` : "無斷頭追繳風險" })
      ]));
      stressOutBox.appendChild(el("div", { className: "kpi-card" }, [
        el("div", { className: "kpi-label", textContent: "模擬後淨資產" }),
        el("div", { className: "kpi-val num", textContent: simNetWan.toFixed(1) + " 萬元" }),
        el("div", { className: "kpi-sub num", textContent: `含預備金 ${cash.toFixed(1)} 萬元` })
      ]));

      const maxLoss1Pct = Math.max(0, netWan * 0.01);
      const maxLoss2Pct = Math.max(0, netWan * 0.02);
      const riskLight = baseRatio === null ? "安全（無槓桿借款）" : baseRatio >= 200 ? "安全（>= 200%）" : baseRatio >= 140 ? "注意警戒（140% 至 199%）" : "高危追繳區（< 140%）";
      const riskTone = baseRatio === null || baseRatio >= 200 ? "tone-green" : baseRatio >= 140 ? "tone-amber" : "tone-red";
      const invLineText = invPrice > 0 ? `${Number(invPrice).toLocaleString("zh-TW")} 點` : "今日結構失效防守線";

      step3Box.innerHTML = "";
      step3Box.appendChild(el("div", { className: "grid-3", style: "margin-bottom:0;" }, [
        el("div", { className: "kpi-card" }, [
          el("div", { className: "kpi-label", textContent: "衛星單筆最大可承受虧損（1% 至 2%）" }),
          el("div", { className: "kpi-val num", textContent: `${maxLoss1Pct.toFixed(2)} 至 ${maxLoss2Pct.toFixed(2)} 萬元` }),
          el("div", { className: "kpi-sub num", textContent: `基準淨資產 ${netWan.toFixed(1)} 萬元` })
        ]),
        el("div", { className: "kpi-card" }, [
          el("div", { className: "kpi-label", textContent: "目前槓桿風險燈號" }),
          el("div", { style: "margin:4px 0;" }, [el("span", { className: "tag " + riskTone, textContent: riskLight })]),
          el("div", { className: "kpi-sub num", textContent: baseRatio !== null ? `目前維持率 ${baseRatio.toFixed(1)}%` : "無借款／—" })
        ]),
        el("div", { className: "kpi-card" }, [
          el("div", { className: "kpi-label", textContent: "紀律減碼紅線" }),
          el("div", { className: "kpi-val num text-bull", textContent: invLineText }),
          el("div", { className: "kpi-sub", textContent: `跌破 ${invLineText} 且 3 日站不回，或維持率逼近 145% 須分批降正二。` })
        ])
      ]));
    }

    function syncRiskInputsToStorage() {
      riskSim.stockWan = stockIn.value;
      riskSim.cashWan = cashIn.value;
      riskSim.debtWan = debtIn.value;
      riskSim.lev2xPct = levIn.value;
      saveLocalRiskSim(riskSim);
      computeAndRenderRiskOutputs();
    }
    [stockIn, cashIn, debtIn, levIn].forEach((inp) => inp.addEventListener("input", syncRiskInputsToStorage));

    const rangeMarket = el("input", {
      type: "range", min: "-40", max: "30", step: "1", value: String(stressMarketPct), "aria-label": "模擬大盤漲跌幅",
      onInput: (e) => { stressMarketPct = Number(e.target.value); pctLabel.textContent = (stressMarketPct >= 0 ? "+" : "") + stressMarketPct + "%"; computeAndRenderRiskOutputs(); }
    });

    const simStep1Card = el("div", { className: "risk-step-card" }, [
      el("div", { className: "stage-head" }, [
        el("h2", { style: "margin:0;", textContent: "Step 1 · 輸入部位與現金參數" }),
        hasSyncedFinance
          ? el("button", {
              className: "btn ghost sm", id: "btn-fill-from-synced", type: "button", textContent: "帶入已同步部位數值",
              onClick: () => {
                const fin = financeData;
                const sNtd = Number(fin.summary?.stockAssets || 0);
                const cNtd = Number(fin.cashflow?.emergencyFund || 0);
                const dNtd = Number(fin.summary?.totalDebt || 0);
                const lNtd = (fin.holdings || []).reduce((acc, h) => acc + (isLeveragedHolding(h) ? Math.max(0, Number(h.marketValue || 0)) : 0), 0);
                riskSim = {
                  stockWan: (sNtd / 10000).toFixed(1),
                  cashWan: (cNtd / 10000).toFixed(1),
                  debtWan: (dNtd / 10000).toFixed(1),
                  lev2xPct: sNtd > 0 ? String(Math.round((lNtd / sNtd) * 100)) : "0",
                  isSample: false,
                  updatedAt: null
                };
                riskSimOpenOverride = true;
                saveLocalRiskSim(riskSim);
                renderAssets();
                showToast("已將個人同步部位帶入假設試算器");
              }
            })
          : null
      ]),
      el("div", { className: "grid-4", style: "margin-bottom:0;" }, [
        el("div", { className: "field" }, [el("label", { for: "risk-stock-wan", textContent: "股票總市值" }), el("div", { className: "field-unit-wrap" }, [stockIn, el("span", { className: "field-unit", textContent: "萬元" })])]),
        el("div", { className: "field" }, [el("label", { for: "risk-cash-wan", textContent: "現金預備金" }), el("div", { className: "field-unit-wrap" }, [cashIn, el("span", { className: "field-unit", textContent: "萬元" })])]),
        el("div", { className: "field" }, [el("label", { for: "risk-debt-wan", textContent: "質押或槓桿借款" }), el("div", { className: "field-unit-wrap" }, [debtIn, el("span", { className: "field-unit", textContent: "萬元" })])]),
        el("div", { className: "field" }, [el("label", { for: "risk-lev-pct", textContent: "正二（兩倍槓桿）佔比" }), el("div", { className: "field-unit-wrap" }, [levIn, el("span", { className: "field-unit", textContent: "%" })])])
      ])
    ]);

    const simStep2Card = el("div", { className: "risk-step-card" }, [
      el("div", { className: "stage-head" }, [
        el("h2", { style: "margin:0;", textContent: "Step 2 · 情境壓力測試（含戰情失效線連動）" }),
        el("div", { className: "lesson-actions" }, [
          el("button", { className: "btn ghost sm", type: "button", textContent: "-10%", onClick: () => { stressMarketPct = -10; rangeMarket.value = "-10"; pctLabel.textContent = "-10%"; computeAndRenderRiskOutputs(); } }),
          el("button", { className: "btn ghost sm", type: "button", textContent: "-20%", onClick: () => { stressMarketPct = -20; rangeMarket.value = "-20"; pctLabel.textContent = "-20%"; computeAndRenderRiskOutputs(); } }),
          el("button", {
            className: "btn sm", type: "button", textContent: invPrice > 0 ? `連動今日失效線 (${invShockPct}%)` : "連動今日失效線",
            onClick: () => { stressMarketPct = invShockPct; rangeMarket.value = String(Math.max(-40, Math.min(30, Math.round(invShockPct)))); pctLabel.textContent = (stressMarketPct >= 0 ? "+" : "") + stressMarketPct + "%"; computeAndRenderRiskOutputs(); }
          })
        ])
      ]),
      el("div", { className: "grid-2", style: "margin-bottom:8px;" }, [
        el("div", { className: "field" }, [el("label", null, ["模擬大盤漲跌幅：", pctLabel]), rangeMarket]),
        el("div", { className: "field" }, [
          el("label", null, ["模擬額外還款：", repayLabel]),
          el("input", { type: "range", min: "0", max: "100", step: "5", value: String(stressExtraRepay), "aria-label": "模擬額外還款", onInput: (e) => { stressExtraRepay = Number(e.target.value); repayLabel.textContent = stressExtraRepay + " 萬元"; computeAndRenderRiskOutputs(); } })
        ])
      ]),
      el("label", { className: "check-item", style: "margin:0;" }, [
        el("input", { type: "checkbox", checked: stressBeta2x ? "" : null, onChange: (e) => { stressBeta2x = e.target.checked; computeAndRenderRiskOutputs(); } }),
        el("span", { textContent: "正二部位採大盤漲跌幅 2 倍單向近似估算（原型部位以 1 倍估算）" })
      ]),
      stressOutBox,
      el("p", { className: "risk-caliber-note", textContent: "計算口徑：免登入／手動模擬未分拆擔保品，以「壓測後模擬股票市值 ÷ 模擬借款」估算維持率（無借款時顯示「無借款／—」）。" })
    ]);

    const simStep3Card = el("div", { className: "risk-step-card" }, [
      el("h2", { style: "margin:0 0 10px;", textContent: "Step 3 · 風險輸出與紀律減碼紅線" }),
      step3Box
    ]);

    const isSimOpen = riskSimOpenOverride !== null ? Boolean(riskSimOpenOverride) : !hasSyncedFinance;
    const simAccordion = el("details", { className: "accordion-card", id: "risk-sim-accordion", open: isSimOpen ? "" : null }, [
      el("summary", null, [
        el("span", null, [hasSyncedFinance ? "免登入／自訂假設情境試算（Step 1 至 3）" : "本機 3 步驟風控試算工作區（Step 1 至 3）"]),
        el("span", { className: "accordion-summary-right" }, [
          el("span", { textContent: hasSyncedFinance ? "手風琴折疊" : "免登入可用" }),
          el("span", { className: "accordion-caret", "aria-hidden": "true", textContent: "▸" })
        ])
      ]),
      el("div", { className: "accordion-body" }, [simStep1Card, simStep2Card, simStep3Card])
    ]);
    simAccordion.addEventListener("toggle", () => {
      riskSimOpenOverride = simAccordion.open;
    });
    root.appendChild(simAccordion);
    computeAndRenderRiskOutputs();

    root.appendChild(
      el("div", { className: "card" }, [
        el("h3", { textContent: "進階：連接個人 Google 試算表" }),
        el("div", { style: "display:flex; gap:8px; flex-wrap:wrap; align-items:center;" }, [
          el("div", { className: "field", style: "flex:1; min-width:220px;" }, [sheetUrlInput]),
          el("button", { className: "btn ghost sm", type: "button", "data-sync-action": "save-sync-sheets", disabled: isSyncingSheet ? "" : null, textContent: isSyncingSheet ? "同步中..." : "儲存並同步試算表" })
        ])
      ])
    );
  }

  /* 頁籤 3：波浪專區 */
  const WAVE_MAPS = [
    {
      id: "cycle_8_34",
      tabLabel: "5＋3＝8 與 34 浪",
      title: "1. 艾略特 5＋3＝8 完整循環與 34 浪階層展開",
      desc: "外層大循環由 5 個推動浪（1-2-3-4-5）與 3 個修正浪（A-B-C）構成；細分一階後，推動浪展開為 21 浪、修正浪展開為 13 浪，合計 34 浪。",
      svg: '<svg viewBox="0 0 640 230" role="img" aria-label="艾略特 5加3等於8 完整波浪循環與34浪階層展開圖"><line x1="24" y1="196" x2="616" y2="196" stroke="var(--line)" stroke-width="1.5"/><polyline points="32,190 105,126 150,158 285,36 335,84 415,24 475,118 525,74 598,166" fill="none" stroke="var(--accent)" stroke-width="3" stroke-linejoin="round"/><polyline points="32,190 62,152 80,165 105,126 128,144 150,158 195,100 222,120 285,36" fill="none" stroke="var(--good)" stroke-width="1.5" stroke-dasharray="4 3"/><text x="100" y="114" fill="var(--fg)" font-size="14" font-weight="700">1</text><text x="146" y="178" fill="var(--good)" font-size="14" font-weight="700">2</text><text x="278" y="26" fill="var(--good)" font-size="14" font-weight="700">3（主升推進）</text><text x="330" y="104" fill="var(--fg2)" font-size="14" font-weight="700">4（禁破1高）</text><text x="410" y="18" fill="var(--bad)" font-size="14" font-weight="700">5</text><text x="470" y="138" fill="var(--bad)" font-size="14" font-weight="700">A(5浪)</text><text x="518" y="64" fill="var(--bad)" font-size="14" font-weight="700">B(3浪)</text><text x="588" y="186" fill="var(--bad)" font-size="14" font-weight="700">C(5浪)</text></svg>'
    },
    {
      id: "multi_tf",
      tabLabel: "多週期濾網對照",
      title: "2. 多週期濾網避坑圖：先大週期定格局，再小週期找切入",
      desc: "新手常死盯 5 分 K 雜訊強行數浪導致反覆停損；正確作法是以日 K／週 K 確認大波段方向，再切入 60 分 K 等待回檔止跌。",
      svg: '<svg viewBox="0 0 640 230" role="img" aria-label="多週期濾網對照避坑圖：左側5分K雜訊硬數易停損，右側日K定大格局搭配60分K切入"><rect x="16" y="18" width="292" height="194" rx="8" fill="var(--sunk)" stroke="var(--bad)" stroke-width="1.5"/><text x="32" y="46" fill="var(--bad)" font-size="14" font-weight="700">錯誤：只盯 5 分 K 硬數波浪</text><polyline points="36,150 66,95 96,155 128,88 158,160 192,100 226,158 260,110 288,164" fill="none" stroke="var(--bad)" stroke-width="2.2"/><text x="32" y="192" fill="var(--fg2)" font-size="13">盤整雜訊多、無方向濾網 → 雙面巴臉停損</text><rect x="332" y="18" width="292" height="194" rx="8" fill="var(--sunk)" stroke="var(--good)" stroke-width="1.8"/><text x="348" y="46" fill="var(--good)" font-size="14" font-weight="700">正確：日 K 定格局 → 60 分 K 切入</text><polyline points="352,165 430,86 472,116 592,48" fill="none" stroke="var(--good)" stroke-width="3"/><circle cx="472" cy="116" r="6" fill="var(--accent)"/><text x="456" y="142" fill="var(--accent)" font-size="13" font-weight="700">60分K止跌切入</text><text x="348" y="192" fill="var(--fg2)" font-size="13">順日線主升浪，盈虧比自然大於 2 比 1</text></svg>'
    },
    {
      id: "wave2_to_3",
      tabLabel: "2 浪轉 3 浪規劃",
      title: "3. 第 2 浪轉第 3 浪高勝率規劃與防守停損線",
      desc: "第 1 浪推升後，耐心等第 2 浪量縮 3 波回測 0.500 至 0.618 黃金區，守住 1 浪起點即構成第 3 浪主升段的最佳風險報酬比切入點。",
      svg: '<svg viewBox="0 0 640 230" role="img" aria-label="第2浪轉第3浪高勝率規劃圖：標示1浪推進、2浪量縮回檔觀察區、3浪主升與2浪低點防守停損線"><line x1="24" y1="184" x2="616" y2="184" stroke="var(--bad)" stroke-width="2" stroke-dasharray="5 3"/><text x="32" y="204" fill="var(--bad)" font-size="13" font-weight="700">結構失效／認錯停損線：1 浪起點與 2 浪低點（跌破無條件撤退）</text><rect x="195" y="120" width="145" height="44" rx="6" fill="var(--accent-bg)" stroke="var(--accent)"/><text x="205" y="140" fill="var(--accent)" font-size="13" font-weight="700">2 浪觀察區 (0.5–0.618)</text><polyline points="42,182 185,78 245,146 270,126 305,152 575,26" fill="none" stroke="var(--good)" stroke-width="3" stroke-linejoin="round"/><text x="110" y="102" fill="var(--fg)" font-size="14" font-weight="700">1 浪推進</text><text x="415" y="54" fill="var(--good)" font-size="15" font-weight="700">3 浪主升延伸段 (1.618+)</text></svg>'
    },
    {
      id: "abc_trap",
      tabLabel: "ABC 防雷陷阱",
      title: "4. ABC 修正防雷：辨識 B 浪量縮假突破陷阱",
      desc: "急殺 A 浪（5 小浪）後常出現拖泥帶水的 3 小浪 B 浪反彈，表面看似轉強卻站不回前高，是散戶最常重倉套牢的誘多陷阱，隨後面臨殺傷力最大的 C 浪（5 小浪）。",
      svg: '<svg viewBox="0 0 640 230" role="img" aria-label="ABC修正防雷圖：急殺A浪5小浪、弱勢B浪3小浪誘多陷阱區、殺傷力C浪5小浪"><line x1="24" y1="36" x2="616" y2="36" stroke="var(--line)" stroke-dasharray="4 3"/><text x="36" y="28" fill="var(--fg2)" font-size="13">前波高點壓力（B 浪反彈無力站回）</text><rect x="255" y="52" width="165" height="54" rx="6" fill="var(--bull-bg)" stroke="var(--bad)"/><text x="266" y="75" fill="var(--bad)" font-size="13" font-weight="700">B 浪假突破陷阱區</text><text x="266" y="95" fill="var(--fg)" font-size="12.5">量縮 3 小浪誘多，禁重倉追高</text><polyline points="46,42 120,145 190,130 275,92 315,112 375,78 465,165 510,148 588,210" fill="none" stroke="var(--bad)" stroke-width="3" stroke-linejoin="round"/><text x="110" y="168" fill="var(--bad)" font-size="14" font-weight="700">A 浪急殺 (5小浪)</text><text x="505" y="196" fill="var(--bad)" font-size="14" font-weight="700">C 浪主跌 (5小浪)</text></svg>'
    }
  ];
  const STORAGE_WAVE_KEY = "tw_stock_playbook_wave_local_v1";
  let activeWaveMapIdx = 0;

  function loadWaveState() {
    const def = { mode: "bull", p0: "", p1: "", p2: "", checks: [false, false, false] };
    try {
      const raw = localStorage.getItem(STORAGE_WAVE_KEY);
      if (!raw) return def;
      const parsed = JSON.parse(raw);
      return Object.assign(def, parsed, {
        checks: Array.isArray(parsed.checks) && parsed.checks.length === 3 ? parsed.checks : [false, false, false]
      });
    } catch (e) {
      return def;
    }
  }

  function saveWaveState(st) {
    try { localStorage.setItem(STORAGE_WAVE_KEY, JSON.stringify(st)); } catch (e) {}
  }

  let waveState = loadWaveState();

  function buildInteractiveWaveSvg(calc) {
    const clampY = (val) => Math.max(28, Math.min(242, Math.round(val)));
    if (!calc || !calc.valid) {
      const guideMsg = calc?.reason || "輸入有效 P0 與 P1（不可空白或相等）即即時繪製實際價位結構";
      return `<svg viewBox="0 0 640 270" role="img" aria-label="波浪即時結構預覽圖：${guideMsg}"><rect x="16" y="16" width="608" height="238" rx="6" fill="var(--surface)" stroke="var(--line)" stroke-width="1"/><line x1="36" y1="212" x2="604" y2="212" stroke="var(--line)" stroke-dasharray="4 3"/><polyline points="64,206 200,82 320,148 552,44" fill="none" stroke="var(--accent)" stroke-width="2.6" stroke-dasharray="6 4"/><circle cx="64" cy="206" r="5" fill="var(--fg2)"/><circle cx="200" cy="82" r="5" fill="var(--accent)"/><circle cx="320" cy="148" r="5" fill="var(--good)"/><circle cx="552" cy="44" r="5" fill="var(--good)"/><text x="320" y="236" text-anchor="middle" fill="var(--fg2)" font-size="13">${guideMsg}</text></svg>`;
    }

    const { isBull, p0, p1, p2, hasP2, baseP2, r382, r500, r618, t1000, t1618, isInvalid } = calc;
    const fmt = (n) => Math.round(n).toLocaleString("zh-TW");
    const vals = [p0, p1, r382, r618, t1000, t1618];
    if (hasP2) vals.push(p2);
    const minP = Math.min(...vals);
    const maxP = Math.max(...vals);
    const span = Math.max(1, maxP - minP);
    const mapY = (v) => {
      const norm = (v - (minP - span * 0.16)) / (span * 1.32);
      return clampY(242 - norm * 214);
    };

    const x0 = 68, x1 = 196, x2 = 332, x3 = 548;
    const y0 = mapY(p0);
    const y1 = mapY(p1);
    const y2 = mapY(baseP2);
    const y3 = mapY(t1618);
    const yR382 = mapY(r382);
    const yR618 = mapY(r618);
    const yR500 = mapY(r500);
    const zoneTop = Math.min(yR382, yR618);
    const zoneH = Math.max(6, Math.abs(yR618 - yR382));

    const labelP0 = `${isBull ? "1浪底" : "A浪頂"} ${fmt(p0)}`;
    const labelP1 = `${isBull ? "1浪高" : "A浪低"} ${fmt(p1)}`;
    const labelP2 = `${hasP2 ? (isBull ? "2浪實測" : "B浪實測") : "0.500基準"} ${fmt(baseP2)}`;
    const labelTgt = `1.618目標 ${fmt(t1618)}`;
    const y0Text = clampY(isBull ? y0 + 18 : y0 - 12);
    const y1Text = clampY(isBull ? y1 - 12 : y1 + 18);
    const y2Text = clampY(isBull ? y2 + 18 : y2 - 12);
    const y3Text = clampY(isBull ? y3 - 12 : y3 + 18);
    const p2Color = isInvalid ? "var(--bad)" : "var(--good)";
    const leg2Stroke = isInvalid ? "var(--bad)" : "var(--good)";
    const aria = `即時波浪結構圖：${isBull ? "多頭推動" : "空頭修正"}模式，P0=${fmt(p0)}，P1=${fmt(p1)}，基準點=${fmt(baseP2)}，1.618目標=${fmt(t1618)}${isInvalid ? "，目前已破失效線" : ""}`;

    return `<svg viewBox="0 0 640 270" role="img" aria-label="${aria}">
      <rect x="44" y="${zoneTop}" width="556" height="${zoneH}" rx="4" fill="var(--accent-bg)"/>
      <line x1="44" y1="${yR500}" x2="600" y2="${yR500}" stroke="var(--accent)" stroke-width="1" stroke-dasharray="3 3"/>
      <line x1="44" y1="${y0}" x2="600" y2="${y0}" stroke="var(--bad)" stroke-width="1.6" stroke-dasharray="5 3"/>
      <line x1="44" y1="${y3}" x2="600" y2="${y3}" stroke="var(--good)" stroke-width="1.4" stroke-dasharray="5 3"/>
      <polyline points="${x0},${y0} ${x1},${y1} ${x2},${y2}" fill="none" stroke="var(--accent)" stroke-width="3" stroke-linejoin="round"/>
      <polyline points="${x2},${y2} ${x3},${y3}" fill="none" stroke="${leg2Stroke}" stroke-width="2.8" stroke-dasharray="6 4" stroke-linejoin="round"/>
      <circle cx="${x0}" cy="${y0}" r="5.5" fill="var(--bad)"/>
      <circle cx="${x1}" cy="${y1}" r="5.5" fill="var(--accent)"/>
      <circle cx="${x2}" cy="${y2}" r="${isInvalid ? 7 : 5.5}" fill="${p2Color}"/>
      <circle cx="${x3}" cy="${y3}" r="5.5" fill="var(--good)"/>
      <text x="${x0}" y="${y0Text}" fill="var(--bad)" font-size="12.5" font-weight="700">${labelP0}</text>
      <text x="${x1}" y="${y1Text}" text-anchor="middle" fill="var(--fg)" font-size="12.5" font-weight="700">${labelP1}</text>
      <text x="${x2}" y="${y2Text}" text-anchor="middle" fill="${p2Color}" font-size="12.5" font-weight="700">${isInvalid ? "破位 " + fmt(p2) : labelP2}</text>
      <text x="${x3}" y="${y3Text}" text-anchor="end" fill="var(--good)" font-size="12.5" font-weight="700">${labelTgt}</text>
      <text x="596" y="${clampY(yR500 - 6)}" text-anchor="end" fill="var(--fg2)" font-size="11.5">0.382–0.618 檢核帶</text>
    </svg>`;
  }

  function renderWaveHub() {
    const root = document.getElementById("panel-wave");
    if (!root) return;
    root.innerHTML = "";
    const brief = window.TW_DAILY_BRIEF || null;
    const twiiClose = Number(brief?.twii?.price || 38000);
    const twiiMa60 = Number(brief?.twii?.ma60 || twiiClose * 0.96);
    const txAnchor = Number(brief?.radar?.anchorPrice || brief?.anchorClose || twiiClose);
    const txKeyLine = Number(brief?.keyLine || txAnchor);

    root.appendChild(
      el("div", { className: "hero-head" }, [
        el("h1", { textContent: "艾略特波浪實戰工作台" }),
        el("p", { textContent: "左側輸入波段點位，右側動態波浪圖與失效線即時連動對照，搭配盤中防雷檢核取代憑感覺數浪。" })
      ])
    );

    const p0In = el("input", { type: "text", inputmode: "decimal", id: "wave-p0", value: String(waveState.p0 || ""), placeholder: waveState.mode === "bull" ? "例：36800" : "例：39500" });
    const p1In = el("input", { type: "text", inputmode: "decimal", id: "wave-p1", value: String(waveState.p1 || ""), placeholder: waveState.mode === "bull" ? "例：38800" : "例：37200" });
    const p2In = el("input", { type: "text", inputmode: "decimal", id: "wave-p2", value: String(waveState.p2 || ""), placeholder: "選填：實際回檔或反彈點位" });
    const calcBox = el("div", { id: "wave-calc-results" });
    const dynamicSvgBox = el("div", { className: "wave-svg-box", id: "wave-dynamic-svg-box" });

    function updateWaveCalc() {
      const isBull = waveState.mode === "bull";
      const p0 = parseFloat(p0In.value);
      const p1 = parseFloat(p1In.value);
      const p2 = parseFloat(p2In.value);
      calcBox.innerHTML = "";

      if (Number.isNaN(p0) || Number.isNaN(p1) || p0 <= 0 || p1 <= 0) {
        calcBox.appendChild(el("p", { className: "muted-text", style: "margin-top:10px;", textContent: "請輸入有效起點 (P0) 與轉折點 (P1)，或點擊上方範例按鈕自動帶入。" }));
        dynamicSvgBox.innerHTML = buildInteractiveWaveSvg({ valid: false, reason: "請輸入有效的 P0 與 P1（不可為空白或 0）以繪製即時結構" });
        return;
      }
      if (Math.abs(p1 - p0) < 1e-6) {
        calcBox.appendChild(el("div", { className: "wave-alert-danger", textContent: "輸入提醒：起點 (P0) 與轉折點 (P1) 不可相等，無法計算波段幅度。" }));
        dynamicSvgBox.innerHTML = buildInteractiveWaveSvg({ valid: false, reason: "P0 與 P1 不可相等，請調整點位差" });
        return;
      }
      if (isBull && p1 < p0) {
        calcBox.appendChild(el("div", { className: "wave-alert-danger", textContent: "輸入提醒：多頭模式 1 浪高點 (P1) 必須大於 1 浪起點 (P0)。" }));
        dynamicSvgBox.innerHTML = buildInteractiveWaveSvg({ valid: false, reason: "多頭模式須符合 P1 大於 P0，請檢查輸入或切換至空頭模式" });
        return;
      }
      if (!isBull && p1 > p0) {
        calcBox.appendChild(el("div", { className: "wave-alert-danger", textContent: "輸入提醒：空頭模式 A 浪低點 (P1) 必須小於 A 浪起點 (P0)。" }));
        dynamicSvgBox.innerHTML = buildInteractiveWaveSvg({ valid: false, reason: "空頭模式須符合 P1 小於 P0，請檢查輸入或切換至多頭模式" });
        return;
      }

      const span = Math.abs(p1 - p0);
      const r382 = isBull ? p1 - span * 0.382 : p1 + span * 0.382;
      const r500 = isBull ? p1 - span * 0.5 : p1 + span * 0.5;
      const r618 = isBull ? p1 - span * 0.618 : p1 + span * 0.618;

      const hasP2 = !Number.isNaN(p2) && p2 > 0;
      const actualRatio = hasP2 ? ((isBull ? (p1 - p2) : (p2 - p1)) / span) * 100 : null;
      const isInvalid = hasP2 && (isBull ? p2 <= p0 : p2 >= p0);
      const baseP2 = hasP2 ? p2 : r500;

      const t1000 = isBull ? baseP2 + span * 1.0 : baseP2 - span * 1.0;
      const t1618 = isBull ? baseP2 + span * 1.618 : baseP2 - span * 1.618;
      const t2618 = isBull ? baseP2 + span * 2.618 : baseP2 - span * 2.618;

      const retBadge = hasP2
        ? (isInvalid
            ? `實測 ${actualRatio.toFixed(1)}%（已破位失效）`
            : actualRatio >= 38.2 && actualRatio <= 61.8
              ? `實測 ${actualRatio.toFixed(1)}% · 黃金區`
              : `實測 ${actualRatio.toFixed(1)}%`)
        : "未填 P2（延伸以 0.500 基準試算）";

      calcBox.appendChild(
        el("div", { className: "grid-3", style: "margin-top:14px; margin-bottom:0;" }, [
          el("div", { className: "kpi-card" }, [
            el("div", { className: "kpi-label", textContent: isBull ? "1. 2 浪回檔黃金檢核區" : "1. B 浪反彈黃金檢核區" }),
            el("div", { className: "kpi-sub num", style: "margin-top:4px;", textContent: `0.382：${Math.round(r382).toLocaleString("zh-TW")}` }),
            el("div", { className: "kpi-sub num", textContent: `0.500：${Math.round(r500).toLocaleString("zh-TW")}` }),
            el("div", { className: "kpi-sub num", textContent: `0.618：${Math.round(r618).toLocaleString("zh-TW")}` }),
            el("div", { className: "kpi-sub num", style: "color:var(--accent);font-weight:600;", textContent: retBadge })
          ]),
          el("div", { className: "kpi-card" }, [
            el("div", { className: "kpi-label", textContent: isBull ? "2. 第 3 浪延伸目標滿足位" : "2. C 浪下跌延伸目標位" }),
            el("div", { className: "kpi-sub num", style: "margin-top:4px;", textContent: `1.000 等幅：${Math.round(t1000).toLocaleString("zh-TW")}` }),
            el("div", { className: "kpi-sub num text-bull", style: "font-weight:700;", textContent: `1.618 標準：${Math.round(t1618).toLocaleString("zh-TW")}` }),
            el("div", { className: "kpi-sub num", textContent: `2.618 強勢：${Math.round(t2618).toLocaleString("zh-TW")}` }),
            el("div", { className: "kpi-sub num", textContent: `計算起點：${Math.round(baseP2).toLocaleString("zh-TW")}` })
          ]),
          el("div", { className: "kpi-card" }, [
            el("div", { className: "kpi-label", textContent: "3. 波浪鐵律與結構失效線" }),
            el("div", { className: "kpi-val num text-bull", textContent: Math.round(p0).toLocaleString("zh-TW") + " 點" }),
            el("div", { className: "kpi-sub", textContent: isBull ? `2 浪不可跌破 1 浪起點；第 4 浪低點不可重疊 1 浪高點 (${Math.round(p1).toLocaleString("zh-TW")})。` : `B 浪反彈不可站上 A 浪起點 (${Math.round(p0).toLocaleString("zh-TW")})。` })
          ])
        ])
      );

      if (isInvalid) {
        calcBox.appendChild(
          el("div", { className: "wave-alert-danger", id: "wave-invalid-alert" }, [
            textContentNode(isBull ? "結構失效：2 浪跌破 1 浪起點，停止硬扛" : "修正假設失效：B 浪反彈突破 A 浪起點，停止看空硬扛")
          ])
        );
      }

      dynamicSvgBox.innerHTML = buildInteractiveWaveSvg({
        valid: true, isBull, p0, p1, p2, hasP2, baseP2, r382, r500, r618, t1000, t1618, isInvalid
      });
    }
    function textContentNode(t) { return document.createTextNode(t); }

    [p0In, p1In, p2In].forEach((inp) => {
      inp.addEventListener("input", () => {
        waveState.p0 = p0In.value;
        waveState.p1 = p1In.value;
        waveState.p2 = p2In.value;
        saveWaveState(waveState);
        updateWaveCalc();
      });
    });

    const leftWorkbenchCard = el("div", { className: "wave-section-card" }, [
      el("h2", { textContent: "波浪位階與費波那契試算" }),
      el("div", { className: "wave-mode-bar" }, [
        el("div", { className: "wave-segmented", role: "tablist", "aria-label": "波浪多空模式切換" }, [
          el("button", {
            className: "wave-seg-btn" + (waveState.mode === "bull" ? " active" : ""),
            id: "wave-mode-bull", type: "button", role: "tab", "aria-selected": waveState.mode === "bull" ? "true" : "false",
            textContent: "多頭推動（1→2→3 浪）",
            onClick: () => { waveState.mode = "bull"; activeWaveMapIdx = 2; saveWaveState(waveState); renderWaveHub(); }
          }),
          el("button", {
            className: "wave-seg-btn" + (waveState.mode === "bear" ? " active" : ""),
            id: "wave-mode-bear", type: "button", role: "tab", "aria-selected": waveState.mode === "bear" ? "true" : "false",
            textContent: "空頭修正（A→B→C 浪）",
            onClick: () => { waveState.mode = "bear"; activeWaveMapIdx = 3; saveWaveState(waveState); renderWaveHub(); }
          })
        ]),
        el("div", { className: "lesson-actions" }, [
          el("button", {
            className: "btn ghost sm", id: "wave-btn-sample-twii", type: "button", textContent: "帶入今日大盤基準範例",
            onClick: () => {
              const sups = Array.isArray(brief?.supports) ? brief.supports.map(Number).filter((n) => Number.isFinite(n) && n < twiiClose * 0.985) : [];
              const lowCand = sups.length ? sups[Math.max(0, sups.length - 2)] : Math.round(twiiClose * 0.95);
              if (waveState.mode === "bull") {
                const p0Val = Math.min(lowCand, Math.round(twiiClose * 0.96));
                const p1Val = Math.round(twiiClose);
                const p2Val = Math.round(p0Val + (p1Val - p0Val) * 0.5);
                waveState.p0 = String(p0Val);
                waveState.p1 = String(p1Val);
                waveState.p2 = String(p2Val);
              } else {
                const p0Val = Math.max(Math.round(twiiMa60), Math.round(twiiClose * 1.06));
                const p1Val = Math.min(lowCand, Math.round(twiiClose * 0.96));
                waveState.p0 = String(p0Val);
                waveState.p1 = String(p1Val);
                waveState.p2 = String(Math.round(twiiClose));
              }
              saveWaveState(waveState);
              renderWaveHub();
              showToast("已帶入今日大盤基準範例");
            }
          }),
          el("button", {
            className: "btn ghost sm", id: "wave-btn-sample-tx", type: "button", textContent: "帶入台指期範例",
            onClick: () => {
              if (waveState.mode === "bull") {
                waveState.p0 = String(Math.round(txAnchor * 0.96));
                waveState.p1 = String(Math.round(txAnchor * 1.01));
                waveState.p2 = String(Math.round(txKeyLine));
              } else {
                waveState.p0 = String(Math.round(txAnchor * 1.05));
                waveState.p1 = String(Math.round(txAnchor * 0.97));
                waveState.p2 = String(Math.round(txAnchor));
              }
              saveWaveState(waveState);
              renderWaveHub();
              showToast("已帶入台指期範例");
            }
          }),
          el("button", {
            className: "btn ghost sm", id: "wave-btn-reset", type: "button", textContent: "清空重設",
            onClick: () => {
              waveState.p0 = ""; waveState.p1 = ""; waveState.p2 = "";
              saveWaveState(waveState);
              renderWaveHub();
            }
          })
        ])
      ]),
      el("div", { className: "grid-3", style: "margin-bottom:0;" }, [
        el("div", { className: "field" }, [el("label", { for: "wave-p0", textContent: waveState.mode === "bull" ? "1 浪起點 (P0)" : "A 浪起點 (P0)" }), p0In]),
        el("div", { className: "field" }, [el("label", { for: "wave-p1", textContent: waveState.mode === "bull" ? "1 浪高點 (P1)" : "A 浪低點 (P1)" }), p1In]),
        el("div", { className: "field" }, [el("label", { for: "wave-p2", textContent: waveState.mode === "bull" ? "2 浪回檔低點 (P2，選填)" : "B 浪反彈高點 (P2，選填)" }), p2In])
      ]),
      calcBox
    ]);

    const curMap = WAVE_MAPS[activeWaveMapIdx] || WAVE_MAPS[0];
    const staticSvgWrap = el("div", { className: "wave-svg-box", id: "wave-static-map-box" });
    staticSvgWrap.innerHTML = curMap.svg;

    const hierarchyTable = activeWaveMapIdx === 0
      ? el("div", { className: "table-wrap", style: "margin-top:10px;" }, [
          el("table", null, [
            el("thead", null, [el("tr", null, ["層級", "推動浪 (Impulse)", "修正浪 (Corrective)", "循環合計"].map((h) => el("th", { textContent: h })))]),
            el("tbody", null, [
              el("tr", null, [el("td", { textContent: "基本循環" }), el("td", { className: "num", textContent: "5 浪 (1-2-3-4-5)" }), el("td", { className: "num", textContent: "3 浪 (A-B-C)" }), el("td", { className: "num", style: "font-weight:700;", textContent: "8 浪" })]),
              el("tr", null, [el("td", { textContent: "細分一階" }), el("td", { className: "num", textContent: "21 浪 (5+3+5+3+5)" }), el("td", { className: "num", textContent: "13 浪 (5+3+5)" }), el("td", { className: "num", style: "font-weight:700;", textContent: "34 浪" })])
            ])
          ])
        ])
      : null;

    const rightWorkbenchCard = el("div", { className: "wave-section-card" }, [
      el("div", { className: "stage-head" }, [
        el("h2", { style: "margin:0;", textContent: "即時結構圖解與作戰地圖" }),
        el("span", { className: "muted-text", textContent: "依左側點位自動標記" })
      ]),
      dynamicSvgBox,
      el("div", { style: "padding-top:12px; border-top:1px solid var(--line2);" }, [
        el("div", { className: "slide-segmented", role: "tablist", "aria-label": "波浪作戰地圖切換" },
          WAVE_MAPS.map((m, idx) =>
            el("button", {
              type: "button", role: "tab", "aria-selected": idx === activeWaveMapIdx ? "true" : "false",
              className: "slide-tab" + (idx === activeWaveMapIdx ? " active" : ""),
              textContent: m.tabLabel,
              onClick: () => { activeWaveMapIdx = idx; renderWaveHub(); }
            })
          )
        ),
        el("h3", { style: "margin:12px 0 4px; font-size:1rem;", textContent: curMap.title }),
        el("p", { className: "muted-text", textContent: curMap.desc }),
        staticSvgWrap,
        hierarchyTable
      ])
    ]);

    root.appendChild(el("div", { className: "wave-workbench" }, [leftWorkbenchCard, rightWorkbenchCard]));
    updateWaveCalc();

    const checkLabels = [
      "(1) 已用大週期（日 K／週 K）定格局，不逆大推動浪硬扛",
      "(2) 已檢查非 B 浪量縮弱反彈假突破",
      "(3) 已白紙黑字設定結構失效認錯防守線"
    ];
    const allReady = waveState.checks.every(Boolean);

    const pitfalls = [
      { title: "坑 1：把 5-3-5 當唯一修正長相", desc: "實際盤面常出現平台形 (3-3-5) 與三角收斂，遇到震盪盤別強行套單一劇本。" },
      { title: "坑 2：死盯單一小週期 5 分 K", desc: "小週期雜訊極多，未對齊日／週線大方向就硬數 1-5 浪，最容易被雙面掃損。" },
      { title: "坑 3：把波浪拿來算命而非設失效線", desc: "波浪的真正價值是「定義看錯點（2 浪不破 1 浪底）」與衡量 2:1 以上盈虧比。" }
    ];

    const faqs = [
      { q: "Q1：下跌趨勢也能數浪嗎？", a: "可以。下跌主趨勢常以 A-B-C 修正結構（或 5 浪推動向下）展開，空頭模式可直接在上方試算器測算 B 浪壓力與 C 浪目標。" },
      { q: "Q2：盤面走得不像標準 5+3 怎麼辦？", a: "數不清楚就代表處於複雜修正浪或高檔箱型震盪（例如平台形／三角形），此時應縮手觀望或改依早報關鍵線與均線操作，絕不硬數。" },
      { q: "Q3：波浪要怎麼搭配多週期使用？", a: "核心倉位看週線／日線確認是否處於第 2 浪回測或第 3 浪主升；衛星短單則等日線方向明確後，在 60 分 K 止跌點切入。" },
      { q: "Q4：A 浪一定剛好是 5 小浪嗎？", a: "不一定。鋸齒形修正 (5-3-5) 的 A 浪為 5 小浪，但平台形修正 (3-3-5) 的 A 浪只有 3 小浪，因此不能看到 3 小浪就斷言下跌結束。" },
      { q: "Q5：數完波浪就能直接進場下單嗎？", a: "不行。波浪只定位「結構與空間」，進場前仍須對照戰情頁的近身雷達位階與風控頁的最大可承受虧損（1% 至 2%）計算張數。" }
    ];

    const guideItems = [
      ...pitfalls.map((pf) => el("details", { className: "wave-faq-item" }, [el("summary", { textContent: pf.title }), el("p", { textContent: pf.desc })])),
      ...faqs.map((f) => el("details", { className: "wave-faq-item" }, [el("summary", { textContent: f.q }), el("p", { textContent: f.a })]))
    ];

    root.appendChild(
      el("div", { className: "wave-bottom-grid" }, [
        el("div", { className: "wave-section-card" }, [
          el("div", { className: "stage-head" }, [
            el("h2", { style: "margin:0;", textContent: "盤中防雷 3 步免打字速查" }),
            allReady
              ? el("span", { className: "tag tone-green", id: "wave-ready-badge", textContent: "紀律就緒" })
              : el("button", { className: "btn ghost sm", id: "wave-check-reset", type: "button", textContent: "重設開關", onClick: () => { waveState.checks = [false, false, false]; saveWaveState(waveState); renderWaveHub(); } })
          ]),
          ...checkLabels.map((lbl, idx) =>
            el("label", { className: "wave-check-row" }, [
              el("input", {
                type: "checkbox", checked: waveState.checks[idx] ? "" : null,
                onChange: (e) => { waveState.checks[idx] = e.target.checked; saveWaveState(waveState); renderWaveHub(); }
              }),
              el("span", { textContent: lbl })
            ])
          ),
          allReady
            ? el("div", { className: "wave-alert-ok", textContent: "三項檢核全數完成，可依計畫與 2:1 盈虧比執行交易。" })
            : el("p", { className: "muted-text", style: "margin-top:8px;", textContent: "完成三項點選核對後再下單，避免盤中衝動追高。" })
        ]),
        el("div", { className: "wave-section-card" }, [
          el("div", { className: "stage-head" }, [
            el("h2", { style: "margin:0;", textContent: "新手 3 坑與實戰 FAQ（可折疊）" }),
            el("button", {
              className: "btn ghost sm", id: "wave-jump-curriculum", type: "button", textContent: "前往課綱：艾略特波浪實戰 (2-6)",
              onClick: () => { showLessonModalId = "2-6"; lessonSlideIndex = 0; showRubric = false; switchTab("curriculum"); renderCurriculum(); }
            })
          ]),
          el("div", { className: "wave-faq-list" }, guideItems),
          el("p", { className: "muted-text", style: "margin-top:12px;", textContent: "說明：本波浪工具僅供個人結構規劃與交易紀律練習，不構成任何投資買賣建議；所有操作請嚴格配合個人風控紅線。" })
        ])
      ])
    );
  }

  const LESSON_DIAGRAMS = {
  "merrill_clock": "<svg viewBox=\"0 0 560 220\" role=\"img\" aria-label=\"美林投資時鐘四象限：復甦買股、過熱原物料、停滯抱現金、衰退買長債\"><rect x=\"10\" y=\"10\" width=\"260\" height=\"92\" rx=\"10\" fill=\"var(--sunk)\" stroke=\"var(--good)\" stroke-width=\"1.5\"/><text x=\"26\" y=\"40\" fill=\"var(--good)\" font-size=\"15\" font-weight=\"700\">1. 復甦期（成長↑ 通膨↓）</text><text x=\"26\" y=\"66\" fill=\"var(--fg)\" font-size=\"13\">首選：0050 ／ 正二順風布局</text><text x=\"26\" y=\"86\" fill=\"var(--fg2)\" font-size=\"12\">企業獲利修復，估值擴張空間大</text><rect x=\"290\" y=\"10\" width=\"260\" height=\"92\" rx=\"10\" fill=\"var(--sunk)\" stroke=\"var(--accent)\" stroke-width=\"2\"/><text x=\"306\" y=\"40\" fill=\"var(--accent)\" font-size=\"15\" font-weight=\"700\">2. 過熱期（成長↑ 通膨↑）★ 目前</text><text x=\"306\" y=\"66\" fill=\"var(--fg)\" font-size=\"13\">首選：原物料 ／ 股市波動放大</text><text x=\"306\" y=\"86\" fill=\"var(--fg2)\" font-size=\"12\">過熱後段禁追正二，嚴守週線</text><rect x=\"290\" y=\"118\" width=\"260\" height=\"92\" rx=\"10\" fill=\"var(--sunk)\" stroke=\"var(--bad)\" stroke-width=\"1.5\"/><text x=\"306\" y=\"148\" fill=\"var(--bad)\" font-size=\"15\" font-weight=\"700\">3. 停滯通膨（成長↓ 通膨↑）</text><text x=\"306\" y=\"174\" fill=\"var(--fg)\" font-size=\"13\">首選：現金為王、大幅降槓桿</text><text x=\"306\" y=\"194\" fill=\"var(--fg2)\" font-size=\"12\">股債雙殺風險高，保留防守銀彈</text><rect x=\"10\" y=\"118\" width=\"260\" height=\"92\" rx=\"10\" fill=\"var(--sunk)\" stroke=\"var(--line)\" stroke-width=\"1.5\"/><text x=\"26\" y=\"148\" fill=\"var(--fg)\" font-size=\"15\" font-weight=\"700\">4. 衰退期（成長↓ 通膨↓）</text><text x=\"26\" y=\"174\" fill=\"var(--fg)\" font-size=\"13\">首選：長天期公債、等股市落底</text><text x=\"26\" y=\"194\" fill=\"var(--fg2)\" font-size=\"12\">降息循環啟動，維持率清洗後接回</text></svg>",
    "candlestick_sr": "<svg viewBox=\"0 0 560 210\" role=\"img\" aria-label=\"K線結構與支撐壓力區間圖解：上緣壓力帶、中軸觀望區、下緣支撐帶\"><rect x=\"20\" y=\"22\" width=\"520\" height=\"34\" rx=\"6\" fill=\"rgba(217,83,79,0.14)\" stroke=\"var(--bad)\" stroke-dasharray=\"4 3\"/><text x=\"34\" y=\"44\" fill=\"var(--bad)\" font-size=\"13\" font-weight=\"700\">上緣壓力帶（前波高點與高檔長黑／長上影賣壓區）</text><rect x=\"20\" y=\"88\" width=\"520\" height=\"34\" rx=\"6\" fill=\"none\" stroke=\"var(--line)\" stroke-dasharray=\"3 3\"/><text x=\"34\" y=\"110\" fill=\"var(--fg2)\" font-size=\"13\">箱體中軸（半空中，離支撐遠、離壓力近，盈虧比差 → 觀望）</text><rect x=\"20\" y=\"152\" width=\"520\" height=\"38\" rx=\"6\" fill=\"rgba(60,179,113,0.14)\" stroke=\"var(--good)\" stroke-dasharray=\"4 3\"/><text x=\"34\" y=\"176\" fill=\"var(--good)\" font-size=\"13\" font-weight=\"700\">下緣支撐帶（止跌收腳切入，帶量跌破則結構失效止損）</text></svg>",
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

  function renderAll() {
    updateHud();
    renderAuthArea();
    renderOverview();
    renderAssets();
    renderCurriculum();
    renderWaveHub();
  }

  function setupEvents() {
    document.querySelectorAll(".tab-btn, .mobile-tab-btn").forEach((b) => {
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

    document.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-sync-action]");
      if (!btn || btn.disabled) return;
      const action = btn.getAttribute("data-sync-action");
      if (action === "login") {
        signInWithGoogle(false);
      } else if (action === "sync-cloud") {
        syncCloudNow();
      } else if (action === "sync-sheets") {
        const inp = document.getElementById("sheet-url-input");
        const id = (inp && inp.value.trim() ? setSavedSpreadsheetId(inp.value) : "") || getSavedSpreadsheetId();
        syncFromGoogleSheets({ interactive: true, spreadsheetId: id });
      } else if (action === "save-sync-sheets") {
        const inp = document.getElementById("sheet-url-input");
        const id = inp ? setSavedSpreadsheetId(inp.value) : "";
        if (!id) {
          showToast("無法識別試算表網址或 ID，請貼上完整 Google Sheets 連結或 ID");
          inp?.focus();
          return;
        }
        syncFromGoogleSheets({ interactive: true, spreadsheetId: id });
      }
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
