import { BLE_CONFIG, SERIAL_BAUD } from './config';
import { LineBuffer, chunkBytes } from './protocol';

export type TransportStatus = 'disconnected' | 'connecting' | 'connected' | 'pairing' | 'error';
export type TransportKind = 'usb' | 'ble' | 'demo';

export interface Transport {
  kind: TransportKind;
  deviceName: string | null;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  send(msg: object): Promise<void>;
  onMessage(cb: (msg: unknown) => void): void;
  onStatus(cb: (s: TransportStatus, info?: string) => void): void;
}

abstract class Base implements Transport {
  abstract kind: TransportKind;
  deviceName: string | null = null;
  protected msgCb: (m: unknown) => void = () => {};
  protected statusCb: (s: TransportStatus, info?: string) => void = () => {};
  private lines = new LineBuffer();
  onMessage(cb: (m: unknown) => void) { this.msgCb = cb; }
  onStatus(cb: (s: TransportStatus, info?: string) => void) { this.statusCb = cb; }
  protected feed(text: string) {
    for (const l of this.lines.push(text)) {
      try { this.msgCb(JSON.parse(l)); } catch { /* ignore non-JSON lines */ }
    }
  }
  abstract connect(): Promise<void>;
  abstract disconnect(): Promise<void>;
  abstract send(msg: object): Promise<void>;
}

const enc = new TextEncoder();

export class WebSerialTransport extends Base {
  kind = 'usb' as const;
  private port: any = null;
  private reader: any = null;
  private closing = false;

  async connect() {
    const serial = (navigator as any).serial;
    if (!serial) throw new Error('Web Serial not supported');
    this.statusCb('connecting');
    this.port = await serial.requestPort();
    await this.port.open({ baudRate: SERIAL_BAUD });
    const info = this.port.getInfo?.() ?? {};
    this.deviceName = info.usbProductId ? `USB ${info.usbVendorId?.toString(16)}:${info.usbProductId.toString(16)}` : 'StepCord (USB)';
    this.closing = false;
    this.statusCb('connected');
    this.readLoop();
  }
  private async readLoop() {
    const dec = new TextDecoder();
    while (this.port?.readable && !this.closing) {
      this.reader = this.port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          this.feed(dec.decode(value, { stream: true }));
        }
      } catch { break; } finally { this.reader.releaseLock(); }
    }
    if (!this.closing) this.statusCb('disconnected', 'USB link lost');
  }
  async send(msg: object) {
    const w = this.port?.writable?.getWriter();
    if (!w) throw new Error('Not connected');
    try { await w.write(enc.encode(JSON.stringify(msg) + '\n')); } finally { w.releaseLock(); }
  }
  async disconnect() {
    this.closing = true;
    try { await this.reader?.cancel(); } catch { /* */ }
    try { await this.port?.close(); } catch { /* */ }
    this.port = null;
    this.statusCb('disconnected');
  }
}

type CharKey = keyof typeof BLE_CONFIG.characteristics;
/** Routes each command to the characteristic that owns it. */
export function charFor(msg: Record<string, unknown>): CharKey {
  const op = typeof msg.op === 'string' ? msg.op : '';
  if (/Profile/.test(op) || op === 'listProfiles') return 'profiles';
  if (op) return 'settings';
  return 'command';
}

export class BleTransport extends Base {
  kind = 'ble' as const;
  private device: any = null;
  private chars: Partial<Record<CharKey, any>> = {};
  private userClosed = false;
  private writing: Promise<void> = Promise.resolve();

  async connect() {
    const bt = (navigator as any).bluetooth;
    if (!bt) throw new Error('Web Bluetooth not supported');
    this.statusCb('connecting');
    this.device = await bt.requestDevice({
      filters: [{ namePrefix: BLE_CONFIG.namePrefix }],
      optionalServices: [BLE_CONFIG.service],
    });
    this.deviceName = this.device.name ?? 'StepCord';
    this.device.addEventListener('gattserverdisconnected', () => this.onDrop());
    this.userClosed = false;
    await this.openGatt();
  }

  private async openGatt() {
    this.statusCb('pairing');
    try {
      const server = await this.device.gatt.connect();
      const svc = await server.getPrimaryService(BLE_CONFIG.service);
      const dec = new TextDecoder();
      for (const [k, uuid] of Object.entries(BLE_CONFIG.characteristics) as [CharKey, string][]) {
        const c = await svc.getCharacteristic(uuid);
        this.chars[k] = c;
        if (c.properties?.notify) {
          c.addEventListener('characteristicvaluechanged', (ev: any) => {
            const dv: DataView = ev.target.value;
            this.feed(dec.decode(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength), { stream: true }));
          });
          await c.startNotifications();
        }
      }
      this.statusCb('connected');
    } catch (e: any) {
      if (/auth|secur|pair|encrypt/i.test(String(e?.message ?? e))) this.statusCb('pairing', 'Pairing needed');
      throw e;
    }
  }

  private async onDrop() {
    this.chars = {};
    if (this.userClosed) return;
    for (let attempt = 0; attempt < BLE_CONFIG.maxReconnectTries; attempt++) {
      this.statusCb('connecting', `Reconnecting (${attempt + 1}/${BLE_CONFIG.maxReconnectTries})`);
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      if (this.userClosed) return;
      try { await this.openGatt(); return; } catch { /* retry */ }
    }
    this.statusCb('disconnected', 'Bluetooth link lost');
  }

  async send(msg: object) {
    const c = this.chars[charFor(msg as Record<string, unknown>)];
    if (!c) throw new Error('Not connected');
    const bytes = enc.encode(JSON.stringify(msg) + '\n');
    const job = this.writing.then(async () => {
      for (const part of chunkBytes(bytes, BLE_CONFIG.defaultChunk)) {
        if (c.writeValueWithResponse) await c.writeValueWithResponse(part);
        else await c.writeValue(part);
      }
    });
    this.writing = job.catch(() => {});
    return job;
  }

  async disconnect() {
    this.userClosed = true;
    try { this.device?.gatt?.disconnect(); } catch { /* */ }
    this.chars = {};
    this.statusCb('disconnected');
  }
}

export const browserSupport = () => ({
  serial: typeof navigator !== 'undefined' && 'serial' in navigator,
  ble: typeof navigator !== 'undefined' && 'bluetooth' in navigator,
});
