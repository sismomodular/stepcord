import { BUILTIN_PROFILES, FIRST_CUSTOM_ID, type DeviceProfile, type DeviceState, type Polarity } from './protocol';
import type { Transport, TransportStatus } from './transport';
import { validateProfile } from './validation';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** In-memory emulation of the StepCord Remote firmware, including delays, acks, errors and faults. */
export class DemoTransport implements Transport {
  kind = 'demo' as const;
  deviceName: string | null = 'StepCord-DEMO';
  private msgCb: (m: unknown) => void = () => {};
  private statusCb: (s: TransportStatus, i?: string) => void = () => {};
  private timers: ReturnType<typeof setTimeout>[] = [];
  private tick: ReturnType<typeof setInterval> | null = null;
  private profiles: DeviceProfile[] = [
    { id: 7, name: 'Mother-32', v: 12, i: 1, pol: 'POS', maxV: 12, verified: true },
    { id: 8, name: 'OP-1 Field', v: 5, i: 1.5, pol: 'POS', maxV: 5, verified: false },
  ];
  private settings: Record<string, unknown> = {
    brightness: 60, screenTimeout: 30, rotate180: false, maxVoltage: 20, maxCurrent: 3,
    holdTime: 1.5, confirmExpiry: 10, offOnBleDisconnect: true, pairingMode: false,
    bonded: [{ addr: 'A4:C1:38:22:9F:01', name: 'Pixel 8' }], fwVersion: '0.9.0-demo', uptime: 0,
    inaTrimV: 0, inaTrimI: 0, relay: 'open', efuse: 'ok', uart: 'ok', lastFault: 'none',
  };
  private st: DeviceState = { device: 'Quad Cortex', voltage: 12, current: 3, polarity: 'NEG', state: 'SELECTING', polarity_set: 'NEG', polarity_actual: 'NEG', fault: 'none', verified: true, profile: 0 };

  onMessage(cb: (m: unknown) => void) { this.msgCb = cb; }
  onStatus(cb: (s: TransportStatus, i?: string) => void) { this.statusCb = cb; }

  async connect() {
    this.statusCb('connecting');
    await wait(600);
    this.statusCb('connected');
    this.emit();
    this.tick = setInterval(() => {
      (this.settings.uptime as number) += 1;
      if (this.st.state === 'LOCKED') {
        this.st.vout_meas = +(this.st.voltage + (Math.random() - 0.5) * 0.06).toFixed(2);
        this.st.iout_meas = +(Math.min(this.st.current, 0.4 + Math.random() * 0.5)).toFixed(2);
        this.emit();
      }
    }, 1000);
  }
  async disconnect() {
    this.timers.forEach(clearTimeout);
    if (this.tick) clearInterval(this.tick);
    this.statusCb('disconnected');
  }
  /** Demo-only hook to test fault handling. */
  injectFault(f: DeviceState['fault']) {
    Object.assign(this.st, { state: 'FAULT', fault: f, vout_meas: 0, iout_meas: 0 });
    this.settings.lastFault = f; this.settings.relay = 'open';
    this.emit();
  }

  private emit() { this.msgCb({ ...this.st }); }
  private reply(obj: object, delay = 150 + Math.random() * 250) {
    this.timers.push(setTimeout(() => this.msgCb(obj), delay));
  }
  private locked() { return this.st.state === 'LOCKED' || this.st.state === 'ARMING'; }

