import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MSP, MSP2 } from '@ardudeck/msp-ts';

// --- A fake INAV board: settings with sections and profiles, writes, status, EEPROM ---------

interface FakeSetting {
  name: string; type: number; section: number; mode: number; min: number; max: number;
  profile?: number; profileCount?: number; table?: string[]; value: number | string;
}

const TYPES = ['uint8_t', 'int8_t', 'uint16_t', 'int16_t', 'uint32_t', 'float', 'string'];
let SETTINGS: FakeSetting[] = [];
const sent: Array<{ cmd: number; payload: number[] }> = [];
const progress: Array<{ channel: string; data: unknown }> = [];
let armedBox = false;
let armedFlag = false;
/** A board that corrects a written value (as INAV clamps some settings itself). */
let clampTo: Record<string, number> = {};
let dropInfoOnce: number | null = null;

function cstr(s: string): number[] {
  return [...Buffer.from(s), 0];
}

function valueBytes(s: FakeSetting): number[] {
  const b = Buffer.alloc(4);
  switch (TYPES[s.type]) {
    case 'uint8_t': return [Number(s.value) & 0xFF];
    case 'uint16_t': b.writeUInt16LE(Number(s.value)); return [...b.subarray(0, 2)];
    case 'uint32_t': b.writeUInt32LE(Number(s.value)); return [...b];
    case 'float': b.writeFloatLE(Number(s.value)); return [...b];
    case 'string': return [...Buffer.from(String(s.value)), 0];
    default: throw new Error('type');
  }
}

/** Same layout as INAV's mspSettingInfoCommand (fc_msp.c, 7.0 to 9.0). */
function infoResponse(i: number): Uint8Array {
  const s = SETTINGS[i]!;
  const out: number[] = [...cstr(s.name), 1, 0, s.type, s.section, s.mode];
  const b = Buffer.alloc(10);
  b.writeInt32LE(s.min, 0);
  b.writeUInt32LE(s.max, 4);
  b.writeUInt16LE(i, 8);
  out.push(...b, s.profile ?? 0, s.profileCount ?? 0);
  if (s.table) for (const t of s.table) out.push(...cstr(t));
  out.push(...valueBytes(s));
  return Uint8Array.from(out);
}

function decodeWrite(s: FakeSetting, bytes: Buffer): number | string {
  switch (TYPES[s.type]) {
    case 'uint8_t': return bytes.readUInt8(0);
    case 'uint16_t': return bytes.readUInt16LE(0);
    case 'uint32_t': return bytes.readUInt32LE(0);
    case 'float': return bytes.readFloatLE(0);
    default: return bytes.toString();
  }
}

function statusPayload(): Uint8Array {
  const b = Buffer.alloc(17);
  b.writeUInt32LE(armedFlag ? 1 << 2 : 0, 9);
  b.writeUInt32LE(armedBox ? 1 : 0, 13);
  return Uint8Array.from(b);
}

vi.mock('./msp-transport.js', () => {
  const reply = async (cmd: number, payload: Uint8Array = new Uint8Array()): Promise<Uint8Array> => {
    sent.push({ cmd, payload: [...payload] });
    const idx = () => payload[1]! | (payload[2]! << 8);
    switch (cmd) {
      case MSP.FC_VARIANT: return Uint8Array.from(Buffer.from('INAV'));
      case MSP.FC_VERSION: return Uint8Array.from([7, 1, 2]);
      case MSP.BUILD_INFO: return Uint8Array.from(Buffer.from('May 31 202423:59:284e1e59e'));
      case MSP.BOARD_INFO: return Uint8Array.from(Buffer.from('MTKS\0\0F7'));
      case MSP2.COMMON_PG_LIST: return Uint8Array.from([1, 0, 0, 0, SETTINGS.length - 1, 0]);
      case MSP2.INAV_STATUS: return statusPayload();
      case MSP.EEPROM_WRITE: return new Uint8Array();
      case MSP2.COMMON_SETTING_INFO: {
        if (payload[0] === 0) {
          if (dropInfoOnce === idx()) { dropInfoOnce = null; throw new Error('MSP2 command 1007 timed out'); }
          return infoResponse(idx());
        }
        const name = Buffer.from(payload.subarray(0, payload.indexOf(0))).toString();
        const i = SETTINGS.findIndex((s) => s.name === name);
        if (i < 0) throw new Error(`MSP command ${cmd} rejected by the flight controller`);
        return infoResponse(i);
      }
      case MSP2.COMMON_SETTING: return Uint8Array.from(valueBytes(SETTINGS[idx()]!));
      case MSP2.COMMON_SET_SETTING: {
        const s = SETTINGS[idx()]!;
        const v = decodeWrite(s, Buffer.from(payload.subarray(3)));
        s.value = clampTo[s.name] ?? v;
        return new Uint8Array();
      }
      default: return new Uint8Array();
    }
  };
  return {
    sendMspRequest: (cmd: number) => reply(cmd),
    sendMspRequestWithPayload: (cmd: number, p: Uint8Array) => reply(cmd, p),
    sendMspV2Request: (cmd: number) => reply(cmd),
    sendMspV2RequestWithPayload: (cmd: number, p: Uint8Array) => reply(cmd, p),
    withConfigLock: <T>(fn: () => Promise<T>) => fn(),
  };
});

