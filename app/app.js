import { Recorder } from "./ble.js";
import { decode, parseHeader, durationOf, wavBlob } from "./adpcm.js";
import { transcribe, summarize, ask, listModels, fmtTs } from "./ai.js";

const $ = s => document.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// ------------------------------------------------------------------ almacenamiento (IndexedDB)

const dbp = new Promise((resolve, reject) => {
  const req = indexedDB.open("grabadora", 1);
  req.onupgradeneeded = () => req.result.createObjectStore("recs", { keyPath: "id" });
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});
async function tx(mode, fn) {
  const db = await dbp;
  return new Promise((resolve, reject) => {
    const t = db.transaction("recs", mode);
    const r = fn(t.objectStore("recs"));
    t.oncomplete = () => resolve(r?.result);
    t.onerror = () => reject(t.error);
  });
}
const db = {
  all: () => tx("readonly", s => s.getAll()),
  get: id => tx("readonly", s => s.get(id)),
  put: rec => tx("readwrite", s => s.put(rec)),
  del: id => tx("readwrite", s => s.delete(id)),
};
async function patch(id, fields) {
  const rec = await db.get(id);
  if (!rec) return null;
  Object.assign(rec, fields);
  await db.put(rec);
  if (current?.id === id) current = rec;
  refresh();
  return rec;
}

// ------------------------------------------------------------------ ajustes

const DEFAULTS = {
  sttBase: "https://api.groq.com/openai/v1", sttKey: "", sttModel: "whisper-large-v3-turbo", language: "es",
  llmProvider: "openai", llmBase: "https://api.groq.com/openai/v1", llmKey: "", llmModel: "openai/gpt-oss-120b",
  anthropicKey: "", anthropicModel: "claude-opus-5-5",
  autoProcess: true, deleteAfterSync: true,
};
function loadSettings() {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem("settings") || "{}") }; }
  catch { return { ...DEFAULTS }; }
}
let settings = loadSettings();

// ------------------------------------------------------------------ estado y utilidades

const rec = new Recorder();
let current = null;       // grabación abierta en detalle
let tab = "summary";
let syncing = false;
const processing = new Set();