  async send(raw: object) {
    const m = raw as Record<string, any>;
    if (m.stop) {
      Object.assign(this.st, { state: 'SELECTING', fault: 'none', vout_meas: undefined, iout_meas: undefined });
      this.settings.relay = 'open';
      this.reply({ ok: true }, 60); this.timers.push(setTimeout(() => this.emit(), 80));
      return;
    }
    if ('setProfile' in m) {
      if (this.locked()) return this.reply({ ok: false, err: 'OUTPUT_ACTIVE' });
      const all = [...BUILTIN_PROFILES.map((p) => ({ ...p, maxV: p.v, verified: true })), ...this.profiles];
      const p = all.find((x) => x.id === m.setProfile);
      if (!p) return this.reply({ ok: false, err: 'RANGE' });
      const v = p.id === 6 && typeof m.manualVolt === 'number' ? m.manualVolt : p.v;
      if (v > (this.settings.maxVoltage as number)) return this.reply({ ok: false, err: 'LIMIT' });
      Object.assign(this.st, { device: p.name, voltage: v, current: p.i, polarity: p.pol, polarity_set: p.pol, polarity_actual: p.pol, verified: p.verified !== false, profile: p.id, state: 'SELECTING', fault: 'none' });
      this.reply({ ok: true }); this.timers.push(setTimeout(() => this.emit(), 300));
      return;
    }
    if (m.setPolarity) {
      if (this.locked()) return this.reply({ ok: false, err: 'OUTPUT_ACTIVE' });
      this.st.polarity_set = m.setPolarity as Polarity; this.st.polarity_actual = m.setPolarity;
      this.reply({ ok: true }); this.timers.push(setTimeout(() => this.emit(), 300));
      return;
    }
    if (m.requestOutput) {
      if (this.locked()) return this.reply({ ok: false, err: 'OUTPUT_ACTIVE' });
      this.st.state = 'CONFIRM'; this.reply({ ok: true }); this.timers.push(setTimeout(() => this.emit(), 200));
      // Simulates the operator holding the physical button on the device.
      this.timers.push(setTimeout(() => { if (this.st.state === 'CONFIRM') { this.st.state = 'ARMING'; this.emit(); } }, 3500));
      this.timers.push(setTimeout(() => {
        if (this.st.state !== 'ARMING') return;
        Object.assign(this.st, { state: 'LOCKED', verified: true }); this.settings.relay = 'closed';
        const cp = this.profiles.find((p) => p.id === this.st.profile); if (cp) cp.verified = true;
        this.emit();
      }, 5000));
      return;
    }
    switch (m.op) {
      case 'listProfiles': return this.reply({ ok: true, profiles: this.profiles });
      case 'getSettings': return this.reply({ ok: true, settings: this.settings });
      case 'putProfile': {
        if (this.locked()) return this.reply({ ok: false, err: 'LOCKED' });
        const others = [...BUILTIN_PROFILES, ...this.profiles.filter((p) => p.id !== m.id)].map((p) => p.name);
        const errs = validateProfile({ name: m.name, v: m.v, i: m.i, pol: m.pol, maxV: m.maxV }, others, this.settings as any);
        if (errs.name) return this.reply({ ok: false, err: 'NAME' });
        if (errs.v && /limit/.test(errs.v)) return this.reply({ ok: false, err: 'LIMIT' });
        if (Object.keys(errs).length) return this.reply({ ok: false, err: 'RANGE' });
        const idx = this.profiles.findIndex((p) => p.id === m.id);
        if (idx < 0 && this.profiles.length >= 24) return this.reply({ ok: false, err: 'FULL' });
        const rec: DeviceProfile = { id: m.id ?? FIRST_CUSTOM_ID, name: m.name, v: m.v, i: m.i, pol: m.pol, maxV: m.maxV, verified: false };
        if (idx < 0) this.profiles.push(rec); else this.profiles[idx] = rec;
        return this.reply({ ok: true });
      }
      case 'deleteProfile':
        if (this.locked()) return this.reply({ ok: false, err: 'LOCKED' });
        this.profiles = this.profiles.filter((p) => p.id !== m.id); return this.reply({ ok: true });
      case 'reorderProfiles':
        this.profiles.sort((a, b) => m.ids.indexOf(a.id) - m.ids.indexOf(b.id)); return this.reply({ ok: true });
      case 'setSettings': {
        if (this.locked()) return this.reply({ ok: false, err: 'OUTPUT_ACTIVE' });
        const { op: _op, ...rest } = m;
        if (rest.holdTime != null && rest.holdTime < 1) return this.reply({ ok: false, err: 'RANGE' });
        Object.assign(this.settings, rest); return this.reply({ ok: true, settings: this.settings });
      }
      case 'forgetBond':
        this.settings.bonded = (this.settings.bonded as any[]).filter((b) => b.addr !== m.addr); return this.reply({ ok: true, settings: this.settings });
      case 'factoryReset':
        return this.reply({ ok: true }, 800);
      default: return this.reply({ ok: false, err: 'RANGE' });
    }
  }
}
