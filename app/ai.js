// Transcripción y resumen desde el navegador.
//  - Voz a texto: cualquier API compatible con OpenAI /audio/transcriptions (Groq por defecto)
//  - Resumen: Claude (SDK oficial) o cualquier API compatible con OpenAI /chat/completions
import { wavBlob } from "./adpcm.js";

const SEGMENT_SECONDS = 600;  // 10 min de WAV 16 kHz ≈ 19 MB, por debajo del límite de 25 MB de Groq

export async function transcribe(pcm, sampleRate, s, onProgress) {
  if (!s.sttKey) throw new Error("Falta la clave de transcripción (Ajustes)");
  const base = (s.sttBase || "https://api.groq.com/openai/v1").replace(/\/$/, "");
  const perSeg = SEGMENT_SECONDS * sampleRate;
  const parts = Math.max(1, Math.ceil(pcm.length / perSeg));
  const segments = [];
  let language = null;
  for (let i = 0; i < parts; i++) {
    onProgress?.(`transcribiendo ${parts > 1 ? `${i + 1}/${parts}` : ""}`.trim());
    const offset = (i * perSeg) / sampleRate;
    const form = new FormData();
    form.append("file", wavBlob(pcm.subarray(i * perSeg, (i + 1) * perSeg), sampleRate), "audio.wav");
    form.append("model", s.sttModel || "whisper-large-v3-turbo");
    form.append("response_format", "verbose_json");
    if (s.language) form.append("language", s.language);
    const r = await fetch(`${base}/audio/transcriptions`, {
      method: "POST", headers: { Authorization: `Bearer ${s.sttKey}` }, body: form,
    });
    if (!r.ok) throw new Error(`Transcripción: ${r.status} ${await r.text()}`);
    const data = await r.json();
    language ??= data.language;
    const segs = data.segments?.length ? data.segments : [{ start: 0, end: 0, text: data.text || "" }];
    for (const seg of segs) {
      const text = seg.text.trim();
      if (text) segments.push({ start: seg.start + offset, end: seg.end + offset, text });
    }
  }
  return { language, segments, text: segments.map(x => x.text).join(" ") };
}

export function fmtTs(seconds) {
  seconds = Math.floor(seconds);
  const h = Math.floor(seconds / 3600), m = Math.floor(seconds / 60) % 60, sec = seconds % 60;
  const mm = String(m).padStart(2, "0"), ss = String(sec).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

const transcriptText = t => t.segments.map(s => `[${fmtTs(s.start)}] ${s.text}`).join("\n");

export const SUMMARY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["title", "summary", "key_points", "decisions", "action_items", "topics", "participants"],
  properties: {
    title: { type: "string", description: "Título breve y concreto (máx. 8 palabras)" },
    summary: { type: "string", description: "Resumen en Markdown, 1-4 párrafos" },
    key_points: { type: "array", items: { type: "string" } },
    decisions: { type: "array", items: { type: "string" } },
    action_items: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["task", "owner", "due"],
        properties: {
          task: { type: "string" },
          owner: { type: "string", description: "Responsable o cadena vacía si no consta" },
          due: { type: "string", description: "Plazo mencionado o cadena vacía" },
        },
      },
    },
    topics: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["timestamp", "topic"],
        properties: { timestamp: { type: "string" }, topic: { type: "string" } },
      },
    },
    participants: { type: "array", items: { type: "string" } },
  },
};

const SUMMARY_SYSTEM = `Eres el asistente de una grabadora de voz personal. Recibes la transcripción \
automática (con marcas de tiempo) de una conversación, reunión, llamada o nota de voz.

Escribe en el mismo idioma que la conversación. La transcripción tiene errores de \
reconocimiento: interprétalos por contexto y no los reproduzcas. No hay separación de \
hablantes; infiere quién habla solo cuando sea evidente y no inventes nombres.

- summary: lo esencial para alguien que no estuvo presente; contexto, qué se trató y conclusiones.
- key_points: hechos, cifras e ideas importantes.
- decisions: solo decisiones que se tomaron explícitamente.
- action_items: tareas concretas con responsable y plazo si se mencionan.
- topics: índice cronológico de temas, con la marca de tiempo [mm:ss] donde empieza cada uno.
- participants: personas o roles que intervienen o se mencionan como participantes.

Si es una nota de voz de una sola persona, adapta el resumen (ideas, recordatorios, tareas). \
Deja las listas vacías cuando no aplique; no rellenes.`;

