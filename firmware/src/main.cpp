// Grabadora para M5StickS3: graba a la flash en IMA-ADPCM y entrega las
// grabaciones al móvil por Bluetooth LE (app web "Grabadora").
//
//   Botón A (frontal):  empezar / parar grabación
//   Botón B (lateral):  encender pantalla / ver detalles
//
// Flujo: micro -> ring buffer en PSRAM -> tarea writer (ADPCM) -> /r/<id>.adp
//        móvil -> comando "get" -> tarea de transferencia -> notificaciones BLE
//
// Formato de fichero: cabecera de 16 bytes ("GRB1", sample_rate u32, epoch u32,
// reservado u32) seguida de bloques IMA-ADPCM mono de 256 bytes (505 muestras),
// con la misma disposición que los WAV IMA-ADPCM.
//
// Protocolo BLE (servicio SVC_UUID):
//   CMD  (write)  texto:  list | get <id> <offset> | del <id> | time <epoch> | rec 1|0 | stop
//   RESP (notify) líneas JSON terminadas en '\n' (pueden llegar troceadas)
//   DATA (notify) [offset u32 LE][bytes del fichero]

#include <M5Unified.h>
#include <NimBLEDevice.h>
#include <LittleFS.h>
#include <Preferences.h>
#include <freertos/stream_buffer.h>
#include <sys/time.h>
#include <vector>
#include <algorithm>

static constexpr uint32_t SAMPLE_RATE = 16000;
static constexpr size_t BLOCK_SAMPLES = 1600;  // 100 ms por lectura del micro
static constexpr size_t NUM_BLOCKS = 3;
static constexpr size_t RING_BYTES = 512 * 1024;
static constexpr size_t ADPCM_BLOCK = 256;
static constexpr size_t ADPCM_SAMPLES = 505;
static constexpr size_t HEADER_BYTES = 16;
static constexpr size_t MIN_FREE_FS = 64 * 1024;
static constexpr uint32_t BYTES_PER_SEC = SAMPLE_RATE * ADPCM_BLOCK / ADPCM_SAMPLES;  // ~8.1 KB/s
static constexpr uint32_t SCREEN_DIM_MS = 20000;
static constexpr const char* REC_DIR = "/r";
static constexpr const char* DEVICE_NAME = "Grabadora-S3";

static constexpr const char* SVC_UUID = "9a1f0001-6c3b-4f43-9b6e-6a8f4c1d2e01";
static constexpr const char* CMD_UUID = "9a1f0002-6c3b-4f43-9b6e-6a8f4c1d2e01";
static constexpr const char* RESP_UUID = "9a1f0003-6c3b-4f43-9b6e-6a8f4c1d2e01";
static constexpr const char* DATA_UUID = "9a1f0004-6c3b-4f43-9b6e-6a8f4c1d2e01";

static Preferences prefs;
static StreamBufferHandle_t ring;
static int16_t* micBlocks[NUM_BLOCKS];
static SemaphoreHandle_t fsMutex;
static QueueHandle_t cmdQueue;

static NimBLECharacteristic* respChr;
static NimBLECharacteristic* dataChr;
static volatile bool bleConnected = false;
static volatile uint16_t bleMtu = 23;

static volatile bool recording = false;
static volatile bool stopRequested = false;
static volatile bool storageFull = false;
static volatile bool abortTransfer = false;
static volatile uint32_t xferDone = 0, xferTotal = 0;
static char recName[16] = "";
static uint32_t recStartMs = 0;
static float micLevel = 0;

static uint32_t lastActivityMs = 0;
static bool screenDim = false;
static bool showInfo = false;

// ---------------------------------------------------------------- IMA ADPCM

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

// ---------------------------------------------------------------- utilidades

static void touchActivity() {
  lastActivityMs = millis();
  if (screenDim) {
    M5.Display.setBrightness(128);
    screenDim = false;
  }
}

static bool timeValid() { return time(nullptr) > 1700000000; }

static uint32_t freeBytes() { return LittleFS.totalBytes() - LittleFS.usedBytes(); }

struct RecInfo {
  String name;
  uint32_t size;
  uint32_t epoch;
};

