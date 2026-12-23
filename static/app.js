/* 清算价值分析台 —— 前端逻辑
 * 后端只负责抓取财报与存取行业折扣表；折扣计算、汇总、区间/均值展示都在这里完成。
 */
(function () {
  "use strict";

  const YI = 1e8;
  const CAT_LABEL = {
    cash: "现金类",
    receivable: "应收类",
    inventory: "存货",
    noncurrent: "长期资产",
    other: "其他",
  };
  const CAT_TIP = {
    cash: "货币资金 / 交易性金融资产：固定按 100% 计入",
    receivable: "应收票据及应收账款 / 应收款项融资：按所选行业的「应收账款」区间",
    inventory: "存货：按所选行业的「存货」区间",
    noncurrent: "固定资产 / 在建工程 / 投资性房地产 / 无形资产等：按所选行业的「长期资产」区间",
    other: "商誉、长期股权投资、预付款项、其他应收款等：默认 0%，可在行内手动调整",
  };

  const state = {
    table: null,
    analysis: null,
    industryId: null,
    overrides: {},
  };

  // ------------------------------ 工具函数 ------------------------------
  const $ = (id) => document.getElementById(id);

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtNum(v, digits = 2) {
    if (v == null || !isFinite(v)) return "—";
    return Number(v).toLocaleString("zh-CN", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
  }

  function normalizeTriple(arr) {
    const nums = arr.map((x) => {
      const n = Number(x);
      return isFinite(n) ? Math.min(100, Math.max(0, n)) : 0;
    });
    return nums.sort((a, b) => a - b);
  }

  function baseRates(category, entry) {
    switch (category) {
      case "cash":
        return [100, 100, 100];
      case "receivable":
        return entry.receivable.slice();
      case "inventory":
        return entry.inventory.slice();
      case "noncurrent":
        return entry.noncurrent.slice();
      default:
        return [0, 0, 0];
    }
  }

  function getEntry(id) {
    const list = state.table.industries;
    return (
      list.find((e) => e.id === id) ||
      list.find((e) => e.id === "general") ||
      list[list.length - 1]
    );
  }

  async function fetchJSON(url, options) {
    const resp = await fetch(url, options);
    let data = null;
    try {
      data = await resp.json();
    } catch (e) {
      data = null;
    }
    if (!resp.ok || (data && data.error)) {
      throw new Error((data && data.error) || `请求失败（HTTP ${resp.status}）`);
    }
    return data;
  }

  let toastTimer = null;
  function toast(msg, isErr) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.toggle("err", !!isErr);
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 2600);
  }

  function showError(msg) {
    const box = $("error-box");
    if (!msg) {
      box.classList.add("hidden");
      return;
    }
    box.textContent = msg;
    box.classList.remove("hidden");
  }

  function setLoading(on, text) {
    $("loading").classList.toggle("hidden", !on);
    if (text) $("loading-text").textContent = text;
    $("btn-analyze").disabled = on;
  }

  // ------------------------------ 计算核心 ------------------------------
  function computeModel() {
    const a = state.analysis;
    const entry = getEntry(state.industryId);

    const rows = a.rows.map((r) => {
      const base = baseRates(r.category, entry);
      const ov = state.overrides[r.key];
      const rates = normalizeTriple(ov ? ov : base);
      const amt = r.amount / YI;
      const vals = rates.map((rt) => (amt * rt) / 100);
      return { ...r, amt, base, rates, vals, overridden: !!ov };
    });

    const sum = (list) => [0, 1, 2].map((i) => list.reduce((s, r) => s + r.vals[i], 0));
    const curRows = rows.filter((r) => r.group === "current");
    const nonRows = rows.filter((r) => r.group === "noncurrent");
    const curSum = sum(curRows);
    const nonSum = sum(nonRows);
    const assets = [0, 1, 2].map((i) => curSum[i] + nonSum[i]);

    const L = a.liabilities || {};
    const liab = (L.total_liabilities || 0) / YI;
    const minority = (L.minority_equity || 0) / YI;
    const net = assets.map((x) => x - liab);
    const attr = net.map((x) => x - minority);

    const sharesYi = (a.stock.shares || 0) / YI;
    const perShare = sharesYi > 0 ? attr.map((x) => x / sharesYi) : [null, null, null];
    const mcap = a.stock.market_cap != null ? a.stock.market_cap / YI : null;
    const parentEq = L.parent_equity != null ? L.parent_equity / YI : null;

    return {
      entry, rows, curSum, nonSum, assets, liab, minority, net, attr,
      perShare, sharesYi, mcap, parentEq,
    };
  }

  // ------------------------------ 渲染：公司信息 ------------------------------
  function renderCompany(model) {
    const a = state.analysis;
    const s = a.stock;
    const match = s.industry_match || {};

    $("co-name").textContent = s.name || s.code;
    $("co-code").textContent = s.secucode || s.code;
    const indTag = $("co-industry");
    indTag.textContent = s.em_industry ? `${s.em_industry}` : "行业未知";
    indTag.title = `东方财富行业分类：${s.em_industry || "—"}`;
    $("co-report").textContent = `${a.report.name}（${a.report.date}）`;
    const stTag = $("co-statement");
    if (a.statement && a.statement.code !== "GBALANCE") {
      stTag.textContent = a.statement.label;
      stTag.classList.remove("hidden");
    } else {
      stTag.classList.add("hidden");
    }
    $("co-price").textContent = s.price != null ? `¥ ${fmtNum(s.price, 2)}` : "—";
    $("co-mcap").textContent = s.market_cap != null ? `${fmtNum(s.market_cap / YI)} 亿` : "—";

    // 报告期下拉
    const selReport = $("sel-report");
    selReport.innerHTML = a.reports
      .map(
        (r) =>
          `<option value="${esc(r.date)}" ${r.date === a.report.date ? "selected" : ""}>${esc(r.name)}（${esc(r.date)}）</option>`
      )
      .join("");

    // 行业下拉
    const selInd = $("sel-industry");
    const list = state.table.industries.slice();
    // 把通用放最后
    list.sort((x, y) => (x.id === "general" ? 1 : 0) - (y.id === "general" ? 1 : 0));
    selInd.innerHTML = list
      .map(
        (e) =>
          `<option value="${esc(e.id)}" ${e.id === state.industryId ? "selected" : ""}>${esc(e.name)}</option>`
      )
      .join("");

    // 匹配提示
    const hint = $("match-hint");
    const manual = state.industryId !== (match.id || "general");
    if (match.matched && !manual) {
      hint.textContent = `东财行业「${s.em_industry}」→ 已匹配行业表「${match.name}」`;
      hint.className = "hint match-good";
    } else if (match.matched && manual) {
      hint.textContent = `东财行业「${s.em_industry}」自动匹配「${match.name}」，当前手动选择「${model.entry.name}」`;
      hint.className = "hint match-fallback";
    } else {
      hint.textContent = `东财行业「${s.em_industry || "未知"}」未匹配到专属行业表，当前使用「${model.entry.name}」，可手动切换`;
      hint.className = "hint match-fallback";
    }

    // 行业警示
    const warnBox = $("warning-box");
    if (model.entry.warning) {
      warnBox.textContent = model.entry.note || "该行业资产结构特殊，标准清算折扣口径不适用，结果仅供参考。";
      warnBox.classList.remove("hidden");
    } else {
      warnBox.classList.add("hidden");
    }
  }

  // ------------------------------ 渲染：KPI ------------------------------
  function renderKpis(model) {
    const html = `
      <div class="kpi highlight">
        <div class="kpi-label">粗略清算价值（归属股东）</div>
        <div class="kpi-value teal" id="kpi-mean"></div>
        <div class="kpi-sub" id="kpi-mean-sub"></div>
      </div>
      <div class="kpi">
        <div class="kpi-label">一般区间（归属股东）</div>
        <div class="kpi-value range" id="kpi-range"></div>
        <div class="kpi-sub" id="kpi-range-sub"></div>
      </div>
      <div class="kpi">
        <div class="kpi-label">清算价值 / 总市值</div>
        <div class="kpi-value" id="kpi-mcap"></div>
        <div class="kpi-sub" id="kpi-mcap-sub"></div>
      </div>
      <div class="kpi">
        <div class="kpi-label">清算价值 / 归母净资产</div>
        <div class="kpi-value" id="kpi-book"></div>
        <div class="kpi-sub" id="kpi-book-sub"></div>
      </div>`;
    $("kpi-grid").innerHTML = html;
    paintKpis(model);
  }

  function paintKpis(model) {
    const attr = model.attr;
    const per = model.perShare;

    const meanEl = $("kpi-mean");
    meanEl.innerHTML = `${fmtNum(attr[1])}<small>亿元</small>`;
    meanEl.classList.toggle("neg", attr[1] < 0);
    $("kpi-mean-sub").innerHTML = `每股 <b>${per[1] != null ? fmtNum(per[1]) : "—"}</b> 元 · 按「${esc(model.entry.name)}」均值折扣`;

    const rangeEl = $("kpi-range");
    rangeEl.innerHTML = `${fmtNum(attr[0])} <span class="muted">~</span> ${fmtNum(attr[2])}<small>亿元</small>`;
    rangeEl.classList.toggle("neg", attr[2] < 0 && attr[0] < 0);
    $("kpi-range-sub").innerHTML = `每股 <b>${per[0] != null ? fmtNum(per[0]) : "—"} ~ ${per[2] != null ? fmtNum(per[2]) : "—"}</b> 元 · 行业折扣低/高值`;

    const mcapEl = $("kpi-mcap");
    const bookEl = $("kpi-book");
    if (model.mcap && model.mcap > 0) {
      const r = (attr[1] / model.mcap) * 100;
      mcapEl.textContent = `${fmtNum(r, 1)}%`;
      mcapEl.classList.toggle("teal", r >= 100);
      $("kpi-mcap-sub").innerHTML =
        r >= 100
          ? `清算价值高于当前市值 <b>${fmtNum(r - 100, 1)}%</b>（市值低于清算价值）`
          : `当前市值高于粗略清算价值 <b>${fmtNum(100 - r, 1)}%</b>`;
    } else {
      mcapEl.textContent = "—";
      $("kpi-mcap-sub").textContent = "暂无市值数据";
    }

    if (model.parentEq && model.parentEq > 0) {
      const r2 = (attr[1] / model.parentEq) * 100;
      bookEl.textContent = `${fmtNum(r2, 1)}%`;
      $("kpi-book-sub").innerHTML = `账面归母净资产 <b>${fmtNum(model.parentEq)}</b> 亿元 · 折价 <b>${fmtNum(100 - r2, 1)}%</b>`;
    } else {
      bookEl.textContent = "—";
      $("kpi-book-sub").textContent = "归母净资产为负或缺失";
    }
  }

  // ------------------------------ 渲染：明细表 ------------------------------
  function rateInputs(r) {
    const parts = [0, 1, 2]
      .map(
        (i) =>
          `<input class="rate-input" type="number" step="0.5" min="0" max="100" data-key="${esc(r.key)}" data-idx="${i}" value="${r.rates[i]}" aria-label="${esc(r.name)}折扣率${["下限", "均值", "上限"][i]}" title="${["下限", "均值（粗略估值）", "上限"][i]} %">`
      )
      .join('<span class="rate-sep">/</span>');
    return `<span class="rate-cell">${parts}<span class="rate-unit">%</span><button class="row-reset" data-reset="${esc(r.key)}" title="恢复行业默认折扣">↺</button></span>`;
  }

  function valueCells(r) {
    return [0, 1, 2]
      .map((i) => {
        const cls = ["num", i === 1 ? "num mean-col" : "num"].join(" ");
        return `<td class="${cls}" id="val-${r.key}-${i}"></td>`;
      })
      .join("");
  }

  function rowHtml(r) {
    const pill = `<span class="cat-pill ${r.category}" title="${esc(CAT_TIP[r.category])}">${CAT_LABEL[r.category]}</span>`;
    return `
      <tr data-key="${esc(r.key)}">
        <td class="name indent">${esc(r.name)}</td>
        <td>${pill}</td>
        <td class="num">${fmtNum(r.amt)}</td>
        <td class="rate">${rateInputs(r)}</td>
        ${valueCells(r)}
      </tr>`;
  }

  function subtotalRow(idPrefix, label, meta) {
    return `
      <tr class="subtotal">
        <td class="name" colspan="4">${label}${meta ? `<span class="group-meta">${meta}</span>` : ""}</td>
        <td class="num" id="${idPrefix}-0"></td>
        <td class="num mean-col" id="${idPrefix}-1"></td>
        <td class="num" id="${idPrefix}-2"></td>
      </tr>`;
  }

  function renderTable(model) {
    const curRows = model.rows.filter((r) => r.group === "current");
    const nonRows = model.rows.filter((r) => r.group === "noncurrent");
    const hasCurrentAssets = model.rows.some((r) => r.group === "current");
    const parts = [];

    if (hasCurrentAssets) {
      parts.push(
        `<tr class="group-row"><td colspan="7">流动资产<span class="group-meta">货币资金、应收、存货等</span></td></tr>`
      );
      parts.push(curRows.map(rowHtml).join(""));
      parts.push(subtotalRow("subcur", "流动资产清算价值小计", ""));
    }

    parts.push(
      `<tr class="group-row"><td colspan="7">非流动资产<span class="group-meta">固定资产、在建工程、无形资产、商誉等</span></td></tr>`
    );
    if (nonRows.length) {
      parts.push(nonRows.map(rowHtml).join(""));
    } else {
      parts.push(`<tr><td colspan="7" class="muted" style="padding:14px">本报告期无非流动资产科目</td></tr>`);
    }
    parts.push(subtotalRow("subnon", "非流动资产清算价值小计", ""));
    parts.push(`
      <tr class="total-row">
        <td class="name" colspan="4">清算后资产合计</td>
        <td class="num" id="subassets-0"></td>
        <td class="num mean-col" id="subassets-1"></td>
        <td class="num" id="subassets-2"></td>
      </tr>`);

    $("detail-body").innerHTML = parts.join("");
  }

  function paintTable(model) {
    model.rows.forEach((r) => {
      for (let i = 0; i < 3; i++) {
        const el = $(`val-${r.key}-${i}`);
        if (!el) continue;
        el.textContent = fmtNum(r.vals[i]);
        el.classList.toggle("val-zero", Math.abs(r.vals[i]) < 0.005);
        el.classList.toggle("val-neg", r.vals[i] < 0);
      }
      const tr = document.querySelector(`#detail-body tr[data-key="${r.key}"]`);
      if (tr) tr.classList.toggle("overridden", r.overridden);
    });

    const setTriple = (prefix, vals) => {
      for (let i = 0; i < 3; i++) {
        const el = $(`${prefix}-${i}`);
        if (el) {
          el.textContent = fmtNum(vals[i]);
          el.classList.toggle("val-zero", Math.abs(vals[i]) < 0.005);
          el.classList.toggle("val-neg", vals[i] < 0);
        }
      }
    };
    setTriple("subcur", model.curSum);
    setTriple("subnon", model.nonSum);
    setTriple("subassets", model.assets);

    const btn = $("btn-reset-overrides");
    btn.classList.toggle("hidden", Object.keys(state.overrides).length === 0);
  }

  // ------------------------------ 渲染：清算净值推导 ------------------------------
  function renderSummary() {
    const html = `
      <tr class="section"><td colspan="4">一、资产端（按清算折扣折算，单位：亿元）</td></tr>
      <tr><td>流动资产合计</td><td class="num" id="s-cur-0"></td><td class="num mean-col" id="s-cur-1"></td><td class="num" id="s-cur-2"></td></tr>
      <tr><td>非流动资产合计</td><td class="num" id="s-non-0"></td><td class="num mean-col" id="s-non-1"></td><td class="num" id="s-non-2"></td></tr>
      <tr><td>清算后资产合计<span class="formula">= 各项账面金额 × 折扣率</span></td><td class="num" id="s-assets-0"></td><td class="num mean-col" id="s-assets-1"></td><td class="num" id="s-assets-2"></td></tr>
      <tr class="section"><td colspan="4">二、扣除负债与少数股东权益</td></tr>
      <tr><td class="sub-item">减：总负债（账面）</td><td class="num" id="s-liab-0"></td><td class="num mean-col" id="s-liab-1"></td><td class="num" id="s-liab-2"></td></tr>
      <tr><td>清算净值<span class="formula">= 清算后资产 − 总负债</span></td><td class="num" id="s-net-0"></td><td class="num mean-col" id="s-net-1"></td><td class="num" id="s-net-2"></td></tr>
      <tr><td class="sub-item">减：少数股东权益</td><td class="num" id="s-min-0"></td><td class="num mean-col" id="s-min-1"></td><td class="num" id="s-min-2"></td></tr>
      <tr class="result"><td>归属母公司股东的清算价值</td><td class="num" id="s-attr-0"></td><td class="num mean-col" id="s-attr-1"></td><td class="num" id="s-attr-2"></td></tr>
      <tr class="section"><td colspan="4">三、每股清算价值</td></tr>
      <tr><td class="sub-item">÷ 总股本（亿股）</td><td class="num" colspan="3" id="s-shares" style="text-align:right;font-family:var(--mono)"></td></tr>
      <tr class="result"><td>每股清算价值（元）</td><td class="num" id="s-per-0"></td><td class="num mean-col" id="s-per-1"></td><td class="num" id="s-per-2"></td></tr>`;
    $("summary-body").innerHTML = html;
  }

  function paintSummary(model) {
    const setTriple = (prefix, vals, allowNull) => {
      for (let i = 0; i < 3; i++) {
        const el = $(`${prefix}-${i}`);
        if (!el) continue;
        const v = vals[i];
        el.textContent = v == null ? "—" : fmtNum(v);
        if (v != null) {
          el.classList.toggle("val-neg", v < 0);
          el.classList.toggle("val-zero", Math.abs(v) < 0.005);
        }
      }
    };
    setTriple("s-cur", model.curSum);
    setTriple("s-non", model.nonSum);
    setTriple("s-assets", model.assets);
    setTriple("s-liab", [model.liab, model.liab, model.liab]);
    setTriple("s-net", model.net);
    setTriple("s-min", [model.minority, model.minority, model.minority]);
    setTriple("s-attr", model.attr);
    setTriple("s-per", model.perShare, true);
    $("s-shares").textContent = model.sharesYi > 0 ? fmtNum(model.sharesYi) : "—";
  }

  // ------------------------------ 渲染：汇总 ------------------------------
  function renderCompare() {
    const a = state.analysis;
    const L = a.liabilities || {};
    const cards = [
      ["账面总资产", L.total_assets != null ? `${fmtNum(L.total_assets / YI)} <small>亿元</small>` : "—"],
      ["账面总负债", L.total_liabilities != null ? `${fmtNum(L.total_liabilities / YI)} <small>亿元</small>` : "—"],
      ["账面归母净资产", L.parent_equity != null ? `${fmtNum(L.parent_equity / YI)} <small>亿元</small>` : "—"],
      ["报告期总股本", a.stock.shares != null ? `${fmtNum(a.stock.shares / YI)} <small>亿股</small>` : "—"],
    ];
    $("compare-strip").innerHTML = cards
      .map(([k, v]) => `<div class="compare-item"><div class="k">${k}</div><div class="v">${v}</div></div>`)
      .join("");
  }

  function renderAll() {
    const model = computeModel();
    renderCompany(model);
    renderKpis(model);
    renderTable(model);
    renderSummary();
    renderCompare();
    paint(model);
  }

  function paint(model) {
    paintTable(model);
    paintKpis(model);
    paintSummary(model);
  }

  function repaint() {
    paint(computeModel());
  }

  // ------------------------------ 分析流程 ------------------------------
  async function runAnalyze(code, date, opts) {
    opts = opts || {};
    showError("");
    setLoading(true, "正在抓取财报并测算…");
    try {
      const params = new URLSearchParams({ code: code });
      if (date) params.set("date", date);
      const data = await fetchJSON(`/api/analyze?${params.toString()}`);
      const prevIndustry = state.industryId;
      state.analysis = data;
      state.overrides = {};
      if (opts.keepIndustry && prevIndustry && state.table.industries.some((e) => e.id === prevIndustry)) {
        state.industryId = prevIndustry;
      } else {
        state.industryId = (data.stock.industry_match || {}).id || "general";
      }
      renderAll();
      $("result").classList.remove("hidden");
      const url = `?code=${encodeURIComponent(code)}${date ? `&date=${encodeURIComponent(date)}` : ""}`;
      history.replaceState(null, "", url);
      if (!opts.silentScroll) {
        $("result").scrollIntoView({ behavior: "smooth", block: "start" });
      }
    } catch (err) {
      showError(err.message || "分析失败");
    } finally {
      setLoading(false);
    }
  }

  // 明细表：行内折扣编辑
  function bindTableEvents() {
    const body = $("detail-body");

    body.addEventListener("input", (e) => {
      const input = e.target.closest(".rate-input");
      if (!input) return;
      const key = input.dataset.key;
      const idx = Number(input.dataset.idx);
      const row = state.analysis.rows.find((r) => r.key === key);
      if (!row) return;
      const entry = getEntry(state.industryId);
      const current = state.overrides[key] || baseRates(row.category, entry).slice();
      const raw = input.value.trim();
      const num = raw === "" ? 0 : Number(raw);
      current[idx] = isFinite(num) ? Math.min(100, Math.max(0, num)) : 0;
      state.overrides[key] = current;
      repaint();
    });

    body.addEventListener("change", (e) => {
      const input = e.target.closest(".rate-input");
      if (!input) return;
      const key = input.dataset.key;
      const ov = state.overrides[key];
      if (!ov) return;
      const normalized = normalizeTriple(ov);
      state.overrides[key] = normalized;
      const tr = body.querySelector(`tr[data-key="${key}"]`);
      if (tr) {
        tr.querySelectorAll(".rate-input").forEach((el, i) => {
          if (document.activeElement !== el) el.value = normalized[i];
        });
      }
      repaint();
    });

    body.addEventListener("click", (e) => {
      const btn = e.target.closest(".row-reset");
      if (!btn) return;
      const key = btn.dataset.reset;
      delete state.overrides[key];
      const model = computeModel();
      renderTable(model);
      paint(model);
    });
  }

  // ------------------------------ 搜索交互 ------------------------------
  let suggestItems = [];
  let suggestTimer = null;
  let suggestSeq = 0;

  function hideSuggest() {
    $("suggest").classList.add("hidden");
  }

  function renderSuggest(items) {
    const box = $("suggest");
    suggestItems = items;
    if (!items.length) {
      box.innerHTML = `<div class="suggest-empty">未找到匹配的 A 股，请检查代码或名称</div>`;
    } else {
      box.innerHTML = items
        .map(
          (it, i) =>
            `<div class="suggest-item" data-idx="${i}"><span>${esc(it.name)}<span class="code" style="margin-left:8px">${esc(it.code)}</span></span><span class="mkt">${esc(it.market || "")}</span></div>`
        )
        .join("");
    }
    box.classList.remove("hidden");
  }

  async function doSuggest(q) {
    const seq = ++suggestSeq;
    try {
      const data = await fetchJSON(`/api/search?q=${encodeURIComponent(q)}`);
      if (seq !== suggestSeq) return;
      renderSuggest(data.items || []);
    } catch (err) {
      /* 忽略联想错误 */
    }
  }

  function submitInput() {
    const val = $("code-input").value.trim();
    if (!val) return;
    hideSuggest();
    if (/^\d{6}$/.test(val)) {
      runAnalyze(val, null);
      return;
    }
    if (suggestItems.length) {
      const code = suggestItems[0].code;
      $("code-input").value = `${code} ${suggestItems[0].name}`;
      runAnalyze(code, null);
      return;
    }
    // 兜底：现场搜索一次
    fetchJSON(`/api/search?q=${encodeURIComponent(val)}`)
      .then((data) => {
        const items = data.items || [];
        if (items.length) {
          runAnalyze(items[0].code, null);
        } else {
          showError("没有找到匹配的 A 股，请直接输入 6 位股票代码");
        }
      })
      .catch((err) => showError(err.message));
  }

  function bindSearchEvents() {
    const input = $("code-input");

    input.addEventListener("input", () => {
      const q = input.value.trim();
      clearTimeout(suggestTimer);
      if (!q) {
        hideSuggest();
        suggestItems = [];
        return;
      }
      suggestTimer = setTimeout(() => doSuggest(q), 240);
    });

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submitInput();
      } else if (e.key === "Escape") {
        hideSuggest();
      }
    });

    input.addEventListener("focus", () => {
      if (suggestItems.length && input.value.trim()) {
        $("suggest").classList.remove("hidden");
      }
    });

    $("suggest").addEventListener("click", (e) => {
      const item = e.target.closest(".suggest-item");
      if (!item) return;
      const it = suggestItems[Number(item.dataset.idx)];
      if (!it) return;
      input.value = `${it.code} ${it.name}`;
      hideSuggest();
      runAnalyze(it.code, null);
    });

    document.addEventListener("click", (e) => {
      if (!e.target.closest(".search-box")) hideSuggest();
    });

    $("btn-analyze").addEventListener("click", submitInput);

    document.querySelectorAll(".chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        const code = chip.dataset.code;
        input.value = `${code} ${chip.textContent.replace(code, "").trim()}`;
        hideSuggest();
        runAnalyze(code, null);
      });
    });

    $("sel-report").addEventListener("change", (e) => {
      if (!state.analysis) return;
      runAnalyze(state.analysis.stock.code, e.target.value, {
        keepIndustry: true,
        silentScroll: true,
      });
    });

    $("sel-industry").addEventListener("change", (e) => {
      state.industryId = e.target.value;
      state.overrides = {};
      renderAll();
    });

    $("btn-reset-overrides").addEventListener("click", () => {
      state.overrides = {};
      renderAll();
    });
  }

  // ------------------------------ 行业折扣表编辑 ------------------------------
  let editing = null; // 弹窗中的编辑副本（industries 数组）

  function cloneEditingFromTable() {
    return state.table.industries.map((e) => ({
      id: e.id,
      name: e.name,
      keywords: (e.keywords || []).slice(),
      receivable: e.receivable.slice(),
      inventory: e.inventory.slice(),
      noncurrent: e.noncurrent.slice(),
      note: e.note || "",
      warning: !!e.warning,
    }));
  }

  function tripleEditor(field, vals) {
    return (
      `<div class="triple">` +
      [0, 1, 2]
        .map(
          (i) =>
            `<input type="number" step="0.5" min="0" max="100" data-field="${field}" data-idx="${i}" value="${vals[i]}" class="${i === 1 ? "m" : ""}" title="${["下限", "粗略均值", "上限"][i]} %">` +
            (i < 2 ? '<span class="sep">/</span>' : "")
        )
        .join("") +
      `</div>`
    );
  }

  function renderIndustryEditor(list) {
    editing = list;
    const rows = list
      .map((e) => {
        const locked = e.id === "general";
        const warn = e.warning ? `<div class="ind-warn">⚠ 已标记为「口径不适用」警示行业</div>` : "";
        return `
        <tr data-id="${esc(e.id)}" data-warning="${e.warning ? "1" : "0"}" class="${locked ? "general-row" : ""}">
          <td>
            <input class="ind-name" data-f="name" value="${esc(e.name)}" ${locked ? "readonly" : ""} placeholder="行业名称">
            <input class="ind-kw" data-f="keywords" value="${esc((e.keywords || []).join("、"))}" ${locked ? "readonly" : ""} placeholder="匹配关键词（顿号/逗号分隔），如：白酒、酿酒">
            <input class="ind-note" data-f="note" value="${esc(e.note || "")}" placeholder="说明（可选）">
            ${warn}
          </td>
          <td>${tripleEditor("receivable", e.receivable)}</td>
          <td>${tripleEditor("inventory", e.inventory)}</td>
          <td>${tripleEditor("noncurrent", e.noncurrent)}</td>
          <td>${locked ? "" : `<button class="del-ind" title="删除该行业">✕</button>`}</td>
        </tr>`;
      })
      .join("");

    $("industry-editor").innerHTML = `
      <p class="muted" style="font-size:12.5px;margin-bottom:10px">
        折扣率单位为 %。第一行「通用（默认）」对应经典清算口径：应收 75~90（均值 80）、存货 50~75（均值 66）、长期资产 1~50（均值 15）。
        关键词用于匹配东方财富行业名称，靠前的行业优先匹配。
      </p>
      <table class="ind-table">
        <thead>
          <tr>
            <th>行业 / 关键词 / 说明</th>
            <th>应收账款<br>低 / 均 / 高</th>
            <th>存货<br>低 / 均 / 高</th>
            <th>长期资产<br>低 / 均 / 高</th>
            <th></th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>`;
  }

  // 从弹窗 DOM 收集可编辑行业列表
  function collectEditor() {
    const out = [];
    const trs = $("industry-editor").querySelectorAll("tbody tr");
    trs.forEach((tr) => {
      const id = tr.dataset.id;
      const locked = id === "general";
      const val = (sel) => {
        const el = tr.querySelector(sel);
        return el ? el.value.trim() : "";
      };
      const nums = (field) =>
        [0, 1, 2].map((i) => {
          const el = tr.querySelector(`input[data-field="${field}"][data-idx="${i}"]`);
          const n = Number(el ? el.value : NaN);
          return isFinite(n) ? n : NaN;
        });
      const kwRaw = val('input[data-f="keywords"]');
      const keywords = kwRaw
        ? kwRaw.split(/[、,，;；\s]+/).map((s) => s.trim()).filter(Boolean)
        : [];
      out.push({
        id,
        name: val('input[data-f="name"]') || (locked ? "通用（默认）" : ""),
        keywords: locked ? [] : keywords,
        receivable: nums("receivable"),
        inventory: nums("inventory"),
        noncurrent: nums("noncurrent"),
        note: val('input[data-f="note"]'),
        warning: tr.dataset.warning === "1",
      });
    });
    return out;
  }

  function openIndustryModal() {
    renderIndustryEditor(cloneEditingFromTable());
    $("modal").classList.remove("hidden");
    document.body.style.overflow = "hidden";
  }

  function closeIndustryModal() {
    $("modal").classList.add("hidden");
    document.body.style.overflow = "";
  }

  async function saveIndustryModal() {
    const list = collectEditor();
    const table = {
      version: state.table.version || 1,
      note: state.table.note,
      general_means: state.table.general_means,
      industries: list,
    };
    try {
      const resp = await fetchJSON("/api/industries", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(table),
      });
      state.table = resp.table;
      if (!state.table.industries.some((e) => e.id === state.industryId)) {
        state.industryId = "general";
      }
      closeIndustryModal();
      if (state.analysis) {
        state.overrides = {};
        renderAll();
      }
      toast("行业折扣表已保存");
    } catch (err) {
      toast(err.message || "保存失败", true);
    }
  }

  async function resetIndustryModal() {
    if (!window.confirm("恢复为默认行业折扣表？本地已保存的修改将被覆盖。")) return;
    try {
      const resp = await fetchJSON("/api/industries/reset", { method: "POST" });
      state.table = resp.table;
      if (!state.table.industries.some((e) => e.id === state.industryId)) {
        state.industryId = "general";
      }
      renderIndustryEditor(cloneEditingFromTable());
      if (state.analysis) {
        state.overrides = {};
        renderAll();
      }
      toast("已恢复默认行业折扣表");
    } catch (err) {
      toast(err.message || "恢复失败", true);
    }
  }

  function bindModalEvents() {
    $("btn-industry").addEventListener("click", openIndustryModal);
    $("btn-close-modal").addEventListener("click", closeIndustryModal);
    $("btn-cancel-modal").addEventListener("click", closeIndustryModal);
    $("modal").addEventListener("mousedown", (e) => {
      if (e.target === $("modal")) closeIndustryModal();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !$("modal").classList.contains("hidden")) closeIndustryModal();
    });

    $("btn-add-industry").addEventListener("click", () => {
      const list = collectEditor();
      list.splice(Math.max(0, list.length - 1), 0, {
        id: `custom-${Date.now()}`,
        name: "自定义行业",
        keywords: [],
        receivable: [75, 80, 90],
        inventory: [50, 66, 75],
        noncurrent: [1, 15, 50],
        note: "",
        warning: false,
      });
      renderIndustryEditor(list);
      const trs = $("industry-editor").querySelectorAll("tbody tr");
      const target = trs[Math.max(0, list.length - 2)];
      if (target) {
        const nameInput = target.querySelector(".ind-name");
        if (nameInput) {
          nameInput.focus();
          nameInput.select();
        }
      }
    });

    $("industry-editor").addEventListener("click", (e) => {
      const btn = e.target.closest(".del-ind");
      if (!btn) return;
      const tr = btn.closest("tr");
      const id = tr.dataset.id;
      if (id === "general") return;
      const list = collectEditor().filter((x) => x.id !== id);
      renderIndustryEditor(list);
    });

    $("btn-save-industry").addEventListener("click", saveIndustryModal);
    $("btn-reset-industry").addEventListener("click", resetIndustryModal);
  }

  // ------------------------------ 启动 ------------------------------
  async function init() {
    bindSearchEvents();
    bindTableEvents();
    bindModalEvents();

    try {
      state.table = await fetchJSON("/api/industries");
    } catch (err) {
      showError(`加载行业折扣表失败：${err.message}`);
      return;
    }

    const params = new URLSearchParams(location.search);
    const code = (params.get("code") || "").trim();
    const date = (params.get("date") || "").trim() || null;
    if (code) {
      $("code-input").value = code;
      runAnalyze(code, date, { silentScroll: true });
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
