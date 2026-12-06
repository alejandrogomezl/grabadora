// Grabadora para M5StickS3: graba a la flash en Opus y entrega las grabaciones
// al móvil por Bluetooth LE (app web "Grabadora").
//
//   Botón A (frontal):  empezar / parar grabación
//   Botón B (lateral):  encender pantalla / ver detalles
//
// Flujo: micro -> ring buffer en PSRAM -> tarea writer (Opus) -> /r/<grab>_<parte>.opu
//        móvil -> comando "get" -> tarea de comandos -> notificaciones BLE
//
// Cada grabación se guarda en partes de 30 s. Las partes cerradas se pueden pasar
// al móvil y borrar mientras se sigue grabando, así que con el móvil conectado la
// duración no está limitada por la flash.
//
// Formato de cada parte: cabecera de 16 bytes ("GRB2", sample_rate u32, epoch u32
// del inicio de la grabación, nº de parte u16, reservado u16) y luego paquetes Opus
// de 20 ms, cada uno precedido de su longitud (u16 LE).
//
// Protocolo BLE (servicio SVC_UUID):
//   CMD  (write)  texto:  list | get <parte> <offset> [bytes] | del <parte> | time <epoch> | rec 1|0 | stop
//   RESP (notify) líneas JSON terminadas en '\n' (pueden llegar troceadas)
//   DATA (notify) [offset u32 LE][bytes del fichero]
//   DATA (read)   tras "seek <parte> <offset>", cada lectura devuelve el siguiente trozo con
//                 el mismo formato (solo cabecera = fin). Chrome en Android pierde y pisa
//                 notificaciones seguidas; las lecturas son petición/respuesta y no fallan.

#include <M5Unified.h>
#include <NimBLEDevice.h>
#include <LittleFS.h>
#include <Preferences.h>
#include <freertos/stream_buffer.h>
#include <sys/time.h>
#include <opus.h>
#include <vector>
#include <algorithm>

static constexpr uint32_t SAMPLE_RATE = 16000;
static constexpr size_t BLOCK_SAMPLES = 1600;  // 100 ms por lectura del micro
static constexpr size_t NUM_BLOCKS = 3;
static constexpr size_t RING_BYTES = 512 * 1024;
static constexpr size_t FRAME_SAMPLES = 320;  // 20 ms
static constexpr int OPUS_BITRATE = 14000;
static constexpr uint32_t FRAMES_PER_PART = 1500;  // 30 s
static constexpr size_t HEADER_BYTES = 16;
static constexpr size_t MIN_FREE_FS = 48 * 1024;
static constexpr uint32_t BYTES_PER_SEC = OPUS_BITRATE / 8 + 100;  // + 2 bytes de longitud por paquete
static constexpr uint32_t SCREEN_DIM_MS = 20000;
static constexpr const char* REC_DIR = "/r";
static constexpr const char* DEVICE_NAME = "Grabadora-S3";

static constexpr const char* SVC_UUID = "9a1f0001-6c3b-4f43-9b6e-6a8f4c1d2e01";
static constexpr const char* CMD_UUID = "9a1f0002-6c3b-4f43-9b6e-6a8f4c1d2e01";
static constexpr const char* RESP_UUID = "9a1f0003-6c3b-4f43-9b6e-6a8f4c1d2e01";
static constexpr const char* DATA_UUID = "9a1f0004-6c3b-4f43-9b6e-6a8f4c1d2e01";

// Paleta
static constexpr uint32_t C_BG = 0x101010;
static constexpr uint32_t C_PANEL = 0x262626;
static constexpr uint32_t C_TEXT = 0xF2F2F2;
static constexpr uint32_t C_MUTED = 0x8A8A8F;
static constexpr uint32_t C_RED = 0xFF4D3A;
static constexpr uint32_t C_BLUE = 0x4DA3FF;
static constexpr uint32_t C_GREEN = 0x4CD07D;
static constexpr uint32_t C_AMBER = 0xFFB020;

static Preferences prefs;
static StreamBufferHandle_t ring;
static int16_t* micBlocks[NUM_BLOCKS];
static SemaphoreHandle_t fsMutex;
static QueueHandle_t cmdQueue;