static void listRecordings(std::vector<RecInfo>& out) {
  out.clear();
  xSemaphoreTake(fsMutex, portMAX_DELAY);
  File dir = LittleFS.open(REC_DIR);
  if (dir) {
    for (File f = dir.openNextFile(); f; f = dir.openNextFile()) {
      String n = f.name();
      if (n.endsWith(".adp")) {
        n = n.substring(0, n.length() - 4);
        uint8_t hdr[HEADER_BYTES] = {0};
        f.read(hdr, sizeof(hdr));
        uint32_t epoch;
        memcpy(&epoch, hdr + 8, 4);
        if (!(recording && n == recName)) out.push_back({n, (uint32_t)f.size(), epoch});
      }
      f.close();
    }
    dir.close();
  }
  xSemaphoreGive(fsMutex);
  std::sort(out.begin(), out.end(), [](const RecInfo& a, const RecInfo& b) { return a.name < b.name; });
}

// ---------------------------------------------------------------- BLE

static void sendLine(const String& line) {
  if (!bleConnected) return;
  String s = line + "\n";
  size_t chunk = std::max<int>(20, bleMtu - 3);
  for (size_t i = 0; i < s.length(); i += chunk) {
    size_t n = std::min(chunk, s.length() - i);
    for (int tries = 0; tries < 50 && bleConnected; tries++) {
      if (respChr->notify((const uint8_t*)s.c_str() + i, n)) break;
      vTaskDelay(pdMS_TO_TICKS(5));
    }
  }
}

static String statusJson() {
  std::vector<RecInfo> recs;
  listRecordings(recs);
  char buf[200];
  snprintf(buf, sizeof(buf),
           "{\"t\":\"status\",\"rec\":%s,\"secs\":%lu,\"bat\":%d,\"chg\":%s,\"free\":%lu,\"freeSecs\":%lu,\"n\":%u}",
           recording ? "true" : "false", recording ? (unsigned long)((millis() - recStartMs) / 1000) : 0UL,
           (int)M5.Power.getBatteryLevel(), M5.Power.isCharging() ? "true" : "false", (unsigned long)freeBytes(),
           (unsigned long)(freeBytes() / BYTES_PER_SEC), (unsigned)recs.size());
  return buf;
}

class ServerCallbacks : public NimBLEServerCallbacks {
  void onConnect(NimBLEServer* s, NimBLEConnInfo& info) override {
    bleConnected = true;
    s->updateConnParams(info.getConnHandle(), 6, 12, 0, 400);  // 7.5-15 ms para transferir rápido
  }
  void onDisconnect(NimBLEServer*, NimBLEConnInfo&, int) override {
    bleConnected = false;
    abortTransfer = true;
    bleMtu = 23;
    NimBLEDevice::startAdvertising();
  }
  void onMTUChange(uint16_t mtu, NimBLEConnInfo&) override { bleMtu = mtu; }
};

class CmdCallbacks : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic* c, NimBLEConnInfo&) override {
    std::string v = c->getValue();
    if (v.rfind("stop", 0) == 0) abortTransfer = true;
    char* copy = strdup(v.c_str());
    if (xQueueSend(cmdQueue, &copy, 0) != pdTRUE) free(copy);
  }
};

static void startRecording();
static void stopRecording();
static volatile int pendingRecCmd = -1;  // rec 1/0 desde el móvil, se ejecuta en loop()

