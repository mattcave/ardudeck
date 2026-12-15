/**
 * INAV settings as a full table: every setting with its metadata and value, batch writes that
 * read each value back, and the save to EEPROM. Backs the parameter store on INAV boards.
 *
 * INAV accepts MSP2_COMMON_SET_SETTING while armed, so the armed checks here are the only ones.
 */

import { MSP2, deserializeInavStatus, isArmed } from '@ardudeck/msp-ts';
import { IPC_CHANNELS } from '../../shared/ipc-channels.js';
import type { MspSettingRow, MspSettingWriteResult } from '../../shared/msp-settings-types.js';
import { ctx } from './msp-context.js';
import { sendMspV2Request, sendMspV2RequestWithPayload } from './msp-transport.js';
import {
  encodeSettingIndex,
  getSettingInfo,
  parseSettingInfoResponse,
  readSettingByIndex,
  setSetting,
  type SettingInfo,
} from './msp-settings.js';
import { ensureSettingsCacheLoaded, scheduleSettingsCacheSave } from './msp-settings-cache.js';
import { saveEeprom } from './msp-commands.js';

/** INAV 7.0 is the oldest release this table supports. */
const MIN_INAV_MAJOR = 7;
const INFO_TIMEOUT_MS = 1000;
const PROGRESS_EVERY = 8;
/** armingFlag_e ARMED in INAV's runtime_config.h. */
const INAV_ARMED_FLAG = 1 << 2;

/** Why the table cannot be used on this connection, or null when it can. */
export function settingsTableUnsupported(): string | null {
  if (!ctx.currentTransport?.isOpen) return 'No flight controller is connected'; // i18n-exempt
  if (!ctx.isInavFirmware) return 'Only INAV boards have a settings table'; // i18n-exempt
  const major = Number(ctx.inavVersion.split('.')[0]);
  if (!Number.isFinite(major) || major < MIN_INAV_MAJOR) {
    return `INAV ${ctx.inavVersion || '(unknown version)'} is too old; settings need INAV 7.0 or newer`; // i18n-exempt
  }
  return null;
}

/** Highest setting index from MSP2_COMMON_PG_LIST: 6 bytes per group, the last u16 is its end index. */
export function settingCountFromPgList(pgList: Uint8Array): number {
  const view = new DataView(pgList.buffer, pgList.byteOffset, pgList.length);
  let maxEnd = -1;
  for (let o = 0; o + 6 <= pgList.length; o += 6) maxEnd = Math.max(maxEnd, view.getUint16(o + 4, true));
  return maxEnd + 1;
}

function toRow(info: SettingInfo, value: string | number): MspSettingRow {
  return {
    name: info.name,
    index: info.index,
    type: info.type,
    section: info.section ?? 0,
    min: info.min,
    max: info.max,
    ...(info.table ? { table: info.table } : {}),
    profile: info.profile ?? 0,
    profileCount: info.profileCount ?? 0,
    value,
  };
}

let download: Promise<{ success: true; settings: MspSettingRow[] } | { success: false; error: string }> | null = null;

/**
 * Every setting, by index: one SETTING_INFO request each, which carries the value as well.
 * The MSP lock is released between requests so telemetry keeps flowing. Concurrent callers
 * share one download. Progress goes to the renderer as MSP_SETTINGS_PROGRESS.
 */
export function readAllSettings(): Promise<{ success: true; settings: MspSettingRow[] } | { success: false; error: string }> {
  if (!download) download = runDownload().finally(() => { download = null; });
  return download;
}

