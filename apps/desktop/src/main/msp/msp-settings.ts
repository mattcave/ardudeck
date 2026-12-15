/**
 * MSP Generic Settings API
 *
 * Allows reading/writing any CLI setting via MSP without entering CLI mode.
 * Uses iNav MSP2 COMMON_SETTING commands.
 */

import { MSP2 } from '@ardudeck/msp-ts';
import { ctx } from './msp-context.js';
import { sendMspV2RequestWithPayload } from './msp-transport.js';
import {
  endSettingsCacheSession,
  ensureSettingsCacheLoaded,
  isSettingKnownMissing,
  markSettingMissing,
  scheduleSettingsCacheSave,
} from './msp-settings-cache.js';

/**
 * Setting metadata returned from MSP2_COMMON_SETTING_INFO
 */
export interface SettingInfo {
  name: string;
  type: 'uint8_t' | 'int8_t' | 'uint16_t' | 'int16_t' | 'uint32_t' | 'float' | 'string';
  mode: number;
  min: number;
  max: number;
  index: number;
  table?: string[]; // Lookup table for enum settings
  /** INAV setting section: 0 global, 8 profile, 16 control, 24 battery, 32 mixer, 40 ez_tune. */
  section?: number;
  /** Active profile of this setting's section, and how many there are (both 0 for global settings). */
  profile?: number;
  profileCount?: number;
}

/**
 * Clear the settings cache (call on disconnect). What was learned is written to disk first.
 */
export function clearSettingsCache(): void {
  endSettingsCacheSession();
  ctx.settingsCache.clear();
}

/**
 * Encode a setting name as null-terminated string for MSP request
 */
export function encodeSettingName(name: string): Uint8Array {
  const data = new Uint8Array(name.length + 1);
  for (let i = 0; i < name.length; i++) {
    data[i] = name.charCodeAt(i);
  }
  data[name.length] = 0; // Null terminator
  return data;
}

/**
 * Encode a setting reference by index for MSP request
 */
export function encodeSettingIndex(index: number): Uint8Array {
  const data = new Uint8Array(3);
  data[0] = 0; // Use index mode
  data[1] = index & 0xFF;
  data[2] = (index >> 8) & 0xFF;
  return data;
}

const SETTING_TYPES: Record<number, SettingInfo['type']> = {
  0: 'uint8_t',
  1: 'int8_t',
  2: 'uint16_t',
  3: 'int16_t',
  4: 'uint32_t',
  5: 'float',
  6: 'string',
};
const MODE_LOOKUP = 1 << 6; // 64

/**
 * Decode a setting's raw value as the FC stores it. Enum settings come back as their table
 * name (e.g. "ON"), which is what callers have always received.
 */
export function decodeSettingValue(info: SettingInfo, bytes: Uint8Array): string | number | null {
  const value = decodeRawSettingValue(info, bytes);
  if (info.table && typeof value === 'number') {
    const tableValue = info.table[value - info.min];
    if (tableValue) return tableValue;
  }
  return value;
}

/** A setting's value as stored: enums stay numbers (their table position plus min). */
export function decodeRawSettingValue(info: SettingInfo, bytes: Uint8Array): string | number | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const size = info.type === 'uint8_t' || info.type === 'int8_t' ? 1
    : info.type === 'uint16_t' || info.type === 'int16_t' ? 2
      : info.type === 'string' ? 0 : 4;
  if (bytes.length < size) return null;

  let value: string | number;
  switch (info.type) {
    case 'uint8_t': value = view.getUint8(0); break;
    case 'int8_t': value = view.getInt8(0); break;
    case 'uint16_t': value = view.getUint16(0, true); break;
    case 'int16_t': value = view.getInt16(0, true); break;
    case 'uint32_t': value = view.getUint32(0, true); break;
    case 'float': value = view.getFloat32(0, true); break;
    case 'string': {
      let str = '';
      for (let i = 0; i < bytes.length && bytes[i] !== 0; i++) str += String.fromCharCode(bytes[i]!);
      value = str;
      break;
    }
    default:
      return null;
  }
  return value;
}

/**
 * Parse an MSP2_COMMON_SETTING_INFO response: name, PG, type, section, mode, min, max, index,
 * profile bytes, the enum table, then the current value. Returns null for an unknown type.
 */