static void sendFile(const String& name, uint32_t offset) {
  String path = String(REC_DIR) + "/" + name + ".adp";
  xSemaphoreTake(fsMutex, portMAX_DELAY);
  File f = LittleFS.open(path, "r");
  uint32_t size = f ? f.size() : 0;
  if (f && offset) f.seek(offset);
  xSemaphoreGive(fsMutex);
  if (!f) {
    sendLine("{\"t\":\"error\",\"msg\":\"no existe " + name + "\"}");
    return;
  }
  abortTransfer = false;
  xferTotal = size;
  xferDone = offset;
  static uint8_t pkt[520];
  while (offset < size && bleConnected && !abortTransfer) {
    size_t payload = std::min<size_t>(std::max<int>(20, bleMtu - 3) - 4, sizeof(pkt) - 4);
    xSemaphoreTake(fsMutex, portMAX_DELAY);
    size_t n = f.read(pkt + 4, payload);
    xSemaphoreGive(fsMutex);
    if (n == 0) break;
    memcpy(pkt, &offset, 4);
    int tries = 0;
    while (!dataChr->notify(pkt, n + 4) && bleConnected && !abortTransfer && tries++ < 400)
      vTaskDelay(pdMS_TO_TICKS(3));
    offset += n;
    xferDone = offset;
  }
  xSemaphoreTake(fsMutex, portMAX_DELAY);
  f.close();
  xSemaphoreGive(fsMutex);
  xferTotal = 0;
  if (!abortTransfer && bleConnected)
    sendLine("{\"t\":\"done\",\"id\":\"" + name + "\",\"size\":" + String(size) + "}");
}

static void cmdTask(void*) {
  uint32_t lastStatus = 0;
  for (;;) {
    char* raw = nullptr;
    if (xQueueReceive(cmdQueue, &raw, pdMS_TO_TICKS(250)) == pdTRUE) {
      String cmd(raw);
      free(raw);
      cmd.trim();
      touchActivity();
      if (cmd == "list") {
        std::vector<RecInfo> recs;
        listRecordings(recs);
        String out = "{\"t\":\"list\",\"files\":[";
        for (size_t i = 0; i < recs.size(); i++) {
          if (i) out += ",";
          out += "{\"id\":\"" + recs[i].name + "\",\"size\":" + String(recs[i].size) +
                 ",\"epoch\":" + String(recs[i].epoch) + "}";
        }
        sendLine(out + "]}");
      } else if (cmd.startsWith("get ")) {
        int sp = cmd.indexOf(' ', 4);
        String name = sp > 0 ? cmd.substring(4, sp) : cmd.substring(4);
        uint32_t offset = sp > 0 ? cmd.substring(sp + 1).toInt() : 0;
        sendFile(name, offset);
      } else if (cmd.startsWith("del ")) {
        String name = cmd.substring(4);
        xSemaphoreTake(fsMutex, portMAX_DELAY);
        bool ok = LittleFS.remove(String(REC_DIR) + "/" + name + ".adp");
        xSemaphoreGive(fsMutex);
        sendLine("{\"t\":\"del\",\"id\":\"" + name + "\",\"ok\":" + (ok ? "true" : "false") + "}");
      } else if (cmd.startsWith("time ")) {
        time_t epoch = (time_t)cmd.substring(5).toInt();
        struct timeval tv = {epoch, 0};
        settimeofday(&tv, nullptr);
        if (M5.Rtc.isEnabled()) {
          struct tm t;
          gmtime_r(&epoch, &t);
          M5.Rtc.setDateTime(&t);
        }
      } else if (cmd == "rec 1") {
        pendingRecCmd = 1;
      } else if (cmd == "rec 0") {
        pendingRecCmd = 0;
      }
      if (!cmd.startsWith("get ")) sendLine(statusJson());
    }
    if (bleConnected && millis() - lastStatus > 1000) {
      lastStatus = millis();
      sendLine(statusJson());
    }
  }
}

static void setupBle() {
  NimBLEDevice::init(DEVICE_NAME);
  NimBLEDevice::setMTU(517);
  NimBLEDevice::setPower(9);
  NimBLEServer* server = NimBLEDevice::createServer();
  server->setCallbacks(new ServerCallbacks());
  NimBLEService* svc = server->createService(SVC_UUID);
  NimBLECharacteristic* cmd = svc->createCharacteristic(CMD_UUID, NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_NR);
  cmd->setCallbacks(new CmdCallbacks());
  respChr = svc->createCharacteristic(RESP_UUID, NIMBLE_PROPERTY::NOTIFY);
  dataChr = svc->createCharacteristic(DATA_UUID, NIMBLE_PROPERTY::NOTIFY);
  svc->start();
  NimBLEAdvertising* adv = NimBLEDevice::getAdvertising();
  adv->setName(DEVICE_NAME);
  adv->addServiceUUID(SVC_UUID);
  adv->enableScanResponse(true);
  adv->start();
}

