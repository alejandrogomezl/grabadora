import { Recorder } from "./ble.js";
import { decode as decodeAdpcm, wavBlob } from "./adpcm.js";
import { parsePart, packPackets, unpackPackets, packetsDuration, oggOpus } from "./opus.js";
import { transcribe, summarize, ask, listModels, fmtTs } from "./ai.js";

const $ = s => document.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// ------------------------------------------------------------------ almacenamiento (IndexedDB)
//
// Grabación: { id, recId, epoch, codec: "opus"|"ogg"|"adpcm", audio (ArrayBuffer), parts: [n],
//   complete, duration, status, title, titleEdited, transcript, summary, error,
//   updatedAt, serverAt (updatedAt subido al servidor), serverAudio (bool), remote (solo en servidor) }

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
const CONTENT_FIELDS = ["title", "transcript", "summary", "status", "error", "duration", "complete", "epoch"];
async function patch(id, fields) {
  const r = await db.get(id);
  if (!r) return null;
  Object.assign(r, fields);
  if (Object.keys(fields).some(k => CONTENT_FIELDS.includes(k))) r.updatedAt = Date.now();
  await db.put(r);
  if (current?.id === id) current = r;
  refresh();
  schedulePush(id);
  return r;
}

// ------------------------------------------------------------------ ajustes

const DEFAULTS = {
  sttBase: "https://api.groq.com/openai/v1", sttKey: "", sttModel: "whisper-large-v3-turbo", language: "es",
  llmProvider: "openai", llmBase: "https://api.groq.com/openai/v1", llmKey: "", llmModel: "openai/gpt-oss-120b",
  anthropicKey: "", anthropicModel: "claude-opus-5-5",
  serverUrl: location.hostname === "localhost" ? "https://grabadora.alejandrogl.es" : location.origin, serverToken: "", serverEmail: "",
  aiSource: "server", autoProcess: true,
};
function loadSettings() {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem("settings") || "{}") }; }
  catch { return { ...DEFAULTS }; }
}
let settings = loadSettings();
function saveSettings(fields) {
  settings = { ...settings, ...fields };
  localStorage.setItem("settings", JSON.stringify(settings));
}

// ------------------------------------------------------------------ estado y utilidades

const rec = new Recorder();
let current = null;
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
const concat = (a, b) => { const o = new Uint8Array(a.byteLength + b.byteLength); o.set(new Uint8Array(a)); o.set(b, a.byteLength); return o.buffer; };

// Audio reproducible y trozos para transcribir (≤30 min de Ogg ≈ 3 MB cada uno)
function audioBlob(r) {
  if (r.codec === "opus") return oggOpus(unpackPackets(new Uint8Array(r.audio)));
  if (r.codec === "ogg") return new Blob([r.audio], { type: "audio/ogg" });
  if (r.codec === "adpcm" || r.adpcm) return wavBlob(decodeAdpcm(new Uint8Array(r.audio || r.adpcm)), r.sampleRate || 16000);
  return null;
}
function audioSegments(r) {
  if (r.codec === "opus") {
    const packets = unpackPackets(new Uint8Array(r.audio));
    const per = 30 * 60 * 50;
    const segs = [];
    for (let i = 0; i < Math.max(1, packets.length); i += per)
      segs.push({ blob: oggOpus(packets.slice(i, i + per)), filename: "audio.ogg", offset: packetsDuration(i) });
    return segs;
  }
  if (r.codec === "ogg") return [{ blob: audioBlob(r), filename: "audio.ogg", offset: 0 }];
  const pcm = decodeAdpcm(new Uint8Array(r.audio || r.adpcm)), rate = r.sampleRate || 16000, per = 600 * rate, segs = [];
  for (let i = 0; i < pcm.length; i += per) segs.push({ blob: wavBlob(pcm.subarray(i, i + per), rate), filename: "audio.wav", offset: i / rate });
  return segs;
}

