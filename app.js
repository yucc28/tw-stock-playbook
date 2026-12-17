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

  // Local-First 風控試算狀態
  let stressMarketPct = -10;
  let stressExtraRepay = 0;
  let stressBeta2x = true;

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
    renderChecklist();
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
  function buildPriceLadderSvg(brief, nearLevels) {
    const levels = nearLevels || [];
    const sups = levels.filter((l) => l.type === "support").slice(-4).map((l) => l.price);
    const ress = levels.filter((l) => l.type === "resistance").slice(0, 4).map((l) => l.price);
    const keyLine = Number(brief.keyLine || 0);
    const anchor = Number(brief.radar?.anchorPrice || brief.anchorClose || keyLine);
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
      "aria-label": "台指期近身價位雷達尺（正負 5% 區間）"
    });
    svg.appendChild(svgEl("line", { x1: 30, y1: 64, x2: 650, y2: 64, stroke: "var(--line)", "stroke-width": 2 }));

    const nearSup = sups.length ? sups[sups.length - 1] : rawMin;
    const nearRes = ress.length ? ress[0] : rawMax;
    const zx1 = mapX(nearSup);
    const zx2 = mapX(nearRes);
    svg.appendChild(svgEl("rect", {
      x: Math.min(zx1, zx2), y: 59, width: Math.max(4, Math.abs(zx2 - zx1)), height: 10, rx: 3, fill: "var(--accent-bg)"
    }));

    const nodes = [
      ...sups.map((p, idx) => ({ p, color: "var(--bear)", top: idx % 2 === 0 })),
      ...ress.map((p, idx) => ({ p, color: "var(--bull)", top: idx % 2 === 1 }))
    ];
    nodes.forEach((n) => {
      const cx = mapX(n.p);
      svg.appendChild(svgEl("g", { class: "ladder-node" }, [
        svgEl("line", { x1: cx, y1: 64, x2: cx, y2: n.top ? 42 : 86, stroke: n.color, "stroke-width": 1.2, opacity: "0.7" }),
        svgEl("circle", { cx, cy: 64, r: 4.5, fill: n.color }),
        svgEl("text", { x: Math.max(42, Math.min(638, cx)), y: n.top ? 35 : 99, "text-anchor": "middle", fill: n.color, "font-size": 11, "font-weight": 600, textContent: Number(n.p).toLocaleString("zh-TW") })
      ]));
    });

    if (keyLine > 0) {
      const kx = mapX(keyLine);
      svg.appendChild(svgEl("g", { class: "ladder-node" }, [
        svgEl("line", { x1: kx, y1: 22, x2: kx, y2: 102, stroke: "var(--accent)", "stroke-width": 2, "stroke-dasharray": "4 3" }),
        svgEl("circle", { cx: kx, cy: 64, r: 6.5, fill: "var(--accent)", stroke: "var(--bg)", "stroke-width": 2 }),
        svgEl("text", { x: Math.max(66, Math.min(614, kx)), y: 15, "text-anchor": "middle", fill: "var(--accent)", "font-size": 11.5, "font-weight": 700, textContent: "關鍵線 " + keyLine.toLocaleString("zh-TW") })
      ]));
    }
    if (anchor > 0) {
      const ax = mapX(anchor);
      svg.appendChild(svgEl("g", { class: "ladder-node" }, [
        svgEl("polygon", { points: `${ax},52 ${ax + 6},64 ${ax},76 ${ax - 6},64`, fill: "var(--fg)", stroke: "var(--bg)", "stroke-width": 1.5 }),
        svgEl("text", { x: Math.max(58, Math.min(622, ax)), y: 118, "text-anchor": "middle", fill: "var(--fg)", "font-size": 11.5, "font-weight": 700, textContent: "現價 " + Math.round(anchor).toLocaleString("zh-TW") })
      ]));
    }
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

    const coreMetricIds = new Set(["taiex", "taiex_rsi14", "tx_night", "etf_0050", "etf_00631l", "etf_00685l"]);
    const coreMetrics = brief.metrics.filter((m) => coreMetricIds.has(m.id));
    const metricsSection = el("div", { className: "card" }, [
      el("div", { className: "stage-head" }, [
        el("h2", { textContent: "市場基準數據卡" }),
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

    // 右欄：點擊式近身雷達（±5% 內）＋ 遠期結構折疊 ＋ 事件 ＋ 新聞 ＋ A4 歸檔
    const nearLevels = brief.radar.nearLevels || [];
    const farLevels = brief.radar.farLevels || [];
    const allLevels = [...nearLevels, ...farLevels];
    if (allLevels.length && !allLevels.some((l) => l.price === selectedRadarPrice)) {
      const closest = nearLevels.slice().sort((a, b) => Math.abs(a.distancePct) - Math.abs(b.distancePct))[0] || allLevels[0];
      selectedRadarPrice = closest.price;
    }

    const detailBox = el("div", { className: "radar-detail-panel", id: "radar-detail-panel", "aria-live": "polite" });
    function renderRadarDetail() {
      detailBox.innerHTML = "";
      const sel = allLevels.find((l) => l.price === selectedRadarPrice) || allLevels[0];
      if (!sel) return;
      const distStr = (sel.distancePct >= 0 ? "+" : "") + sel.distancePct.toFixed(2) + "%";
      detailBox.appendChild(
        el("div", { className: "radar-detail-head" }, [
          el("strong", { textContent: `${sel.title} · ${Number(sel.price).toLocaleString("zh-TW")} 點` }),
          el("span", { className: "tag num " + (sel.type === "support" ? "tone-green" : "tone-red"), textContent: (sel.type === "support" ? "支撐 " : "壓力 ") + distStr })
        ])
      );
      detailBox.appendChild(el("p", { className: "muted-text", textContent: "技術意義：" + sel.meaning }));
      detailBox.appendChild(el("p", { style: "margin:4px 0 0; font-size:13.5px; font-weight:600;", textContent: "對應動作：" + sel.action }));
    }

    function makeRadarButtons(list) {
      return el("div", { className: "radar-btn-grid" }, list.map((lvl) => {
        const active = lvl.price === selectedRadarPrice;
        const dist = (lvl.distancePct >= 0 ? "+" : "") + lvl.distancePct.toFixed(2) + "%";
        return el("button", {
          type: "button",
          className: `radar-level-btn is-${lvl.type}${active ? " is-active" : ""}`,
          "aria-pressed": active ? "true" : "false",
          onClick: () => {
            selectedRadarPrice = lvl.price;
            renderOverview();
          }
        }, [
          el("span", { className: "radar-badge", textContent: lvl.type === "support" ? "支" : "壓" }),
          el("span", { textContent: Number(lvl.price).toLocaleString("zh-TW") }),
          el("span", { className: "muted-text num", style: "font-size:13px;", textContent: dist })
        ]);
      }));
    }

    const ladderSvg = buildPriceLadderSvg(brief, nearLevels);
    const radarCard = el("div", { className: "card" }, [
      el("div", { className: "stage-head" }, [
        el("h2", { textContent: "台指期近身價位雷達（±" + brief.radar.windowPct + "%）" }),
        el("span", { className: "muted-text num", textContent: "基準 " + Number(brief.radar.anchorPrice).toLocaleString("zh-TW") })
      ]),
      ladderSvg ? el("div", { className: "ladder-wrap", style: "margin-top:0;" }, [ladderSvg]) : null,
      el("p", { className: "muted-text", style: "margin-top:6px;", textContent: "點擊或使用鍵盤選擇任一點位，查看技術意義與應對動作：" }),
      makeRadarButtons(nearLevels),
      detailBox,
      farLevels.length
        ? el("details", { className: "far-levels-details" }, [
            el("summary", { textContent: `展開其餘結構位階（共 ${farLevels.length} 條）` }),
            makeRadarButtons(farLevels)
          ])
        : null
    ]);
    renderRadarDetail();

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

    const fileInput = el("input", { type: "file", accept: "application/json", hidden: "", onChange: (e) => handleSeedFileImport(e.target.files?.[0]) });
    const savedId = getSavedSpreadsheetId();
    const sheetUrlInput = el("input", { type: "text", id: "sheet-url-input", value: savedId, "aria-label": "Google 試算表網址或 ID", placeholder: "選填：貼上 Google 試算表網址或 ID（僅存於個人雲端）" });

    root.appendChild(
      el("div", { className: "hero-head" }, [
        el("div", { className: "signal-head", style: "flex-wrap:wrap;" }, [
          el("div", null, [
            el("h1", { textContent: "個人資產與質押維持率風控台" }),
            el("p", { textContent: "免登入即可於本機完成 3 步驟部位試算、極端下跌壓測與減碼紅線檢核。" })
          ]),
          el("div", { className: "lesson-actions" }, [
            el("button", {
              className: "btn sm", id: "btn-load-sample-risk", type: "button", textContent: "載入範例部位",
              onClick: () => {
                riskSim = { stockWan: "180", cashWan: "25", debtWan: "50", lev2xPct: "45", isSample: true, updatedAt: null };
                stressMarketPct = -10;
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
      const baseRatio = debt > 0 ? (stock / debt) * 100 : 999;

      const mPct = stressMarketPct / 100;
      const levShare = levPct / 100;
      const f2x = stressBeta2x ? Math.max(0.05, 1 + mPct * 2) : Math.max(0.05, 1 + mPct);
      const f1x = Math.max(0.1, 1 + mPct);
      const simStock = stock * (levShare * f2x + (1 - levShare) * f1x);
      const drawdownWan = stock - simStock;
      const simDebt = Math.max(0, debt - stressExtraRepay);
      const simRatio = simDebt > 0 ? (simStock / simDebt) * 100 : 999;
      const simNetWan = simStock + cash - simDebt;

      stressOutBox.innerHTML = "";
      stressOutBox.appendChild(el("div", { className: "kpi-card" }, [
        el("div", { className: "kpi-label", textContent: "情境預估回撤金額" }),
        el("div", { className: "kpi-val num " + (drawdownWan > 0 ? "text-bear" : "text-bull"), textContent: (drawdownWan >= 0 ? "-" : "+") + Math.abs(drawdownWan).toFixed(1) + " 萬元" }),
        el("div", { className: "kpi-sub num", textContent: `壓測後股票市值 ${simStock.toFixed(1)} 萬元` })
      ]));
      stressOutBox.appendChild(el("div", { className: "kpi-card" }, [
        el("div", { className: "kpi-label", textContent: "模擬維持率（追繳線 130%）" }),
        el("div", { className: "kpi-val num " + (simRatio >= 200 ? "text-bear" : simRatio >= 140 ? "text-amber" : "text-bull"), textContent: simDebt > 0 ? simRatio.toFixed(1) + "%" : "無借款" }),
        el("div", { className: "kpi-sub num", textContent: simDebt > 0 ? `模擬負債 ${simDebt.toFixed(1)} 萬元` : "無斷頭追繳風險" })
      ]));
      stressOutBox.appendChild(el("div", { className: "kpi-card" }, [
        el("div", { className: "kpi-label", textContent: "模擬後淨資產" }),
        el("div", { className: "kpi-val num", textContent: simNetWan.toFixed(1) + " 萬元" }),
        el("div", { className: "kpi-sub num", textContent: `含預備金 ${cash.toFixed(1)} 萬元` })
      ]));

      const maxLoss1Pct = Math.max(0, netWan * 0.01);
      const maxLoss2Pct = Math.max(0, netWan * 0.02);
      const riskLight = debt === 0 ? "安全（無槓桿借款）" : baseRatio >= 200 ? "安全（>= 200%）" : baseRatio >= 140 ? "注意警戒（140% 至 199%）" : "高危追繳區（< 140%）";
      const riskTone = debt === 0 || baseRatio >= 200 ? "tone-green" : baseRatio >= 140 ? "tone-amber" : "tone-red";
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
          el("div", { className: "kpi-sub num", textContent: debt > 0 ? `目前維持率 ${baseRatio.toFixed(1)}%` : "無質押借款壓力" })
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

    root.appendChild(
      el("div", { className: "risk-step-card" }, [
        el("h2", { style: "margin:0 0 10px;", textContent: "Step 1 · 輸入部位與現金參數" }),
        el("div", { className: "grid-4", style: "margin-bottom:0;" }, [
          el("div", { className: "field" }, [el("label", { for: "risk-stock-wan", textContent: "股票總市值" }), el("div", { className: "field-unit-wrap" }, [stockIn, el("span", { className: "field-unit", textContent: "萬元" })])]),
          el("div", { className: "field" }, [el("label", { for: "risk-cash-wan", textContent: "現金預備金" }), el("div", { className: "field-unit-wrap" }, [cashIn, el("span", { className: "field-unit", textContent: "萬元" })])]),
          el("div", { className: "field" }, [el("label", { for: "risk-debt-wan", textContent: "質押或槓桿借款" }), el("div", { className: "field-unit-wrap" }, [debtIn, el("span", { className: "field-unit", textContent: "萬元" })])]),
          el("div", { className: "field" }, [el("label", { for: "risk-lev-pct", textContent: "正二（兩倍槓桿）佔比" }), el("div", { className: "field-unit-wrap" }, [levIn, el("span", { className: "field-unit", textContent: "%" })])])
        ])
      ])
    );

    const rangeMarket = el("input", {
      type: "range", min: "-40", max: "30", step: "1", value: String(stressMarketPct), "aria-label": "模擬大盤漲跌幅",
      onInput: (e) => { stressMarketPct = Number(e.target.value); pctLabel.textContent = (stressMarketPct >= 0 ? "+" : "") + stressMarketPct + "%"; computeAndRenderRiskOutputs(); }
    });

    root.appendChild(
      el("div", { className: "risk-step-card" }, [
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
          el("span", { textContent: "正二部位以大盤漲跌幅 2 倍單向估算（原型部位以 1 倍估算）" })
        ]),
        stressOutBox
      ])
    );

    root.appendChild(
      el("div", { className: "risk-step-card" }, [
        el("h2", { style: "margin:0 0 10px;", textContent: "Step 3 · 風險輸出與紀律減碼紅線" }),
        step3Box
      ])
    );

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

    if (financeData && financeData.summary) {
      const fin = financeData, sum = fin.summary, col = fin.collateralAndMargin;
      root.appendChild(
        el("div", { className: "card" }, [
          el("div", { className: "stage-head" }, [
            el("h2", { textContent: "已同步持倉明細（來自試算表／JSON）" }),
            el("span", { className: "tag tone-blue num", textContent: `淨資產 ${fmtNTD(sum.netWorth)} · 維持率 ${col.maintenanceRatioPct.toFixed(2)}%` })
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
  }

  /* 頁籤 3：交易復盤（智慧交易日 ＋ 空值阻擋 ＋ 戰情快照） */
  function renderChecklist() {
    const root = document.getElementById("panel-checklist");
    if (!root) return;
    root.innerHTML = "";
    const tpl = data.checklists[checklistMode];
    const smartDateStr = getSmartTradeDate(new Date());
    const todayTpeStr = getTaipeiTodayIso(new Date());
    const brief = window.TW_DAILY_BRIEF || null;
    const taiexClose = brief?.twii?.price ? `${Number(brief.twii.price).toLocaleString("zh-TW")} (${brief.twii.changePct >= 0 ? "+" : ""}${brief.twii.changePct}%)` : "";

    const importPlaybookInput = el("input", {
      type: "file", accept: "application/json", hidden: "",
      onChange: (e) => {
        const f = e.target.files?.[0];
        if (!f) return;
        const r = new FileReader();
        r.onload = () => {
          try {
            const parsed = JSON.parse(String(r.result));
            playbookState = mergePlaybookStates(playbookState, parsed);
            savePlaybook("已安全合併還原學習進度與復盤備份");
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
        el("div", { className: "signal-head", style: "flex-wrap:wrap;" }, [
          el("div", null, [
            el("h1", { textContent: "實戰檢核與交易復盤日誌" }),
            el("p", { textContent: "依台北時間智慧帶入最近收盤交易日，存檔自動掛鉤當日戰情快照。" })
          ]),
          el("div", { className: "lesson-actions" }, [
            el("button", {
              className: "btn ghost sm", type: "button", "data-sync-action": "sync-cloud",
              disabled: (isSyncingCloud || isAuthenticating) ? "" : null,
              textContent: isSyncingCloud ? "同步中..." : (currentUser ? "立即同步雲端" : "登入同步雲端")
            }),
            el("button", {
              className: "btn ghost sm", type: "button", textContent: "匯出備份 JSON",
              onClick: () => {
                const blob = new Blob([JSON.stringify(playbookState, null, 2)], { type: "application/json" });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = "tw-stock-playbook-backup-" + todayTpeStr + ".json";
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
        el("button", { className: "btn " + (checklistMode === "weeklyCore" ? "" : "ghost"), type: "button", textContent: "每週核心倉位復盤", onClick: () => { checklistMode = "weeklyCore"; renderChecklist(); } }),
        el("button", { className: "btn " + (checklistMode === "dailySatellite" ? "" : "ghost"), type: "button", textContent: "每日衛星盤後檢核", onClick: () => { checklistMode = "dailySatellite"; renderChecklist(); } })
      ])
    );

    const dateIn = el("input", { type: "date", id: "review-date-input", value: smartDateStr });
    const closeIn = el("input", { type: "text", id: "review-close-input", value: taiexClose, placeholder: "例：38,267.23 (+3.80%)" });
    const scenSel = el("select", { id: "review-scenario-select" }, [
      el("option", { value: "區間震盪觀察", textContent: "區間震盪觀察" }),
      el("option", { value: "偏多順勢推進", textContent: "偏多順勢推進" }),
      el("option", { value: "跌破防線減碼", textContent: "跌破防線減碼" })
    ]);
    const planIn = el("input", { type: "text", id: "review-plan-input", placeholder: "例：跌破今日結構失效防守線即減碼／止損，盈虧比 >= 2:1" });
    const noteIn = el("textarea", { rows: "3", id: "review-note-input", placeholder: "必填（至少 5 字）或於上方至少勾選一項紀律檢核項目..." });
    const checks = tpl.items.map((txt) => ({ txt, cb: el("input", { type: "checkbox" }) }));
    const trapNames = ["逆大週期", "追假突破", "未守失效線", "倉位過重"];
    const trapCbs = trapNames.map((t) => ({ name: t, cb: el("input", { type: "checkbox" }) }));
    const errBox = el("div", { className: "inline-error", id: "review-error-box", hidden: "" });

    root.appendChild(
      el("div", { className: "card" }, [
        el("h2", { textContent: tpl.title }),
        el("p", { className: "muted-text", style: "margin-bottom:12px;", textContent: tpl.subtitle }),
        el("div", { className: "grid-3", style: "margin-bottom:12px;" }, [
          el("div", { className: "field" }, [
            el("label", { for: "review-date-input", textContent: "復盤交易日（智慧預設）" }),
            dateIn,
            el("div", { className: "lesson-actions", style: "margin-top:6px;" }, [
              el("button", { className: "btn ghost sm", type: "button", textContent: "今日", onClick: () => { dateIn.value = todayTpeStr; } }),
              el("button", { className: "btn ghost sm", type: "button", textContent: "最近收盤日", onClick: () => { dateIn.value = smartDateStr; } })
            ])
          ]),
          el("div", { className: "field" }, [el("label", { for: "review-close-input", textContent: "加權指數收盤" }), closeIn]),
          el("div", { className: "field" }, [el("label", { for: "review-scenario-select", textContent: "執行劇本" }), scenSel])
        ]),
        el("div", { className: "field", style: "margin-bottom:12px;" }, [
          el("label", { for: "review-plan-input", textContent: checklistMode === "weeklyCore" ? "核心減碼防線與槓桿界線" : "衛星進場條件、止損點與盈虧比" }),
          planIn
        ]),
        el("div", { className: "check-items" }, checks.map((c) => el("label", { className: "check-item" }, [c.cb, el("span", { textContent: c.txt })]))),
        el("div", { className: "field", style: "margin-bottom:8px;" }, [el("label", { textContent: "紀律踩坑標籤（選填）" })]),
        el("div", { className: "trap-pills" }, trapCbs.map((t) => el("label", { className: "trap-pill-label" }, [t.cb, el("span", { textContent: t.name })]))),
        el("div", { className: "field", style: "margin-bottom:12px;" }, [el("label", { for: "review-note-input", textContent: "復盤結論與紀律自評（至少 5 字或勾選檢核項目）" }), noteIn]),
        errBox,
        el("button", {
          className: "btn",
          id: "btn-save-review",
          type: "button",
          style: "margin-top:8px;",
          textContent: "儲存本次復盤紀錄",
          onClick: () => {
            const noteVal = noteIn.value.trim();
            const checkedCount = checks.filter((c) => c.cb.checked).length;
            if (noteVal.length < 5 && checkedCount === 0) {
              errBox.hidden = false;
              errBox.textContent = "請輸入至少 5 字復盤結論，或至少勾選一項紀律檢核項目再儲存。";
              noteIn.focus();
              return;
            }
            errBox.hidden = true;
            const dims = brief?.fourDimensions || {};
            const dimSnap = ["macro", "valuation", "chips", "technical"].map((k) => dims[k]?.label || "").filter(Boolean).join(" / ");
            playbookState.reviewLogs.unshift({
              id: Date.now(),
              mode: checklistMode === "weeklyCore" ? "每週核心復盤" : "每日衛星盤後",
              date: dateIn.value || smartDateStr,
              indexClose: closeIn.value.trim() || taiexClose || "未填寫",
              scenario: scenSel.value,
              plan: planIn.value.trim(),
              checkedCount,
              totalCount: checks.length,
              traps: trapCbs.filter((t) => t.cb.checked).map((t) => t.name),
              note: noteVal,
              snapshot: {
                marketAsOfDate: brief?.meta?.marketAsOfDate || "",
                closePrice: brief?.twii?.price || null,
                fourDimSummary: dimSnap
              }
            });
            savePlaybook("已儲存復盤紀錄（含戰情快照）");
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
                el("button", { className: "btn danger sm", type: "button", textContent: "刪除", onClick: () => { playbookState.reviewLogs = playbookState.reviewLogs.filter((x) => x.id !== log.id); savePlaybook("已刪除紀錄"); renderChecklist(); } })
              ])
            ]),
            el("p", { className: "muted-text", textContent: "劇本：" + log.scenario + (log.plan ? " ｜ 防線：" + log.plan : "") }),
            log.traps?.length ? el("p", { className: "text-bull", style: "margin:4px 0 0; font-size:13px;", textContent: "踩坑標籤：" + log.traps.join("、") }) : null,
            log.snapshot?.marketAsOfDate ? el("p", { className: "muted-text num", style: "margin:4px 0 0; font-size:13px;", textContent: `快照：基準日 ${log.snapshot.marketAsOfDate} · ${log.snapshot.fourDimSummary}` }) : null,
            log.note ? el("p", { style: "margin:6px 0 0;", textContent: log.note }) : null
          ])
        );
      });
    }
    root.appendChild(histCard);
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
    renderChecklist();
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