static NimBLECharacteristic* respChr;
static NimBLECharacteristic* dataChr;
static volatile bool bleConnected = false;
static volatile uint16_t bleMtu = 23;
static volatile uint32_t hiddenUntil = 0;  // depuración: sin anunciarse hasta entonces
static volatile uint16_t mtuCap = 0;  // depuración: simular un móvil con paquetes pequeños

static volatile bool recording = false;
static volatile bool stopRequested = false;
static volatile bool storageFull = false;
static volatile bool abortTransfer = false;
static volatile uint32_t xferDone = 0, xferTotal = 0;
static volatile uint32_t lastXferMs = 0;     // para no parpadear entre partes
static volatile uint32_t xferBytesSession = 0;
static const char* resetReason = "?";
static volatile uint16_t writingPart = 0;  // parte abierta por el writer (0 = ninguna)
static char recName[16] = "";
static uint32_t recStartMs = 0;
static float micLevel = 0;

static uint32_t lastActivityMs = 0;
static bool screenDim = false;
static bool showInfo = false;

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

static void setLed(bool on) { M5.Power.M5pm1.setLedEnLevel(on); }

static String partFileName(const char* rec, uint16_t part) {
  char buf[40];
  snprintf(buf, sizeof(buf), "%s/%s_%04u.opu", REC_DIR, rec, part);
  return buf;
}

struct PartInfo {
  String id;  // R000012_0003
  uint32_t size;
  uint32_t epoch;
};

// Partes cerradas, listas para enviar (excluye la que se está escribiendo)
static void listParts(std::vector<PartInfo>& out) {
  out.clear();
  String writing = writingPart ? partFileName(recName, writingPart) : String();
  writing = writing.substring(writing.lastIndexOf('/') + 1);
  xSemaphoreTake(fsMutex, portMAX_DELAY);
  File dir = LittleFS.open(REC_DIR);
  if (dir) {
    for (File f = dir.openNextFile(); f; f = dir.openNextFile()) {
      String n = f.name();
      if (n.endsWith(".opu") && n != writing) {
        uint8_t hdr[HEADER_BYTES] = {0};
        f.read(hdr, sizeof(hdr));
        uint32_t epoch;
        memcpy(&epoch, hdr + 8, 4);
        out.push_back({n.substring(0, n.length() - 4), (uint32_t)f.size(), epoch});
      }
      f.close();
    }
    dir.close();
  }
  xSemaphoreGive(fsMutex);
  std::sort(out.begin(), out.end(), [](const PartInfo& a, const PartInfo& b) { return a.id < b.id; });
}

static uint32_t pendingSeconds(const std::vector<PartInfo>& parts) {
  uint32_t bytes = 0;
  for (auto& p : parts) bytes += p.size;
  return bytes / BYTES_PER_SEC;
}

// ---------------------------------------------------------------- BLE

static void sendLine(const String& line) {
  Serial.println(line);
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
  std::vector<PartInfo> parts;
  listParts(parts);
  bool active = recording || stopRequested;
  char buf[320];
  snprintf(buf, sizeof(buf),
           "{\"t\":\"status\",\"rec\":%s,\"recId\":\"%s\",\"secs\":%lu,\"bat\":%d,\"chg\":%s,\"free\":%lu,"
           "\"freeSecs\":%lu,\"n\":%u,\"pendingSecs\":%lu,\"mtu\":%u,\"reset\":\"%s\",\"up\":%lu}",
           recording ? "true" : "false", active ? recName : "",
           recording ? (unsigned long)((millis() - recStartMs) / 1000) : 0UL, (int)M5.Power.getBatteryLevel(),
           M5.Power.isCharging() ? "true" : "false", (unsigned long)freeBytes(),
           (unsigned long)(freeBytes() / BYTES_PER_SEC), (unsigned)parts.size(),
           (unsigned long)pendingSeconds(parts), (unsigned)bleMtu, resetReason, (unsigned long)(millis() / 1000));
  return buf;
}