const { ctx } = await import('./msp-context.js');
const { clearSettingsCache } = await import('./msp-settings.js');
const { setSettingsCacheDir } = await import('./msp-settings-cache.js');
const { readAllSettings, writeSettings, saveSettings, readSettingValues, settingCountFromPgList, settingsTableUnsupported } =
  await import('./msp-settings-table.js');

let dir = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'msp-settings-table-'));
  setSettingsCacheDir(dir);
  SETTINGS = [
    { name: 'nav_fw_cruise_thr', type: 2, section: 0, mode: 0, min: 1000, max: 2000, value: 1450 },
    { name: 'osd_video_system', type: 0, section: 0, mode: 64, min: 0, max: 3, table: ['AUTO', 'PAL', 'NTSC', 'HDZERO'], value: 1 },
    { name: 'battery_capacity', type: 4, section: 24, mode: 0, min: 0, max: 4294967295, profile: 1, profileCount: 3, value: 3700 },
    { name: 'fw_p_pitch', type: 0, section: 8, mode: 0, min: 0, max: 255, profile: 0, profileCount: 3, value: 5 },
    { name: 'name', type: 6, section: 0, mode: 0, min: 0, max: 16, value: 'WING' },
    { name: 'throttle_scale', type: 5, section: 24, mode: 0, min: 0, max: 1, profile: 1, profileCount: 3, value: 0.85 },
  ];
  sent.length = 0;
  progress.length = 0;
  armedBox = false;
  armedFlag = false;
  clampTo = {};
  dropInfoOnce = null;
  clearSettingsCache();
  ctx.currentTransport = { isOpen: true } as unknown as typeof ctx.currentTransport;
  ctx.isInavFirmware = true;
  ctx.inavVersion = '7.1.2';
  ctx.mainWindow = {
    isDestroyed: () => false,
    webContents: { send: (channel: string, data: unknown) => progress.push({ channel, data }) },
  } as unknown as typeof ctx.mainWindow;
});

afterEach(async () => {
  clearSettingsCache();
  ctx.currentTransport = null;
  ctx.mainWindow = null;
  setSettingsCacheDir(null);
  await rm(dir, { recursive: true, force: true });
});

describe('settingCountFromPgList', () => {
  it('takes the highest end index across groups', () => {
    expect(settingCountFromPgList(Uint8Array.from([1, 0, 0, 0, 9, 0, 2, 0, 10, 0, 41, 2]))).toBe(554);
    expect(settingCountFromPgList(new Uint8Array())).toBe(0);
  });
});

describe('settingsTableUnsupported', () => {
  it('refuses INAV older than 7.0 and other firmware', () => {
    expect(settingsTableUnsupported()).toBeNull();
    ctx.inavVersion = '6.1.1';
    expect(settingsTableUnsupported()).toMatch(/7\.0/);
    ctx.isInavFirmware = false;
    expect(settingsTableUnsupported()).toMatch(/Only INAV/);
  });
});

