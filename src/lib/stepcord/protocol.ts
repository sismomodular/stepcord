import { z } from 'zod';

export const PolaritySchema = z.enum(['POS', 'NEG']);
export type Polarity = z.infer<typeof PolaritySchema>;

export const DeviceStateName = z.enum(['SELECTING', 'FINE_TUNING', 'POLARITY_SELECT', 'CONFIRM', 'ARMING', 'LOCKED', 'FAULT']);
export const FaultSchema = z.enum(['none', 'OVP', 'OCP', 'POLARITY_MISMATCH', 'LINK_LOST', 'VOLT_MISMATCH']);

export const StateSchema = z.object({
  device: z.string(),
  voltage: z.number(),
  current: z.number(),
  polarity: PolaritySchema.optional(),
  state: DeviceStateName,
  polarity_set: PolaritySchema.optional(),
  polarity_actual: PolaritySchema.optional(),
  vout_meas: z.number().optional(),
  iout_meas: z.number().optional(),
  fault: FaultSchema.catch('none').default('none'),
  verified: z.boolean().optional(),
  profile: z.number().int().optional(),
});
export type DeviceState = z.infer<typeof StateSchema>;

export const DeviceProfileSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  v: z.number(),
  i: z.number(),
  pol: PolaritySchema,
  maxV: z.number(),
  verified: z.boolean().optional(),
});
export type DeviceProfile = z.infer<typeof DeviceProfileSchema>;

export const SettingsSchema = z.object({
  brightness: z.number().optional(),
  screenTimeout: z.number().optional(),
  rotate180: z.boolean().optional(),
  maxVoltage: z.number().optional(),
  maxCurrent: z.number().optional(),
  holdTime: z.number().optional(),
  confirmExpiry: z.number().optional(),
  offOnBleDisconnect: z.boolean().optional(),
  pairingMode: z.boolean().optional(),
  bonded: z.array(z.object({ addr: z.string(), name: z.string().optional() })).optional(),
  fwVersion: z.string().optional(),
  uptime: z.number().optional(),
  inaTrimV: z.number().optional(),
  inaTrimI: z.number().optional(),
  relay: z.string().optional(),
  efuse: z.string().optional(),
  uart: z.string().optional(),
  lastFault: z.string().optional(),
}).passthrough();
export type DeviceSettings = z.infer<typeof SettingsSchema>;

export const AckSchema = z.object({
  ok: z.boolean(),
  err: z.string().optional(),
  profiles: z.array(z.unknown()).optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
}).passthrough();
export type Ack = z.infer<typeof AckSchema>;

export type Incoming =
  | { kind: 'state'; state: DeviceState }
  | { kind: 'ack'; ack: Ack }
  | { kind: 'unknown'; raw: unknown };

/** Never throws. Unknown / malformed messages are returned as 'unknown'. */
export function parseIncoming(raw: unknown): Incoming {
  const ack = AckSchema.safeParse(raw);
  if (ack.success) return { kind: 'ack', ack: ack.data };
  const st = StateSchema.safeParse(raw);
  if (st.success) return { kind: 'state', state: st.data };
  return { kind: 'unknown', raw };
}

export const ERROR_TEXT: Record<string, string> = {
  RANGE: 'Value is outside the allowed range.',
  LIMIT: 'Value exceeds the global safety limit set on the device.',
  NAME: 'Profile name is invalid or already in use.',
  FULL: 'The device has no free profile slots.',
  LOCKED: 'The device is locked — stop the output first.',
  OUTPUT_ACTIVE: 'Not allowed while the output is active.',
  TIMEOUT: 'No response from device.',
  DISCONNECTED: 'Device disconnected before replying.',
};
export const errorText = (code?: string) => ERROR_TEXT[code ?? ''] ?? `Device refused the command${code ? ` (${code})` : ''}.`;

/** Splits a newline-delimited JSON stream into whole lines. */
export class LineBuffer {
  private buf = '';
  push(chunk: string): string[] {
    this.buf += chunk;
    const parts = this.buf.split('\n');
    this.buf = parts.pop() ?? '';
    if (this.buf.length > 8192) this.buf = '';
    return parts.map((l) => l.replace(/\r$/, '').trim()).filter(Boolean);
  }
}

export function chunkBytes(bytes: Uint8Array, size: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let o = 0; o < bytes.length; o += size) out.push(bytes.slice(o, o + size));
  return out;
}

export const BUILTIN_PROFILES: { id: number; name: string; v: number; i: number; pol: Polarity }[] = [
  { id: 0, name: 'Quad Cortex', v: 12, i: 3, pol: 'NEG' },
  { id: 1, name: 'HX Stomp', v: 9, i: 3, pol: 'NEG' },
  { id: 2, name: 'Strymon BigSky', v: 9, i: 0.5, pol: 'NEG' },
  { id: 3, name: 'Digitakt II', v: 12, i: 1.5, pol: 'POS' },
  { id: 4, name: 'MicroFreak', v: 12, i: 1, pol: 'POS' },
  { id: 5, name: 'Volca Series', v: 9, i: 0.5, pol: 'POS' },
  { id: 6, name: 'MANUAL', v: 5, i: 1, pol: 'POS' },
];
export const FIRST_CUSTOM_ID = 7;
export const polLabel = (p?: Polarity | null) => (p === 'POS' ? 'center +' : p === 'NEG' ? 'center −' : '—');
