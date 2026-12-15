import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MSP, MSP2 } from '@ardudeck/msp-ts';

// --- A fake INAV board answering the settings commands -------------------------------------

interface FakeSetting { name: string; type: number; mode: number; min: number; max: number; table?: string[]; value: number }

const SETTINGS: FakeSetting[] = [
  { name: 'nav_fw_cruise_thr', type: 2, mode: 0, min: 1000, max: 2000, value: 1450 },
  { name: 'osd_video_system', type: 0, mode: 64, min: 0, max: 3, table: ['AUTO', 'PAL', 'NTSC', 'HDZERO'], value: 1 },
  { name: 'battery_capacity', type: 4, mode: 0, min: 0, max: 4294967295, value: 3700 },
];

const sent: Array<{ cmd: number; payload: number[] }> = [];
let buildInfo = 'May 31 202423:59:284e1e59e';
let pgList = Uint8Array.from([1, 0, 0, 0, 2, 0]);
let timeOutByName = false;

function cstr(s: string): number[] {
  return [...Buffer.from(s), 0];
}

/** Same layout as INAV's mspSettingInfoCommand (fc_msp.c, 7.0 to 9.0). */
function infoResponse(i: number): Uint8Array {
  const s = SETTINGS[i]!;
  const out: number[] = [...cstr(s.name), 1, 0, s.type, 0, s.mode];
  const b = Buffer.alloc(10);
  b.writeInt32LE(s.min, 0);
  b.writeUInt32LE(s.max, 4);
  b.writeUInt16LE(i, 8);
  out.push(...b, 0, 0);
  if (s.table) for (const t of s.table) out.push(...cstr(t));
  out.push(...valueBytes(s));
  return Uint8Array.from(out);
}

function valueBytes(s: FakeSetting): number[] {
  const b = Buffer.alloc(4);
  if (s.type === 0) return [s.value];
  if (s.type === 2) { b.writeUInt16LE(s.value); return [...b.subarray(0, 2)]; }
  b.writeUInt32LE(s.value);
  return [...b];
}

vi.mock('./msp-transport.js', () => {
  const reply = async (cmd: number, payload: Uint8Array = new Uint8Array()): Promise<Uint8Array> => {
    sent.push({ cmd, payload: [...payload] });
    switch (cmd) {
      case MSP.FC_VARIANT: return Uint8Array.from(Buffer.from('INAV'));
      case MSP.FC_VERSION: return Uint8Array.from([7, 1, 2]);
      case MSP.BUILD_INFO: return Uint8Array.from(Buffer.from(buildInfo));
      case MSP.BOARD_INFO: return Uint8Array.from(Buffer.from('MTKS\0\0F7'));
      case MSP2.COMMON_PG_LIST: return pgList;
      case MSP2.COMMON_SETTING_INFO: {
        if (payload[0] === 0) return infoResponse(payload[1]! | (payload[2]! << 8));
        if (timeOutByName) throw new Error(`MSP command ${cmd} timed out`);
        const name = Buffer.from(payload.subarray(0, payload.indexOf(0))).toString();
        const i = SETTINGS.findIndex((s) => s.name === name);
        if (i < 0) throw new Error(`MSP command ${cmd} rejected by the flight controller`);
        return infoResponse(i);
      }
      case MSP2.COMMON_SETTING: {
        const s = SETTINGS[payload[1]! | (payload[2]! << 8)]!;
        return Uint8Array.from(valueBytes(s));
      }
      default: return new Uint8Array();
    }
  };
  return {
    sendMspRequest: (cmd: number) => reply(cmd),
    sendMspRequestWithPayload: (cmd: number, p: Uint8Array) => reply(cmd, p),
    sendMspV2Request: (cmd: number) => reply(cmd),
    sendMspV2RequestWithPayload: (cmd: number, p: Uint8Array) => reply(cmd, p),
  };
});

const { ctx } = await import('./msp-context.js');
const { getSetting, clearSettingsCache, parseSettingInfoResponse } = await import('./msp-settings.js');
const { setSettingsCacheDir, parseCacheFile } = await import('./msp-settings-cache.js');

let dir = '';
const byName = () => sent.filter((m) => m.cmd === MSP2.COMMON_SETTING_INFO && m.payload[0] !== 0).length;
const byIndex = () => sent.filter((m) => m.cmd === MSP2.COMMON_SETTING).length;

function connect(inav = true): void {
  ctx.currentTransport = { isOpen: true } as unknown as typeof ctx.currentTransport;
  ctx.isInavFirmware = inav;
  sent.length = 0;
}

async function disconnect(): Promise<void> {
  clearSettingsCache();
  ctx.currentTransport = null;
  await vi.waitFor(async () => expect((await readdir(dir)).length).toBeGreaterThan(0));
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'msp-settings-cache-'));
  setSettingsCacheDir(dir);
  buildInfo = 'May 31 202423:59:284e1e59e';
  pgList = Uint8Array.from([1, 0, 0, 0, 2, 0]);
  SETTINGS[0]!.value = 1450;
  timeOutByName = false;
  clearSettingsCache();
});

afterEach(async () => {
  clearSettingsCache();
  setSettingsCacheDir(null);
  await rm(dir, { recursive: true, force: true });
});