describe('readAllSettings', () => {
  it('reads every setting by index with section, profile and the raw value', async () => {
    const result = await readAllSettings();
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.settings.map((s) => s.name)).toEqual(SETTINGS.map((s) => s.name));
    const byName = Object.fromEntries(result.settings.map((s) => [s.name, s]));
    expect(byName.osd_video_system).toMatchObject({ value: 1, table: ['AUTO', 'PAL', 'NTSC', 'HDZERO'] });
    expect(byName.battery_capacity).toMatchObject({ section: 24, profile: 1, profileCount: 3, value: 3700, max: 4294967295 });
    expect(byName.name).toMatchObject({ type: 'string', value: 'WING' });
    expect(byName.throttle_scale!.value).toBeCloseTo(0.85, 5);
    // only by index: never a name search
    expect(sent.filter((m) => m.cmd === MSP2.COMMON_SETTING_INFO).every((m) => m.payload[0] === 0)).toBe(true);
    expect(progress.at(-1)).toEqual({ channel: 'msp:settings-progress', data: { received: SETTINGS.length, total: SETTINGS.length } });
  });

  it('fills the name cache, so the curated tabs need no lookups afterwards', async () => {
    await readAllSettings();
    expect(ctx.settingsCache.has('fw_p_pitch')).toBe(true);
    sent.length = 0;
    expect(await readSettingValues(['fw_p_pitch'])).toEqual({ fw_p_pitch: 5 });
    expect(sent.map((m) => m.cmd)).toEqual([MSP2.COMMON_SETTING]);
  });

  it('retries a setting whose answer was lost once', async () => {
    dropInfoOnce = 2;
    const result = await readAllSettings();
    expect(result.success && result.settings.length).toBe(SETTINGS.length);
  });

  it('shares one download between concurrent callers', async () => {
    const [a, b] = await Promise.all([readAllSettings(), readAllSettings()]);
    expect(a).toBe(b);
    expect(sent.filter((m) => m.cmd === MSP2.COMMON_SETTING_INFO)).toHaveLength(SETTINGS.length);
  });

  it('fails cleanly when the connection goes away mid-download', async () => {
    const pending = readAllSettings();
    ctx.currentTransport = { isOpen: true } as unknown as typeof ctx.currentTransport;
    const result = await pending;
    expect(result.success).toBe(false);
  });
});

describe('writeSettings', () => {
  it('writes, reads back and reports the stored value', async () => {
    const results = await writeSettings([
      { name: 'nav_fw_cruise_thr', value: 1500 },
      { name: 'osd_video_system', value: 2 },
      { name: 'battery_capacity', value: 4_000_000_001 },
    ]);
    expect(results).toEqual([
      { name: 'nav_fw_cruise_thr', ok: true, value: 1500 },
      { name: 'osd_video_system', ok: true, value: 2 },
      { name: 'battery_capacity', ok: true, value: 4_000_000_001 },
    ]);
    expect(SETTINGS[1]!.value).toBe(2);
    expect(sent.some((m) => m.cmd === MSP.EEPROM_WRITE)).toBe(false);
  });

  it('accepts an enum by label too', async () => {
    const [r] = await writeSettings([{ name: 'osd_video_system', value: 'NTSC' }]);
    expect(r).toEqual({ name: 'osd_video_system', ok: true, value: 2 });
  });

  it('fails a write the board stored differently', async () => {
    clampTo = { nav_fw_cruise_thr: 1400 };
    const [r] = await writeSettings([{ name: 'nav_fw_cruise_thr', value: 1500 }]);
    expect(r).toMatchObject({ ok: false, value: 1400 });
  });

  it('refuses out-of-range values and unknown names without touching the board', async () => {
    const results = await writeSettings([{ name: 'nav_fw_cruise_thr', value: 5000 }, { name: 'no_such_setting', value: 1 }]);
    expect(results.map((r) => r.ok)).toEqual([false, false]);
    expect(results[0]!.error).toMatch(/outside/);
    expect(sent.some((m) => m.cmd === MSP2.COMMON_SET_SETTING)).toBe(false);
  });

  it.each([
    ['the ARM box', () => { armedBox = true; }],
    ['the ARMED arming flag', () => { armedFlag = true; }],
  ])('refuses every write while armed (%s)', async (_label, arm) => {
    arm();
    const results = await writeSettings([{ name: 'nav_fw_cruise_thr', value: 1500 }]);
    expect(results[0]).toMatchObject({ ok: false, error: expect.stringMatching(/armed/) });
    expect(sent.some((m) => m.cmd === MSP2.COMMON_SET_SETTING)).toBe(false);
    expect(SETTINGS[0]!.value).toBe(1450);
  });
});

describe('saveSettings', () => {
  it('saves to EEPROM when disarmed', async () => {
    expect(await saveSettings()).toEqual({ success: true });
    expect(sent.some((m) => m.cmd === MSP.EEPROM_WRITE)).toBe(true);
  });

  it('refuses while armed', async () => {
    armedBox = true;
    expect(await saveSettings()).toMatchObject({ success: false, error: expect.stringMatching(/armed/) });
    expect(sent.some((m) => m.cmd === MSP.EEPROM_WRITE)).toBe(false);
  });
});
