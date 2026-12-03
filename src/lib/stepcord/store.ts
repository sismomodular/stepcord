import { useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { ACK_TIMEOUT_MS } from './config';
import { DemoTransport } from './demo';
import { BUILTIN_PROFILES, DeviceProfileSchema, FIRST_CUSTOM_ID, SettingsSchema, errorText, parseIncoming,
  type Ack, type DeviceSettings, type DeviceState, type Polarity } from './protocol';
import { BleTransport, WebSerialTransport, type Transport, type TransportKind, type TransportStatus } from './transport';

export type SyncStatus = 'local' | 'sent' | 'synced';
export interface CustomProfile {
  id: number; name: string; v: number; i: number; pol: Polarity; maxV: number;
  notes?: string; verified: boolean; sync: SyncStatus;
}
export type SectionStatus = 'saved' | 'pending' | 'error';

export interface StepcordState {
  status: TransportStatus;
  statusInfo?: string;
  kind: TransportKind | null;
  deviceName: string | null;
  lastSeen: number | null;
  device: DeviceState | null;
  profiles: CustomProfile[];
  settings: DeviceSettings | null;
  sections: Record<string, SectionStatus>;
}

const CACHE_KEY = 'stepcord.customProfiles';
const loadCache = (): CustomProfile[] => {
  try { return JSON.parse(localStorage.getItem(CACHE_KEY) ?? '[]'); } catch { return []; }
};

type Pending = { resolve: (a: Ack) => void; timer: ReturnType<typeof setTimeout> };

class StepcordStore {
  private s: StepcordState = { status: 'disconnected', kind: null, deviceName: null, lastSeen: null, device: null, profiles: loadCache(), settings: null, sections: {} };
  private listeners = new Set<() => void>();
  private t: Transport | null = null;
  /** Writes are strictly serialised; each one waits for its own ack. */
  private queue: Promise<unknown> = Promise.resolve();
  private pending: Pending[] = [];

  get = () => this.s;
  subscribe = (l: () => void) => { this.listeners.add(l); return () => this.listeners.delete(l); };
  private set(patch: Partial<StepcordState>) {
    this.s = { ...this.s, ...patch };
    if (patch.profiles) localStorage.setItem(CACHE_KEY, JSON.stringify(patch.profiles));
    this.listeners.forEach((l) => l());
  }
  get transport() { return this.t; }

  async connect(kind: TransportKind) {
    if (this.t) await this.disconnect();
    const t: Transport = kind === 'usb' ? new WebSerialTransport() : kind === 'ble' ? new BleTransport() : new DemoTransport();
    this.t = t;
    t.onMessage((m) => this.handle(m));
    t.onStatus((status, info) => {
      const wasConnected = this.s.status === 'connected';
      // Never re-send anything after a drop: fail every pending write.
      if (status !== 'connected') this.failPending('DISCONNECTED');
      this.set({ status, statusInfo: info, deviceName: t.deviceName, ...(status === 'disconnected' ? { device: null } : {}) });
      if (status === 'connected' && !wasConnected) this.onConnected();
    });
    this.set({ kind });
    try { await t.connect(); } catch (e: any) {
      if (this.s.status !== 'pairing') this.set({ status: 'disconnected', statusInfo: e?.name === 'NotFoundError' ? undefined : String(e?.message ?? e) });
      this.t = null;
    }
  }
  async disconnect() {
    const t = this.t; this.t = null;
    this.failPending('DISCONNECTED');
    await t?.disconnect();
    this.set({ status: 'disconnected', device: null, kind: null });
  }

  private async onConnected() {
    const list = await this.command({ op: 'listProfiles' }, { silent: true });
    if (list.ok && list.profiles) this.mergeDeviceProfiles(list.profiles);
    const st = await this.command({ op: 'getSettings' }, { silent: true });
    if (st.ok && st.settings) this.applySettings(st.settings);
  }

  private handle(raw: unknown) {
    this.s.lastSeen = Date.now();
    const m = parseIncoming(raw);
    if (m.kind === 'state') this.set({ device: m.state, lastSeen: Date.now() });
    else if (m.kind === 'ack') {
      const p = this.pending.shift();
      if (p) { clearTimeout(p.timer); p.resolve(m.ack); }
      this.set({ lastSeen: Date.now() });
    }
  }
  private failPending(err: string) {
    const ps = this.pending; this.pending = [];
    ps.forEach((p) => { clearTimeout(p.timer); p.resolve({ ok: false, err }); });
  }

  private sendRaw(msg: object): Promise<Ack> {
    const t = this.t;
    if (!t || this.s.status !== 'connected') return Promise.resolve({ ok: false, err: 'DISCONNECTED' });
    return new Promise<Ack>((resolve) => {
      const entry: Pending = { resolve, timer: setTimeout(() => {
        this.pending = this.pending.filter((x) => x !== entry);
        resolve({ ok: false, err: 'TIMEOUT' });
      }, ACK_TIMEOUT_MS) };
      this.pending.push(entry);
      t.send(msg).catch(() => { clearTimeout(entry.timer); this.pending = this.pending.filter((x) => x !== entry); resolve({ ok: false, err: 'DISCONNECTED' }); });
    });
  }

  /** Sends one command and waits for its ack. Never assumes success. */
  command(msg: object, opts: { silent?: boolean } = {}): Promise<Ack> {
    const run = this.queue.then(() => this.sendRaw(msg));
    this.queue = run.catch(() => {});
    return run.then((ack) => {
      if (!ack.ok && !opts.silent) toast.error(errorText(ack.err));
      return ack;
    });
  }

  /** STOP bypasses the queue so it is never stuck behind another write. */
  async stop() {
    const ack = await this.sendRaw({ stop: 1 });
    if (!ack.ok) toast.error(`STOP: ${errorText(ack.err)} Switch the output off on the device.`);
    return ack;
  }

  private mergeDeviceProfiles(list: unknown[]) {
    const dev = list.map((x) => DeviceProfileSchema.safeParse(x)).filter((r) => r.success).map((r) => r.data!);
    const local = this.s.profiles;
    const merged: CustomProfile[] = dev.map((d) => ({ ...d, notes: local.find((l) => l.id === d.id)?.notes, verified: d.verified === true, sync: 'synced' }));
    for (const l of local) if (l.sync === 'local' && !merged.some((m) => m.id === l.id)) merged.push(l);
    this.set({ profiles: merged });
  }
  private applySettings(raw: unknown) {
    const r = SettingsSchema.safeParse(raw);
    if (r.success) this.set({ settings: { ...(this.s.settings ?? {}), ...r.data } });
  }

  nextId() {
    const ids = this.s.profiles.map((p) => p.id);
    return Math.max(FIRST_CUSTOM_ID - 1, ...ids) + 1;
  }
  /** Saves locally (Unverified, Not synced) then pushes to the device when connected. */
  async saveProfile(p: Omit<CustomProfile, 'verified' | 'sync'>) {
    const rec: CustomProfile = { ...p, verified: false, sync: 'local' };
    const others = this.s.profiles.filter((x) => x.id !== p.id);
    const idx = this.s.profiles.findIndex((x) => x.id === p.id);
    const list = [...this.s.profiles]; if (idx < 0) list.push(rec); else list[idx] = rec;
    this.set({ profiles: list });
    if (this.s.status !== 'connected') return { ok: true, offline: true } as const;
    const ack = await this.command({ op: 'putProfile', id: p.id, name: p.name, v: p.v, i: p.i, pol: p.pol, maxV: p.maxV });
    if (ack.ok) this.set({ profiles: this.s.profiles.map((x) => (x.id === p.id ? { ...x, sync: 'sent' } : x)) });
    void others;
    return ack;
  }
  async deleteProfile(id: number) {
    const target = this.s.profiles.find((p) => p.id === id);
    if (target && target.sync !== 'local' && this.s.status === 'connected') {
      const ack = await this.command({ op: 'deleteProfile', id });
      if (!ack.ok) return ack;
    } else if (target && target.sync !== 'local') {
      toast.error('Connect to the device to delete a synced profile.');
      return { ok: false };
    }
    this.set({ profiles: this.s.profiles.filter((p) => p.id !== id) });
    return { ok: true };
  }
  async reorder(ids: number[]) {
    const prev = this.s.profiles;
    const next = ids.map((id) => prev.find((p) => p.id === id)!).filter(Boolean);
    this.set({ profiles: next });
    if (this.s.status !== 'connected') return;
    const ack = await this.command({ op: 'reorderProfiles', ids: next.filter((p) => p.sync !== 'local').map((p) => p.id) });
    if (!ack.ok) this.set({ profiles: prev });
  }
  async writeSettings(section: string, patch: Record<string, unknown>) {
    this.set({ sections: { ...this.s.sections, [section]: 'pending' } });
    const ack = await this.command({ op: 'setSettings', ...patch });
    if (ack.ok) this.applySettings(ack.settings ?? { ...(this.s.settings ?? {}), ...patch });
    this.set({ sections: { ...this.s.sections, [section]: ack.ok ? 'saved' : 'error' } });
    return ack;
  }
  async refreshSettings() {
    const st = await this.command({ op: 'getSettings' }, { silent: true });
    if (st.ok && st.settings) this.applySettings(st.settings);
  }
  clearCache() { localStorage.removeItem(CACHE_KEY); this.set({ profiles: [] }); }
}

export const stepcord = new StepcordStore();
export const useStepcord = () => useSyncExternalStore(stepcord.subscribe, stepcord.get);
export const isOutputLocked = (d: DeviceState | null) => d?.state === 'LOCKED' || d?.state === 'ARMING';
export { BUILTIN_PROFILES };
