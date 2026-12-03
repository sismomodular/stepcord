import type { Polarity } from './protocol';

export const LIMITS = { nameMax: 16, vMin: 3.6, vMax: 20, iMin: 0.1, iMax: 3.0 };

export interface ProfileDraft { name: string; v: number; i: number; pol: Polarity | null; maxV: number }
export interface Caps { maxVoltage?: number; maxCurrent?: number }

/** Same rules as the device firmware. Returns field -> message; empty object = valid. */
export function validateProfile(d: ProfileDraft, existingNames: string[], caps: Caps = {}): Record<string, string> {
  const e: Record<string, string> = {};
  const name = d.name.trim();
  if (!name) e.name = 'Name is required.';
  else if (name.length > LIMITS.nameMax) e.name = `Max ${LIMITS.nameMax} characters.`;
  else if (!/^[\x20-\x7E]+$/.test(name)) e.name = 'Only plain ASCII characters.';
  else if (existingNames.some((n) => n.trim().toLowerCase() === name.toLowerCase())) e.name = 'Name already used.';

  if (!Number.isFinite(d.v) || d.v < LIMITS.vMin || d.v > LIMITS.vMax) e.v = `Voltage must be ${LIMITS.vMin}–${LIMITS.vMax} V.`;
  else if (Math.abs(Math.round(d.v * 10) - d.v * 10) > 1e-6) e.v = 'Use 0.1 V steps.';
  else if (caps.maxVoltage != null && d.v > caps.maxVoltage) e.v = `Above the device limit of ${caps.maxVoltage} V.`;

  const iCap = Math.min(LIMITS.iMax, caps.maxCurrent ?? LIMITS.iMax);
  if (!Number.isFinite(d.i) || d.i < LIMITS.iMin || d.i > iCap + 1e-9) e.i = `Current limit must be ${LIMITS.iMin}–${iCap} A.`;

  if (d.pol !== 'POS' && d.pol !== 'NEG') e.pol = 'Choose the polarity.';
  if (!Number.isFinite(d.maxV) || d.maxV < d.v) e.maxV = 'Max rated voltage cannot be lower than the voltage.';
  return e;
}

/** A profile becomes blocked when the global limits drop below what it needs. */
export function isBlockedBy(p: { v: number; i: number }, caps: Caps): boolean {
  return (caps.maxVoltage != null && p.v > caps.maxVoltage) || (caps.maxCurrent != null && p.i > caps.maxCurrent);
}
