// Placeholder UUIDs — replace with the real values from the StepCord Remote firmware.
export const BLE_CONFIG = {
  namePrefix: 'StepCord-',
  service: '7e5c0000-5c0d-4c6a-9b1e-0000000000a0',
  characteristics: {
    state: '7e5c0001-5c0d-4c6a-9b1e-0000000000a0',
    command: '7e5c0002-5c0d-4c6a-9b1e-0000000000a0',
    profiles: '7e5c0003-5c0d-4c6a-9b1e-0000000000a0',
    settings: '7e5c0004-5c0d-4c6a-9b1e-0000000000a0',
  },
  /** Web Bluetooth does not expose the negotiated MTU, so writes use the safe default. */
  defaultChunk: 20,
  maxReconnectTries: 5,
} as const;

export const SERIAL_BAUD = 115200;
export const ACK_TIMEOUT_MS = 3000;
export const ACTIVATION_COUNTDOWN_S = 10;