export function parseSettingInfoResponse(response: Uint8Array): { info: SettingInfo; value: string | number | null } | null {
  const view = new DataView(response.buffer, response.byteOffset, response.length);
  let offset = 0;

  let name = '';
  while (offset < response.length && response[offset] !== 0) name += String.fromCharCode(response[offset++]!);
  offset++; // null terminator

  offset += 2; // PG id
  const type = SETTING_TYPES[response[offset++]!];
  if (!type) {
    console.warn(`[MSP] Unknown setting type ${response[offset - 1]} for ${name}`);
    return null;
  }
  const section = response[offset++]!;
  const mode = response[offset++]!;
  const min = view.getInt32(offset, true);
  offset += 4;
  const max = view.getUint32(offset, true);
  offset += 4;
  const index = view.getUint16(offset, true);
  offset += 2;
  const profile = response[offset++]!;
  const profileCount = response[offset++]!;

  let table: string[] | undefined;
  if (mode === MODE_LOOKUP) {
    table = [];
    for (let i = min; i <= max; i++) {
      let str = '';
      while (offset < response.length && response[offset] !== 0) str += String.fromCharCode(response[offset++]!);
      offset++;
      table.push(str);
    }
  }

  const info: SettingInfo = { name, type, mode, min, max, index, table, section, profile, profileCount };
  // Every INAV with MSP2 settings appends the value; tolerate a response without one.
  const value = offset < response.length ? decodeSettingValue(info, response.subarray(offset)) : null;
  return { info, value };
}

/**
 * Metadata for a setting, from memory, then the on-disk cache for this firmware build, then the
 * FC by name. A lookup by name also carries the value, returned so the caller need not ask again.
 */
async function lookupSetting(name: string): Promise<{ info: SettingInfo; value?: string | number | null } | null> {
  await ensureSettingsCacheLoaded();
  const cached = ctx.settingsCache.get(name);
  if (cached) return { info: cached };
  if (isSettingKnownMissing(name)) return null;

  if (!ctx.currentTransport?.isOpen) return null;
  try {
    const response = await sendMspV2RequestWithPayload(MSP2.COMMON_SETTING_INFO, encodeSettingName(name), 2000);
    const parsed = parseSettingInfoResponse(response);
    if (!parsed) return null;
    // The FC answers with its own spelling; cache under the name asked for, as before.
    const info = { ...parsed.info, name };
    ctx.settingsCache.set(name, info);
    scheduleSettingsCacheSave();
    return { info, value: parsed.value };
  } catch (error) {
    if (error instanceof Error && error.message.includes('rejected by the flight controller')) {
      // Not on this firmware (settings are renamed between releases): don't search for it again.
      markSettingMissing(name);
      console.warn(`[MSP] ${name} is not a setting on this firmware`);
      return null;
    }
    console.error(`[MSP] getSettingInfo(${name}) failed:`, error);
    return null;
  }
}

/**
 * Get setting metadata (type, min, max, enum values)
 * Uses MSP2_COMMON_SETTING_INFO (0x1007)
 */
export async function getSettingInfo(name: string): Promise<SettingInfo | null> {
  return (await lookupSetting(name))?.info ?? null;
}

/**
 * Get a CLI setting value by name
 * Uses MSP2_COMMON_SETTING (0x1003) by index, or the value that came with a first lookup
 */
export async function getSetting(name: string): Promise<{ value: string | number; info: SettingInfo } | null> {
  if (!ctx.currentTransport?.isOpen) return null;

  const found = await lookupSetting(name);
  if (!found) return null;
  const { info } = found;
  if (found.value !== undefined && found.value !== null) return { value: found.value, info };

  try {
    const value = await readSettingByIndex(info, false);
    if (value === null) {
      console.error(`[MSP] getSetting(${name}): could not decode ${info.type}`);
      return null;
    }
    return { value, info };
  } catch (error) {
    console.error(`[MSP] getSetting(${name}) failed:`, error);
    return null;
  }
}

/** Read one setting's value by index. Raw keeps enums as numbers. Throws when the FC does not answer. */
export async function readSettingByIndex(info: SettingInfo, raw: boolean): Promise<string | number | null> {
  const response = await sendMspV2RequestWithPayload(MSP2.COMMON_SETTING, encodeSettingIndex(info.index), 2000);
  return raw ? decodeRawSettingValue(info, response) : decodeSettingValue(info, response);
}