// ---------------------------------------------------------------- writer

static void writerTask(void*) {
  static int16_t pcm[ADPCM_SAMPLES];
  static uint8_t out[ADPCM_BLOCK * 16];
  size_t pcmFill = 0, outFill = 0;
  AdpcmState st;
  File file;

  auto flushOut = [&]() {
    if (!outFill) return;
    xSemaphoreTake(fsMutex, portMAX_DELAY);
    if (freeBytes() < MIN_FREE_FS) storageFull = true;
    else if (file) file.write(out, outFill);
    xSemaphoreGive(fsMutex);
    outFill = 0;
  };

  for (;;) {
    if (recording && !file) {
      xSemaphoreTake(fsMutex, portMAX_DELAY);
      file = LittleFS.open(String(REC_DIR) + "/" + recName + ".adp", "w");
      uint8_t hdr[HEADER_BYTES] = {'G', 'R', 'B', '1'};
      uint32_t rate = SAMPLE_RATE, epoch = timeValid() ? (uint32_t)time(nullptr) : 0;
      memcpy(hdr + 4, &rate, 4);
      memcpy(hdr + 8, &epoch, 4);
      if (file) file.write(hdr, sizeof(hdr));
      xSemaphoreGive(fsMutex);
      st = AdpcmState();
      pcmFill = outFill = 0;
    }
    size_t want = (ADPCM_SAMPLES - pcmFill) * sizeof(int16_t);
    size_t n = xStreamBufferReceive(ring, (uint8_t*)(pcm + pcmFill), want, pdMS_TO_TICKS(100));
    pcmFill += n / sizeof(int16_t);
    if (pcmFill == ADPCM_SAMPLES) {
      adpcmEncodeBlock(st, pcm, out + outFill);
      outFill += ADPCM_BLOCK;
      pcmFill = 0;
      if (outFill == sizeof(out)) flushOut();
    }
    if (n == 0 && stopRequested && !recording) {
      // El micro ya paró y el ring está vacío: cerrar el fichero (se descarta el bloque incompleto)
      flushOut();
      xSemaphoreTake(fsMutex, portMAX_DELAY);
      if (file) file.close();
      xSemaphoreGive(fsMutex);
      file = File();
      pcmFill = 0;
      stopRequested = false;
    }
  }
}

// ---------------------------------------------------------------- grabación

static void startRecording() {
  if (recording || stopRequested) return;
  if (freeBytes() < MIN_FREE_FS * 2) {
    storageFull = true;
    return;
  }
  storageFull = false;
  uint32_t counter = prefs.getUInt("counter", 0) + 1;
  prefs.putUInt("counter", counter);
  snprintf(recName, sizeof(recName), "R%06lu", (unsigned long)counter);
  recStartMs = millis();
  xStreamBufferReset(ring);
  recording = true;
  M5.Mic.begin();
}

static void stopRecording() {
  if (!recording) return;
  while (M5.Mic.isRecording()) delay(1);
  M5.Mic.end();
  recording = false;
  stopRequested = true;
}

static void pumpMic() {
  static size_t idx = 0, queued = 0;
  if (!recording) {
    idx = queued = 0;
    return;
  }
  // record() encola el bloque y bloquea si ya hay dos en vuelo, así que el
  // bloque de hace dos vueltas ya está completo.
  if (!M5.Mic.record(micBlocks[idx], BLOCK_SAMPLES, SAMPLE_RATE)) return;
  queued++;
  if (queued >= NUM_BLOCKS) {
    int16_t* done = micBlocks[(idx + 1) % NUM_BLOCKS];
    xStreamBufferSend(ring, done, BLOCK_SAMPLES * sizeof(int16_t), 0);
    int32_t peak = 0;
    for (size_t i = 0; i < BLOCK_SAMPLES; i += 4) peak = std::max<int32_t>(peak, abs(done[i]));
    micLevel = micLevel * 0.6f + (peak / 32768.0f) * 0.4f;
  }
  idx = (idx + 1) % NUM_BLOCKS;
}