function toast(msg, ms = 3500) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), ms);
}
const fmtDur = s => {
  s = Math.round(s || 0);
  const m = Math.floor(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : m ? `${m} min ${s % 60} s` : `${s} s`;
};
const fmtDate = epoch => epoch
  ? new Date(epoch * 1000).toLocaleString("es-ES", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
  : "Fecha desconocida";
const toSec = t => String(t).replace(/[[\]]/g, "").split(":").reduce((a, b) => a * 60 + Number(b), 0);

// ------------------------------------------------------------------ dispositivo y sincronización

function renderDevice() {
  const st = rec.status;
  const on = rec.connected;
  $("#devDot").className = "dot" + (st?.rec ? " rec" : on ? " on" : "");
  $("#connect").textContent = on ? "Desconectar" : "Conectar";
  $("#remoteRec").hidden = !on;
  if (!on) {
    $("#devTitle").textContent = "StickS3 desconectado";
    $("#devSub").textContent = "Pulsa conectar con la grabadora encendida cerca";
    return;
  }
  $("#devTitle").textContent = st?.rec ? `Grabando · ${fmtTs(st.secs)}` : syncing ? "Sincronizando…" : "StickS3 conectado";
  $("#devSub").textContent = st
    ? `Batería ${st.bat}%${st.chg ? " (cargando)" : ""} · ${st.n} en el dispositivo · ${fmtDur(st.freeSecs)} libres`
    : "Leyendo estado…";
  $("#remoteRec").textContent = st?.rec ? "■ Parar grabación" : "● Grabar";
  $("#remoteRec").classList.toggle("on", !!st?.rec);
}

async function sync() {
  if (syncing || !rec.connected) return;
  syncing = true;
  renderDevice();
  const bar = $("#syncBar"), fill = $("#syncFill");
  try {
    const files = await rec.list();
    const deviceKey = rec.device.id;
    const todo = [];
    for (const f of files) {
      const id = `${deviceKey}:${f.id}:${f.epoch}`;
      const have = await db.get(id);
      if (have) {
        if (settings.deleteAfterSync) await rec.remove(f.id);
      } else if (f.size > 16) todo.push({ ...f, key: id });
      else await rec.remove(f.id);  // grabación vacía
    }
    const total = todo.reduce((a, f) => a + f.size, 0);
    let doneBytes = 0;
    bar.hidden = !todo.length;
    for (const f of todo) {
      $("#devSub").textContent = `Pasando ${todo.indexOf(f) + 1} de ${todo.length} al móvil…`;
      const bytes = await rec.download(f.id, f.size, p => (fill.style.width = `${((doneBytes + p * f.size) / total) * 100}%`));
      doneBytes += f.size;
      const hdr = parseHeader(bytes);
      await db.put({
        id: f.key, deviceFile: f.id, epoch: hdr.epoch || Math.floor(Date.now() / 1000), sampleRate: hdr.sampleRate,
        duration: durationOf(bytes.length, hdr.sampleRate), adpcm: bytes.buffer, status: "nuevo",
        title: "", transcript: null, summary: null, createdAt: Date.now(),
      });
      if (settings.deleteAfterSync) await rec.remove(f.id);
      refresh();
      if (settings.autoProcess) process(f.key);
    }
    if (todo.length) toast(`${todo.length} grabación${todo.length > 1 ? "es" : ""} en el móvil`);
  } catch (e) {
    toast(`Sincronización: ${e.message}`);
  } finally {
    syncing = false;
    bar.hidden = true;
    fill.style.width = "0";
    renderDevice();
  }
}

rec.addEventListener("connected", () => { renderDevice(); sync(); });
rec.addEventListener("disconnected", () => renderDevice());
rec.addEventListener("status", e => {
  const wasRec = renderDevice.lastRec;
  renderDevice.lastRec = e.detail.rec;
  renderDevice();
  // Al parar una grabación aparece un fichero nuevo: sincronizar
  if (wasRec && !e.detail.rec) setTimeout(sync, 1500);
});

$("#connect").onclick = async () => {
  if (rec.connected) return rec.disconnect();
  try { await rec.connect(); }
  catch (e) { if (e.name !== "NotFoundError") toast(e.message); }
};
$("#remoteRec").onclick = () => rec.record(!rec.status?.rec);

// ------------------------------------------------------------------ procesado con IA

async function process(id, { onlySummary = false } = {}) {
  if (processing.has(id)) return;
  processing.add(id);
  try {
    let r = await db.get(id);
    let transcript = r.transcript;
    if (!transcript || !onlySummary) {
      await patch(id, { status: "transcribiendo", error: null });
      const pcm = decode(new Uint8Array(r.adpcm));
      transcript = await transcribe(pcm, r.sampleRate, settings, s => patch(id, { status: s }));
      r = await patch(id, { transcript });
    }
    if (!transcript.segments.length) {
      await patch(id, { status: "listo", title: r.title || "(sin voz detectada)" });
      return;
    }
    await patch(id, { status: "resumiendo", error: null });
    const summary = await summarize(transcript, r, settings);
    const fresh = await db.get(id);
    await patch(id, { summary, status: "listo", title: fresh.titleEdited ? fresh.title : summary.title });
  } catch (e) {
    await patch(id, { status: "error", error: e.message });
  } finally {
    processing.delete(id);
  }
}

// ------------------------------------------------------------------ vistas

function show(view) {
  for (const v of ["viewList", "viewDetail", "viewSettings"]) $(`#${v}`).hidden = v !== view;
  $("#back").hidden = view === "viewList";
  $("#openSettings").hidden = view !== "viewList";
  $("#heading").textContent = view === "viewSettings" ? "Ajustes" : view === "viewDetail" ? "" : "Grabadora";
  window.scrollTo(0, 0);
}

async function renderList() {
  const recs = (await db.all()).sort((a, b) => b.epoch - a.epoch);
  $("#list").innerHTML = recs.map(r => `
    <button class="item" data-id="${esc(r.id)}">
      <div class="t">${esc(r.title || "Grabación sin procesar")}</div>
      <div class="m">${fmtDate(r.epoch)} · ${fmtDur(r.duration)}
        ${r.status !== "listo" ? `<span class="badge ${r.status === "error" ? "error" : ""}">${esc(r.status)}</span>` : ""}</div>
    </button>`).join("") ||
    `<p class="empty">Aún no hay grabaciones en el móvil.<br>Graba con el botón A del StickS3 y conéctalo.</p>`;
  document.querySelectorAll(".item").forEach(el => (el.onclick = () => (location.hash = `#/r/${encodeURIComponent(el.dataset.id)}`)));
}

let audioUrl = null;
async function openDetail(id) {
  current = await db.get(id);
  if (!current) return (location.hash = "#/");
  tab = current.summary ? "summary" : current.transcript ? "transcript" : "summary";
  if (audioUrl) URL.revokeObjectURL(audioUrl);
  audioUrl = URL.createObjectURL(wavBlob(decode(new Uint8Array(current.adpcm)), current.sampleRate));
  $("#audio").src = audioUrl;
  show("viewDetail");
  renderDetail();
}

function renderDetail() {
  const r = current;
  if (!r) return;
  if (document.activeElement !== $("#dTitle")) $("#dTitle").textContent = r.title || "Grabación sin procesar";
  $("#dMeta").textContent = `${fmtDate(r.epoch)} · ${fmtDur(r.duration)}${r.transcript?.language ? " · " + r.transcript.language : ""}`;
  const st = $("#dStatus");
  st.hidden = r.status === "listo" || (r.status === "nuevo" && !processing.has(r.id));
  st.className = "status" + (r.status === "error" ? " error" : "");
  st.textContent = r.status === "error" ? `Error: ${r.error}` : `Procesando: ${r.status}…`;
  $("#process").textContent = r.transcript ? "Volver a transcribir" : "Transcribir y resumir";
  $("#resummarize").hidden = !r.transcript;
  document.querySelectorAll("#tabs button").forEach(b => b.classList.toggle("on", b.dataset.tab === tab));

  const s = r.summary, t = r.transcript;
  let html = "";
  if (tab === "summary") {
    if (!s) html = `<p class="empty">${t ? "Sin resumen todavía." : "Sin procesar. Pulsa «Transcribir y resumir»."}</p>`;
    else {
      html = marked.parse(s.summary || "");
      if (s.action_items.length) html += `<h3>Tareas</h3><ul class="todo">${s.action_items.map(a =>
        `<li><span>☐</span><span>${esc(a.task)}${a.owner || a.due ? `<br><span class="who">${esc([a.owner, a.due].filter(Boolean).join(" · "))}</span>` : ""}</span></li>`).join("")}</ul>`;
      if (s.decisions.length) html += `<h3>Decisiones</h3><ul>${s.decisions.map(x => `<li>${esc(x)}</li>`).join("")}</ul>`;
      if (s.key_points.length) html += `<h3>Puntos clave</h3><ul>${s.key_points.map(x => `<li>${esc(x)}</li>`).join("")}</ul>`;
      if (s.topics.length) html += `<h3>Temas</h3>${s.topics.map(x =>
        `<div class="seg"><span class="ts" data-t="${toSec(x.timestamp)}">${esc(String(x.timestamp).replace(/[[\]]/g, ""))}</span><span>${esc(x.topic)}</span></div>`).join("")}`;
      if (s.participants.length) html += `<h3>Participantes</h3><p>${s.participants.map(esc).join(", ")}</p>`;
    }
  } else if (tab === "transcript") {
    html = t ? t.segments.map(x => `<div class="seg" data-start="${x.start}" data-end="${x.end}">
      <span class="ts" data-t="${x.start}">${fmtTs(x.start)}</span><span>${esc(x.text)}</span></div>`).join("")
      : `<p class="empty">Sin transcripción todavía.</p>`;
  } else {
    html = t ? `<form class="ask" id="askForm"><input id="q" placeholder="¿Qué se acordó sobre…?" autocomplete="off"><button class="primary">Preguntar</button></form><div id="answer"></div>`
      : `<p class="empty">Transcribe la grabación para poder preguntar.</p>`;
  }
  const body = $("#dBody");
  if (tab !== "ask" || !$("#askForm")) body.innerHTML = html;
  body.querySelectorAll(".ts").forEach(el => (el.onclick = () => { $("#audio").currentTime = Number(el.dataset.t); $("#audio").play(); }));
  const form = $("#askForm");
  if (form) form.onsubmit = async e => {
    e.preventDefault();
    const q = $("#q").value.trim();
    if (!q) return;
    $("#answer").innerHTML = `<div class="answer"><p>Pensando…</p></div>`;
    try { $("#answer").innerHTML = `<div class="answer">${marked.parse(await ask(current.transcript, q, settings))}</div>`; }
    catch (err) { $("#answer").innerHTML = `<div class="answer"><p>${esc(err.message)}</p></div>`; }
  };
}

$("#audio").ontimeupdate = () => {
  const now = $("#audio").currentTime;
  document.querySelectorAll(".seg[data-start]").forEach(el => el.classList.toggle("now", now >= el.dataset.start && now < el.dataset.end));
};
document.querySelectorAll("#tabs button").forEach(b => (b.onclick = () => { tab = b.dataset.tab; renderDetail(); }));
$("#dTitle").onblur = () => patch(current.id, { title: $("#dTitle").textContent.trim(), titleEdited: true });
$("#process").onclick = () => process(current.id);
$("#resummarize").onclick = () => process(current.id, { onlySummary: true });
$("#delete").onclick = async () => {
  if (!confirm("¿Eliminar esta grabación del móvil?")) return;
  await db.del(current.id);
  current = null;
  location.hash = "#/";
};
$("#download").onclick = () => {
  const a = document.createElement("a");
  a.href = audioUrl;
  a.download = `${(current.title || current.deviceFile).replace(/[^\w\- áéíóúñÁÉÍÓÚÑ]/g, "")}.wav`;
  a.click();
};
$("#share").onclick = async () => {
  const text = summaryText(current);
  if (navigator.share) {
    try { await navigator.share({ title: current.title, text }); } catch {}
  } else {
    await navigator.clipboard.writeText(text);
    toast("Resumen copiado");
  }
};

function summaryText(r) {
  const s = r.summary;
  if (!s) return r.transcript?.text || "";
  let t = `${r.title}\n${fmtDate(r.epoch)}\n\n${s.summary}\n`;
  if (s.action_items.length) t += `\nTareas:\n` + s.action_items.map(a => `☐ ${a.task}${a.owner ? ` (${a.owner})` : ""}${a.due ? ` — ${a.due}` : ""}`).join("\n") + "\n";
  if (s.decisions.length) t += `\nDecisiones:\n` + s.decisions.map(d => `• ${d}`).join("\n") + "\n";
  if (s.key_points.length) t += `\nPuntos clave:\n` + s.key_points.map(d => `• ${d}`).join("\n") + "\n";
  return t;
}

// ------------------------------------------------------------------ ajustes (vista)

const form = $("#settingsForm");
function renderSettings() {
  for (const [k, v] of Object.entries(settings)) {
    const el = form.elements[k];
    if (!el) continue;
    if (el.type === "checkbox") el.checked = v;
    else el.value = v;
  }
  toggleProvider();
  navigator.storage?.estimate?.().then(e => {
    $("#storageInfo").textContent = `Espacio usado en el móvil: ${(e.usage / 1048576).toFixed(1)} MB`;
  });
}
function toggleProvider() {
  document.querySelectorAll("[data-provider]").forEach(el => (el.hidden = el.dataset.provider !== form.elements.llmProvider.value));
}
form.elements.llmProvider.onchange = toggleProvider;
$("#preset").onchange = e => { if (e.target.value) form.elements.llmBase.value = e.target.value; };
$("#loadModels").onclick = async () => {
  try {
    const models = await listModels({ ...settings, llmBase: form.elements.llmBase.value, llmKey: form.elements.llmKey.value });
    $("#models").innerHTML = models.map(m => `<option value="${esc(m)}">`).join("");
    toast(`${models.length} modelos cargados: toca el campo Modelo para elegir`);
  } catch (e) { toast(e.message); }
};
form.onsubmit = e => {
  e.preventDefault();
  const next = { ...settings };
  for (const k of Object.keys(DEFAULTS)) {
    const el = form.elements[k];
    if (el) next[k] = el.type === "checkbox" ? el.checked : el.value.trim();
  }
  settings = next;
  localStorage.setItem("settings", JSON.stringify(settings));
  toast("Ajustes guardados");
  history.back();
};

// ------------------------------------------------------------------ navegación

function route() {
  const h = location.hash;
  if (h.startsWith("#/r/")) openDetail(decodeURIComponent(h.slice(4)));
  else if (h === "#/ajustes") { show("viewSettings"); renderSettings(); }
  else { current = null; show("viewList"); renderList(); }
}
function refresh() {
  if (!$("#viewList").hidden) renderList();
  if (!$("#viewDetail").hidden) renderDetail();
}
window.onhashchange = route;
$("#back").onclick = () => (history.length > 1 ? history.back() : (location.hash = "#/"));
$("#openSettings").onclick = () => (location.hash = "#/ajustes");

navigator.storage?.persist?.();
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js");
renderDevice();
route();
if (!settings.sttKey) setTimeout(() => toast("Configura la clave de transcripción en Ajustes ⚙", 5000), 800);

// Reanudar grabaciones que quedaron a medias (app cerrada durante el procesado)
db.all().then(all => all.filter(r => !["listo", "error", "nuevo"].includes(r.status)).forEach(r => process(r.id)));
