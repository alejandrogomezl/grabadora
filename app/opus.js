// Partes Opus del StickS3 (ver firmware/src/main.cpp) -> fichero Ogg Opus estándar,
// que se reproduce en el navegador y se puede enviar tal cual a la transcripción.
export const HEADER_BYTES = 16;
const FRAME_MS = 20;

export function parsePart(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (String.fromCharCode(...bytes.subarray(0, 4)) !== "GRB2") throw new Error("Parte de audio no reconocida");
  const packets = [];
  let p = HEADER_BYTES;
  while (p + 2 <= bytes.length) {
    const len = v.getUint16(p, true);
    if (!len || p + 2 + len > bytes.length) break;  // parte cortada por un apagado
    packets.push(bytes.slice(p + 2, p + 2 + len));
    p += 2 + len;
  }
  return { sampleRate: v.getUint32(4, true), epoch: v.getUint32(8, true), part: v.getUint16(12, true), packets };
}

// Paquetes concatenados como [len u16][paquete]... (así se guardan en el móvil)
export function packPackets(packets) {
  const out = new Uint8Array(packets.reduce((a, p) => a + 2 + p.length, 0));
  let o = 0;
  for (const p of packets) {
    out[o] = p.length & 255;
    out[o + 1] = p.length >> 8;
    out.set(p, o + 2);
    o += 2 + p.length;
  }
  return out;
}

export function unpackPackets(bytes) {
  const packets = [];
  for (let p = 0; p + 2 <= bytes.length;) {
    const len = bytes[p] | (bytes[p + 1] << 8);
    if (!len || p + 2 + len > bytes.length) break;
    packets.push(bytes.subarray(p + 2, p + 2 + len));
    p += 2 + len;
  }
  return packets;
}

export const packetsDuration = n => (n * FRAME_MS) / 1000;

// ------------------------------------------------------------------ Ogg

const CRC = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let r = i << 24;
  for (let j = 0; j < 8; j++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
  CRC[i] = r >>> 0;
}
function crc32(bytes) {
  let c = 0;
  for (const b of bytes) c = ((c << 8) ^ CRC[((c >>> 24) ^ b) & 255]) >>> 0;
  return c;
}

function page(packets, granule, seq, flags) {
  const lacing = [];
  for (const p of packets) {
    let n = p.length;
    while (n >= 255) { lacing.push(255); n -= 255; }
    lacing.push(n);
  }
  const body = packets.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(27 + lacing.length + body);
  const v = new DataView(out.buffer);
  out.set([0x4f, 0x67, 0x67, 0x53]);  // "OggS"
  out[5] = flags;
  v.setBigUint64(6, BigInt(granule), true);
  v.setUint32(14, 0x47524142, true);  // serial
  v.setUint32(18, seq, true);
  out[26] = lacing.length;
  out.set(lacing, 27);
  let o = 27 + lacing.length;
  for (const p of packets) { out.set(p, o); o += p.length; }
  v.setUint32(22, crc32(out), true);
  return out;
}

export function oggOpus(packets, inputRate = 16000) {
  const head = new Uint8Array(19);
  const hv = new DataView(head.buffer);
  head.set([..."OpusHead"].map(c => c.charCodeAt(0)));
  head[8] = 1;            // versión
  head[9] = 1;            // canales
  hv.setUint16(10, 312, true);  // pre-skip (muestras a 48 kHz)
  hv.setUint32(12, inputRate, true);
  const vendor = new TextEncoder().encode("grabadora");
  const tags = new Uint8Array(8 + 4 + vendor.length + 4);
  tags.set([..."OpusTags"].map(c => c.charCodeAt(0)));
  new DataView(tags.buffer).setUint32(8, vendor.length, true);
  tags.set(vendor, 12);

  const pages = [page([head], 0, 0, 0x02), page([tags], 0, 1, 0)];
  const perFrame = 48 * FRAME_MS;  // la granule de Opus va siempre a 48 kHz
  let granule = 0, seq = 2;
  for (let i = 0; i < packets.length; i += 50) {
    const group = packets.slice(i, i + 50);
    granule += group.length * perFrame;
    pages.push(page(group, granule, seq++, i + 50 >= packets.length ? 0x04 : 0));
  }
  if (packets.length === 0) pages.push(page([], 0, seq, 0x04));
  return new Blob(pages, { type: "audio/ogg" });
}
