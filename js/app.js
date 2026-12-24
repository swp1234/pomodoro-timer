// Focus timer. The end time is stored, so closing the page or a sleeping tab never stops the count.
// Tasks and the log stay in this browser: they are not in the address, the shared text or any event.
(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const t = key => i18n.t(key);
  const root = document.documentElement;
  const MINUTE = 60000;
  const read = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch (_) { return fallback; } };
  const write = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch (_) { /* storage is off */ } };

  const sent = new Set();
  function track(name, detail = {}) {
    if (sent.has(name) || typeof gtag !== "function") return;
    sent.add(name);
    gtag("event", name, { app_name: "pomodoro-timer", app_language: i18n.currentLang, ...detail });
  }

  const LIMITS = { work: [1, 180], rest: [1, 60], long: [1, 90], cycle: [2, 10] };
  const FLAGS = ["sound", "auto", "awake", "notify"];
  const old = read("pomodoroSettings", {});
  const set = {
    work: 25, rest: 5, long: 15, cycle: 4, sound: true, auto: false, awake: true, notify: false,
    ...(old.workTime ? { work: old.workTime / 60, rest: old.breakTime / 60, long: old.longBreakTime / 60, cycle: old.cycleCount, sound: old.soundEnabled !== false } : {}),
    ...read("pomodoro_set_v2", {})
  };
  for (const [key, [low, high]] of Object.entries(LIMITS)) set[key] = Math.min(high, Math.max(low, Math.round(Number(set[key])) || low));

  // mode: focus | rest. step: ready | run | pause | done.
  const fresh = () => ({ mode: "focus", step: "ready", length: set.work * MINUTE, end: 0, left: set.work * MINUTE, round: 0, task: "" });
  let state = { ...fresh(), ...read("pomodoro_state_v2", {}) };
  let log = read("pomodoro_log_v2", null) || importOldLog();
  const save = () => write("pomodoro_state_v2", state);

  function importOldLog() {
    const found = [];
    for (let i = 6; i >= 0; i -= 1) {
      const day = new Date(Date.now() - i * 86400000);
      const count = Math.min(20, read(`stats-${day.toISOString().slice(0, 10)}`, {}).count || 0);
      for (let n = 0; n < count; n += 1) found.push({ at: day.getTime(), m: set.work, full: true, task: "" });
    }
    return found;
  }
  function addLog(minutes, at, full) {
    log = [...log, { at, m: minutes, full, task: state.task }].filter(x => x.at > Date.now() - 30 * 86400000).slice(-500);
    write("pomodoro_log_v2", log);
  }

  const left = () => state.step === "run" ? Math.max(0, state.end - Date.now()) : state.left;
  const clock = ms => { const s = Math.ceil(ms / 1000); return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`; };
  const hour = at => new Intl.DateTimeFormat(i18n.currentLang, { hour: "numeric", minute: "2-digit" }).format(at);
  const minutes = m => new Intl.NumberFormat(i18n.currentLang, { style: "unit", unit: "minute", unitDisplay: "short" }).format(m);
  const longNext = () => state.round > 0 && state.round % set.cycle === 0;
  const restLength = () => longNext() ? set.long : set.rest;

  function begin(mode) {
    const length = (mode === "focus" ? set.work : restLength()) * MINUTE;
    if (mode === "focus" && longNext()) state.round = 0;
    state = { ...state, mode, step: "run", length, left: length, end: Date.now() + length };
    if (mode === "focus") track("test_start"); else newTip();
    running();
  }
  function running() {
    save();
    wakeAudio();
    holdScreen();
    ticker(true);
    render();
  }
  function pause() {
    state.left = left();
    state.step = "pause";
    save();
    ticker(false);
    releaseScreen();
    noise(false);
    render();
  }
  function resume() {
    state.end = Date.now() + state.left;
    state.step = "run";
    running();
  }
  function stop() {
    const spent = Math.floor((state.length - left()) / MINUTE);
    if (state.mode === "focus" && state.step !== "done" && spent >= 1) addLog(spent, Date.now(), false);
    state = { ...fresh(), task: state.task };
    save();
    ticker(false);
    releaseScreen();
    noise(false);
    render();
  }
  // A timer that ended while the page was closed is counted at the time it really ended.
  function finish(late) {
    const at = state.end;
    state.step = "done";
    state.left = 0;
    if (state.mode === "focus") {
      state.round += 1;
      addLog(Math.round(state.length / MINUTE), at, true);
      track("test_complete");
      track("pomodoro_complete");
    }
    save();
    ticker(false);
    const text = doneText();
    if (!late) {
      if (set.sound) bell();
      if (set.notify && "Notification" in window && Notification.permission === "granted") {
        try { new Notification(t("app.title"), { body: text, icon: "icon-192.svg", tag: "pomodoro" }); } catch (_) { /* phones only allow this from a service worker */
          navigator.serviceWorker?.ready.then(worker => worker.showNotification(t("app.title"), { body: text, icon: "icon-192.svg", tag: "pomodoro" })).catch(() => {});
        }
      }
      if (set.auto) { begin(state.mode === "focus" ? "rest" : "focus"); $("live").textContent = text; return; }
    }
    noise(false);
    releaseScreen();
    render();
    $("live").textContent = text;
  }
  const doneText = () => state.mode === "focus" ? t("run.doneFocus").replace("{m}", Math.round(state.length / MINUTE)) : t("run.doneRest");

  // A worker keeps ticking every second in tabs that are in the background.
  let worker = null, timer = 0;
  function ticker(on) {
    clearInterval(timer);
    worker?.terminate();
    worker = null;
    if (!on) return;
    try {
      const url = URL.createObjectURL(new Blob(["setInterval(() => postMessage(0), 500)"], { type: "text/javascript" }));
      worker = new Worker(url);
      URL.revokeObjectURL(url);
      worker.onmessage = tick;
    } catch (_) { /* the plain timer below is enough */ }
    timer = setInterval(tick, 1000);
  }
  function tick() {
    if (state.step !== "run") return;
    if (left() <= 0) finish(false); else renderTime();
  }

  let audio = null, sea = null;
  function wakeAudio() {
    try { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); audio.resume(); } catch (_) { /* no sound here */ }
  }
  function bell() {
    if (!audio) return;
    [[0, 660], [0.35, 880], [0.7, 990]].forEach(([wait, pitch]) => {
      const tone = audio.createOscillator(), volume = audio.createGain(), from = audio.currentTime + wait;
      tone.frequency.value = pitch;
      volume.gain.setValueAtTime(0.0001, from);
      volume.gain.exponentialRampToValueAtTime(0.28, from + 0.03);
      volume.gain.exponentialRampToValueAtTime(0.0001, from + 1.4);
      tone.connect(volume).connect(audio.destination);
      tone.start(from);
      tone.stop(from + 1.5);
    });
  }
  // Soft brown noise, made here so that nothing has to be downloaded.
  function noise(on) {
    if (on && !sea) {
      wakeAudio();
      if (!audio) return;
      const buffer = audio.createBuffer(1, audio.sampleRate * 8, audio.sampleRate), data = buffer.getChannelData(0);
      let last = 0;
      for (let i = 0; i < data.length; i += 1) { last = (last + 0.02 * (Math.random() * 2 - 1)) / 1.02; data[i] = last * 3; }
      const fade = 4000;
      for (let i = 0; i < fade; i += 1) data[data.length - fade + i] = data[data.length - fade + i] * (1 - i / fade) + data[0] * (i / fade);
      const source = audio.createBufferSource(), volume = audio.createGain();
      source.buffer = buffer;
      source.loop = true;
      volume.gain.value = 0.35;
      source.connect(volume).connect(audio.destination);
      source.start();
      sea = source;
    } else if (!on && sea) { sea.stop(); sea = null; }
    $("noise-btn").setAttribute("aria-pressed", String(Boolean(sea)));
  }

  let lock = null;
  async function holdScreen() {
    if (!set.awake || lock || state.step !== "run" || !navigator.wakeLock) return;
    try { lock = await navigator.wakeLock.request("screen"); lock.addEventListener("release", () => { lock = null; }); } catch (_) { /* low battery or hidden tab */ }
  }
  function releaseScreen() { lock?.release().catch(() => {}); lock = null; }

  let tip = 0;
  function newTip() { tip = (tip + 1 + Math.floor(Math.random() * 6)) % 8; }

  const HILL = [[46, 192], [320, 50], [594, 192]];
  function renderTime() {
    const now = left(), part = state.length ? 1 - now / state.length : 0;
    $("timer-time").textContent = clock(now);
    const walked = state.mode === "focus" ? part : 1, drawn = state.mode === "focus" ? part : 1 - part;
    const at = axis => (1 - walked) ** 2 * HILL[0][axis] + 2 * walked * (1 - walked) * HILL[1][axis] + walked ** 2 * HILL[2][axis];
    const lean = Math.atan2(2 * (1 - walked) * (HILL[1][1] - HILL[0][1]) + 2 * walked * (HILL[2][1] - HILL[1][1]), 2 * (1 - walked) * 274 + 2 * walked * 274) * 180 / Math.PI;
    const x = Math.min(546, Math.max(66, at(0)));
    $("turtle").setAttribute("transform", `translate(${x.toFixed(1)} ${at(1).toFixed(1)}) rotate(${(lean * 0.8).toFixed(1)}) translate(-60 -82)`);
    $("trail").style.strokeDasharray = `${drawn.toFixed(4)} 2`;
    $("trail").style.opacity = drawn > 0.004 ? 1 : 0;
    document.title = state.step === "run" ? `${clock(now)} | ${t("app.title")}` : t("meta.title");
  }

  function render() {
    const { mode, step } = state, busy = step === "run" || step === "pause", done = step === "done";
    if (step === "ready") state.length = state.left = set.work * MINUTE;
    $("clock").dataset.mode = mode;
    $("clock").dataset.step = step;
    $("lead").hidden = step !== "ready";
    $("ready").hidden = step !== "ready";
    $("timer-time").hidden = done;
    $("doneTitle").hidden = !done;
    if (done) $("doneTitle").textContent = doneText();
    $("until").hidden = !busy;
    $("until").textContent = step === "pause" ? t("app.paused") : t(mode === "focus" ? "run.endFocus" : "run.endRest").replace("{time}", hour(state.end));
    $("doing").hidden = !(state.task && busy && mode === "focus");
    $("doing").textContent = state.task;
    $("start-btn").textContent = done
      ? (mode === "focus" ? t("run.rest").replace("{m}", restLength()) : t("run.nextFocus"))
      : t(step === "run" ? "app.pause" : step === "pause" ? "app.resume" : "app.start");
    $("stop-btn").hidden = step === "ready";
    $("stop-btn").textContent = t(done && mode === "focus" ? "run.skip" : "app.stop");
    $("noise-btn").hidden = done;
    $("rounds").replaceChildren(...Array.from({ length: set.cycle }, (_, i) => {
      const dot = document.createElement("i");
      const filled = state.round && longNext() ? set.cycle : state.round % set.cycle;
      dot.className = i < filled ? "full" : i === filled && mode === "focus" && busy ? "now" : "";
      return dot;
    }));
    document.querySelectorAll("#presets button").forEach(button => button.setAttribute("aria-pressed", String(Number(button.dataset.work) === set.work && Number(button.dataset.rest) === set.rest)));
    const resting = (mode === "rest" && busy) || (mode === "focus" && done);
    $("tip").hidden = !resting;
    $("tipText").textContent = t(`tip.list.${tip}`);
    $("after").hidden = !(resting || done || log.length);
    renderTime();
    renderLog();
  }

  function renderLog() {
    $("log").hidden = !log.length;
    if (!log.length) return;
    const day = at => new Date(at).toDateString();
    const today = log.filter(x => day(x.at) === day(Date.now()));
    $("total").textContent = t("log.total").replace("{n}", today.filter(x => x.full).length).replace("{m}", today.reduce((sum, x) => sum + x.m, 0));
    $("today").replaceChildren(...today.slice(-12).reverse().map(x => {
      const line = document.createElement("li");
      [hour(x.at), x.task || t("log.focus"), minutes(x.m)].forEach(text => { const part = document.createElement("span"); part.textContent = text; line.append(part); });
      return line;
    }));
    const days = Array.from({ length: 7 }, (_, i) => { const d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() - 6 + i); return d; });
    const sums = days.map(d => log.filter(x => day(x.at) === d.toDateString()).reduce((sum, x) => sum + x.m, 0));
    const top = Math.max(...sums, 1);
    $("week").replaceChildren(...days.map((d, i) => {
      const cell = document.createElement("div"), value = document.createElement("b"), bar = document.createElement("i"), name = document.createElement("span");
      cell.setAttribute("role", "listitem");
      value.textContent = sums[i] || "";
      bar.style.height = `${sums[i] ? Math.max(4, sums[i] / top * 84) : 2}px`;
      name.textContent = new Intl.DateTimeFormat(i18n.currentLang, { weekday: "short" }).format(d);
      cell.append(value, bar, name);
      return cell;
    }));
  }

  async function share() {
    const url = `https://dopabrain.com/pomodoro-timer/?lang=${i18n.currentLang}`, text = t("meta.description");
    const native = async () => { if (!navigator.share) return false; await navigator.share({ title: t("app.title"), text, url }); return true; };
    const copy = async () => { try { await navigator.clipboard.writeText(`${text}\n${url}`); $("share-status").textContent = t("share.copied"); return true; } catch (_) { return false; } };
    try {
      const done = matchMedia("(pointer: coarse)").matches ? await native() || await copy() : await copy() || await native();
      if (done) track("share"); else $("share-status").textContent = t("share.error");
    } catch (error) {
      if (error.name !== "AbortError") $("share-status").textContent = t("share.error");
    }
  }

  function fillSettings() {
    for (const key of Object.keys(LIMITS)) $(key).value = set[key];
    for (const key of FLAGS) $(key).checked = set[key];
  }
  function changed() { write("pomodoro_set_v2", set); render(); }

  const themeIcon = () => { $("themeToggle").textContent = root.dataset.theme === "light" ? "🌙" : "☀️"; };
  try { root.dataset.theme = localStorage.getItem("theme") || root.dataset.theme; } catch (_) { /* storage is off */ }
  themeIcon();
  $("themeToggle").addEventListener("click", () => {
    root.dataset.theme = root.dataset.theme === "light" ? "dark" : "light";
    try { localStorage.setItem("theme", root.dataset.theme); } catch (_) { /* storage is off */ }
    themeIcon();
  });
  const menu = $("langMenu");
  const openMenu = open => { menu.hidden = !open; $("langBtn").setAttribute("aria-expanded", String(open)); };
  $("langBtn").addEventListener("click", () => openMenu(menu.hidden));
  document.addEventListener("click", event => { if (!event.target.closest(".pm-lang")) openMenu(false); });
  document.addEventListener("keydown", event => { if (event.key === "Escape" && !menu.hidden) { openMenu(false); $("langBtn").focus(); } });
  function syncLanguage() {
    document.querySelectorAll("[data-target-slug]").forEach(link => { link.href = `${link.pathname}?lang=${i18n.currentLang}`; });
    render();
  }
  menu.querySelectorAll("button").forEach(button => button.addEventListener("click", async () => {
    await i18n.setLanguage(button.dataset.lang);
    openMenu(false);
    $("langBtn").focus();
    syncLanguage();
  }));

  $("start-btn").addEventListener("click", () => {
    if (state.step === "run") pause();
    else if (state.step === "pause") resume();
    else begin(state.step === "done" && state.mode === "focus" ? "rest" : "focus");
  });
  $("stop-btn").addEventListener("click", () => { if (state.step === "done" && state.mode === "focus") begin("focus"); else { stop(); $("start-btn").focus(); } });
  $("task").addEventListener("input", () => { state.task = $("task").value.trim(); save(); });
  $("task").addEventListener("keydown", event => { if (event.key === "Enter" && !event.isComposing) $("start-btn").click(); });
  $("presets").addEventListener("click", event => {
    const button = event.target.closest("button");
    if (!button) return;
    set.work = Number(button.dataset.work);
    set.rest = Number(button.dataset.rest);
    fillSettings();
    changed();
  });
  $("noise-btn").addEventListener("click", () => noise(!sea));
  $("shareBtn").addEventListener("click", share);
  for (const [key, [low, high]] of Object.entries(LIMITS)) $(key).addEventListener("change", () => {
    set[key] = Math.min(high, Math.max(low, Math.round(Number($(key).value)) || set[key]));
    $(key).value = set[key];
    changed();
  });
  for (const key of FLAGS) $(key).addEventListener("change", async () => {
    set[key] = $(key).checked;
    if (key === "notify" && set.notify) {
      const answer = "Notification" in window ? await Notification.requestPermission() : "denied";
      set.notify = $(key).checked = answer === "granted";
      $("blocked").hidden = answer === "granted";
    }
    if (key === "awake") { if (set.awake) holdScreen(); else releaseScreen(); }
    changed();
  });
  document.querySelectorAll("[data-target-slug]").forEach(link => link.addEventListener("click", () => {
    track("content_cta_click", { cta_surface: "pomodoro_related", destination: link.pathname });
  }));
  document.querySelectorAll("[data-resource-id]").forEach(link => link.addEventListener("click", () => track("curated_resource_click", { resource_id: link.dataset.resourceId })));
  document.addEventListener("visibilitychange", () => { if (!document.hidden) { tick(); holdScreen(); } });

  i18n.init().then(() => {
    fillSettings();
    newTip();
    $("task").value = state.task;
    if (state.step === "run") { if (left() <= 0) finish(true); else ticker(true); }
    syncLanguage();
    holdScreen();
  }).finally(() => $("app-loader").remove());
  if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
})();