class ServerCallbacks : public NimBLEServerCallbacks {
  void onConnect(NimBLEServer* s, NimBLEConnInfo& info) override {
    bleConnected = true;
    xferBytesSession = 0;
    Serial.printf("[ble] conectado %s intervalo=%u\n", info.getAddress().toString().c_str(), info.getConnInterval());
    s->setDataLen(info.getConnHandle(), 251);                  // paquetes de enlace largos
    s->updatePhy(info.getConnHandle(), BLE_GAP_LE_PHY_2M_MASK, BLE_GAP_LE_PHY_2M_MASK, 0);  // 2 Mbit/s si se puede
    s->updateConnParams(info.getConnHandle(), 12, 24, 0, 500);  // 15-30 ms: lo más rápido que aceptan Apple y Android
  }
  void onDisconnect(NimBLEServer*, NimBLEConnInfo&, int reason) override {
    Serial.printf("[ble] desconectado motivo=0x%x\n", reason);
    bleConnected = false;
    abortTransfer = true;
    bleMtu = 23;
    if (!hiddenUntil) NimBLEDevice::startAdvertising();
  }
  void onMTUChange(uint16_t mtu, NimBLEConnInfo&) override {
    Serial.printf("[ble] MTU=%u\n", mtu);
    bleMtu = mtu;
  }
  void onPhyUpdate(NimBLEConnInfo&, uint8_t txPhy, uint8_t rxPhy) override {
    Serial.printf("[ble] PHY tx=%u rx=%u\n", txPhy, rxPhy);
  }
  void onConnParamsUpdate(NimBLEConnInfo& info) override {
    Serial.printf("[ble] intervalo=%u x1.25ms\n", info.getConnInterval());
  }
};

// Lectura por petición (modo fiable para Android)
static String readId;
static uint32_t readOffset = 0;

class DataCallbacks : public NimBLECharacteristicCallbacks {
  void onRead(NimBLECharacteristic* c, NimBLEConnInfo&) override {
    static uint8_t pkt[520];
    memcpy(pkt, &readOffset, 4);
    size_t n = 0;
    if (readId.length()) {
      // Respuesta en un solo paquete (≤ MTU-1) y nunca más de 512 bytes (máximo de un atributo)
      size_t payload = std::min<size_t>(std::max<int>(20, bleMtu - 1), 512) - 4;
      xSemaphoreTake(fsMutex, portMAX_DELAY);
      File f = LittleFS.open(String(REC_DIR) + "/" + readId + ".opu", "r");
      if (f && f.seek(readOffset)) n = f.read(pkt + 4, payload);
      if (f) f.close();
      xSemaphoreGive(fsMutex);
    }
    c->setValue(pkt, n + 4);
    readOffset += n;
    if (n) {
      xferBytesSession += n;
      lastXferMs = millis();
    }
  }
};

class CmdCallbacks : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic* c, NimBLEConnInfo&) override {
    std::string v = c->getValue();
    if (v.rfind("stop", 0) == 0) abortTransfer = true;
    if (v.rfind("seek ", 0) == 0) {  // se atiende aquí mismo: la siguiente lectura ya lo usa
      char id[24] = "";
      unsigned long off = 0;
      sscanf(v.c_str() + 5, "%23s %lu", id, &off);
      readId = id;
      readOffset = off;
      return;
    }
    char* copy = strdup(v.c_str());
    if (xQueueSend(cmdQueue, &copy, 0) != pdTRUE) free(copy);
  }
};

static volatile int pendingRecCmd = -1;
static M5Canvas* uiCanvas = nullptr;  // para la orden de depuración "shot"  // rec 1/0 desde el móvil, se ejecuta en loop()