describe('parseSettingInfoResponse', () => {
  it('reads the metadata and the value INAV appends', () => {
    expect(parseSettingInfoResponse(infoResponse(0))).toEqual({
      info: { name: 'nav_fw_cruise_thr', type: 'uint16_t', mode: 0, min: 1000, max: 2000, index: 0, table: undefined, section: 0, profile: 0, profileCount: 0 },
      value: 1450,
    });
  });

  it('returns an enum value as its table name', () => {
    const parsed = parseSettingInfoResponse(infoResponse(1))!;
    expect(parsed.info.table).toEqual(['AUTO', 'PAL', 'NTSC', 'HDZERO']);
    expect(parsed.value).toBe('PAL');
  });

  it('keeps uint32 maxima above 2^24 exact', () => {
    const parsed = parseSettingInfoResponse(infoResponse(2))!;
    expect(parsed.info.max).toBe(4294967295);
    expect(parsed.value).toBe(3700);
  });

  it('copes with a response that carries no value', () => {
    const full = infoResponse(0);
    expect(parseSettingInfoResponse(full.subarray(0, full.length - 2))!.value).toBeNull();
  });
});

describe('setting metadata kept per firmware build', () => {
  it('needs one request by name on first sight, then reads by index', async () => {
    connect();
    expect(await getSetting('nav_fw_cruise_thr')).toMatchObject({ value: 1450 });
    expect(byName()).toBe(1);
    expect(byIndex()).toBe(0); // the value came with the lookup

    SETTINGS[0]!.value = 1500;
    expect(await getSetting('nav_fw_cruise_thr')).toMatchObject({ value: 1500 });
    expect(byName()).toBe(1);
    expect(byIndex()).toBe(1);
  });

  it('skips lookups by name on the next connection to the same build', async () => {
    connect();
    await getSetting('nav_fw_cruise_thr');
    await getSetting('osd_video_system');
    await disconnect();

    connect();
    expect(await getSetting('nav_fw_cruise_thr')).toMatchObject({ value: 1450 });
    expect(await getSetting('osd_video_system')).toMatchObject({ value: 'PAL' });
    expect(byName()).toBe(0);
    expect(byIndex()).toBe(2);
  });

  it('does not trust the cache after the firmware changes', async () => {
    connect();
    await getSetting('nav_fw_cruise_thr');
    await disconnect();

    buildInfo = 'Mar 28 202509:51:11ae47bcb';
    connect();
    await getSetting('nav_fw_cruise_thr');
    expect(byName()).toBe(1);
  });

  it('does not trust the cache when the settings table differs', async () => {
    connect();
    await getSetting('nav_fw_cruise_thr');
    await disconnect();

    pgList = Uint8Array.from([1, 0, 0, 0, 3, 0]);
    connect();
    await getSetting('nav_fw_cruise_thr');
    expect(byName()).toBe(1);
  });

  it('forgets what it learned when the link changes without a cleanup', async () => {
    connect();
    await getSetting('nav_fw_cruise_thr');
    buildInfo = 'Mar 28 202509:51:11ae47bcb';
    connect(); // new transport object, no clearSettingsCache
    await getSetting('nav_fw_cruise_thr');
    expect(byName()).toBe(1);
  });

  it('asks nothing extra of a board that is not INAV', async () => {
    connect(false);
    await getSetting('nav_fw_cruise_thr');
    expect(sent.map((m) => m.cmd)).toEqual([MSP2.COMMON_SETTING_INFO]);
  });

  it('ignores a damaged cache file', async () => {
    connect();
    await getSetting('nav_fw_cruise_thr');
    await disconnect();
    const [file] = await readdir(dir);
    const text = await readFile(join(dir, file!), 'utf8');
    await writeFile(join(dir, file!), text.replace('"index":0', '"index":"zero"'));

    connect();
    await getSetting('nav_fw_cruise_thr');
    expect(byName()).toBe(1);
  });
});

describe('settings a build does not have', () => {
  it('asks for a missing name once per build, across reconnects', async () => {
    connect();
    expect(await getSetting('nav_mc_manual_climb_rate')).toBeNull();
    expect(await getSetting('nav_mc_manual_climb_rate')).toBeNull();
    expect(byName()).toBe(1);
    await getSetting('nav_fw_cruise_thr');
    await disconnect();

    connect();
    expect(await getSetting('nav_mc_manual_climb_rate')).toBeNull();
    expect(byName()).toBe(0);
  });

  it('asks again after a firmware change', async () => {
    connect();
    await getSetting('nav_mc_manual_climb_rate');
    await disconnect();

    buildInfo = 'Mar 28 202509:51:11ae47bcb';
    connect();
    await getSetting('nav_mc_manual_climb_rate');
    expect(byName()).toBe(1);
  });

  it('does not take a timeout as proof that a setting is missing', async () => {
    connect();
    timeOutByName = true;
    expect(await getSetting('nav_fw_cruise_thr')).toBeNull();
    timeOutByName = false;
    expect(await getSetting('nav_fw_cruise_thr')).toMatchObject({ value: 1450 });
    expect(byName()).toBe(2);
  });
});

describe('parseCacheFile', () => {
  it('drops entries whose stored name does not match their key', () => {
    const text = JSON.stringify({ version: 1, settings: { a: { name: 'b', type: 'uint8_t', mode: 0, min: 0, max: 1, index: 3 } } });
    expect(parseCacheFile(text).settings.size).toBe(0);
  });

  it('rejects other file versions and bad JSON', () => {
    expect(parseCacheFile('{').settings.size).toBe(0);
    expect(parseCacheFile(JSON.stringify({ version: 2, settings: {} })).settings.size).toBe(0);
  });

  it('never lists a name as both known and missing', () => {
    const info = { name: 'a', type: 'uint8_t', mode: 0, min: 0, max: 1, index: 3 };
    const parsed = parseCacheFile(JSON.stringify({ version: 1, settings: { a: info }, missing: ['a', 'b', 7] }));
    expect([...parsed.missing]).toEqual(['b']);
  });
});