// ------------------------------------------------------------------ dispositivo y paso en directo

function renderDevice() {
  const st = rec.status;
  const on = rec.connected;
  $("#devDot").className = "dev-icon" + (st?.rec ? " rec" : on ? " on" : rec.reconnecting ? " search" : "");
  $("#connect").textContent = on ? "Desconectar" : rec.reconnecting ? "Dejar de buscar" : "Conectar";
  $("#connect").classList.toggle("ghost", on || rec.reconnecting);
  $("#remoteRec").hidden = !on || $("#viewList").hidden;
  if (!on) {
    $("#devTitle").textContent = rec.reconnecting ? "Buscando el StickS3…" : "StickS3";
    $("#devSub").textContent = rec.reconnecting
      ? "Se conectará solo al estar cerca y pasará lo grabado"
      : "Sin conectar · enciéndelo cerca y pulsa Conectar";
    $("#devDiag").textContent = "";
    return;
  }
  $("#devTitle").textContent = st?.rec ? `Grabando · ${fmtTs(st.secs)}` : syncing ? "Pasando al móvil…" : "StickS3";
  const diag = st ? [`paquete ${st.mtu - 3} B`, rec.readMode ? "modo lectura" : "", rec.rate ? `${(rec.rate / 1024).toFixed(1)} KB/s` : "",
    ["fallo", "watchdog", "bateria"].includes(st.reset) ? `último reinicio: ${st.reset}` : ""].filter(Boolean).join(" · ") : "";
  $("#devSub").textContent = !st ? "Leyendo estado…"
    : `${st.chg ? "Cargando" : "Batería"} ${st.bat}% · ${st.pendingSecs ? fmtDur(st.pendingSecs) + " por pasar · " : ""}${Math.floor(st.freeSecs / 60)} min libres`;
  $("#devDiag").textContent = diag;
  $("#recLabel").textContent = st?.rec ? `Parar · ${fmtTs(st.secs)}` : "Grabar";
  $("#remoteRec").classList.toggle("on", !!st?.rec);
}

let incompleteIds = new Set();
async function sync() {
  if (syncing || !rec.connected) return;
  syncing = true;
  renderDevice();
  const bar = $("#syncBar"), fill = $("#syncFill");
  const deviceKey = rec.device.id;
  try {
    for (let round = 0; round < 20 && rec.connected; round++) {
      const files = await rec.list();
      if (!files.length) break;
      const total = files.reduce((a, f) => a + f.size, 0);
      let done = 0;
      bar.hidden = files.length < 2;  // con una sola parte (en directo) no hace falta barra
      for (const f of files) {
        const [recId, partStr] = f.id.split("_");
        const part = Number(partStr);
        const id = `${deviceKey}:${recId}`;
        let r = await db.get(id);
        if (!r?.parts?.includes(part)) {
          const bytes = await rec.download(f.id, f.size, p => (fill.style.width = `${((done + p * f.size) / total) * 100}%`));
          const parsed = parsePart(bytes);
          r = (await db.get(id)) || {
            id, recId, codec: "opus", audio: new ArrayBuffer(0), parts: [], complete: false, duration: 0,
            epoch: parsed.epoch || Math.floor(Date.now() / 1000), status: "grabando", title: "",
            transcript: null, summary: null, createdAt: Date.now(),
          };
          r.audio = concat(r.audio, packPackets(parsed.packets));
          r.parts.push(part);
          r.duration = packetsDuration(unpackPackets(new Uint8Array(r.audio)).length);
          r.updatedAt = Date.now();
          await db.put(r);
          refresh();
        }
        await rec.remove(f.id);  // ya está a salvo en el móvil
        done += f.size;
      }
    }
    // Grabaciones que ya no se están escribiendo y sin partes pendientes: terminadas
    const active = rec.status?.recId;
    for (const r of await db.all()) {
      if (r.complete === false && r.id.startsWith(deviceKey + ":") && r.recId !== active) {
        await patch(r.id, { complete: true, status: "nuevo" });
        if (settings.autoProcess) process(r.id);
      }
    }
  } catch (e) {
    toast(`Sincronización: ${e.message}`);
  } finally {
    incompleteIds = new Set((await db.all()).filter(r => r.complete === false).map(r => r.recId));
    syncing = false;
    bar.hidden = true;
    fill.style.width = "0";
    renderDevice();
  }
}