// Envía [offset, offset+len) de una parte. Nunca se salta un paquete: si la cola BLE está
// llena espera hasta que haya hueco (o se corte la conexión / llegue "stop").
static void sendFile(const String& id, uint32_t offset, uint32_t len) {
  String path = String(REC_DIR) + "/" + id + ".opu";
  xSemaphoreTake(fsMutex, portMAX_DELAY);
  File f = LittleFS.open(path, "r");
  uint32_t size = f ? f.size() : 0;
  if (f && offset) f.seek(offset);
  xSemaphoreGive(fsMutex);
  if (!f) {
    sendLine("{\"t\":\"error\",\"msg\":\"no existe " + id + "\"}");
    return;
  }
  uint32_t end = len ? std::min(size, offset + len) : size;
  abortTransfer = false;
  xferTotal = size;
  xferDone = offset;
  static uint8_t pkt[520];
  while (offset < end && bleConnected && !abortTransfer) {
    size_t payload = std::min<size_t>({(size_t)std::max<int>(20, (mtuCap ? std::min(bleMtu, mtuCap) : bleMtu) - 3) - 4, sizeof(pkt) - 4, (size_t)(end - offset)});
    xSemaphoreTake(fsMutex, portMAX_DELAY);
    size_t n = f.read(pkt + 4, payload);
    xSemaphoreGive(fsMutex);
    if (n == 0) break;
    memcpy(pkt, &offset, 4);
    // Si el otro lado deja de recibir sin desconectar, no quedarse esperando para siempre
    uint32_t waitStart = millis();
    while (!dataChr->notify(pkt, n + 4)) {
      if (!bleConnected || abortTransfer) break;
      if (millis() - waitStart > 4000) {
        Serial.println("[ble] envío atascado: se corta la conexión");
        abortTransfer = true;
        NimBLEDevice::getServer()->disconnect(NimBLEDevice::getServer()->getPeerInfo(0).getConnHandle());
        break;
      }
      vTaskDelay(pdMS_TO_TICKS(1));
    }
    if (!bleConnected || abortTransfer) break;
    offset += n;
    xferDone = offset;
    xferBytesSession += n;
    lastXferMs = millis();
  }
  xSemaphoreTake(fsMutex, portMAX_DELAY);
  f.close();
  xSemaphoreGive(fsMutex);
  xferTotal = 0;
  lastXferMs = millis();
  if (!abortTransfer && bleConnected)
    sendLine("{\"t\":\"done\",\"id\":\"" + id + "\",\"size\":" + String(size) + ",\"end\":" + String(offset) + "}");
}

static void handleCommand(String cmd) {
  cmd.trim();
  if (cmd == "list") {
    std::vector<PartInfo> parts;
    listParts(parts);
    String out = "{\"t\":\"list\",\"files\":[";
    for (size_t i = 0; i < parts.size(); i++) {
      if (i) out += ",";
      out += "{\"id\":\"" + parts[i].id + "\",\"size\":" + String(parts[i].size) +
             ",\"epoch\":" + String(parts[i].epoch) + "}";
    }
    sendLine(out + "]}");
  } else if (cmd.startsWith("get ")) {
    // get <parte> [offset] [bytes]
    char id[24] = "";
    unsigned long offset = 0, len = 0;
    sscanf(cmd.c_str() + 4, "%23s %lu %lu", id, &offset, &len);
    sendFile(id, offset, len);
    return;
  } else if (cmd.startsWith("del ")) {
    String id = cmd.substring(4);
    xSemaphoreTake(fsMutex, portMAX_DELAY);
    bool ok = LittleFS.remove(String(REC_DIR) + "/" + id + ".opu");
    xSemaphoreGive(fsMutex);
    sendLine("{\"t\":\"del\",\"id\":\"" + id + "\",\"ok\":" + (ok ? "true" : "false") + "}");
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
  } else if (cmd == "led 1" || cmd == "led 0") {  // depuración por USB
    setLed(cmd == "led 1");
  } else if (cmd == "shot" && uiCanvas) {  // depuración: captura de pantalla, una fila por línea en hex
    int w = uiCanvas->width(), h = uiCanvas->height();
    Serial.printf("SHOT %d %d\n", w, h);
    static char line[16 + 240 * 4];
    for (int y = 0; y < h; y++) {
      int o = snprintf(line, sizeof(line), "R%03d ", y);
      for (int x = 0; x < w; x++) o += snprintf(line + o, sizeof(line) - o, "%04X", uiCanvas->readPixel(x, y));
      Serial.println(line);
      Serial.flush();
    }
    Serial.println("END");
  } else if (cmd.startsWith("mtucap ")) {
    mtuCap = cmd.substring(7).toInt();
  } else if (cmd == "drop") {  // depuración: simula que el móvil pierde la conexión
    auto server = NimBLEDevice::getServer();
    for (auto h : server->getPeerDevices()) server->disconnect(h);
  } else if (cmd.startsWith("hide ")) {  // depuración: simula que el StickS3 se aleja N segundos
    hiddenUntil = millis() + cmd.substring(5).toInt() * 1000UL;
    auto server = NimBLEDevice::getServer();
    for (auto h : server->getPeerDevices()) server->disconnect(h);
    NimBLEDevice::stopAdvertising();
  }
  sendLine(statusJson());
}