const ASK_SYSTEM = "Responde preguntas sobre la transcripción de una grabación. Basa la respuesta solo en ella, " +
  "cita marcas de tiempo [mm:ss] cuando ayuden y di claramente si no aparece. Responde en el idioma de la " +
  "pregunta, de forma concisa, en Markdown.";

let anthropicModule;
async function claude(s) {
  if (!s.anthropicKey) throw new Error("Falta la clave de Anthropic (Ajustes)");
  anthropicModule ??= await import("https://cdn.jsdelivr.net/npm/@anthropic-ai/sdk@1.12.0/+esm");
  const Anthropic = anthropicModule.default;
  // La clave vive solo en este dispositivo y el usuario es su dueño
  return new Anthropic({ apiKey: s.anthropicKey, dangerouslyAllowBrowser: true });
}

async function claudeCall(s, { system, user, effort, schema }) {
  const client = await claude(s);
  const output_config = { effort };
  if (schema) output_config.format = { type: "json_schema", schema };
  const response = await client.beta.messages.create({
    model: s.anthropicModel || "claude-opus-5-5",
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config,
    system,
    messages: [{ role: "user", content: user }],
  });
  if (response.stop_reason === "refusal") throw new Error("Claude no ha podido procesar esta grabación");
  if (response.stop_reason === "max_tokens") throw new Error("La respuesta se cortó por longitud");
  return response.content.filter(b => b.type === "text").map(b => b.text).join("");
}

async function openaiCall(s, { system, user, json }) {
  const base = (s.llmBase || "https://api.groq.com/openai/v1").replace(/\/$/, "");
  const key = s.llmKey || s.sttKey;
  if (!s.llmModel) throw new Error("Elige un modelo de resumen en Ajustes");
  const body = {
    model: s.llmModel,
    messages: [{ role: "system", content: system }, { role: "user", content: user }],
  };
  if (json) body.response_format = { type: "json_object" };
  const send = b => fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify(b),
  });
  let r = await send(body);
  if (r.status === 400 && json) {  // algunos proveedores no aceptan response_format
    delete body.response_format;
    r = await send(body);
  }
  if (!r.ok) throw new Error(`IA: ${r.status} ${await r.text()}`);
  const data = await r.json();
  return data.choices?.[0]?.message?.content ?? "";
}

function parseJson(text) {
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("La IA no devolvió un resumen válido");
  const d = JSON.parse(text.slice(start, end + 1));
  for (const k of ["key_points", "decisions", "action_items", "topics", "participants"]) d[k] = Array.isArray(d[k]) ? d[k] : [];
  d.title ||= "Grabación";
  d.summary ||= "";
  return d;
}

export async function summarize(transcript, rec, s) {
  const when = rec.epoch ? new Date(rec.epoch * 1000).toLocaleString("es-ES") : "desconocida";
  const user = `Fecha de la grabación: ${when}\nDuración: ${fmtTs(rec.duration)}\n\n` +
    `<transcripcion>\n${transcriptText(transcript)}\n</transcripcion>`;
  if (s.llmProvider === "anthropic") {
    return parseJson(await claudeCall(s, { system: SUMMARY_SYSTEM, user, effort: "medium", schema: SUMMARY_SCHEMA }));
  }
  const system = SUMMARY_SYSTEM + "\n\nResponde solo con un objeto JSON con este esquema:\n" + JSON.stringify(SUMMARY_SCHEMA);
  return parseJson(await openaiCall(s, { system, user, json: true }));
}

export async function ask(transcript, question, s) {
  const user = `<transcripcion>\n${transcriptText(transcript)}\n</transcripcion>\n\n${question}`;
  if (s.llmProvider === "anthropic") return claudeCall(s, { system: ASK_SYSTEM, user, effort: "low" });
  return openaiCall(s, { system: ASK_SYSTEM, user });
}

export async function listModels(s) {
  const base = (s.llmBase || "https://api.groq.com/openai/v1").replace(/\/$/, "");
  const key = s.llmKey || s.sttKey;
  const r = await fetch(`${base}/models`, { headers: key ? { Authorization: `Bearer ${key}` } : {} });
  if (!r.ok) throw new Error(`Modelos: ${r.status}`);
  return (await r.json()).data.map(m => m.id).sort();
}
