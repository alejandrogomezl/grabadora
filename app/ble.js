// Conexión Web Bluetooth con el StickS3 (protocolo en firmware/src/main.cpp)
const SVC = "9a1f0001-6c3b-4f43-9b6e-6a8f4c1d2e01";
const CMD = "9a1f0002-6c3b-4f43-9b6e-6a8f4c1d2e01";
const RESP = "9a1f0003-6c3b-4f43-9b6e-6a8f4c1d2e01";
const DATA = "9a1f0004-6c3b-4f43-9b6e-6a8f4c1d2e01";
const BLOCK = 64 * 1024;     // se pide por bloques (una parte cabe en uno): un fallo solo repite el bloque
const STALL_MS = 5000;       // sin datos durante este tiempo -> se vuelve a pedir

// Dos formas de traer los datos:
//  - notificaciones: el StickS3 empuja paquetes seguidos (rápido; bien en Mac/PC)
//  - lectura: la app pide cada paquete (algo más lento pero fiable). Chrome en Android pisa
//    notificaciones que llegan seguidas, así que allí se usa siempre; en el resto se cambia
//    sola a lectura si detecta bloques incompletos.

export class Recorder extends EventTarget {
  device = null;
  cmd = null;
  status = null;
  rate = 0;                  // bytes/s de la última transferencia
  readMode = /Android/i.test(navigator.userAgent);
  data = null;
  #text = "";
  #waiters = [];
  #download = null;
  #writing = Promise.resolve();
  #manualDisconnect = false;
  reconnecting = false;
  #onRespBound = e => this.#onResp(e.target.value);
  #onDataBound = e => this.#onData(e.target.value);

  get connected() { return !!this.device?.gatt.connected; }