/** The bytes MSP2_COMMON_SET_SETTING expects for a value of this setting's type; null for an unknown type. */
export function encodeSettingValue(info: SettingInfo, value: string | number): Uint8Array | null {
  switch (info.type) {
    case 'uint8_t':
    case 'int8_t':
      return Uint8Array.of(Number(value) & 0xFF);
    case 'uint16_t':
    case 'int16_t': {
      const v = Number(value);
      return Uint8Array.of(v & 0xFF, (v >> 8) & 0xFF);
    }
    case 'uint32_t': {
      const v = Number(value);
      return Uint8Array.of(v & 0xFF, (v >> 8) & 0xFF, (v >> 16) & 0xFF, (v >>> 24) & 0xFF);
    }
    case 'float': {
      const buf = new ArrayBuffer(4);
      new DataView(buf).setFloat32(0, Number(value), true);
      return new Uint8Array(buf);
    }
    case 'string':
      return Uint8Array.from(String(value), (c) => c.charCodeAt(0) & 0xFF);
    default:
      return null;
  }
}

/** INAV stores out-of-range values sent over MSP (only the CLI checks), so the range is enforced here. */
export function settingValueInRange(info: Pick<SettingInfo, 'type' | 'min' | 'max'>, value: string | number): boolean {
  if (info.type === 'string' || typeof value !== 'number') return true;
  return value >= info.min && value <= info.max;
}

/**
 * Set a CLI setting value by name
 * Uses MSP2_COMMON_SET_SETTING (0x1004)
 */
export async function setSetting(name: string, value: string | number): Promise<boolean> {
  if (!ctx.currentTransport?.isOpen) return false;

  const info = await getSettingInfo(name);
  if (!info) {
    console.error(`[MSP] setSetting: Unknown setting ${name}`);
    ctx.lastWriteError = `${name} does not exist on this firmware`;
    return false;
  }

  try {
    // Convert string enum value to numeric index if we have a lookup table
    let numericValue = value;
    if (info.table && typeof value === 'string') {
      const idx = info.table.indexOf(value);
      if (idx >= 0) {
        numericValue = idx + info.min;
      } else {
        console.error(`[MSP] Invalid enum value "${value}" for ${name}. Valid: ${info.table.join(', ')}`);
        ctx.lastWriteError = `${name} cannot be ${value}; allowed: ${info.table.join(', ')}`;
        return false;
      }
    }

    if (!settingValueInRange(info, numericValue)) {
      ctx.sendLog('error', `${name} not saved`, `${value} is outside ${info.min}..${info.max}`);
      ctx.lastWriteError = `${name} = ${value} is outside the allowed range ${info.min} to ${info.max}`;
      return false;
    }

    // Build payload: index (3 bytes) + value
    const indexPart = encodeSettingIndex(info.index);
    const valuePart = encodeSettingValue(info, info.type === 'string' ? value : numericValue);
    if (!valuePart) {
      console.error(`[MSP] Unknown type ${info.type} for ${name}`);
      return false;
    }

    // Combine index and value
    const payload = new Uint8Array(indexPart.length + valuePart.length);
    payload.set(indexPart, 0);
    payload.set(valuePart, indexPart.length);

    await sendMspV2RequestWithPayload(MSP2.COMMON_SET_SETTING, payload, 2000);
    return true;
  } catch (error) {
    console.error(`[MSP] setSetting(${name}, ${value}) failed:`, error);
    ctx.lastWriteError = `${name}: ${error instanceof Error ? error.message : 'write failed'}`;
    return false;
  }
}

/** The FC's own numeric range for each setting; null for unknown or enum settings. */
export async function getSettingRanges(names: string[]): Promise<Record<string, { min: number; max: number } | null>> {
  const out: Record<string, { min: number; max: number } | null> = {};
  for (const name of names) {
    const info = await getSettingInfo(name);
    out[name] = info && !info.table && info.type !== 'string' ? { min: info.min, max: info.max } : null;
  }
  return out;
}

/**
 * Get multiple settings at once (convenience wrapper)
 */
export async function getSettings(names: string[]): Promise<Record<string, string | number | null>> {
  const result: Record<string, string | number | null> = {};
  for (const name of names) {
    const setting = await getSetting(name);
    result[name] = setting?.value ?? null;
  }
  return result;
}

/**
 * Set multiple settings at once (convenience wrapper)
 */
export async function setSettings(settings: Record<string, string | number>): Promise<boolean> {
  ctx.lastWriteError = null;
  for (const [name, value] of Object.entries(settings)) {
    const success = await setSetting(name, value);
    if (!success) return false;
  }
  return true;
}
