(() => {
  function readBoot() {
    try {
      const el = document.getElementById("dsh-monitor-boot");
      if (el && el.textContent && el.textContent.trim().startsWith("{")) {
        return JSON.parse(el.textContent);
      }
    } catch {}
    return {};
  }

  const boot = readBoot();
  const hostCfg = window.__ANTIGRAVITY_SIDECAR_CONFIG__ || {};
  const token =
    boot.token ||
    hostCfg.token ||
    new URLSearchParams(location.search).get("token") ||
    "";

  // Theme init
  try {
    const savedTheme = localStorage.getItem("dsh_monitor_theme");
    const prefersLight =
      window.matchMedia &&
      window.matchMedia("(prefers-color-scheme: light)").matches;
    document.documentElement.dataset.theme =
      savedTheme || (prefersLight ? "light" : "dark");
  } catch {
    document.documentElement.dataset.theme = "dark";
  }

  const state = {
    sessions: [],
    selectedId: boot.initialSessionId || "",
    detail: null,
    autoTrack: true,
    autoScroll: true,
    filter: "all",
    search: "",
    todoCollapsed: false,
    expandedMap: new Map(),
    sse: null,
    sseAlive: false,
    pollTimer: null,
    lastEventCount: 0,
    lastDetailSig: "",
    viewMode: "monitor",
    builderConfig: null,
    providerTestStatus: {}
  };

  const $ = (id) => document.getElementById(id);

  function authUrl(pathStr) {
    if (!token) return pathStr;
    const sep = pathStr.includes("?") ? "&" : "?";
    return `${pathStr}${sep}token=${encodeURIComponent(token)}`;
  }

  function apiFetch(pathStr, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (token) headers["X-Sidecar-Token"] = token;
    return fetch(authUrl(pathStr), { ...opts, headers, cache: "no-store" });
  }

  function apiPost(pathStr, bodyObj) {
    return apiFetch(pathStr, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bodyObj ?? {})
    });
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtTokens(n) {
    if (!n || n <= 0) return "0";
    if (n >= 1000000) return (n / 1000000).toFixed(2) + "M";
    if (n >= 1000) return (n / 1000).toFixed(1) + "k";
    return String(n);
  }

  function fmtDur(ms) {
    if (!ms || ms < 1000) return "<1s";
    const s = Math.floor(ms / 1000);
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return m > 0 ? `${m}m ${rem}s` : `${s}s`;
  }

  function fmtRel(ms) {
    const diff = Math.max(0, Date.now() - ms);
    const s = Math.floor(diff / 1000);
    if (s < 10) return "刚刚";
    if (s < 60) return `${s}s前`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m前`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h前`;
    return `${Math.floor(h / 24)}d前`;
  }

  function fmtClock(ts) {
    if (!ts) return "";
    const d = new Date(ts);
    return d.toTimeString().slice(0, 8);
  }

  function renderInlineMd(s) {
    let h = esc(s);
    h = h.replace(/`([^`]+)`/g, "<code>$1</code>");
    h = h.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    return h;
  }

  function renderMarkdown(md) {
    const lines = String(md || "").split(/\r?\n/);
    const out = [];
    let inCode = false;
    let codeBuf = [];
    let inList = false;
    let tableRows = [];

    const flushList = () => {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
    };
    const flushTable = () => {
      if (!tableRows.length) return;
      const rows = tableRows.filter(
        (r) => !/^\s*\|?[\s:-]+\|[\s|:-]*$/.test(r)
      );
      let html = "<table>";
      rows.forEach((r, idx) => {
        const cells = r
          .replace(/^\||\|$/g, "")
          .split("|")
          .map((c) => c.trim());
        const tag = idx === 0 ? "th" : "td";
        html +=
          "<tr>" +
          cells.map((c) => `<${tag}>${renderInlineMd(c)}</${tag}>`).join("") +
          "</tr>";
      });
      html += "</table>";
      out.push(html);
      tableRows = [];
    };

    for (const line of lines) {
      if (line.trim().startsWith("```")) {
        flushList();
        flushTable();
        if (!inCode) {
          inCode = true;
          codeBuf = [];
        } else {
          out.push(`<pre><code>${esc(codeBuf.join("\n"))}</code></pre>`);
          inCode = false;
        }
        continue;
      }
      if (inCode) {
        codeBuf.push(line);
        continue;
      }

      if (/^\s*\|.+\|\s*$/.test(line)) {
        flushList();
        tableRows.push(line);
        continue;
      } else {
        flushTable();
      }

      const hm = line.match(/^(#{1,3})\s+(.*)$/);
      if (hm) {
        flushList();
        const lvl = hm[1].length;
        out.push(`<h${lvl}>${renderInlineMd(hm[2])}</h${lvl}>`);
        continue;
      }
      if (/^\s*[-*]\s+/.test(line)) {
        if (!inList) {
          out.push("<ul>");
          inList = true;
        }
        out.push(`<li>${renderInlineMd(line.replace(/^\s*[-*]\s+/, ""))}</li>`);
        continue;
      }
      flushList();
      if (/^\s*>\s?/.test(line)) {
        out.push(
          `<blockquote>${renderInlineMd(line.replace(/^\s*>\s?/, ""))}</blockquote>`
        );
        continue;
      }
      if (!line.trim()) continue;
      if (/^---+$/.test(line.trim())) {
        out.push('<hr class="md-hr" />');
        continue;
      }
      out.push(`<p>${renderInlineMd(line)}</p>`);
    }
    if (inCode) out.push(`<pre><code>${esc(codeBuf.join("\n"))}</code></pre>`);
    flushList();
    flushTable();
    return out.join("");
  }

  function renderSessionList() {
    const list = state.sessions;
    const runningCount = list.filter((s) => s.status === "running").length;
    const rp = $("runningPill");
    rp.textContent = `${runningCount} 运行中`;
    rp.classList.toggle("show", runningCount > 0);

    const sel = $("sessionSelect");
    const prevVal = state.selectedId;
    sel.innerHTML = list.length
      ? list
          .map((s) => {
            const icon =
              s.status === "running"
                ? "🟢"
                : s.status === "completed"
                ? "✅"
                : "⚪";
            const src = s.source === "ndjson" ? "NDJSON" : s.workspaceName;
            return `<option value="${esc(s.id)}">${icon} [${esc(s.role)}] ${esc(
              s.label
            )} (${esc(src)} · ${s.steps}步 · ${fmtRel(s.mtimeMs)})</option>`;
          })
          .join("")
      : `<option value="">未发现 dsh 会话</option>`;

    if (prevVal && list.some((s) => s.id === prevVal)) {
      sel.value = prevVal;
    } else if (list.length) {
      state.selectedId = list[0].id;
      sel.value = state.selectedId;
    }

    const pills = $("quickPills");
    pills.innerHTML = list
      .slice(0, 6)
      .map((s) => {
        const act = s.id === state.selectedId ? "active" : "";
        const liveDot =
          s.status === "running"
            ? `<span class="dot live dot-sm"></span>`
            : "";
        return `<button class="pill ${act}" data-sid="${esc(s.id)}" title="${esc(
          s.label
        )}">${liveDot}<span class="role-tag role-${esc(s.role)}">${esc(
          s.role
        )}</span><span class="pill-text">${esc(s.label)}</span></button>`;
      })
      .join("");
  }

  function renderDetail() {
    const d = state.detail;
    const tl = $("timeline");
    if (!d) {
      state.lastDetailSig = "";
      state.lastEventCount = 0;
      for (const el of document.querySelectorAll('.kpi-grid [id^="kpi"]')) {
        el.textContent = "-";
        el.title = "";
      }
      $("kpiStatus").className = "kpi-val";
      $("cacheFill").style.width = "0%";
      $("activeBanner").classList.remove("show");
      $("todoBox").classList.remove("show");
      tl.innerHTML = `<div class="empty">暂无 DSH 会话数据。<br/>下发任意 dsh 任务后将自动实时展示。</div>`;
      return;
    }

    const stMap = {
      running: ["运行中", "status-running"],
      completed: ["已完成", "status-completed"],
      idle: ["空闲", "status-idle"]
    };
    const [stTxt, stCls] = stMap[d.status] || ["空闲", "status-idle"];
    $("kpiStatus").textContent = stTxt;
    $("kpiStatus").className = `kpi-val ${stCls}`;
    $("kpiRole").textContent = `${d.role} · ${
      d.source === "zstd" ? "DSH Session" : "NDJSON"
    }`;

    $("kpiModel").textContent = d.model || "-";
    $("kpiModel").title = d.model || "";
    $("kpiProvider").textContent = d.provider || "-";

    $("kpiSteps").textContent = `${d.steps} 步 · ${d.toolCallCount} 工具`;
    $("kpiDur").textContent = `耗时 ${fmtDur(d.durationMs)}`;

    $("kpiTokens").textContent = `${fmtTokens(d.totalTokens)} · 缓存 ${
      d.cacheHitPct
    }%`;
    $("cacheFill").style.width = `${Math.min(
      100,
      Math.max(0, d.cacheHitPct || 0)
    )}%`;

    $("kpiCwd").textContent = d.cwd || d.workspaceName || "-";
    $("kpiCwd").title = d.cwd || "";
    $("kpiSid").textContent = d.rawId || d.id;

    const banner = $("activeBanner");
    if (d.status === "running") {
      banner.classList.add("show");
      $("activeBannerText").textContent = d.activeTool
        ? `执行中：${d.activeTool}`
        : `正在推理第 ${d.steps || 1} 步...`;
    } else {
      banner.classList.remove("show");
    }

    const todoBox = $("todoBox");
    const todos = Array.isArray(d.todos) ? d.todos : [];
    if (todos.length > 0) {
      todoBox.classList.add("show");
      const done = todos.filter(
        (t) => t.status === "completed" || t.status === "done"
      ).length;
      $("todoTitle").textContent = `DSH 内部进度 (${done}/${todos.length})`;
      const tlEl = $("todoList");
      tlEl.classList.toggle("collapsed", state.todoCollapsed);
      tlEl.innerHTML = todos
        .map((t) => {
          const isDone = t.status === "completed" || t.status === "done";
          const isProg = t.status === "in_progress";
          const icon = isDone ? "✅" : isProg ? "⚡" : "○";
          const cls = isDone ? "todo-done" : isProg ? "todo-prog" : "";
          return `<div class="todo-item"><span class="todo-icon">${icon}</span><span class="${cls}">${esc(
            t.content || t.title || ""
          )}</span></div>`;
        })
        .join("");
    } else {
      todoBox.classList.remove("show");
    }

    const q = state.search.trim().toLowerCase();
    const filtered = (d.events || []).filter((ev) => {
      if (state.filter === "tool" && ev.kind !== "tool") return false;
      if (state.filter === "thinking" && ev.kind !== "thinking") return false;
      if (
        state.filter === "text" &&
        ev.kind !== "text" &&
        ev.kind !== "final" &&
        ev.kind !== "user"
      ) {
        return false;
      }
      if (q) {
        const hay = `${ev.tool || ""} ${ev.summary || ""} ${ev.text || ""} ${
          ev.input || ""
        } ${ev.output || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (!filtered.length) {
      tl.innerHTML = `<div class="empty">当前筛选条件下无事件</div>`;
      return;
    }

    const prevScrollBottom =
      tl.scrollHeight - tl.scrollTop - tl.clientHeight < 60;
    const totalEvents = (d.events || []).length;

    tl.innerHTML = filtered
      .map((ev) => {
        if (ev.kind === "status") {
          return `<div class="status-line">${esc(ev.label)} ${
            ev.ts ? "· " + fmtClock(ev.ts) : ""
          }</div>`;
        }

        const key = `${d.id}:${ev.idx}`;
        const isRecent = ev.idx >= totalEvents - 2;
        let defaultOpen = false;
        if (ev.kind === "final" || ev.kind === "text") defaultOpen = true;
        else if (
          ev.kind === "tool" &&
          (ev.status === "running" || ev.status === "error")
        ) {
          defaultOpen = true;
        } else if (
          ev.kind === "thinking" &&
          d.status === "running" &&
          isRecent
        ) {
          defaultOpen = true;
        }
        const isOpen = state.expandedMap.has(key)
          ? state.expandedMap.get(key)
          : defaultOpen;

        if (ev.kind === "user") {
          return `<div class="card kind-user">
            <div class="card-hdr" data-ekey="${esc(key)}">
              <div class="card-hdr-left">
                <span class="badge b-user">TASK</span>
                <span class="card-title">${esc(
                  ev.text.split(/\r?\n/)[0].slice(0, 72)
                )}</span>
              </div>
              <span class="card-meta">${fmtClock(ev.ts)}</span>
            </div>
            <div class="card-body ${
              isOpen ? "" : "collapsed"
            }"><div class="think-text">${esc(ev.text)}</div></div>
          </div>`;
        }

        if (ev.kind === "thinking") {
          const firstLine = (
            ev.text.split(/\r?\n/)[0] || "思考中..."
          ).slice(0, 70);
          return `<div class="card kind-thinking">
            <div class="card-hdr" data-ekey="${esc(key)}">
              <div class="card-hdr-left">
                <span class="badge b-think">THINK</span>
                <span class="card-title">${esc(firstLine)}</span>
              </div>
              <span class="card-meta">S${esc(ev.step || "-")} · ${fmtClock(
            ev.ts
          )}</span>
            </div>
            <div class="card-body ${
              isOpen ? "" : "collapsed"
            }"><div class="think-text">${esc(ev.text)}</div></div>
          </div>`;
        }

        if (ev.kind === "tool") {
          const stCls2 =
            ev.status === "error"
              ? "err"
              : ev.status === "running"
              ? "running"
              : "";
          const bCls =
            ev.status === "error"
              ? "b-tool-err"
              : ev.status === "completed"
              ? "b-tool-ok"
              : "b-tool";
          const stLabel =
            ev.status === "running"
              ? "RUN"
              : ev.status === "error"
              ? "ERR"
              : "OK";
          const dur = ev.durationMs ? ` · ${fmtDur(ev.durationMs)}` : "";
          return `<div class="card kind-tool ${stCls2}">
            <div class="card-hdr" data-ekey="${esc(key)}">
              <div class="card-hdr-left">
                <span class="badge ${bCls}">${esc(ev.tool)} · ${stLabel}</span>
                <span class="card-title">${esc(ev.summary || "")}</span>
              </div>
              <span class="card-meta">S${esc(ev.step || "-")}${dur}</span>
            </div>
            <div class="card-body ${isOpen ? "" : "collapsed"}">
              ${
                ev.input
                  ? `<div class="code-section"><div class="code-lbl"><span>输入</span></div><pre class="code">${esc(
                      ev.input
                    )}</pre></div>`
                  : ""
              }
              ${
                ev.output
                  ? `<div class="code-section"><div class="code-lbl"><span>输出</span></div><pre class="code">${esc(
                      ev.output
                    )}</pre></div>`
                  : ev.status === "running"
                  ? `<div class="kpi-sub">等待工具返回...</div>`
                  : ""
              }
            </div>
          </div>`;
        }

        const isFinal = ev.kind === "final";
        return `<div class="card ${isFinal ? "kind-final" : "kind-text"}">
          <div class="card-hdr" data-ekey="${esc(key)}">
            <div class="card-hdr-left">
              <span class="badge ${isFinal ? "b-final" : "b-text"}">${
          isFinal ? "FINAL 最终汇报" : "TEXT"
        }</span>
              <span class="card-title">${esc(
                ev.text
                  .split(/\r?\n/)[0]
                  .replace(/^#+\s*/, "")
                  .slice(0, 72)
              )}</span>
            </div>
            <span class="card-meta">${fmtClock(ev.ts)}</span>
          </div>
          <div class="card-body md ${
            isOpen ? "" : "collapsed"
          }">${renderMarkdown(ev.text)}</div>
        </div>`;
      })
      .join("");

    if (
      state.autoScroll &&
      (prevScrollBottom || totalEvents > state.lastEventCount)
    ) {
      tl.scrollTop = tl.scrollHeight;
    }
    state.lastEventCount = totalEvents;
  }

  function applySessionDetail(session) {
    if (!session) return;
    const sig = `${session.id}:${session.mtimeMs}:${session.size}:${
      (session.events || []).length
    }:${session.status}`;
    if (sig === state.lastDetailSig) return;
    state.lastDetailSig = sig;
    state.detail = session;
    if (!state.selectedId) state.selectedId = session.id;
    renderDetail();
  }

  function pickTrackedSession(list) {
    if (!list.length) return "";
    if (state.autoTrack) {
      const liveRun = list.find((s) => s.status === "running");
      if (liveRun) return liveRun.id;
    }
    if (state.selectedId && list.some((s) => s.id === state.selectedId)) {
      return state.selectedId;
    }
    return list[0].id;
  }

  async function fetchAllOnce(forceDetail = false) {
    try {
      const res = await apiFetch("/api/sessions");
      if (!res.ok) {
        $("connDot").className = "dot warn";
        if (!state.detail) {
          $("timeline").innerHTML = `<div class="empty">加载会话列表失败（HTTP ${res.status}）。请点击右上角「刷新」。</div>`;
        }
        return;
      }
      const data = await res.json();
      const list = data.sessions || [];
      state.sessions = list;
      const targetId = pickTrackedSession(list);
      const changed = targetId !== state.selectedId;
      state.selectedId = targetId;
      renderSessionList();
      $("connDot").className = "dot live";

      if (targetId && (forceDetail || changed || !state.detail || !state.sseAlive)) {
        await fetchSession(targetId);
      } else if (!targetId) {
        state.detail = null;
        renderDetail();
      }
    } catch (err) {
      $("connDot").className = "dot warn";
      if (!state.detail) {
        $("timeline").innerHTML = `<div class="empty">无法连接本地监控服务：${esc(
          err?.message || String(err)
        )}</div>`;
      }
    }
  }

  let detailRequest = 0;
  async function fetchSession(id) {
    const request = ++detailRequest;
    if (state.detail && state.detail.id !== id) {
      state.detail = null;
      renderDetail();
    }
    try {
      const res = await apiFetch(`/api/session?id=${encodeURIComponent(id || "")}`);
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      if (request === detailRequest && id === state.selectedId && data.session?.id === id) {
        applySessionDetail(data.session);
      }
    } catch {
      if (request === detailRequest && id === state.selectedId) $("connDot").className = "dot warn";
    }
  }

  function connectSse() {
    // Avoid long-lived EventSource connections: Antigravity keeps background
    // conversation iframes alive and Chromium caps HTTP/1.1 at 6 connections
    // per origin, which freezes new tabs if SSE holds sockets open.
    if (state.sse) {
      try {
        state.sse.close();
      } catch {}
      state.sse = null;
    }
    state.sseAlive = false;
  }

  function startFallbackPoller() {
    if (state.pollTimer) clearTimeout(state.pollTimer);
    const scheduleNext = () => {
      const hasRunning = state.sessions.some((s) => s.status === "running");
      const delay = hasRunning ? 1000 : 2500;
      state.pollTimer = setTimeout(async () => {
        if (!document.hidden) {
          await fetchAllOnce(true);
        }
        scheduleNext();
      }, delay);
    };
    scheduleNext();
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      void fetchAllOnce(true);
    }
  });

  // Event listeners
  $("sessionSelect").addEventListener("change", (e) => {
    state.selectedId = e.target.value;
    state.autoTrack = false;
    $("btnAutoTrack").classList.remove("active");
    state.lastDetailSig = "";
    state.lastEventCount = 0;
    renderSessionList();
    void fetchSession(state.selectedId);
    connectSse();
  });

  $("quickPills").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-sid]");
    if (!btn) return;
    const sid = btn.getAttribute("data-sid");
    if (!sid) return;
    state.selectedId = sid;
    state.autoTrack = false;
    $("btnAutoTrack").classList.remove("active");
    state.lastDetailSig = "";
    state.lastEventCount = 0;
    renderSessionList();
    void fetchSession(sid);
    connectSse();
  });

  $("timeline").addEventListener("click", (e) => {
    const hdr = e.target.closest(".card-hdr[data-ekey]");
    if (!hdr) return;
    const key = hdr.getAttribute("data-ekey");
    const body = hdr.nextElementSibling;
    if (!body) return;
    const willOpen = body.classList.contains("collapsed");
    body.classList.toggle("collapsed", !willOpen);
    state.expandedMap.set(key, willOpen);
  });

  $("btnAutoTrack").addEventListener("click", () => {
    state.autoTrack = !state.autoTrack;
    $("btnAutoTrack").classList.toggle("active", state.autoTrack);
    if (state.autoTrack && state.sessions.length) {
      const target = pickTrackedSession(state.sessions);
      if (target && target !== state.selectedId) {
        state.selectedId = target;
        state.lastDetailSig = "";
        state.lastEventCount = 0;
        renderSessionList();
        void fetchSession(target);
        connectSse();
      }
    }
  });

  $("btnAutoScroll").addEventListener("click", () => {
    state.autoScroll = !state.autoScroll;
    $("btnAutoScroll").classList.toggle("active", state.autoScroll);
    if (state.autoScroll) {
      const tl = $("timeline");
      tl.scrollTop = tl.scrollHeight;
    }
  });

  function setBanner(msg, kind = "") {
    const el = $("settingsBanner");
    if (!el) return;
    if (!msg) {
      el.className = "set-banner hidden";
      el.textContent = "";
      return;
    }
    el.className = `set-banner ${kind}`.trim();
    el.textContent = msg;
  }

  function syncMonitorSettingsVisibility() {
    const isSet = state.viewMode === "settings";
    $("btnSettings")?.classList.toggle("active", isSet);
    document
      .querySelectorAll(".session-bar, .kpi-grid, #activeBanner, #todoBox, .filter-bar, #timeline")
      .forEach((el) => el.classList.toggle("hidden", isSet));
    $("settingsView")?.classList.toggle("hidden", !isSet);
  }

  function parseModelsText(raw) {
    if (Array.isArray(raw)) {
      return raw
        .map((m) => {
          const id = String(typeof m === "string" ? m : m?.id || "").trim();
          return id ? { id, name: String(m?.name || id).trim() || id } : null;
        })
        .filter(Boolean);
    }
    return String(raw || "")
      .split(/\r?\n|,/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((id) => ({ id, name: id }));
  }

  function buildModelOptionsHtml(providerId, selectedModel) {
    const prov = (state.builderConfig?.providers || []).find((p) => p.id === providerId);
    const list = parseModelsText(prov?.models);
    const seen = new Set();
    const opts = [];
    for (const m of list) {
      const id = String(m.id || "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const lbl = m.name && m.name !== id ? `${id} (${m.name})` : id;
      opts.push(`<option value="${esc(id)}" ${id === selectedModel ? "selected" : ""}>${esc(lbl)}</option>`);
    }
    if (selectedModel && !seen.has(selectedModel)) {
      opts.unshift(`<option value="${esc(selectedModel)}" selected>${esc(selectedModel)} (自定义)</option>`);
    }
    if (!opts.length) {
      opts.push(`<option value="">（手动输入模型 ID）</option>`);
    }
    return opts.join("");
  }

  function renderBuilderSettings(rolesOnly = false) {
    const cfg = state.builderConfig;
    if (!cfg) return;
    $("inpDefaultCwd").value = cfg.routing?.defaultCwd || "";
    $("inpPaCwd").value = cfg.routing?.paCwd || "";
    if ($("settingsMeta")) {
      $("settingsMeta").textContent = `配置文件：${cfg.configPath || "plugin_data/dsh-monitor/builder-config.json"}`;
    }

    const providers = cfg.providers || [];
    const provOptions = (selectedId, allowEmpty = false) => {
      const items = allowEmpty ? [`<option value="">（不启用回退）</option>`] : [];
      for (const p of providers) {
        const tag = p.enabled ? "" : " [未启用]";
        items.push(`<option value="${esc(p.id)}" ${p.id === selectedId ? "selected" : ""}>${esc(p.displayName || p.id)}${tag}</option>`);
      }
      return items.join("");
    };

    const roleMeta = [
      { key: "builder", title: "Builder（主力执行）" },
      { key: "verifier", title: "Verifier（独立验收）" },
      { key: "scout", title: "Scout（只读调研）" }
    ];
    const efforts = [
      { v: "", l: "default（跟随模型默认）" },
      { v: "off", l: "off" },
      { v: "low", l: "low" },
      { v: "medium", l: "medium" },
      { v: "high", l: "high" },
      { v: "xhigh", l: "xhigh" },
      { v: "max", l: "max" }
    ];
    const perms = ["danger-full-access", "workspace-write", "read-only"];

    $("rolesContainer").innerHTML = roleMeta
      .map(({ key, title }) => {
        const r = cfg.roles?.[key] || {};
        return `<div class="role-card" data-role="${esc(key)}">
          <div class="role-hdr">
            <span class="role-name">${esc(title)}</span>
          </div>
          <div class="form-grid">
            <label class="form-field">
              <span class="form-lbl">主 Provider / 网关</span>
              <select class="form-select" data-rf="provider">${provOptions(r.provider)}</select>
            </label>
            <label class="form-field">
              <span class="form-lbl">预设模型选择</span>
              <select class="form-select" data-rf="modelPreset">${buildModelOptionsHtml(r.provider, r.model)}</select>
            </label>
            <label class="form-field span2">
              <span class="form-lbl">调用模型 ID（可直接手填任意模型名）</span>
              <input class="form-input" data-rf="model" type="text" value="${esc(r.model || "")}" />
            </label>
            <label class="form-field">
              <span class="form-lbl">思考强度</span>
              <select class="form-select" data-rf="effort">
                ${efforts.map((ef) => `<option value="${ef.v}" ${(r.effort || "") === ef.v ? "selected" : ""}>${ef.l}</option>`).join("")}
              </select>
            </label>
            <label class="form-field">
              <span class="form-lbl">超时（秒）</span>
              <input class="form-input" data-rf="timeoutSec" type="number" min="30" max="7200" value="${Number(r.timeoutSec || 600)}" />
            </label>
            <label class="form-field">
              <span class="form-lbl">权限策略</span>
              <select class="form-select" data-rf="permission">
                ${perms.map((pm) => `<option value="${pm}" ${r.permission === pm ? "selected" : ""}>${pm}</option>`).join("")}
              </select>
            </label>
            <label class="form-field">
              <span class="form-lbl">失败回退 Provider</span>
              <select class="form-select" data-rf="fallbackProvider">${provOptions(r.fallbackProvider || "", true)}</select>
            </label>
            <label class="form-field span2">
              <span class="form-lbl">失败回退模型 ID（可选，主网关不可用时自动降级）</span>
              <input class="form-input" data-rf="fallbackModel" type="text" value="${esc(r.fallbackModel || "")}" placeholder="例如 group/deepseek-v4.1-flash 或 deepseek-v4.1-flash-1017" />
            </label>
          </div>
        </div>`;
      })
      .join("");

    const types = [
      { v: "codearts", l: "codearts (DSH 内置)" },
      { v: "openai-completions", l: "openai-completions (Magpie / OpenAI 兼容)" },
      { v: "openai-responses", l: "openai-responses" },
      { v: "anthropic-messages", l: "anthropic-messages" }
    ];

    $("providersContainer").innerHTML = providers
      .map((p, idx) => {
        const isBuiltIn = p.id === "codearts";
        const isGateway = p.type !== "codearts";
        const keyHint = p.hasApiKey
          ? `已内置保存 (${p.apiKeyMasked})，留空则保持不变`
          : p.envKeyConfigured
          ? `环境变量已就绪 (${p.envKeyMasked})，可留空`
          : "留空则读取下方环境变量，或直接在此输入 API Key";
        const st = state.providerTestStatus[p.id];
        const stCls = st ? (st.ok ? "ok" : "err") : "";
        const stText = st?.error || st?.detail || "";
        const importBtn =
          st?.ok && Array.isArray(st.discoveredModels) && st.discoveredModels.length
            ? `<button class="btn" type="button" data-pa="import" data-idx="${idx}">导入 ${st.discoveredModels.length} 个模型</button>`
            : "";

        return `<div class="prov-card" data-pidx="${idx}" data-pid="${esc(p.id)}">
          <div class="prov-hdr">
            <label class="switch-lbl">
              <input type="checkbox" data-pf="enabled" ${p.enabled ? "checked" : ""} />
              <strong style="color:var(--text)">${esc(p.displayName || p.id)}</strong>
              <span style="color:var(--text-dim);font-family:var(--mono)">(${esc(p.id)})</span>
            </label>
            <div style="display:flex;gap:5px">
              <button class="btn" type="button" data-pa="test" data-idx="${idx}">测试连接</button>
              ${importBtn}
              ${isBuiltIn ? "" : `<button class="btn btn-danger" type="button" data-pa="remove" data-idx="${idx}">删除</button>`}
            </div>
          </div>
          <div class="form-grid">
            <label class="form-field">
              <span class="form-lbl">Provider ID</span>
              <input class="form-input" data-pf="id" type="text" value="${esc(p.id)}" ${isBuiltIn ? "readonly" : ""} />
            </label>
            <label class="form-field">
              <span class="form-lbl">显示名称</span>
              <input class="form-input" data-pf="displayName" type="text" value="${esc(p.displayName || "")}" />
            </label>
            <label class="form-field span2">
              <span class="form-lbl">协议类型</span>
              <select class="form-select" data-pf="type" ${isBuiltIn ? "disabled" : ""}>
                ${types.map((t) => `<option value="${t.v}" ${p.type === t.v ? "selected" : ""}>${t.l}</option>`).join("")}
              </select>
            </label>
            ${isGateway ? `
            <label class="form-field span2">
              <span class="form-lbl">网关 Base URL</span>
              <input class="form-input" data-pf="baseURL" type="text" value="${esc(p.baseURL || "")}" placeholder="http://127.0.0.1:3425/v1" />
            </label>
            <label class="form-field">
              <span class="form-lbl">环境变量名 (可选，如 MAGPIE_GATEWAY_KEY)</span>
              <input class="form-input" data-pf="apiKeyEnv" type="text" value="${esc(p.apiKeyEnv || "")}" />
            </label>
            <label class="form-field">
              <span class="form-lbl">直接配置 API Key（本地存储）</span>
              <input class="form-input" data-pf="apiKey" type="password" value="" placeholder="${esc(keyHint)}" autocomplete="off" />
            </label>` : ""}
            <label class="form-field span2">
              <span class="form-lbl">可用模型 ID（每行一个，点击“测试连接”可一键从网关导入）</span>
              <textarea class="form-textarea" data-pf="models">${esc(parseModelsText(p.models).map((m) => m.id).join("\n"))}</textarea>
            </label>
          </div>
          ${stText ? `<div class="prov-status ${stCls}">${esc(stText)}</div>` : ""}
        </div>`;
      })
      .join("");
    $("providersContainer").querySelectorAll('[data-pf="apiKey"]').forEach((input) => {
      const key = providers[input.closest('.prov-card').dataset.pidx].apiKey;
      if (key && key !== "__KEEP__") input.value = key;
    });
  }

  function collectBuilderSettingsFromDom() {
    const prev = state.builderConfig || { providers: [], roles: {}, routing: {} };
    const providers = [];
    document.querySelectorAll("#providersContainer .prov-card").forEach((card) => {
      const idx = Number(card.getAttribute("data-pidx"));
      const old = prev.providers?.[idx] || {};
      const getVal = (sel) => card.querySelector(sel)?.value ?? "";
      const id = (getVal('[data-pf="id"]') || old.id || "").trim();
      if (!id) return;
      const keyInput = getVal('[data-pf="apiKey"]').trim();
      providers.push({
        id,
        displayName: (getVal('[data-pf="displayName"]') || id).trim(),
        type: getVal('[data-pf="type"]') || old.type || "openai-completions",
        enabled: Boolean(card.querySelector('[data-pf="enabled"]')?.checked),
        baseURL: getVal('[data-pf="baseURL"]').trim(),
        apiKeyEnv: getVal('[data-pf="apiKeyEnv"]').trim(),
        apiKey: keyInput || "__KEEP__",
        hasApiKey: old.hasApiKey,
        apiKeyMasked: old.apiKeyMasked,
        envKeyConfigured: old.envKeyConfigured,
        envKeyMasked: old.envKeyMasked,
        models: parseModelsText(getVal('[data-pf="models"]')).map(m => old.models?.find(item => item.id === m.id) || m),
        source: old.source || "user"
      });
    });

    const roles = {};
    document.querySelectorAll("#rolesContainer .role-card").forEach((card) => {
      const key = card.getAttribute("data-role");
      const getVal = (rf) => card.querySelector(`[data-rf="${rf}"]`)?.value ?? "";
      roles[key] = {
        provider: getVal("provider").trim(),
        model: getVal("model").trim(),
        effort: getVal("effort").trim(),
        timeoutSec: Number(getVal("timeoutSec") || 600),
        permission: getVal("permission").trim(),
        fallbackProvider: getVal("fallbackProvider").trim(),
        fallbackModel: getVal("fallbackModel").trim()
      };
    });

    return {
      routing: {
        defaultCwd: $("inpDefaultCwd").value.trim(),
        paCwd: $("inpPaCwd").value.trim()
      },
      roles,
      providers
    };
  }

  async function loadBuilderConfig() {
    try {
      setBanner("正在读取本机配置...");
      const res = await apiFetch("/api/builder-config");
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      state.builderConfig = data.config;
      setBanner("");
      renderBuilderSettings();
    } catch (err) {
      setBanner(`读取设置失败：${err?.message || String(err)}`, "err");
    }
  }

  $("btnSettings")?.addEventListener("click", () => {
    state.viewMode = state.viewMode === "settings" ? "monitor" : "settings";
    syncMonitorSettingsVisibility();
    if (state.viewMode === "settings") {
      void loadBuilderConfig();
    }
  });

  $("rolesContainer")?.addEventListener("change", (e) => {
    const t = e.target;
    const card = t.closest(".role-card");
    if (!card) return;
    const rf = t.getAttribute("data-rf");
    if (rf === "provider") {
      const pid = t.value;
      const presetSel = card.querySelector('[data-rf="modelPreset"]');
      const modelInp = card.querySelector('[data-rf="model"]');
      const prov = (state.builderConfig?.providers || []).find((p) => p.id === pid);
      const firstModel = prov?.models?.[0]?.id || "";
      if (presetSel) presetSel.innerHTML = buildModelOptionsHtml(pid, firstModel);
      if (modelInp) modelInp.value = firstModel;
    } else if (rf === "fallbackProvider") {
      card.querySelector('[data-rf="fallbackModel"]').value = "";
    } else if (rf === "model") {
      const pid = card.querySelector('[data-rf="provider"]').value;
      card.querySelector('[data-rf="modelPreset"]').innerHTML = buildModelOptionsHtml(pid, t.value.trim());
    } else if (rf === "modelPreset") {
      const modelInp = card.querySelector('[data-rf="model"]');
      if (modelInp && t.value) modelInp.value = t.value;
    }
  });

  $("providersContainer").addEventListener("change", ({ target }) => {
    const field = target.dataset.pf;
    const card = target.closest('.prov-card');
    if (!card) return;
    const oldId = card.dataset.pid;
    if (["id", "type", "baseURL", "apiKeyEnv", "apiKey"].includes(field)) {
      delete state.providerTestStatus[oldId];
      card.querySelector('.prov-status')?.remove();
      card.querySelector('[data-pa="import"]')?.remove();
    }
    if (field === "id") {
      const id = target.value.trim();
      if (!/^[a-zA-Z0-9_-]+$/.test(id) || state.builderConfig.providers.some(p => p.id === id && id !== oldId)) {
        target.value = oldId;
        return setBanner("网关 ID 无效或重复", "err");
      }
      for (const opt of $("rolesContainer").querySelectorAll('[data-rf="provider"] option, [data-rf="fallbackProvider"] option')) {
        if (opt.value === oldId) opt.value = id;
      }
      card.dataset.pid = id;
    }
    if (["id", "models", "displayName", "enabled", "type"].includes(field)) {
      state.builderConfig = { ...state.builderConfig, ...collectBuilderSettingsFromDom() };
      renderBuilderSettings(true);
    }
  });

  $("providersContainer")?.addEventListener("click", async (e) => {
    const btn = e.target.closest("button[data-pa]");
    if (!btn) return;
    const action = btn.getAttribute("data-pa");
    const idx = Number(btn.getAttribute("data-idx"));
    const draft = collectBuilderSettingsFromDom();
    state.builderConfig = { ...state.builderConfig, ...draft };

    if (action === "remove") {
      const removed = state.builderConfig.providers[idx];
      state.builderConfig.providers.splice(idx, 1);
      const validIds = new Set(state.builderConfig.providers.map((p) => p.id));
      const fallbackFirst = state.builderConfig.providers[0]?.id || "";
      Object.values(state.builderConfig.roles || {}).forEach((r) => {
        if (r.provider && !validIds.has(r.provider)) {
          r.provider = fallbackFirst;
          r.model = state.builderConfig.providers[0]?.models[0]?.id || "";
        }
        if (r.fallbackProvider && !validIds.has(r.fallbackProvider)) {
          r.fallbackProvider = "";
          r.fallbackModel = "";
        }
      });
      renderBuilderSettings();
      setBanner(`已从列表移除 ${removed?.displayName || removed?.id || "网关"}（请点击右上角“保存配置”生效）`, "ok");
      return;
    }

    if (action === "import") {
      const prov = state.builderConfig.providers[idx];
      const st = state.providerTestStatus[prov?.id];
      if (prov && Array.isArray(st?.discoveredModels) && st.discoveredModels.length) {
        const existing = new Set((prov.models || []).map((m) => (typeof m === "string" ? m : m.id)));
        for (const mid of st.discoveredModels) existing.add(mid);
        prov.models = Array.from(existing).map(id => prov.models.find(m => m.id === id) || { id, name: id });
        renderBuilderSettings();
        setBanner(`已导入 ${st.discoveredModels.length} 个模型到 ${prov.displayName || prov.id}（请点击“保存配置”生效）`, "ok");
      }
      return;
    }

    if (action === "test") {
      const prov = draft.providers[idx];
      if (!prov) return;
      const pending = { ok: true, detail: "正在测试连接..." };
      state.providerTestStatus[prov.id] = pending;
      let result;
      renderBuilderSettings();
      try {
        const res = await apiPost("/api/builder-test", {
          providerId: prov.id,
          type: prov.type,
          baseURL: prov.baseURL,
          apiKeyEnv: prov.apiKeyEnv,
          apiKey: prov.apiKey
        });
        result = await res.json();
      } catch (err) {
        result = { ok: false, error: err?.message || String(err) };
      }
      if (state.providerTestStatus[prov.id] !== pending) return;
      const current = collectBuilderSettingsFromDom();
      const live = current.providers.find(p => p.id === prov.id);
      delete state.providerTestStatus[prov.id];
      if (!live) return;
      if (["type", "baseURL", "apiKeyEnv", "apiKey"].every(k => live[k] === prov[k])) {
        state.providerTestStatus[prov.id] = result;
      }
      state.builderConfig = { ...state.builderConfig, ...current };
      renderBuilderSettings();
    }
  });

  $("btnAddProvider")?.addEventListener("click", () => {
    const draft = collectBuilderSettingsFromDom();
    state.builderConfig = { ...state.builderConfig, ...draft };
    let n = state.builderConfig.providers.length + 1;
    while (draft.providers.some(p => p.id === `gateway-${n}`)) n++;
    state.builderConfig.providers.push({
      id: `gateway-${n}`,
      displayName: `自定义网关 ${n}`,
      type: "openai-completions",
      enabled: true,
      baseURL: "http://127.0.0.1:3425/v1",
      apiKeyEnv: "",
      hasApiKey: false,
      models: [{ id: "deepseek-v4.1-flash", name: "deepseek-v4.1-flash" }]
    });
    renderBuilderSettings();
  });

  $("btnDiscoverLocal")?.addEventListener("click", async () => {
    try {
      setBanner("正在扫描本机 ~/.dsh 配置...");
      const res = await apiPost("/api/builder-discover", {});
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "扫描失败");
      const draft = collectBuilderSettingsFromDom();
      const byId = new Map((draft.providers || []).map((p) => [p.id, p]));
      let added = 0;
      for (const p of data.providers || []) {
        if (!byId.has(p.id)) {
          byId.set(p.id, p);
          added++;
        } else {
          const cur = byId.get(p.id);
          if ((!cur.models || !cur.models.length) && p.models?.length) cur.models = p.models;
          if (!cur.baseURL && p.baseURL) cur.baseURL = p.baseURL;
          if (!cur.apiKeyEnv && p.apiKeyEnv) cur.apiKeyEnv = p.apiKeyEnv;
        }
      }
      state.builderConfig = { ...state.builderConfig, ...draft, providers: Array.from(byId.values()) };
      renderBuilderSettings();
      setBanner(`扫描完成：共发现 ${(data.providers || []).length} 个本机 Provider（新增 ${added} 个），请点击“保存配置”。`, "ok");
    } catch (err) {
      setBanner(`扫描失败：${err?.message || String(err)}`, "err");
    }
  });

  $("btnSaveSettings")?.addEventListener("click", async () => {
    try {
      const payload = collectBuilderSettingsFromDom();
      const res = await apiPost("/api/builder-config", payload);
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      state.builderConfig = data.config;
      renderBuilderSettings();
      setBanner("设置已保存并实时生效，后续 dispatch 调度将自动按此配置运行。", "ok");
    } catch (err) {
      setBanner(`保存失败：${err?.message || String(err)}`, "err");
    }
  });

  $("btnTheme").addEventListener("click", () => {
    const next =
      document.documentElement.dataset.theme === "light" ? "dark" : "light";
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem("dsh_monitor_theme", next);
    } catch {}
  });

  $("btnRefresh").addEventListener("click", () => {
    state.lastDetailSig = "";
    void fetchAllOnce(true);
  });

  $("todoHdr").addEventListener("click", () => {
    state.todoCollapsed = !state.todoCollapsed;
    $("todoList").classList.toggle("collapsed", state.todoCollapsed);
  });

  document.querySelectorAll(".tab[data-filter]").forEach((tab) => {
    tab.addEventListener("click", () => {
      document
        .querySelectorAll(".tab[data-filter]")
        .forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      state.filter = tab.getAttribute("data-filter") || "all";
      renderDetail();
    });
  });

  $("searchInput").addEventListener("input", (e) => {
    state.search = e.target.value || "";
    renderDetail();
  });

  // Boot: immediate fetch first paint, then SSE + fallback poll
  void fetchAllOnce(true).then(() => {
    connectSse();
    startFallbackPoller();
  });
})();
