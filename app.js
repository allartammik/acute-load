(() => {
  const STORAGE_KEY = "acute_load_planner_v4";

  const DEFAULT_PRESETS = [
    { id: "p1", name: "Jalutuskäik", load: 15 },
    { id: "p2", name: "Jõud", load: 65 },
    { id: "p3", name: "Ratas", load: 115 },
    { id: "p4", name: "Padel", load: 250 },
  ];

  const WEEKDAYS_ET = ["P", "E", "T", "K", "N", "R", "L"];

  const defaultState = () => ({
    baselineAcute: 700,
    baselineChronic: 500,
    daysCount: 10,
    settings: {
      acuteDecay: 0.842,
      chronicDecay: 0.965,
      chronicLoadWeight: 0.2,
      targetMaxRatio: 1.3,
    },
    presets: [...DEFAULT_PRESETS],
    days: {}, // keyed by YYYY-MM-DD: { load: number, locked: boolean, workouts: [{name, load}] }
  });

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const parsed = JSON.parse(raw);
      const base = defaultState();
      const todayKey = formatDateKey(getTodayLocal());
      const cleanedDays = {};
      if (parsed.days && typeof parsed.days === "object") {
        Object.keys(parsed.days).forEach((key) => {
          if (key >= todayKey) {
            cleanedDays[key] = parsed.days[key];
          }
        });
      }
      return {
        ...base,
        ...parsed,
        settings: { ...base.settings, ...(parsed.settings || {}) },
        presets: Array.isArray(parsed.presets) && parsed.presets.length ? parsed.presets : base.presets,
        days: cleanedDays,
      };
    } catch {
      return defaultState();
    }
  }

  let state = loadState();
  let activePopoverDayKey = null;

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Ignore storage quota errors
    }
  }

  // Date helpers
  function getTodayLocal() {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  }

  function addDays(date, offset) {
    const d = new Date(date);
    d.setDate(d.getDate() + offset);
    return d;
  }

  function formatDateKey(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function formatDisplayDate(date) {
    const d = String(date.getDate()).padStart(2, "0");
    const m = String(date.getMonth() + 1).padStart(2, "0");
    return `${d}.${m}`;
  }

  function getDayRecord(dateKey) {
    if (!state.days[dateKey]) {
      state.days[dateKey] = { load: 0, locked: false, workouts: [] };
    }
    return state.days[dateKey];
  }

  function getVisibleDays() {
    const today = getTodayLocal();
    const list = [];
    for (let i = 0; i < state.daysCount; i++) {
      const date = addDays(today, i);
      const key = formatDateKey(date);
      const dow = date.getDay(); // 0=P, 6=L
      list.push({
        index: i,
        date,
        key,
        dow,
        weekdayShort: WEEKDAYS_ET[dow],
        isToday: i === 0,
        isTomorrow: i === 1,
        isWeekend: dow === 0 || dow === 6,
        isSaturday: dow === 6,
        record: getDayRecord(key),
      });
    }
    return list;
  }

  // Calibrated Garmin Decay Model
  function simulateLoads(loads) {
    const acuteDecay = Math.min(0.99, Math.max(0.5, Number(state.settings.acuteDecay) || 0.842));
    const chronicDecay = Math.min(0.995, Math.max(0.8, Number(state.settings.chronicDecay) || 0.965));
    const chronicWeight = Math.min(0.5, Math.max(0.05, Number(state.settings.chronicLoadWeight) || 0.2));

    const results = [];
    let acute = Math.max(0, Number(state.baselineAcute) || 0);
    let chronic = Math.max(1, Number(state.baselineChronic) || 1);

    for (let i = 0; i < loads.length; i++) {
      const load = Math.max(0, Number(loads[i]) || 0);
      if (i === 0) {
        // Day 0 is "remaining load today" on top of current Garmin baseline
        if (load > 0) {
          acute = acute + load;
          chronic = chronic + chronicWeight * load;
        }
      } else {
        acute = acute * acuteDecay + load;
        chronic = chronic * chronicDecay + chronicWeight * load;
      }
      const ratio = chronic > 0 ? acute / chronic : 0;
      results.push({ acute, chronic, ratio, load });
    }
    return results;
  }

  function computeProjections(visibleDays) {
    const loads = visibleDays.map((d) => d.record.load);
    return simulateLoads(loads);
  }

  function computeMaxBudget(visibleDays, targetIndex) {
    const targetRatio = Number(state.settings.targetMaxRatio) || 1.3;
    const baseLoads = visibleDays.map((d) => d.record.load);

    // Check if current baseline already exceeds target on day 0
    if (targetIndex === 0) {
      const baseRatio = state.baselineChronic > 0 ? state.baselineAcute / state.baselineChronic : 0;
      if (baseRatio > targetRatio) return 0;
    }

    const isFeasible = (candidateLoad) => {
      const testLoads = [...baseLoads];
      testLoads[targetIndex] = candidateLoad;
      const sim = simulateLoads(testLoads);
      if (sim[targetIndex].ratio > targetRatio) return false;
      for (let k = targetIndex + 1; k < visibleDays.length; k++) {
        if (visibleDays[k].record.locked && sim[k].ratio > targetRatio) {
          return false;
        }
      }
      return true;
    };

    if (!isFeasible(0)) return 0;

    let low = 0;
    let high = 400;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (isFeasible(mid)) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    return low;
  }

  function getZoneClass(ratio) {
    if (ratio < 0.8) return "zone-low";
    if (ratio <= 1.3) return "zone-opt";
    if (ratio <= 1.5) return "zone-high";
    return "zone-over";
  }

  function getZoneLabel(ratio) {
    if (ratio < 0.8) return "Alakoormus";
    if (ratio <= 1.3) return "Optimaalne";
    if (ratio <= 1.5) return "Kõrge";
    return "Ülekoormus";
  }

  // DOM Elements
  const inputAcute = document.getElementById("input-acute");
  const inputChronic = document.getElementById("input-chronic");
  const currentRatioBadge = document.getElementById("current-ratio-badge");
  const plannerGrid = document.getElementById("planner-grid");
  const chartSvg = document.getElementById("load-chart");
  const chartContainer = document.getElementById("chart-container");
  const chartHoverInfo = document.getElementById("chart-hover-info");
  const chartLegend = document.getElementById("chart-legend");
  const workoutPopover = document.getElementById("workout-popover");

  // Render Top Bar
  function renderTopBar() {
    inputAcute.value = state.baselineAcute;
    inputChronic.value = state.baselineChronic;
    const ratio = state.baselineChronic > 0 ? state.baselineAcute / state.baselineChronic : 0;
    currentRatioBadge.textContent = ratio.toFixed(2);
    currentRatioBadge.className = `ratio-pill ${getZoneClass(ratio)}`;
  }

  // Render SVG Chart
  function renderChart(visibleDays, projections) {
    const width = chartContainer.clientWidth || 700;
    const height = chartContainer.clientHeight || 180;
    const padTop = 22;
    const padBottom = 22;
    const plotH = Math.max(40, height - padTop - padBottom);
    const n = visibleDays.length;
    const colW = width / n;

    chartSvg.setAttribute("viewBox", `0 0 ${width} ${height}`);

    const xFor = (i) => ((i + 0.5) / n) * width;

    chartLegend.style.display = "flex";
    const maxRatio = Math.max(1.7, ...projections.map((p) => p.ratio + 0.18));
    const minRatio = 0.4;
    const yFor = (val) => {
      const clamped = Math.max(minRatio, Math.min(maxRatio, val));
      return padTop + ((maxRatio - clamped) / (maxRatio - minRatio)) * plotH;
    };

    const y15 = yFor(1.5);
    const y13 = yFor(1.3);
    const y08 = yFor(0.8);
    const yBottom = padTop + plotH;

    let svg = `
      <rect x="0" y="${padTop}" width="${width}" height="${Math.max(0, y15 - padTop)}" fill="rgba(220,38,38,0.08)" />
      <rect x="0" y="${y15}" width="${width}" height="${Math.max(0, y13 - y15)}" fill="rgba(217,119,6,0.09)" />
      <rect x="0" y="${y13}" width="${width}" height="${Math.max(0, y08 - y13)}" fill="rgba(22,163,74,0.09)" />
      <rect x="0" y="${y08}" width="${width}" height="${Math.max(0, yBottom - y08)}" fill="rgba(100,116,139,0.07)" />

      <line x1="0" y1="${y15}" x2="${width}" y2="${y15}" stroke="#dc2626" stroke-dasharray="4 4" stroke-opacity="0.45" />
      <line x1="0" y1="${y13}" x2="${width}" y2="${y13}" stroke="#16a34a" stroke-dasharray="4 4" stroke-opacity="0.5" />
      <line x1="0" y1="${y08}" x2="${width}" y2="${y08}" stroke="#64748b" stroke-dasharray="4 4" stroke-opacity="0.4" />

      <text x="4" y="${y15 - 3}" font-size="10" fill="#dc2626" font-weight="600">1.5</text>
      <text x="4" y="${y13 - 3}" font-size="10" fill="#16a34a" font-weight="600">1.3</text>
      <text x="4" y="${y08 - 3}" font-size="10" fill="#64748b" font-weight="600">0.8</text>
    `;

    // Weekend subtle vertical columns
    visibleDays.forEach((day, i) => {
      if (day.isWeekend) {
        svg += `<rect x="${i * colW}" y="${padTop}" width="${colW}" height="${plotH}" fill="rgba(15,23,42,0.03)" />`;
      }
    });

    const points = projections.map((p, i) => `${xFor(i).toFixed(1)},${yFor(p.ratio).toFixed(1)}`).join(" ");
    svg += `<polyline fill="none" stroke="#1e293b" stroke-width="2.2" points="${points}" />`;

    // Chronic Load dashed trend line on the same proportional scale (relative to baseline Chronic = 1.0)
    const baseChronic = Math.max(1, Number(state.baselineChronic) || 1);
    const chronicPts = projections.map((p, i) => `${xFor(i).toFixed(1)},${yFor(p.chronic / baseChronic).toFixed(1)}`).join(" ");
    svg += `<polyline fill="none" stroke="#3b82f6" stroke-width="1.8" stroke-dasharray="5 3" stroke-opacity="0.75" points="${chronicPts}" />`;

    const isCompactLabels = colW < 52;
    const labelFontSize = isCompactLabels ? 8.5 : 10;

    projections.forEach((p, i) => {
      const cx = xFor(i);
      const cy = yFor(p.ratio);
      const day = visibleDays[i];
      const color =
        p.ratio < 0.8 ? "#64748b" : p.ratio <= 1.3 ? "#16a34a" : p.ratio <= 1.5 ? "#d97706" : "#dc2626";

      if (day.record.locked) {
        svg += `<circle cx="${cx}" cy="${cy}" r="7.5" fill="none" stroke="#f59e0b" stroke-width="2" />`;
      }
      svg += `<circle class="chart-pt" data-idx="${i}" cx="${cx}" cy="${cy}" r="4.8" fill="${color}" stroke="#ffffff" stroke-width="1.5" style="cursor:pointer" />`;

      const placeBelow = cy < padTop + 18;
      const labelY = placeBelow ? cy + 16 : cy - 10;
      const acLabel = `${Math.round(p.acute)}/${Math.round(p.chronic)}`;
      svg += `<text x="${cx}" y="${labelY}" text-anchor="middle" font-size="${labelFontSize}" font-weight="600" fill="#334155" style="pointer-events:none">${acLabel}</text>`;

      svg += `<text x="${cx}" y="${height - 5}" text-anchor="middle" font-size="10" font-weight="${day.isToday ? "700" : "500"}" fill="${day.isToday ? "#2563eb" : "#64748b"}">${day.weekdayShort}</text>`;
    });

    chartSvg.innerHTML = svg;

    // Bind hover info
    chartSvg.querySelectorAll(".chart-pt").forEach((el) => {
      el.addEventListener("mouseenter", () => {
        const idx = Number(el.dataset.idx);
        const day = visibleDays[idx];
        const p = projections[idx];
        chartHoverInfo.textContent = `${day.weekdayShort} ${formatDisplayDate(day.date)}: Ratio ${p.ratio.toFixed(2)} (${getZoneLabel(p.ratio)}) · Acute ${Math.round(p.acute)} · Chronic ${Math.round(p.chronic)}`;
      });
    });
  }

  // Render Planner Grid (Full structural render)
  function renderGrid() {
    const visibleDays = getVisibleDays();
    const projections = computeProjections(visibleDays);
    plannerGrid.style.setProperty("--days-count", String(state.daysCount));

    plannerGrid.innerHTML = visibleDays
      .map((day, idx) => {
        const proj = projections[idx];
        const ratioClass = getZoneClass(proj.ratio);
        const maxBudget = day.record.locked ? null : computeMaxBudget(visibleDays, idx);

        const classes = ["day-card"];
        if (day.isWeekend) classes.push("is-weekend");
        if (day.isSaturday && idx > 0) classes.push("weekend-start");
        if (day.isToday) classes.push("is-today");
        if (day.record.locked) classes.push("is-locked");

        const workoutsHtml = day.record.workouts
          .map(
            (w, wIdx) => `
            <div class="workout-chip">
              <span title="${escapeHtml(w.name)} (${w.load})">${escapeHtml(w.name)} · ${w.load}</span>
              <button type="button" class="remove-workout-btn" data-key="${day.key}" data-widx="${wIdx}" aria-label="Eemalda">×</button>
            </div>
          `
          )
          .join("");

        let budgetText = "";
        let budgetClass = "budget-hint";
        if (day.record.locked) {
          budgetText = "Ankur (lukus)";
        } else if (maxBudget === 0) {
          budgetText = "Max: 0";
          budgetClass += " zero";
        } else {
          budgetText = `Max: ${maxBudget}`;
          if (maxBudget < 60) budgetClass += " tight";
        }

        const dayTitle = `${day.weekdayShort} ${formatDisplayDate(day.date)}`;

        const subLabel = day.isToday ? "Veel täna" : "";

        return `
          <article class="${classes.join(" ")}" data-day-key="${day.key}" data-day-idx="${idx}">
            <div class="day-header">
              <div class="day-date-group">
                <div class="day-name">${dayTitle}</div>
                <div class="day-sub">${subLabel}</div>
              </div>
              <div class="day-header-right">
                <button type="button" class="lock-btn ${day.record.locked ? "locked" : ""}" data-key="${day.key}" title="Lukusta ankrutrenn">
                  ${day.record.locked ? "🔒" : "🔓"}
                </button>
                <span class="ratio-pill ${ratioClass}" data-ratio-pill="${day.key}">${proj.ratio.toFixed(2)}</span>
              </div>
            </div>

            <div class="day-workouts">
              ${workoutsHtml}
            </div>

            <div class="day-load-control">
              <div class="load-number-row">
                <input type="number" class="load-value-input" data-key="${day.key}" min="0" max="600" step="5" value="${day.record.load}" aria-label="Päeva koormus" />
                <button type="button" class="add-workout-btn" data-key="${day.key}">+ Trenn</button>
              </div>
              <input type="range" class="load-slider" data-key="${day.key}" min="0" max="300" step="5" value="${Math.min(300, day.record.load)}" aria-label="Koormuse slaider" />
            </div>

            <div class="day-footer">
              <span class="${budgetClass}" data-budget="${day.key}">${budgetText}</span>
              ${
                day.record.load > 0
                  ? `<button type="button" class="ics-btn" data-ics-key="${day.key}" title="Lisa kalendrisse (.ics)">📅</button>`
                  : `<span></span>`
              }
            </div>
          </article>
        `;
      })
      .join("");

    renderChart(visibleDays, projections);
    bindGridEvents();
  }

  // Fast in-place update while dragging slider (avoids losing slider focus)
  function updateLiveCalculations() {
    const visibleDays = getVisibleDays();
    const projections = computeProjections(visibleDays);

    visibleDays.forEach((day, idx) => {
      const proj = projections[idx];
      const pill = plannerGrid.querySelector(`[data-ratio-pill="${day.key}"]`);
      if (pill) {
        pill.textContent = proj.ratio.toFixed(2);
        pill.className = `ratio-pill ${getZoneClass(proj.ratio)}`;
      }
      const budgetEl = plannerGrid.querySelector(`[data-budget="${day.key}"]`);
      if (budgetEl && !day.record.locked) {
        const maxBudget = computeMaxBudget(visibleDays, idx);
        budgetEl.textContent = `Max: ${maxBudget}`;
        budgetEl.className = `budget-hint${maxBudget === 0 ? " zero" : maxBudget < 60 ? " tight" : ""}`;
      }
    });

    renderChart(visibleDays, projections);
  }

  function bindGridEvents() {
    plannerGrid.querySelectorAll(".load-slider").forEach((slider) => {
      slider.addEventListener("input", (e) => {
        const key = e.target.dataset.key;
        const val = Math.max(0, Number(e.target.value) || 0);
        const rec = getDayRecord(key);
        rec.load = val;
        const numInput = plannerGrid.querySelector(`.load-value-input[data-key="${key}"]`);
        if (numInput) numInput.value = val;
        saveState();
        updateLiveCalculations();
      });
      slider.addEventListener("change", () => {
        // Re-render on release to show/hide calendar icon cleanly
        renderGrid();
      });
    });

    plannerGrid.querySelectorAll(".load-value-input").forEach((input) => {
      input.addEventListener("input", (e) => {
        const key = e.target.dataset.key;
        const val = Math.max(0, Number(e.target.value) || 0);
        const rec = getDayRecord(key);
        rec.load = val;
        const slider = plannerGrid.querySelector(`.load-slider[data-key="${key}"]`);
        if (slider) slider.value = Math.min(300, val);
        saveState();
        updateLiveCalculations();
      });
      input.addEventListener("change", () => renderGrid());
    });

    plannerGrid.querySelectorAll(".lock-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const rec = getDayRecord(btn.dataset.key);
        rec.locked = !rec.locked;
        saveState();
        renderGrid();
      });
    });

    plannerGrid.querySelectorAll(".remove-workout-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.key;
        const wIdx = Number(btn.dataset.widx);
        const rec = getDayRecord(key);
        const removed = rec.workouts.splice(wIdx, 1)[0];
        if (removed) {
          rec.load = Math.max(0, rec.load - removed.load);
        }
        saveState();
        renderGrid();
      });
    });

    plannerGrid.querySelectorAll(".add-workout-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        openWorkoutPopover(btn.dataset.key, btn);
      });
    });

    plannerGrid.querySelectorAll(".ics-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        exportSingleDayICS(btn.dataset.icsKey);
      });
    });
  }

  // Workout Popover
  function openWorkoutPopover(dayKey, anchorEl) {
    activePopoverDayKey = dayKey;
    const listEl = document.getElementById("popover-presets");
    listEl.innerHTML = state.presets
      .map(
        (p) => `
        <button type="button" class="preset-pick-btn" data-name="${escapeHtml(p.name)}" data-load="${p.load}">
          <span>${escapeHtml(p.name)}</span>
          <span>+${p.load}</span>
        </button>
      `
      )
      .join("");

    listEl.querySelectorAll(".preset-pick-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        addWorkoutToDay(activePopoverDayKey, btn.dataset.name, Number(btn.dataset.load));
        closeWorkoutPopover();
      });
    });

    workoutPopover.classList.remove("hidden");

    const rect = anchorEl.getBoundingClientRect();
    const popW = 240;
    const left = Math.min(window.innerWidth - popW - 12, Math.max(12, rect.left));
    const top = Math.min(window.innerHeight - 280, rect.bottom + 6);
    workoutPopover.style.left = `${left}px`;
    workoutPopover.style.top = `${Math.max(12, top)}px`;
  }

  function closeWorkoutPopover() {
    workoutPopover.classList.add("hidden");
    activePopoverDayKey = null;
  }

  function addWorkoutToDay(dayKey, name, load) {
    if (!dayKey || !load || load <= 0) return;
    const rec = getDayRecord(dayKey);
    rec.workouts.push({ name: name || "Trenn", load });
    rec.load += load;
    saveState();
    renderGrid();
  }

  // ICS Export
  function buildICSEvent(day, proj) {
    const pad = (n) => String(n).padStart(2, "0");
    const y = day.date.getFullYear();
    const m = pad(day.date.getMonth() + 1);
    const d = pad(day.date.getDate());
    const dtStart = `${y}${m}${d}T180000`;
    const dtEnd = `${y}${m}${d}T190000`;

    const names = day.record.workouts.map((w) => `${w.name} (~${w.load})`).join(" + ");
    const summary = names ? `Trenn: ${names}` : `Planeeritud trenn (Load ~${day.record.load})`;
    const description = `Planeeritud koormus: ${day.record.load}\\nPrognoositud Load Ratio: ${proj.ratio.toFixed(2)} (${getZoneLabel(proj.ratio)})`;

    return [
      "BEGIN:VEVENT",
      `UID:${day.key}-${day.record.load}@acuteload.local`,
      `DTSTAMP:${y}${m}${d}T090000Z`,
      `DTSTART:${dtStart}`,
      `DTEND:${dtEnd}`,
      `SUMMARY:${summary}`,
      `DESCRIPTION:${description}`,
      "END:VEVENT",
    ].join("\r\n");
  }

  function downloadICS(filename, events) {
    if (!events.length) return;
    const content = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//AcuteLoadPlanner//ET",
      ...events,
      "END:VCALENDAR",
    ].join("\r\n");

    const blob = new Blob([content], { type: "text/calendar;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function exportSingleDayICS(dayKey) {
    const visibleDays = getVisibleDays();
    const projections = computeProjections(visibleDays);
    const idx = visibleDays.findIndex((d) => d.key === dayKey);
    if (idx === -1) return;
    const ev = buildICSEvent(visibleDays[idx], projections[idx]);
    downloadICS(`trenn-${dayKey}.ics`, [ev]);
  }

  function exportAllICS() {
    const visibleDays = getVisibleDays();
    const projections = computeProjections(visibleDays);
    const events = visibleDays
      .map((day, idx) => (day.record.load > 0 ? buildICSEvent(day, projections[idx]) : null))
      .filter(Boolean);
    if (!events.length) {
      alert("Ühtegi trenni pole veel planeeritud.");
      return;
    }
    downloadICS("treeningplaan.ics", events);
  }

  // Settings Modal
  function renderSettingsModal() {
    const list = document.getElementById("presets-list");
    list.innerHTML = state.presets
      .map(
        (p, idx) => `
        <div class="preset-row">
          <span><strong>${escapeHtml(p.name)}</strong> · Load ${p.load}</span>
          <button type="button" class="btn btn-ghost delete-preset-btn" data-idx="${idx}">Kustuta</button>
        </div>
      `
      )
      .join("");

    list.querySelectorAll(".delete-preset-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.presets.splice(Number(btn.dataset.idx), 1);
        saveState();
        renderSettingsModal();
      });
    });

    document.getElementById("setting-acute-decay").value = state.settings.acuteDecay;
    document.getElementById("setting-chronic-weight").value = state.settings.chronicLoadWeight;
    document.getElementById("setting-target-ratio").value = state.settings.targetMaxRatio;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Global Event Listeners
  inputAcute.addEventListener("input", () => {
    state.baselineAcute = Math.max(0, Number(inputAcute.value) || 0);
    saveState();
    renderTopBar();
    updateLiveCalculations();
  });

  inputChronic.addEventListener("input", () => {
    state.baselineChronic = Math.max(1, Number(inputChronic.value) || 1);
    saveState();
    renderTopBar();
    updateLiveCalculations();
  });

  document.getElementById("btn-reset-unlocked").addEventListener("click", () => {
    const visibleDays = getVisibleDays();
    visibleDays.forEach((day) => {
      if (!day.record.locked) {
        day.record.load = 0;
        day.record.workouts = [];
      }
    });
    saveState();
    renderGrid();
  });

  document.getElementById("btn-export-all").addEventListener("click", exportAllICS);

  document.getElementById("popover-close").addEventListener("click", closeWorkoutPopover);
  document.getElementById("btn-add-custom").addEventListener("click", () => {
    const name = document.getElementById("custom-workout-name").value.trim() || "Trenn";
    const load = Number(document.getElementById("custom-workout-load").value) || 0;
    if (load > 0) {
      addWorkoutToDay(activePopoverDayKey, name, load);
      document.getElementById("custom-workout-name").value = "";
      document.getElementById("custom-workout-load").value = "";
      closeWorkoutPopover();
    }
  });

  document.addEventListener("click", (e) => {
    if (!workoutPopover.classList.contains("hidden") && !workoutPopover.contains(e.target)) {
      closeWorkoutPopover();
    }
  });

  // Modals
  document.getElementById("btn-settings").addEventListener("click", () => {
    renderSettingsModal();
    document.getElementById("settings-modal").classList.remove("hidden");
  });

  document.getElementById("btn-garmin-sync").addEventListener("click", () => {
    document.getElementById("garmin-modal").classList.remove("hidden");
  });

  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.getElementById(btn.dataset.closeModal).classList.add("hidden");
    });
  });

  document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) backdrop.classList.add("hidden");
    });
  });

  document.getElementById("btn-add-preset").addEventListener("click", () => {
    const nameEl = document.getElementById("new-preset-name");
    const loadEl = document.getElementById("new-preset-load");
    const name = nameEl.value.trim();
    const load = Number(loadEl.value) || 0;
    if (name && load > 0) {
      state.presets.push({ id: `p-${Date.now()}`, name, load });
      nameEl.value = "";
      loadEl.value = "";
      saveState();
      renderSettingsModal();
    }
  });

  ["setting-acute-decay", "setting-chronic-weight", "setting-target-ratio"].forEach((id) => {
    document.getElementById(id).addEventListener("change", () => {
      state.settings.acuteDecay = Math.min(0.99, Math.max(0.5, Number(document.getElementById("setting-acute-decay").value) || 0.842));
      state.settings.chronicLoadWeight = Math.min(0.5, Math.max(0.05, Number(document.getElementById("setting-chronic-weight").value) || 0.2));
      state.settings.targetMaxRatio = Math.max(1.0, Number(document.getElementById("setting-target-ratio").value) || 1.3);
      saveState();
      renderGrid();
    });
  });

  document.querySelectorAll(".scenario-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.baselineAcute = Number(btn.dataset.acute);
      state.baselineChronic = Number(btn.dataset.chronic);
      saveState();
      renderTopBar();
      renderGrid();
      document.getElementById("garmin-modal").classList.add("hidden");
    });
  });

  window.addEventListener("resize", () => {
    const visibleDays = getVisibleDays();
    renderChart(visibleDays, computeProjections(visibleDays));
  });

  // Initial Render
  renderTopBar();
  renderGrid();
})();
