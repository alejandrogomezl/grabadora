#include <cstdint>
#include <cstdio>
#include <cstring>
#include <algorithm>
static const int16_t STEP_TABLE[89] = {
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97,
  107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
  876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871,
  5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623,
  27086, 29794, 32767};
static const int8_t INDEX_TABLE[16] = {-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8};

struct AdpcmState {
  int32_t predictor = 0;
  int32_t index = 0;
};

static uint8_t adpcmEncodeSample(AdpcmState& st, int16_t sample) {
  int32_t step = STEP_TABLE[st.index];
  int32_t diff = sample - st.predictor;
  uint8_t code = 0;
  if (diff < 0) {
    code = 8;
    diff = -diff;
  }
  int32_t delta = step >> 3;
  if (diff >= step) { code |= 4; diff -= step; delta += step; }
  step >>= 1;
  if (diff >= step) { code |= 2; diff -= step; delta += step; }
  step >>= 1;
  if (diff >= step) { code |= 1; delta += step; }
  st.predictor += (code & 8) ? -delta : delta;
  st.predictor = std::max<int32_t>(-32768, std::min<int32_t>(32767, st.predictor));
  st.index = std::max<int32_t>(0, std::min<int32_t>(88, st.index + INDEX_TABLE[code]));
  return code;
}

// 505 muestras -> 256 bytes: cabecera (muestra inicial, índice) + 504 nibbles
static void adpcmEncodeBlock(AdpcmState& st, const int16_t* pcm, uint8_t* out) {
  st.predictor = pcm[0];
  out[0] = pcm[0] & 0xFF;
  out[1] = (pcm[0] >> 8) & 0xFF;
  out[2] = st.index;
  out[3] = 0;
  for (size_t i = 0; i < 252; i++) {
    uint8_t lo = adpcmEncodeSample(st, pcm[1 + 2 * i]);
    uint8_t hi = adpcmEncodeSample(st, pcm[2 + 2 * i]);
    out[4 + i] = lo | (hi << 4);
  }
}


int main(int argc, char** argv) {
  FILE* in = fopen(argv[1], "rb"); FILE* out = fopen(argv[2], "wb");
  uint8_t hdr[16] = {'G','R','B','1'}; uint32_t rate = 16000, epoch = 1764930000; memcpy(hdr+4,&rate,4); memcpy(hdr+8,&epoch,4);
  fwrite(hdr,1,16,out); AdpcmState st; int16_t pcm[505]; uint8_t blk[256];
  while (fread(pcm, 2, 505, in) == 505) { adpcmEncodeBlock(st, pcm, blk); fwrite(blk,1,256,out); }
  fclose(in); fclose(out);
}