rec.addEventListener("connected", () => { renderDevice(); sync(); });
rec.addEventListener("disconnected", () => renderDevice());
rec.addEventListener("status", e => {
  const st = e.detail;
  renderDevice();
  // Hay partes nuevas, o una grabación que teníamos a medias ya no está activa
  const finished = [...incompleteIds].some(id => id !== st.recId);
  if (!syncing && (st.n > 0 || finished)) sync();
});

$("#connect").onclick = async () => {
  if (rec.connected || rec.reconnecting) return rec.disconnect(), renderDevice();
  try { await rec.connect(); }
  catch (e) { if (e.name !== "NotFoundError") toast(e.message); }
};
$("#remoteRec").onclick = () => rec.record(!rec.status?.rec);

// ------------------------------------------------------------------ procesado con IA

async function process(id, { onlySummary = false } = {}) {
  if (processing.has(id)) return;
  processing.add(id);
  try {
    let r = await ensureAudio(id);
    let transcript = r.transcript;
    if (!transcript || !onlySummary) {
      await patch(id, { status: "transcribiendo", error: null });
      transcript = await transcribe(audioSegments(r), aiSettings(), s => patch(id, { status: s }));
      r = await patch(id, { transcript });
    }
    if (!transcript.segments.length) {
      await patch(id, { status: "listo", title: r.title || "(sin voz detectada)" });
      return;
    }
    await patch(id, { status: "resumiendo", error: null });
    const summary = await summarize(transcript, r, aiSettings());
    const fresh = await db.get(id);
    await patch(id, { summary, status: "listo", title: fresh.titleEdited ? fresh.title : summary.title });
  } catch (e) {
    await patch(id, { status: "error", error: e.message });
  } finally {
    processing.delete(id);
  }
}

// ------------------------------------------------------------------ servidor (homelab)

const serverOn = () => settings.serverUrl && settings.serverToken;

// Ajustes de IA efectivos: con "server" todo pasa por /api/ai del servidor, con la sesión
function aiSettings() {
  if (settings.aiSource !== "server") return settings;
  if (!serverOn()) throw new Error("Inicia sesión en el servidor (Ajustes) para usar su IA");
  const base = settings.serverUrl.replace(/\/$/, "") + "/api/ai";
  return { ...settings, sttBase: base, sttKey: settings.serverToken, sttModel: "whisper-large-v3-turbo",
    llmProvider: "openai", llmBase: base, llmKey: settings.serverToken, llmModel: "openai/gpt-oss-120b" };
}
async function api(path, opts = {}) {
  const r = await fetch(settings.serverUrl.replace(/\/$/, "") + "/api" + path, {
    ...opts, headers: { Authorization: `Bearer ${settings.serverToken}`, ...(opts.headers || {}) },
  });
  if (r.status === 401 && !path.startsWith("/login")) {
    saveSettings({ serverToken: "", serverEmail: "" });
    toast("La sesión del servidor ha caducado: inicia sesión en Ajustes");
  }
  if (!r.ok) throw new Error(`Servidor: ${r.status} ${await r.text()}`);
  return r;
}

const pushTimers = new Map();
function schedulePush(id) {
  if (!serverOn()) return;
  clearTimeout(pushTimers.get(id));
  pushTimers.set(id, setTimeout(() => push(id).catch(() => {}), 2000));
}