async function runDownload(): Promise<{ success: true; settings: MspSettingRow[] } | { success: false; error: string }> {
  const unsupported = settingsTableUnsupported();
  if (unsupported) return { success: false, error: unsupported };
  const transport = ctx.currentTransport;

  try {
    await ensureSettingsCacheLoaded();
    const total = settingCountFromPgList(await sendMspV2Request(MSP2.COMMON_PG_LIST, 2000));
    if (total <= 0) return { success: false, error: 'The flight controller listed no settings' }; // i18n-exempt

    const settings: MspSettingRow[] = [];
    ctx.safeSend(IPC_CHANNELS.MSP_SETTINGS_PROGRESS, { received: 0, total });
    for (let i = 0; i < total; i++) {
      if (ctx.currentTransport !== transport) return { success: false, error: 'The connection changed during the download' }; // i18n-exempt
      let response: Uint8Array;
      try {
        response = await sendMspV2RequestWithPayload(MSP2.COMMON_SETTING_INFO, encodeSettingIndex(i), INFO_TIMEOUT_MS);
      } catch {
        // one retry: a single lost frame on a radio link should not cost the whole download
        response = await sendMspV2RequestWithPayload(MSP2.COMMON_SETTING_INFO, encodeSettingIndex(i), INFO_TIMEOUT_MS * 2);
      }
      const parsed = parseSettingInfoResponse(response);
      if (parsed) {
        // The curated tabs look settings up by name; this fills their cache for free.
        ctx.settingsCache.set(parsed.info.name, parsed.info);
        const raw = parsed.value === null ? null : rawFrom(parsed.info, parsed.value);
        if (raw !== null) settings.push(toRow(parsed.info, raw));
      }
      if ((i + 1) % PROGRESS_EVERY === 0 || i + 1 === total) {
        ctx.safeSend(IPC_CHANNELS.MSP_SETTINGS_PROGRESS, { received: i + 1, total });
      }
    }
    scheduleSettingsCacheSave();
    return { success: true, settings };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** parseSettingInfoResponse names enums; the table keeps their numbers. */
function rawFrom(info: SettingInfo, value: string | number): string | number | null {
  if (!info.table || typeof value === 'number') return value;
  const i = info.table.indexOf(value);
  return i >= 0 ? i + info.min : null;
}

/** Null when the board reports itself disarmed; otherwise why a write must not go ahead. */
export async function armedRefusal(): Promise<string | null> {
  try {
    const status = deserializeInavStatus(await sendMspV2Request(MSP2.INAV_STATUS, 1000));
    // Either sign is enough: the ARM box in the active modes, or ARMED (bit 2) in INAV's armingFlags,
    // which msp-ts reads as armingDisableFlags.
    const armed = isArmed(status.flightModeFlags) || (status.armingDisableFlags & INAV_ARMED_FLAG) !== 0;
    return armed ? 'The vehicle is armed; disarm before changing settings' : null; // i18n-exempt
  } catch {
    return 'Could not confirm the vehicle is disarmed'; // i18n-exempt
  }
}

function sameValue(info: SettingInfo, wanted: string | number, got: string | number | null): boolean {
  if (got === null) return false;
  if (info.type === 'float') return Math.fround(Number(wanted)) === Math.fround(Number(got));
  if (info.type === 'string') return String(wanted) === String(got);
  return Number(wanted) === Number(got);
}

/**
 * Write settings to RAM one at a time, reading each back. Nothing is saved: call
 * saveSettings() for that. Refused as a whole while armed.
 */
export async function writeSettings(writes: Array<{ name: string; value: string | number }>): Promise<MspSettingWriteResult[]> {
  const fail = (error: string) => writes.map(({ name }) => ({ name, ok: false as const, error }));
  const unsupported = settingsTableUnsupported();
  if (unsupported) return fail(unsupported);
  const armed = await armedRefusal();
  if (armed) return fail(armed);

  const results: MspSettingWriteResult[] = [];
  let done = 0;
  for (const { name, value } of writes) {
    ctx.lastWriteError = null;
    const ok = await setSetting(name, value);
    const info = await getSettingInfo(name);
    if (!ok || !info) {
      results.push({ name, ok: false, error: ctx.lastWriteError ?? `${name} was not written` }); // i18n-exempt
    } else {
      try {
        const got = await readSettingByIndex(info, true);
        const wanted = info.table && typeof value === 'string' ? info.table.indexOf(value) + info.min : value;
        if (got !== null && sameValue(info, wanted, got)) results.push({ name, ok: true, value: got });
        else results.push({ name, ok: false, ...(got !== null ? { value: got } : {}), error: `${name} reads back as ${got}` }); // i18n-exempt
      } catch (error) {
        results.push({ name, ok: false, error: `${name} could not be read back: ${error instanceof Error ? error.message : String(error)}` }); // i18n-exempt
      }
    }
    done++;
    ctx.safeSend(IPC_CHANNELS.MSP_SETTINGS_WRITE_PROGRESS, { confirmed: results.filter((r) => r.ok).length, sent: done, total: writes.length });
  }
  ctx.lastWriteError = null;
  return results;
}

/** Save RAM to EEPROM. INAV refuses while armed as well, but says nothing useful. */
export async function saveSettings(): Promise<{ success: boolean; error?: string }> {
  const unsupported = settingsTableUnsupported();
  if (unsupported) return { success: false, error: unsupported };
  const armed = await armedRefusal();
  if (armed) return { success: false, error: armed };
  const ok = await saveEeprom();
  return ok ? { success: true } : { success: false, error: 'The flight controller did not confirm the save' }; // i18n-exempt
}

/** Current values, raw (enums as numbers), for settings already known. Null where unreadable. */
export async function readSettingValues(names: string[]): Promise<Record<string, string | number | null>> {
  const out: Record<string, string | number | null> = {};
  for (const name of names) {
    const info = await getSettingInfo(name);
    try {
      out[name] = info ? await readSettingByIndex(info, true) : null;
    } catch {
      out[name] = null;
    }
  }
  return out;
}
