// Pruebas de los formatos de audio de la app: node --test app/tests/*.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parsePart, packPackets, unpackPackets, packetsDuration, oggOpus } from "../opus.js";
import { decode, parseHeader, durationOf } from "../adpcm.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function part(packets, { epoch = 1765000000, part = 1, truncate = 0 } = {}) {
  const hdr = Buffer.alloc(16);
  hdr.write("GRB2");
  hdr.writeUInt32LE(16000, 4);
  hdr.writeUInt32LE(epoch, 8);
  hdr.writeUInt16LE(part, 12);
  const body = Buffer.concat(packets.flatMap(p => { const l = Buffer.alloc(2); l.writeUInt16LE(p.length); return [l, Buffer.from(p)]; }));
  const all = Buffer.concat([hdr, body]);
  return new Uint8Array(all.subarray(0, all.length - truncate));
}
const fakePackets = n => Array.from({ length: n }, (_, i) => new Uint8Array(30 + (i % 7)).fill(i & 255));

test("parsePart lee cabecera y paquetes", () => {
  const p = parsePart(part(fakePackets(10), { part: 3 }));
  assert.equal(p.sampleRate, 16000);
  assert.equal(p.epoch, 1765000000);
  assert.equal(p.part, 3);
  assert.equal(p.packets.length, 10);
});

test("parsePart descarta el último paquete si la parte quedó cortada", () => {
  assert.equal(parsePart(part(fakePackets(10), { truncate: 5 })).packets.length, 9);
});

test("parsePart rechaza ficheros desconocidos", () => {
  assert.throws(() => parsePart(new Uint8Array(32)));
});

test("packPackets / unpackPackets son inversos", () => {
  const pk = fakePackets(50);
  const back = unpackPackets(packPackets(pk));
  assert.equal(back.length, 50);
  back.forEach((p, i) => assert.deepEqual([...p], [...pk[i]]));
  assert.equal(packetsDuration(50), 1);
});

test("oggOpus genera páginas Ogg válidas con granule y fin de flujo", async () => {
  const bytes = new Uint8Array(await oggOpus(fakePackets(120)).arrayBuffer());
  const pages = [];
  for (let p = 0; p < bytes.length;) {
    assert.equal(String.fromCharCode(...bytes.subarray(p, p + 4)), "OggS");
    const nseg = bytes[p + 26];
    const len = bytes.subarray(p + 27, p + 27 + nseg).reduce((a, b) => a + b, 0);
    const view = new DataView(bytes.buffer, p);
    pages.push({ flags: bytes[p + 5], granule: Number(view.getBigUint64(6, true)) });
    p += 27 + nseg + len;
  }
  assert.equal(pages.length, 2 + 3);  // OpusHead, OpusTags y 3 páginas de 50/50/20 paquetes
  assert.equal(pages[0].flags, 0x02);
  assert.equal(pages.at(-1).flags, 0x04);
  assert.equal(pages.at(-1).granule, 120 * 960);
});

test("ffmpeg decodifica el Ogg generado (si está instalado)", async t => {
  try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); } catch { return t.skip("sin ffmpeg"); }
  const dir = mkdtempSync(join(tmpdir(), "grab-"));
  // Paquetes Opus reales: 2 s de tono codificados por ffmpeg y extraídos del Ogg
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=2:sample_rate=16000",
    "-c:a", "libopus", "-b:a", "14k", "-frame_duration", "20", join(dir, "ref.ogg")]);
  const d = readFileSync(join(dir, "ref.ogg"));
  let pos = 0, cur = [], packets = [];
  while (pos < d.length) {
    const nseg = d[pos + 26], segs = d.subarray(pos + 27, pos + 27 + nseg);
    let p = pos + 27 + nseg;
    for (const len of segs) { cur.push(d.subarray(p, p + len)); p += len; if (len < 255) { packets.push(new Uint8Array(Buffer.concat(cur))); cur = []; } }
    pos = p;
  }
  packets = packets.slice(2);
  writeFileSync(join(dir, "out.ogg"), Buffer.from(await oggOpus(packets).arrayBuffer()));
  const dur = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", join(dir, "out.ogg")]).toString());
  assert.ok(Math.abs(dur - packets.length * 0.02) < 0.05, `duración ${dur}`);
  execFileSync("ffmpeg", ["-v", "error", "-i", join(dir, "out.ogg"), "-f", "null", "-"]);
});

test("ADPCM: el decodificador de la app entiende al codificador del firmware (si hay compilador)", t => {
  const enc = join(tmpdir(), "adpcm_encode_test");
  try { execFileSync("c++", ["-std=c++17", "-O2", join(root, "tools", "adpcm_encode.cpp"), "-o", enc]); }
  catch { return t.skip("sin compilador C++"); }
  const dir = mkdtempSync(join(tmpdir(), "grab-"));
  const n = 16000 * 2, pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) pcm[i] = Math.round(8000 * Math.sin(2 * Math.PI * 300 * i / 16000) + 3000 * Math.sin(2 * Math.PI * 1700 * i / 16000));
  writeFileSync(join(dir, "in.pcm"), Buffer.from(pcm.buffer));
  execFileSync(enc, [join(dir, "in.pcm"), join(dir, "out.adp")]);
  assert.ok(existsSync(join(dir, "out.adp")));
  const bytes = new Uint8Array(readFileSync(join(dir, "out.adp")));
  assert.equal(parseHeader(bytes).sampleRate, 16000);
  const out = decode(bytes);
  assert.ok(Math.abs(durationOf(bytes.length, 16000) - out.length / 16000) < 1e-9);
  let sig = 0, err = 0;
  for (let i = 0; i < out.length; i++) { sig += pcm[i] ** 2; err += (pcm[i] - out[i]) ** 2; }
  const snr = 10 * Math.log10(sig / err);
  assert.ok(snr > 20, `SNR ${snr.toFixed(1)} dB`);
});