  async connect() {
    if (!navigator.bluetooth) throw new Error("Este navegador no tiene Bluetooth web. Usa Chrome en Android.");
    if (!this.device) {
      this.device = await navigator.bluetooth.requestDevice({ filters: [{ services: [SVC] }] });
      this.device.addEventListener("gattserverdisconnected", () => this.#onDisconnected());
    }
    this.#manualDisconnect = false;
    const server = await this.device.gatt.connect();
    const svc = await server.getPrimaryService(SVC);
    this.cmd = await svc.getCharacteristic(CMD);
    const resp = await svc.getCharacteristic(RESP);
    const data = this.data = await svc.getCharacteristic(DATA);
    // Chrome devuelve los mismos objetos al reconectar: quitar antes de añadir para no
    // procesar cada paquete dos veces
    resp.removeEventListener("characteristicvaluechanged", this.#onRespBound);
    data.removeEventListener("characteristicvaluechanged", this.#onDataBound);
    resp.addEventListener("characteristicvaluechanged", this.#onRespBound);
    data.addEventListener("characteristicvaluechanged", this.#onDataBound);
    await resp.startNotifications();
    await data.startNotifications();
    this.#text = "";
    this.dispatchEvent(new Event("connected"));
    await this.send(`time ${Math.floor(Date.now() / 1000)}`);
  }

  disconnect() {
    this.#manualDisconnect = true;  // también detiene la búsqueda automática
    this.reconnecting = false;
    this.device?.gatt.disconnect();
  }

  // Conexión perdida (Android la corta a veces, o el StickS3 se ha alejado): reintentar
  // mientras la app esté abierta, con esperas crecientes hasta una cada 20 s
  async #onDisconnected() {
    this.status = null;
    this.#finish(new Error("Se perdió la conexión"));
    if (this.#manualDisconnect || this.reconnecting) return this.dispatchEvent(new Event("disconnected"));
    this.reconnecting = true;  // un intento fallido también avisa: no lanzar otra búsqueda
    this.dispatchEvent(new Event("disconnected"));
    try {
      for (let i = 0; ; i++) {
        await new Promise(r => setTimeout(r, [1000, 2000, 4000, 8000, 15000][i] ?? 20000));
        if (this.connected || this.#manualDisconnect) return;
        try {
          await this.connect();
          return;
        } catch { /* siguiente intento */ }
      }
    } finally {
      this.reconnecting = false;
      this.dispatchEvent(new Event("disconnected"));  // repintar el estado
    }
  }

  // Las escrituras GATT no pueden solaparse: se encadenan
  send(text) {
    this.#writing = this.#writing.then(() => this.cmd.writeValue(new TextEncoder().encode(text))).catch(() => {});
    return this.#writing;
  }

  #onResp(dv) {
    this.#text += new TextDecoder().decode(dv.buffer.slice(dv.byteOffset, dv.byteOffset + dv.byteLength));
    let nl;
    while ((nl = this.#text.indexOf("\n")) >= 0) {
      const line = this.#text.slice(0, nl);
      this.#text = this.#text.slice(nl + 1);
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.t === "status") {
        this.status = msg;
        this.dispatchEvent(new CustomEvent("status", { detail: msg }));
      }
      if (msg.t === "done" && this.#download?.id === msg.id) this.#blockDone();
      this.#waiters = this.#waiters.filter(w => (w.type === msg.t && (!w.id || w.id === msg.id) ? (w.resolve(msg), false) : true));
    }
  }

  #wait(type, id, ms = 10000) {
    return new Promise((resolve, reject) => {
      const w = { type, id, resolve };
      this.#waiters.push(w);
      setTimeout(() => { this.#waiters = this.#waiters.filter(x => x !== w); reject(new Error(`Sin respuesta (${type})`)); }, ms);
    });
  }

  async list() {
    const p = this.#wait("list");
    await this.send("list");
    return (await p).files;
  }

  async remove(id) {
    const p = this.#wait("del", id);
    await this.send(`del ${id}`);
    return (await p).ok;
  }

  record(on) { return this.send(`rec ${on ? 1 : 0}`); }

  download(id, size, onProgress) {
    return new Promise((resolve, reject) => {
      const d = { id, size, buf: new Uint8Array(size), got: 0, end: 0, resolve, reject, onProgress,
        last: Date.now(), start: Date.now(), retries: 0, badBlocks: 0 };
      d.timer = setInterval(() => {
        if (Date.now() - d.last < STALL_MS) return;
        if (++d.retries > 6 || this.readMode) return this.#finish(new Error("La transferencia se ha atascado"));
        d.last = Date.now();
        this.#request(true);  // atascado: cortar lo que haya en curso y pedir desde lo recibido
      }, 1000);
      this.#download = d;
      this.readMode ? this.#readLoop(d) : this.#request(false);
    });
  }

  #request(restart) {
    const d = this.#download;
    if (!d) return;
    d.end = Math.min(d.size, d.got + BLOCK);
    const get = () => this.send(`get ${d.id} ${d.got} ${d.end - d.got}`);
    restart ? this.send("stop").then(get) : get();
  }

  async #readLoop(d) {
    try {
      await this.send(`seek ${d.id} ${d.got}`);
      while (this.#download === d && d.got < d.size) {
        const dv = await this.data.readValue();
        const offset = dv.getUint32(0, true), n = Math.min(dv.byteLength - 4, d.size - d.got);
        if (offset !== d.got) {  // desincronizado: volver a colocar el puntero
          await this.send(`seek ${d.id} ${d.got}`);
          continue;
        }
        if (n <= 0) throw new Error("La parte es más corta de lo esperado");
        d.buf.set(new Uint8Array(dv.buffer, dv.byteOffset + 4, n), d.got);
        d.got += n;
        d.last = Date.now();
        d.onProgress?.(d.got / d.size);
      }
      if (this.#download === d) this.#finish();
    } catch (e) {
      if (this.#download === d) this.#finish(e);
    }
  }

  #onData(dv) {
    const d = this.#download;
    if (!d || this.readMode) return;  // en modo lectura los datos llegan por readValue()
    const offset = dv.getUint32(0, true);
    if (offset !== d.got) return;  // repetido o fuera de orden: se recupera al cerrar el bloque
    const bytes = new Uint8Array(dv.buffer, dv.byteOffset + 4, dv.byteLength - 4);
    const n = Math.min(bytes.length, d.size - d.got);
    d.buf.set(bytes.subarray(0, n), d.got);
    d.got += n;
    d.last = Date.now();
    d.onProgress?.(d.got / d.size);
    if (d.got >= d.size) this.#finish();
  }

  // Fin de un bloque: siguiente, o repetir desde lo que falte
  #blockDone() {
    const d = this.#download;
    if (!d || d.got >= d.size || this.readMode) return;
    // Bloque incompleto: este navegador pierde notificaciones -> pasar a modo lectura
    if (d.got < d.end && ++d.badBlocks >= 2) {
      this.readMode = true;
      this.send("stop");
      this.#readLoop(d);
      return;
    }
    this.#request(false);
  }

  #finish(err) {
    const d = this.#download;
    if (!d) return;
    clearInterval(d.timer);
    this.#download = null;
    const secs = (Date.now() - d.start) / 1000;
    if (!err && secs > 0.2) this.rate = d.size / secs;
    err ? d.reject(err) : d.resolve(d.buf);
  }
}