// ---------------------------------------------------------------- pantalla

static String fmtMinutes(uint32_t secs) {
  return secs >= 3600 ? String(secs / 3600) + " h " + String((secs % 3600) / 60) + " min"
                      : String(secs / 60) + " min";
}

static void drawUi() {
  static uint32_t last = 0;
  static size_t recCount = 0;
  static uint32_t lastCount = 0;
  if (millis() - last < 200) return;
  last = millis();
  if (millis() - lastCount > 2000) {
    std::vector<RecInfo> recs;
    listRecordings(recs);
    recCount = recs.size();
    lastCount = millis();
  }

  auto& d = M5.Display;
  static M5Canvas canvas(&d);
  if (!canvas.getBuffer()) canvas.createSprite(d.width(), d.height());
  canvas.fillScreen(TFT_BLACK);
  canvas.setFont(&fonts::Font2);

  // Barra superior: Bluetooth, batería
  canvas.setTextDatum(top_left);
  canvas.setTextColor(bleConnected ? TFT_CYAN : TFT_DARKGREY);
  canvas.drawString(bleConnected ? "Movil conectado" : "Bluetooth", 4, 2);
  canvas.setTextDatum(top_right);
  canvas.setTextColor(M5.Power.isCharging() ? TFT_GREEN : TFT_WHITE);
  canvas.drawString(String(M5.Power.getBatteryLevel()) + "%", d.width() - 4, 2);

  canvas.setTextDatum(middle_center);
  if (showInfo) {
    canvas.setTextColor(TFT_WHITE);
    canvas.drawString(String(recCount) + " grabaciones en memoria", d.width() / 2, 45);
    canvas.drawString("Libre: " + fmtMinutes(freeBytes() / BYTES_PER_SEC), d.width() / 2, 68);
    char t[32] = "Hora sin sincronizar";
    if (timeValid()) {
      time_t now = time(nullptr);
      struct tm lt;
      localtime_r(&now, &lt);
      strftime(t, sizeof(t), "%d/%m %H:%M", &lt);
    }
    canvas.drawString(t, d.width() / 2, 91);
  } else if (recording) {
    uint32_t s = (millis() - recStartMs) / 1000;
    char t[16];
    if (s >= 3600) snprintf(t, sizeof(t), "%lu:%02lu:%02lu", s / 3600UL, (s / 60) % 60UL, s % 60UL);
    else snprintf(t, sizeof(t), "%02lu:%02lu", (unsigned long)(s / 60), (unsigned long)(s % 60));
    if ((millis() / 500) % 2) canvas.fillCircle(16, 58, 8, TFT_RED);
    canvas.setTextColor(TFT_WHITE);
    canvas.setFont(&fonts::Font7);
    canvas.setTextSize(s >= 3600 ? 0.7f : 1.0f);
    canvas.drawString(t, d.width() / 2 + 10, 58);
    canvas.setTextSize(1);
    int w = std::min(1.0f, micLevel * 3.0f) * (d.width() - 20);
    canvas.fillRect(10, 94, w, 6, micLevel > 0.3f ? TFT_ORANGE : TFT_GREEN);
  } else if (xferTotal) {
    canvas.setTextColor(TFT_CYAN);
    canvas.setFont(&fonts::FreeSansBold12pt7b);
    canvas.drawString("Enviando", d.width() / 2, 50);
    int w = (uint64_t)xferDone * (d.width() - 20) / xferTotal;
    canvas.drawRect(10, 78, d.width() - 20, 10, TFT_DARKGREY);
    canvas.fillRect(10, 78, w, 10, TFT_CYAN);
  } else {
    canvas.setTextColor(TFT_WHITE);
    canvas.setFont(&fonts::FreeSansBold12pt7b);
    canvas.drawString(stopRequested ? "Guardando..." : "Listo", d.width() / 2, 52);
    canvas.setFont(&fonts::Font2);
    canvas.setTextColor(TFT_LIGHTGREY);
    canvas.drawString("A: grabar   B: info", d.width() / 2, 84);
  }

  canvas.setFont(&fonts::Font2);
  canvas.setTextDatum(bottom_center);
  if (storageFull) {
    canvas.setTextColor(TFT_RED);
    canvas.drawString("MEMORIA LLENA", d.width() / 2, d.height() - 2);
  } else {
    canvas.setTextColor(recCount ? TFT_YELLOW : TFT_DARKGREY);
    String bottom = recCount ? String(recCount) + " sin pasar al movil" : String("Todo en el movil");
    canvas.drawString(bottom + " - " + fmtMinutes(freeBytes() / BYTES_PER_SEC) + " libres", d.width() / 2,
                      d.height() - 2);
  }
  canvas.pushSprite(0, 0);
}