async function push(id) {
  const r = await db.get(id);
  if (!r || !r.complete || r.remote) return;
  if (r.serverAt !== r.updatedAt) {
    const { title, titleEdited, epoch, duration, status, error, transcript, summary, updatedAt } = r;
    await api(`/recordings/${encodeURIComponent(id)}`, {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, titleEdited, epoch, duration, status, error, transcript, summary, updatedAt, source: "stick" }),
    });
  }
  if (!r.serverAudio && r.audio) {
    const blob = audioBlob(r);
    if (blob?.type === "audio/ogg") await api(`/recordings/${encodeURIComponent(id)}/audio`, { method: "PUT", body: blob });
  }
  const fresh = await db.get(id);
  fresh.serverAt = r.updatedAt;
  fresh.serverAudio = true;
  await db.put(fresh);
}

// Sube lo pendiente y trae las grabaciones que solo están en el servidor
async function syncServer() {
  if (!serverOn()) return;
  try {
    const local = await db.all();
    for (const r of local) if (r.complete && !r.remote && (r.serverAt !== r.updatedAt || !r.serverAudio)) await push(r.id);
    const known = new Set(local.map(r => r.id));
    const remote = await (await api("/recordings")).json();
    for (const row of remote) {
      if (known.has(row.id)) continue;
      const meta = await (await api(`/recordings/${encodeURIComponent(row.id)}`)).json();
      await db.put({ ...meta, codec: "ogg", audio: null, complete: true, remote: true, serverAt: meta.updatedAt, serverAudio: true });
    }
    if (remote.some(row => !known.has(row.id))) refresh();
  } catch (e) {
    console.warn(e);
  }
}

// Las grabaciones bajadas del servidor traen el audio solo al abrirlas
async function ensureAudio(id) {
  const r = await db.get(id);
  if (r.audio || !r.remote) return r;
  const buf = await (await api(`/recordings/${encodeURIComponent(id)}/audio`)).arrayBuffer();
  r.audio = buf;
  await db.put(r);
  return r;
}

// ------------------------------------------------------------------ vistas

// Pantalla ancha (ordenador, tableta): lista a la izquierda y detalle o ajustes a la derecha
const WIDE = matchMedia("(min-width: 900px)");
function show(view) {
  const wide = WIDE.matches;
  for (const v of ["viewList", "viewDetail", "viewSettings"]) $(`#${v}`).hidden = v !== view && !(wide && v === "viewList");
  $("#viewEmpty").hidden = !(wide && view === "viewList");
  $("#back").hidden = view === "viewList" || wide;
  $("#openSettings").hidden = view !== "viewList" && !wide;
  $("#heading").textContent = wide ? "Grabaciones" : view === "viewSettings" ? "Ajustes" : view === "viewDetail" ? "" : "Grabaciones";
  $("#player").hidden = view !== "viewDetail";
  if (view !== "viewDetail") $("#audio").pause();
  renderDevice();
  window.scrollTo(0, 0);
}

