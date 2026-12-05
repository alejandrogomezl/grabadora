// Decodificador IMA-ADPCM para los ficheros del StickS3 (ver firmware/src/main.cpp)
export const HEADER_BYTES = 16;
export const BLOCK_BYTES = 256;
export const BLOCK_SAMPLES = 505;

const STEP = [7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97,
  107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
  876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871,
  5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623,
  27086, 29794, 32767];
const INDEX = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];

export function parseHeader(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = String.fromCharCode(...bytes.subarray(0, 4));
  if (magic !== "GRB1") throw new Error("Fichero de audio no reconocido");
  return { sampleRate: v.getUint32(4, true), epoch: v.getUint32(8, true) };
}

export function durationOf(byteLength, sampleRate) {
  const blocks = Math.floor(Math.max(0, byteLength - HEADER_BYTES) / BLOCK_BYTES);
  return (blocks * BLOCK_SAMPLES) / sampleRate;
}

export function decode(bytes) {
  const blocks = Math.floor((bytes.length - HEADER_BYTES) / BLOCK_BYTES);
  const out = new Int16Array(blocks * BLOCK_SAMPLES);
  let o = 0;
  for (let b = 0; b < blocks; b++) {
    const p = HEADER_BYTES + b * BLOCK_BYTES;
    let pred = (bytes[p] | (bytes[p + 1] << 8)) << 16 >> 16;
    let index = Math.min(88, bytes[p + 2]);
    out[o++] = pred;
    for (let i = 0; i < 252; i++) {
      const byte = bytes[p + 4 + i];
      for (const code of [byte & 15, byte >> 4]) {
        const step = STEP[index];
        let delta = step >> 3;
        if (code & 4) delta += step;
        if (code & 2) delta += step >> 1;
        if (code & 1) delta += step >> 2;
        pred += code & 8 ? -delta : delta;
        pred = pred < -32768 ? -32768 : pred > 32767 ? 32767 : pred;
        index += INDEX[code];
        index = index < 0 ? 0 : index > 88 ? 88 : index;
        out[o++] = pred;
      }
    }
  }
  return out;
}

export function wavBlob(pcm, sampleRate) {
  const buf = new ArrayBuffer(44 + pcm.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF"); v.setUint32(4, 36 + pcm.length * 2, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, pcm.length * 2, true);
  new Int16Array(buf, 44).set(pcm);
  return new Blob([buf], { type: "audio/wav" });
}