// ---------------------------------------------------------------- setup / loop

void setup() {
  auto cfg = M5.config();
  cfg.internal_mic = true;
  cfg.internal_spk = false;  // comparte pines I2S con el micro
  M5.begin(cfg);
  Serial.begin(115200);
  M5.Display.setRotation(1);
  M5.Display.setBrightness(128);

  auto micCfg = M5.Mic.config();
  micCfg.sample_rate = SAMPLE_RATE;
  micCfg.magnification = 8;
  micCfg.noise_filter_level = 0;
  micCfg.dma_buf_count = 8;
  micCfg.dma_buf_len = 256;
  micCfg.task_priority = 3;
  M5.Mic.config(micCfg);

  setenv("TZ", "CET-1CEST,M3.5.0,M10.5.0/3", 1);
  tzset();
  if (M5.Rtc.isEnabled()) {
    auto dt = M5.Rtc.getDateTime();
    struct tm t = {};
    t.tm_year = dt.date.year - 1900;
    t.tm_mon = dt.date.month - 1;
    t.tm_mday = dt.date.date;
    t.tm_hour = dt.time.hours;
    t.tm_min = dt.time.minutes;
    t.tm_sec = dt.time.seconds;
    // El RTC guarda UTC: mktime interpreta hora local, se compensa con la zona actual
    setenv("TZ", "UTC0", 1);
    tzset();
    struct timeval tv = {mktime(&t), 0};
    setenv("TZ", "CET-1CEST,M3.5.0,M10.5.0/3", 1);
    tzset();
    if (tv.tv_sec > 1700000000) settimeofday(&tv, nullptr);
  }

  fsMutex = xSemaphoreCreateMutex();
  if (!LittleFS.begin(true)) Serial.println("LittleFS falló");
  if (!LittleFS.exists(REC_DIR)) LittleFS.mkdir(REC_DIR);
  prefs.begin("grabadora", false);

  uint8_t* ringMem = (uint8_t*)heap_caps_malloc(RING_BYTES + 1, MALLOC_CAP_SPIRAM);
  static StaticStreamBuffer_t ringStruct;
  ring = xStreamBufferCreateStatic(RING_BYTES, 1, ringMem, &ringStruct);
  for (auto& b : micBlocks) b = (int16_t*)heap_caps_malloc(BLOCK_SAMPLES * sizeof(int16_t), MALLOC_CAP_DMA);

  cmdQueue = xQueueCreate(8, sizeof(char*));
  setupBle();
  xTaskCreatePinnedToCore(writerTask, "writer", 6144, nullptr, 4, nullptr, 0);
  xTaskCreatePinnedToCore(cmdTask, "cmd", 8192, nullptr, 2, nullptr, 0);
  touchActivity();
}

void loop() {
  M5.update();

  if (M5.BtnA.wasClicked()) {
    touchActivity();
    showInfo = false;
    if (recording) stopRecording();
    else startRecording();
  }
  if (M5.BtnB.wasClicked()) {
    if (!screenDim) showInfo = !showInfo;
    touchActivity();
  }
  if (pendingRecCmd >= 0) {
    if (pendingRecCmd == 1) startRecording();
    else stopRecording();
    pendingRecCmd = -1;
  }

  if (storageFull && recording) stopRecording();

  pumpMic();

  if (!screenDim && millis() - lastActivityMs > SCREEN_DIM_MS) {
    M5.Display.setBrightness(recording ? 8 : 24);
    screenDim = true;
  }
  drawUi();
  if (!recording) delay(10);
}