const ICON = {
  chevron: `<svg viewBox="0 0 24 24"><polyline points="9 18 15 12 9 6"/></svg>`,
  cloud: `<svg viewBox="0 0 24 24"><path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/></svg>`,
  mic: `<svg viewBox="0 0 24 24"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M19 10v1a7 7 0 0 1-14 0v-1"/><line x1="12" y1="18" x2="12" y2="22"/></svg>`,
  doc: `<svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/></svg>`,
  check: `<svg viewBox="0 0 24 24"><polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>`,
  flag: `<svg viewBox="0 0 24 24"><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/></svg>`,
  star: `<svg viewBox="0 0 24 24"><polygon points="12 2 15.1 8.3 22 9.3 17 14.1 18.2 21 12 17.8 5.8 21 7 14.1 2 9.3 8.9 8.3 12 2"/></svg>`,
  list: `<svg viewBox="0 0 24 24"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><circle cx="3.5" cy="6" r=".5"/><circle cx="3.5" cy="12" r=".5"/><circle cx="3.5" cy="18" r=".5"/></svg>`,
  users: `<svg viewBox="0 0 24 24"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`,
  play: `<polygon points="7 4 20 12 7 20"/>`,
  pause: `<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>`,
};
const plain = md => String(md || "").replace(/[#*_`>\[\]-]+/g, " ").replace(/\s+/g, " ").trim();
const dayLabel = epoch => {
  if (!epoch) return "Sin fecha";
  const d = new Date(epoch * 1000), today = new Date();
  const days = Math.round((new Date(today.toDateString()) - new Date(d.toDateString())) / 86400000);
  if (days === 0) return "Hoy";
  if (days === 1) return "Ayer";
  const label = d.toLocaleDateString("es-ES", { weekday: "long", day: "numeric", month: "long", ...(d.getFullYear() !== today.getFullYear() && { year: "numeric" }) });
  return label[0].toUpperCase() + label.slice(1);
};
const fmtTime = epoch => epoch ? new Date(epoch * 1000).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" }) : "";
const STATUS_LABEL = { nuevo: "Sin procesar", transcribiendo: "Transcribiendo…", resumiendo: "Resumiendo…", error: "Error" };

async function renderList() {
  const q = $("#search").value.trim().toLowerCase();
  const recs = (await db.all()).sort((a, b) => b.epoch - a.epoch)
    .filter(r => !q || [r.title, r.summary?.summary, r.transcript?.text].some(x => x?.toLowerCase().includes(q)));
  let html = "", lastDay = null;
  for (const r of recs) {
    const day = dayLabel(r.epoch);
    if (day !== lastDay) html += `<div class="day">${esc(day)}</div>`;
    lastDay = day;
    const live = r.complete === false;
    const badge = live ? `<span class="badge live">Grabando</span>`
      : r.status === "listo" ? "" : `<span class="badge ${r.status === "error" ? "error" : r.status === "nuevo" ? "" : "work"}">${esc(STATUS_LABEL[r.status] || r.status)}</span>`;
    const excerpt = plain(r.summary?.summary) || (r.transcript?.text ?? "");
    html += `<button class="item${current?.id === r.id ? " sel" : ""}" data-id="${esc(r.id)}">
      <div class="item-main">
        <div class="t">${esc(r.title || (live ? "Grabación en curso" : "Grabación sin título"))}</div>
        ${excerpt ? `<div class="ex">${esc(excerpt.slice(0, 220))}</div>` : ""}
        <div class="m"><span>${fmtTime(r.epoch)}</span><span>·</span><span>${fmtDur(r.duration)}</span>${badge}
          ${serverOn() && r.complete && r.serverAt === r.updatedAt && r.serverAudio ? `<span class="cloud" title="Guardada en el servidor">${ICON.cloud}</span>` : ""}</div>
      </div>${ICON.chevron}
    </button>`;
  }
  $("#list").innerHTML = html || (q ? `<p class="empty">Nada coincide con «${esc(q)}».</p>`
    : `<p class="empty">${ICON.mic}Aún no hay grabaciones.<br>Graba con el botón A del StickS3 y conéctalo.</p>`);
  document.querySelectorAll(".item").forEach(el => (el.onclick = () => (location.hash = `#/r/${encodeURIComponent(el.dataset.id)}`)));
}
$("#search").oninput = renderList;

let audioUrl = null;
async function openDetail(id) {
  current = await db.get(id);
  if (!current) return (location.hash = "#/");
  tab = current.summary ? "summary" : current.transcript ? "transcript" : "summary";
  show("viewDetail");
  renderDetail();
  renderPlayer();
  if (WIDE.matches) renderList();
  try {
    current = await ensureAudio(id);
    if (audioUrl) URL.revokeObjectURL(audioUrl);
    audioUrl = URL.createObjectURL(audioBlob(current));
    $("#audio").src = audioUrl;
  } catch (e) {
    toast(`No se pudo cargar el audio: ${e.message}`);
  }
}

function renderDetail() {
  const r = current;
  if (!r) return;
  const live = r.complete === false;
  if (document.activeElement !== $("#dTitle")) $("#dTitle").textContent = r.title || (live ? "Grabación en curso" : "Grabación sin procesar");
  const LANGS = { es: "Español", spanish: "Español", en: "Inglés", english: "Inglés", ca: "Catalán", fr: "Francés", pt: "Portugués", de: "Alemán", it: "Italiano" };
  const lang = r.transcript?.language;
  $("#dMeta").innerHTML = [fmtDate(r.epoch), fmtDur(r.duration), lang && (LANGS[lang.toLowerCase()] || lang), r.summary?.participants?.length && `${r.summary.participants.length} participantes`]
    .filter(Boolean).map(x => `<span class="chip">${esc(x)}</span>`).join("");
  const st = $("#dStatus");
  st.hidden = !live && (r.status === "listo" || (r.status === "nuevo" && !processing.has(r.id)));
  st.className = "status" + (r.status === "error" ? " error" : live ? " live" : "");
  st.textContent = live ? "Grabando: el audio llega al móvil cada 30 s y se procesará al terminar."
    : r.status === "error" ? `Error: ${r.error}` : `Procesando: ${r.status}…`;
  $("#process").hidden = live;
  $("#process").querySelector("span").textContent = r.transcript ? "Volver a transcribir" : "Transcribir y resumir";
  $("#resummarize").hidden = !r.transcript || live;
  document.querySelectorAll("#tabs button").forEach(b => b.classList.toggle("on", b.dataset.tab === tab));

  const s = r.summary, t = r.transcript;
  let html = "";
  const card = (icon, title, inner) => `<section class="card"><h3>${icon}${title}</h3>${inner}</section>`;
  if (tab === "summary") {
    if (!s) html = `<p class="empty">${ICON.doc}${live ? "El resumen aparecerá al terminar la grabación." : t ? "Sin resumen todavía." : "Sin procesar todavía.<br>Pulsa «Transcribir y resumir»."}</p>`;
    else {
      html = card(ICON.doc, "Resumen", `<div class="prose">${marked.parse(s.summary || "")}</div>`);
      if (s.action_items.length) html += card(ICON.check, "Tareas", `<ul class="todo">${s.action_items.map(a =>
        `<li><span class="box"></span><span>${esc(a.task)}${a.owner || a.due ? `<br><span class="who">${esc([a.owner, a.due].filter(Boolean).join(" · "))}</span>` : ""}</span></li>`).join("")}</ul>`);
      if (s.decisions.length) html += card(ICON.flag, "Decisiones", `<ul>${s.decisions.map(x => `<li>${esc(x)}</li>`).join("")}</ul>`);
      if (s.key_points.length) html += card(ICON.star, "Puntos clave", `<ul>${s.key_points.map(x => `<li>${esc(x)}</li>`).join("")}</ul>`);
      if (s.topics.length) html += card(ICON.list, "Temas", s.topics.map(x =>
        `<div class="topic"><span class="ts" data-t="${toSec(x.timestamp)}">${esc(String(x.timestamp).replace(/[[\]]/g, ""))}</span><span>${esc(x.topic)}</span></div>`).join(""));
      if (s.participants.length) html += card(ICON.users, "Participantes", `<div class="people">${s.participants.map(p => `<span>${esc(p)}</span>`).join("")}</div>`);
    }
  } else if (tab === "transcript") {
    html = t ? `<div class="transcript">${t.segments.map(x => `<div class="seg" data-start="${x.start}" data-end="${x.end}">
      <span class="ts" data-t="${x.start}">${fmtTs(x.start)}</span><span>${esc(x.text)}</span></div>`).join("")}</div>`
      : `<p class="empty">${ICON.doc}Sin transcripción todavía.</p>`;
  } else {
    html = t ? `<form class="ask" id="askForm"><input id="q" placeholder="Pregunta sobre esta conversación…" autocomplete="off"><button class="primary">Preguntar</button></form><div id="answer"></div>`
      : `<p class="empty">${ICON.doc}Transcribe la grabación para poder preguntar.</p>`;
  }
  const body = $("#dBody");
  if (tab !== "ask" || !$("#askForm")) body.innerHTML = html;
  body.querySelectorAll(".ts").forEach(el => (el.onclick = () => { $("#audio").currentTime = Number(el.dataset.t); $("#audio").play(); }));
  const form = $("#askForm");
  if (form) form.onsubmit = async e => {
    e.preventDefault();
    const q = $("#q").value.trim();
    if (!q) return;
    const answer = inner => ($("#answer").innerHTML = `<div class="answer card"><h3>${esc(q)}</h3><div class="prose">${inner}</div></div>`);
    answer("<p>Pensando…</p>");
    try { answer(marked.parse(await ask(current.transcript, q, aiSettings()))); }
    catch (err) { answer(`<p>${esc(err.message)}</p>`); }
  };
}

const audio = $("#audio"), seek = $("#seek");
const mmss = x => (isFinite(x) ? `${Math.floor(x / 60)}:${String(Math.floor(x % 60)).padStart(2, "0")}` : "0:00");
const audioDur = () => (isFinite(audio.duration) && audio.duration) || current?.duration || 0;
function renderPlayer() {
  const p = audioDur() ? audio.currentTime / audioDur() : 0;
  if (!seek.matches(":active")) seek.value = Math.round(p * 1000);
  seek.style.setProperty("--p", `${p * 100}%`);
  $("#tCur").textContent = mmss(audio.currentTime);
  $("#tDur").textContent = mmss(audioDur());
  $("#playIcon").innerHTML = audio.paused ? ICON.play : ICON.pause;
}
["play", "pause", "loadedmetadata", "durationchange", "emptied"].forEach(ev => audio.addEventListener(ev, renderPlayer));
$("#playBtn").onclick = () => (audio.paused ? audio.play() : audio.pause());
seek.oninput = () => { audio.currentTime = (seek.value / 1000) * audioDur(); renderPlayer(); };
$("#speed").onclick = () => {
  const speeds = [1, 1.25, 1.5, 2], next = speeds[(speeds.indexOf(audio.playbackRate) + 1) % speeds.length];
  audio.playbackRate = next;
  $("#speed").textContent = `${String(next).replace(".", ",")}×`;
};
audio.ontimeupdate = () => {
  renderPlayer();
  const now = audio.currentTime;
  document.querySelectorAll(".seg[data-start]").forEach(el => el.classList.toggle("now", now >= el.dataset.start && now < el.dataset.end));
};
document.querySelectorAll("#tabs button").forEach(b => (b.onclick = () => { tab = b.dataset.tab; renderDetail(); }));
$("#dTitle").onblur = () => {
  const title = $("#dTitle").textContent.trim();
  if (title && title !== current.title) patch(current.id, { title, titleEdited: true });
};
$("#process").onclick = () => process(current.id);
$("#resummarize").onclick = () => process(current.id, { onlySummary: true });
$("#delete").onclick = async () => {
  const where = serverOn() ? "del móvil y del servidor" : "del móvil";
  if (!confirm(`¿Eliminar esta grabación ${where}?`)) return;
  if (serverOn()) await api(`/recordings/${encodeURIComponent(current.id)}`, { method: "DELETE" }).catch(e => toast(e.message));
  await db.del(current.id);
  current = null;
  location.hash = "#/";
};
$("#download").onclick = () => {
  const a = document.createElement("a");
  a.href = audioUrl;
  a.download = `${(current.title || current.recId || "grabacion").replace(/[^\w\- áéíóúñÁÉÍÓÚÑ]/g, "")}.${current.codec === "adpcm" ? "wav" : "ogg"}`;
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
  toggleAiSource();
  renderAccount();
  navigator.storage?.estimate?.().then(e => {
    $("#storageInfo").textContent = `Espacio usado en el móvil: ${(e.usage / 1048576).toFixed(1)} MB`;
  });
}
function toggleAiSource() {
  const own = form.elements.aiSource.value === "own";
  $("#ownAi").hidden = !own;
  $("#serverAiHint").hidden = own;
}
function toggleProvider() {
  document.querySelectorAll("[data-provider]").forEach(el => (el.hidden = el.dataset.provider !== form.elements.llmProvider.value));
}
form.elements.llmProvider.onchange = toggleProvider;
form.elements.aiSource.onchange = toggleAiSource;
$("#preset").onchange = e => { if (e.target.value) form.elements.llmBase.value = e.target.value; };
$("#loadModels").onclick = async () => {
  try {
    const models = await listModels({ ...settings, llmBase: form.elements.llmBase.value, llmKey: form.elements.llmKey.value });
    $("#models").innerHTML = models.map(m => `<option value="${esc(m)}">`).join("");
    toast(`${models.length} modelos cargados: toca el campo Modelo para elegir`);
  } catch (e) { toast(e.message); }
};
function renderAccount() {
  $("#loggedIn").hidden = !settings.serverToken;
  $("#loggedOut").hidden = !!settings.serverToken;
  $("#loggedEmail").textContent = settings.serverEmail;
}
$("#loginBtn").onclick = async () => {
  const url = form.elements.serverUrl.value.trim().replace(/\/$/, "");
  try {
    const r = await fetch(`${url}/api/login`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: $("#loginEmail").value, password: $("#loginPassword").value }),
    });
    const d = await r.json();
    if (!r.ok) return toast(d.detail || `Error ${r.status}`);
    saveSettings({ serverUrl: url, serverToken: d.token, serverEmail: d.email });
    $("#loginPassword").value = "";
    renderAccount();
    toast("Sesión iniciada");
    syncServer();
  } catch (e) { toast(`No se puede conectar con el servidor: ${e.message}`); }
};
$("#logoutBtn").onclick = async () => {
  await api("/logout", { method: "POST" }).catch(() => {});
  saveSettings({ serverToken: "", serverEmail: "" });
  renderAccount();
};
form.onsubmit = e => {
  e.preventDefault();
  const next = { ...settings };
  for (const k of Object.keys(DEFAULTS)) {
    if (k === "serverToken" || k === "serverEmail") continue;
    const el = form.elements[k];
    if (el) next[k] = el.type === "checkbox" ? el.checked : el.value.trim();
  }
  saveSettings(next);
  toast("Ajustes guardados");
  history.back();
  syncServer();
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
WIDE.addEventListener("change", route);
$("#back").onclick = () => (history.length > 1 ? history.back() : (location.hash = "#/"));
$("#openSettings").onclick = () => (location.hash = "#/ajustes");

navigator.storage?.persist?.();
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js");
renderDevice();
route();
if (settings.aiSource === "server" ? !serverOn() : !settings.sttKey)
  setTimeout(() => toast(settings.aiSource === "server" ? "Inicia sesión en Ajustes ⚙ para transcribir y resumir" : "Configura la clave de transcripción en Ajustes ⚙", 5000), 800);

// Reanudar procesados que quedaron a medias y sincronizar con el servidor
db.all().then(all => {
  incompleteIds = new Set(all.filter(r => r.complete === false).map(r => r.recId));
  all.filter(r => r.complete !== false && !["listo", "error", "nuevo"].includes(r.status)).forEach(r => process(r.id));
  syncServer();
});
window.addEventListener("online", syncServer);
setInterval(syncServer, 5 * 60 * 1000);