static void cmdTask(void*) {
  uint32_t lastStatus = 0;
  for (;;) {
    char* raw = nullptr;
    if (xQueueReceive(cmdQueue, &raw, pdMS_TO_TICKS(250)) == pdTRUE) {
      String cmd(raw);
      free(raw);
      if (!cmd.startsWith("get") && !cmd.startsWith("stop")) Serial.printf("[cmd] %s\n", cmd.c_str());
      touchActivity();
      handleCommand(cmd);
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
  NimBLEDevice::setDefaultPhy(BLE_GAP_LE_PHY_2M_MASK, BLE_GAP_LE_PHY_2M_MASK);
  NimBLEDevice::setPower(9);
  NimBLEServer* server = NimBLEDevice::createServer();
  server->setCallbacks(new ServerCallbacks());
  NimBLEService* svc = server->createService(SVC_UUID);
  NimBLECharacteristic* cmd = svc->createCharacteristic(CMD_UUID, NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_NR);
  cmd->setCallbacks(new CmdCallbacks());
  respChr = svc->createCharacteristic(RESP_UUID, NIMBLE_PROPERTY::NOTIFY);
  dataChr = svc->createCharacteristic(DATA_UUID, NIMBLE_PROPERTY::NOTIFY | NIMBLE_PROPERTY::READ);
  dataChr->setCallbacks(new DataCallbacks());
  svc->start();
  NimBLEAdvertising* adv = NimBLEDevice::getAdvertising();
  adv->setName(DEVICE_NAME);
  adv->addServiceUUID(SVC_UUID);
  adv->enableScanResponse(true);
  adv->start();
}

// ---------------------------------------------------------------- writer (Opus)

static void writerTask(void*) {
  static int16_t pcm[FRAME_SAMPLES];
  static uint8_t out[4096];
  size_t pcmFill = 0, outFill = 0;
  uint32_t partFrames = 0;
  uint16_t part = 0;
  uint32_t recEpoch = 0;
  File file;

  int err;
  OpusEncoder* enc = opus_encoder_create(SAMPLE_RATE, 1, OPUS_APPLICATION_VOIP, &err);
  opus_encoder_ctl(enc, OPUS_SET_BITRATE(OPUS_BITRATE));
  opus_encoder_ctl(enc, OPUS_SET_COMPLEXITY(3));
  opus_encoder_ctl(enc, OPUS_SET_SIGNAL(OPUS_SIGNAL_VOICE));
  opus_encoder_ctl(enc, OPUS_SET_BANDWIDTH(OPUS_BANDWIDTH_WIDEBAND));

  auto flushOut = [&]() {
    if (!outFill) return;
    xSemaphoreTake(fsMutex, portMAX_DELAY);
    if (freeBytes() < MIN_FREE_FS) storageFull = true;
    else if (file) file.write(out, outFill);
    xSemaphoreGive(fsMutex);
    outFill = 0;
  };
  auto closePart = [&]() {
    flushOut();
    xSemaphoreTake(fsMutex, portMAX_DELAY);
    if (file) file.close();
    xSemaphoreGive(fsMutex);
    file = File();
    writingPart = 0;
  };
  auto openPart = [&]() {
    part++;
    partFrames = 0;
    writingPart = part;
    xSemaphoreTake(fsMutex, portMAX_DELAY);
    file = LittleFS.open(partFileName(recName, part), "w");
    uint8_t hdr[HEADER_BYTES] = {'G', 'R', 'B', '2'};
    uint32_t rate = SAMPLE_RATE;
    memcpy(hdr + 4, &rate, 4);
    memcpy(hdr + 8, &recEpoch, 4);
    memcpy(hdr + 12, &part, 2);
    if (file) file.write(hdr, sizeof(hdr));
    xSemaphoreGive(fsMutex);
  };

  for (;;) {
    if (recording && !file && !writingPart && part == 0) {
      recEpoch = timeValid() ? (uint32_t)time(nullptr) : 0;
      opus_encoder_ctl(enc, OPUS_RESET_STATE);
      pcmFill = outFill = 0;
      openPart();
    }
    size_t want = (FRAME_SAMPLES - pcmFill) * sizeof(int16_t);
    size_t n = xStreamBufferReceive(ring, (uint8_t*)(pcm + pcmFill), want, pdMS_TO_TICKS(100));
    pcmFill += n / sizeof(int16_t);
    if (pcmFill == FRAME_SAMPLES) {
      pcmFill = 0;
      if (outFill + 2 + 400 > sizeof(out)) flushOut();
      int len = opus_encode(enc, pcm, FRAME_SAMPLES, out + outFill + 2, 400);
      if (len > 0) {
        uint16_t l = len;
        memcpy(out + outFill, &l, 2);
        outFill += 2 + len;
      }
      if (++partFrames >= FRAMES_PER_PART && recording) {
        closePart();
        openPart();
      }
    }
    if (n == 0 && stopRequested && !recording) {
      // El micro ya paró y el ring está vacío: cerrar la última parte
      closePart();
      part = 0;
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
  setLed(true);
  M5.Mic.begin();
}

static void stopRecording() {
  if (!recording) return;
  while (M5.Mic.isRecording()) delay(1);
  M5.Mic.end();
  recording = false;
  stopRequested = true;
  setLed(false);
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
    float lvl = std::min(1.0f, peak / 12000.0f);
    micLevel = lvl > micLevel ? lvl : micLevel * 0.85f + lvl * 0.15f;
  }
  idx = (idx + 1) % NUM_BLOCKS;
}

// ---------------------------------------------------------------- pantalla

static String fmtDuration(uint32_t secs) {
  if (secs >= 3600) return String(secs / 3600) + " h " + String((secs % 3600) / 60) + " min";
  return String(secs / 60) + " min";
}

static uint32_t mixColor(uint32_t a, uint32_t b, float t) {
  t = std::max(0.0f, std::min(1.0f, t));
  auto ch = [&](int sh) { return (uint32_t)(((a >> sh) & 0xFF) * (1 - t) + ((b >> sh) & 0xFF) * t) << sh; };
  return ch(16) | ch(8) | ch(0);
}

static void drawBattery(M5Canvas& c, int x, int y, int level, bool charging) {
  uint32_t col = charging ? C_GREEN : level <= 15 ? C_RED : C_TEXT;
  c.drawRoundRect(x, y, 24, 12, 3, C_MUTED);
  c.fillRect(x + 24, y + 3, 2, 6, C_MUTED);
  c.fillRoundRect(x + 2, y + 2, std::max(1, 20 * level / 100), 8, 1, col);
  c.setTextDatum(middle_right);
  c.setTextColor(C_MUTED);
  c.setFont(&fonts::Font0);
  c.drawString(String(level) + "%", x - 4, y + 6);
}

static void drawBluetooth(M5Canvas& c, int x, int y, bool on) {
  uint32_t col = on ? C_BLUE : C_MUTED;
  c.drawLine(x, y + 3, x + 6, y + 9, col);
  c.drawLine(x + 6, y + 9, x + 3, y + 12, col);
  c.drawLine(x + 3, y, x + 3, y + 12, col);
  c.drawLine(x + 3, y, x + 6, y + 3, col);
  c.drawLine(x + 6, y + 3, x, y + 9, col);
  c.setTextDatum(middle_left);
  c.setFont(&fonts::Font0);
  c.setTextColor(col);
  c.drawString(on ? "Movil" : "", x + 11, y + 6);
}

static void drawUi() {
  static uint32_t last = 0;
  static std::vector<PartInfo> parts;
  static uint32_t lastList = 0;
  if (millis() - last < 100) return;
  last = millis();
  if (millis() - lastList > 1500) {
    listParts(parts);
    lastList = millis();
  }
  uint32_t freeSecs = freeBytes() / BYTES_PER_SEC;
  uint32_t pendSecs = pendingSeconds(parts);

  auto& d = M5.Display;
  static M5Canvas c(&d);
  if (!c.getBuffer()) c.createSprite(d.width(), d.height());
  uiCanvas = &c;
  const int W = d.width(), H = d.height();
  c.fillScreen(C_BG);

  // Barra superior
  drawBluetooth(c, 8, 6, bleConnected);
  drawBattery(c, W - 32, 6, M5.Power.getBatteryLevel(), M5.Power.isCharging());

  if (showInfo) {
    c.setFont(&fonts::FreeSans9pt7b);
    c.setTextDatum(middle_left);
    auto row = [&](int y, const char* label, const String& value) {
      c.setTextColor(C_MUTED);
      c.drawString(label, 12, y);
      c.setTextColor(C_TEXT);
      c.setTextDatum(middle_right);
      c.drawString(value, W - 12, y);
      c.setTextDatum(middle_left);
    };
    char t[24] = "sin hora";
    if (timeValid()) {
      time_t now = time(nullptr);
      struct tm lt;
      localtime_r(&now, &lt);
      strftime(t, sizeof(t), "%d/%m %H:%M", &lt);
    }
    row(42, "Pendiente", pendSecs ? fmtDuration(std::max<uint32_t>(pendSecs, 60)) : String("nada"));
    row(68, "Libre", fmtDuration(freeSecs));
    row(94, "Hora", t);
  } else if (recording) {
    uint32_t s = (millis() - recStartMs) / 1000;
    char t[16];
    if (s >= 3600) snprintf(t, sizeof(t), "%lu:%02lu:%02lu", s / 3600UL, (s / 60) % 60UL, s % 60UL);
    else snprintf(t, sizeof(t), "%02lu:%02lu", (unsigned long)(s / 60), (unsigned long)(s % 60));

    // Indicador "GRABANDO": punto que late suavemente + texto en rojo
    float pulse = 0.5f + 0.5f * sinf(millis() / 1000.0f * 2 * PI * 0.8f);
    c.setFont(&fonts::FreeSansBold9pt7b);
    const char* label = "GRABANDO";
    int tw = c.textWidth(label), gx = (W - (tw + 16)) / 2;
    c.fillCircle(gx + 5, 31, 7, mixColor(C_BG, C_RED, 0.25f * pulse));  // halo
    c.fillCircle(gx + 5, 31, 4, mixColor(0x7A1E16, C_RED, pulse));
    c.setTextDatum(middle_left);
    c.setTextColor(C_RED);
    c.drawString(label, gx + 16, 32);

    c.setFont(&fonts::FreeSansBold24pt7b);
    c.setTextDatum(middle_center);
    c.setTextColor(C_TEXT);
    c.drawString(t, W / 2, 66);

    // Onda de voz: historial del nivel, las barras antiguas se apagan hacia la izquierda
    static float hist[44];
    static uint32_t lastHist = 0;
    if (millis() - lastHist >= 100) {
      lastHist = millis();
      memmove(hist, hist + 1, sizeof(hist) - sizeof(float));
      hist[43] = micLevel;
    }
    const int n = 44, bw = 3, gap = 2, x0 = (W - (n * (bw + gap) - gap)) / 2, cy = 104;
    for (int i = 0; i < n; i++) {
      int h = 2 + (int)(std::min(1.0f, hist[i] * 1.6f) * 22);
      uint32_t col = mixColor(C_PANEL, C_RED, 0.25f + 0.75f * i / (n - 1));
      c.fillRoundRect(x0 + i * (bw + gap), cy - h / 2, bw, h, 1, col);
    }
  } else if (bleConnected && (xferTotal || millis() - lastXferMs < 3000)) {
    // Progreso global (lo que queda por pasar), no por parte: así no salta entre partes
    static uint32_t startPending = 0;
    uint32_t pendBytes = 0;
    for (auto& p : parts) pendBytes += p.size;
    if (pendBytes > startPending || !startPending) startPending = std::max<uint32_t>(pendBytes, 1);
    c.setFont(&fonts::FreeSansBold12pt7b);
    c.setTextDatum(middle_center);
    c.setTextColor(C_BLUE);
    c.drawString("Pasando al movil", W / 2, 50);
    int w = (uint64_t)(startPending - std::min(pendBytes, startPending)) * (W - 40) / startPending;
    c.fillRoundRect(20, 72, W - 40, 8, 4, C_PANEL);
    c.fillRoundRect(20, 72, std::max(8, w), 8, 4, C_BLUE);
    c.setFont(&fonts::Font0);
    c.setTextColor(C_MUTED);
    c.drawString(String(pendBytes / 1024) + " KB pendientes", W / 2, 92);
    if (!pendBytes) startPending = 0;
  } else {
    c.fillCircle(W / 2, 52, 22, C_PANEL);
    c.fillCircle(W / 2, 52, 12, stopRequested ? C_AMBER : C_RED);
    c.setFont(&fonts::FreeSans9pt7b);
    c.setTextDatum(middle_center);
    c.setTextColor(C_MUTED);
    c.drawString(stopRequested ? "Guardando..." : "Pulsa A para grabar", W / 2, 95);
  }

  // Pie
  c.setFont(&fonts::Font0);
  c.setTextDatum(bottom_center);
  String foot;
  uint32_t footCol = C_MUTED;
  if (storageFull) {
    foot = "MEMORIA LLENA - conecta el movil";
    footCol = C_RED;
  } else if (recording) {
    foot = bleConnected ? "Pasando al movil en directo" : "Quedan " + fmtDuration(freeSecs);
    footCol = bleConnected ? C_BLUE : (freeSecs < 300 ? C_AMBER : C_MUTED);
  } else if (pendSecs) {
    foot = fmtDuration(std::max<uint32_t>(pendSecs, 60)) + " por pasar  -  " + fmtDuration(freeSecs) + " libres";
    footCol = C_AMBER;
  } else {
    foot = fmtDuration(freeSecs) + " libres";
  }
  c.setTextColor(footCol);
  c.drawString(foot, W / 2, H - 4);
  c.pushSprite(0, 0);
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
  setLed(false);
  switch (esp_reset_reason()) {
    case ESP_RST_POWERON: resetReason = "encendido"; break;
    case ESP_RST_SW: resetReason = "software"; break;
    case ESP_RST_PANIC: resetReason = "fallo"; break;
    case ESP_RST_INT_WDT: case ESP_RST_TASK_WDT: case ESP_RST_WDT: resetReason = "watchdog"; break;
    case ESP_RST_BROWNOUT: resetReason = "bateria"; break;
    default: resetReason = "otro"; break;
  }
  Serial.printf("[boot] motivo=%s\n", resetReason);

  auto micCfg = M5.Mic.config();
  micCfg.sample_rate = SAMPLE_RATE;
  micCfg.magnification = 8;
  micCfg.noise_filter_level = 0;
  micCfg.dma_buf_count = 8;
  micCfg.dma_buf_len = 256;
  micCfg.task_priority = 3;
  M5.Mic.config(micCfg);

  setenv("TZ", "UTC0", 1);
  tzset();
  if (M5.Rtc.isEnabled()) {
    auto dt = M5.Rtc.getDateTime();  // el RTC guarda UTC
    struct tm t = {};
    t.tm_year = dt.date.year - 1900;
    t.tm_mon = dt.date.month - 1;
    t.tm_mday = dt.date.date;
    t.tm_hour = dt.time.hours;
    t.tm_min = dt.time.minutes;
    t.tm_sec = dt.time.seconds;
    struct timeval tv = {mktime(&t), 0};
    if (tv.tv_sec > 1700000000) settimeofday(&tv, nullptr);
  }
  setenv("TZ", "CET-1CEST,M3.5.0,M10.5.0/3", 1);
  tzset();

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
  xTaskCreatePinnedToCore(writerTask, "writer", 16384, nullptr, 4, nullptr, 0);
  xTaskCreatePinnedToCore(cmdTask, "cmd", 8192, nullptr, 2, nullptr, 0);
  touchActivity();
}

void loop() {
  M5.update();
  if (hiddenUntil && (int32_t)(millis() - hiddenUntil) > 0) {
    hiddenUntil = 0;
    NimBLEDevice::startAdvertising();
  }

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
  // Comandos por USB para depurar (mismos que por BLE)
  if (Serial.available()) {
    String line = Serial.readStringUntil('\n');
    char* copy = strdup(line.c_str());
    if (xQueueSend(cmdQueue, &copy, 0) != pdTRUE) free(copy);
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
