// Conexión Web Bluetooth con el StickS3 (protocolo en firmware/src/main.cpp)
const SVC = "9a1f0001-6c3b-4f43-9b6e-6a8f4c1d2e01";
const CMD = "9a1f0002-6c3b-4f43-9b6e-6a8f4c1d2e01";
const RESP = "9a1f0003-6c3b-4f43-9b6e-6a8f4c1d2e01";
const DATA = "9a1f0004-6c3b-4f43-9b6e-6a8f4c1d2e01";

export class Recorder extends EventTarget {
  device = null;
  cmd = null;
  status = null;
  #text = "";
  #waiters = [];
  #download = null;
  #writing = Promise.resolve();

  get connected() { return !!this.device?.gatt.connected; }

  async connect() {
    if (!navigator.bluetooth) throw new Error("Este navegador no tiene Bluetooth web. Usa Chrome en Android.");
    if (!this.device) {
      this.device = await navigator.bluetooth.requestDevice({ filters: [{ services: [SVC] }] });
      this.device.addEventListener("gattserverdisconnected", () => {
        this.status = null;
        this.#finish(new Error("Se perdió la conexión"));
        this.dispatchEvent(new Event("disconnected"));
      });
    }
    const server = await this.device.gatt.connect();
    const svc = await server.getPrimaryService(SVC);
    this.cmd = await svc.getCharacteristic(CMD);
    const resp = await svc.getCharacteristic(RESP);
    const data = await svc.getCharacteristic(DATA);
    resp.addEventListener("characteristicvaluechanged", e => this.#onResp(e.target.value));
    data.addEventListener("characteristicvaluechanged", e => this.#onData(e.target.value));
    await resp.startNotifications();
    await data.startNotifications();
    this.dispatchEvent(new Event("connected"));
    await this.send(`time ${Math.floor(Date.now() / 1000)}`);
  }

  disconnect() { this.device?.gatt.disconnect(); }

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
      if (msg.t === "done" && this.#download?.id === msg.id) this.#checkDone();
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

  // Descarga un fichero; si se pierde algún paquete se pide de nuevo desde el hueco
  download(id, size, onProgress) {
    return new Promise((resolve, reject) => {
      const d = { id, size, buf: new Uint8Array(size), got: 0, resolve, reject, onProgress, last: Date.now(), retries: 0 };
      d.timer = setInterval(() => {
        if (Date.now() - d.last > 4000) {
          if (++d.retries > 8) return this.#finish(new Error("La transferencia se ha atascado"));
          d.last = Date.now();
          this.#request(d.got);
        }
      }, 1000);
      this.#download = d;
      this.#request(0);
    });
  }

  #request(offset) {
    const d = this.#download;
    if (!d) return;
    d.requested = offset;
    this.send("stop").then(() => this.send(`get ${d.id} ${offset}`));
  }

  #onData(dv) {
    const d = this.#download;
    if (!d) return;
    const offset = dv.getUint32(0, true);
    const bytes = new Uint8Array(dv.buffer, dv.byteOffset + 4, dv.byteLength - 4);
    if (offset !== d.got) {
      // Hueco: pedir desde lo último recibido (una sola vez por posición)
      if (offset > d.got && d.requested !== d.got) this.#request(d.got);
      return;
    }
    d.buf.set(bytes.subarray(0, d.size - d.got), d.got);
    d.got = Math.min(d.size, d.got + bytes.length);
    d.last = Date.now();
    d.onProgress?.(d.got / d.size);
    if (d.got >= d.size) this.#finish();
  }

  #checkDone() {
    const d = this.#download;
    if (d && d.got < d.size) this.#request(d.got);
  }

  #finish(err) {
    const d = this.#download;
    if (!d) return;
    clearInterval(d.timer);
    this.#download = null;
    err ? d.reject(err) : d.resolve(d.buf);
  }
}
