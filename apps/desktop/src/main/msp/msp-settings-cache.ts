/**
 * On-disk cache of INAV setting metadata (index, type, range, enum table), one file per firmware build.
 *
 * Looking a setting up by name costs the flight controller a linear search over its compressed
 * names: ~80 ms per request on an INAV 7.1 F7 over USB, against ~11 ms by index. The metadata never
 * changes for a given build, so it is kept between connections and later reads go straight to
 * the index. Values are never cached.
 *
 * A cached index is only trusted when the board's fingerprint matches the one it was learned on:
 * firmware variant, version, build date/time/git hash, board info, and the parameter-group list,
 * which carries the index range of every group and so describes the whole settings table.
 */

import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MSP, MSP2 } from '@ardudeck/msp-ts';
import { ctx } from './msp-context.js';
import { sendMspRequest, sendMspV2RequestWithPayload } from './msp-transport.js';
import type { SettingInfo } from './msp-settings.js';

const FILE_VERSION = 1;
const MAX_FILES = 20;
const SAVE_DELAY_MS = 1000;
const TYPES: ReadonlySet<SettingInfo['type']> = new Set(['uint8_t', 'int8_t', 'uint16_t', 'int16_t', 'uint32_t', 'float', 'string']);

let dirOverride: string | null = null;
/** Tests point the cache at a temporary folder. */
export function setSettingsCacheDir(dir: string | null): void {
  dirOverride = dir;
}

async function cacheDir(): Promise<string> {
  if (dirOverride) return dirOverride;
  const { app } = await import('electron');
  return join(app.getPath('userData'), 'msp-settings-cache');
}

interface Session {
  /** The link this session belongs to; a different one means a new connection, maybe another board. */
  transport: unknown;
  /** Whether the board was known to be INAV when the session started. */
  inav: boolean;
  /** Resolves to the fingerprint key, or null when the board has no usable fingerprint. */
  ready: Promise<string | null>;
  key: string | null;
  saveTimer: ReturnType<typeof setTimeout> | null;
  /** Names this build rejected: asking again would cost a full name search for nothing. */
  missing: Set<string>;
}

let session: Session | null = null;

/** The fingerprint of the connected board, or null if it is not INAV or will not say. */
export async function fetchSettingsFingerprint(): Promise<string | null> {
  if (!ctx.isInavFirmware) return null;
  try {
    const parts = [
      await sendMspRequest(MSP.FC_VARIANT, 1000),
      await sendMspRequest(MSP.FC_VERSION, 1000),
      await sendMspRequest(MSP.BUILD_INFO, 1000),
      await sendMspRequest(MSP.BOARD_INFO, 1000),
      await sendMspV2RequestWithPayload(MSP2.COMMON_PG_LIST, new Uint8Array(0), 2000),
    ];
    // An empty group list means the table cannot be told apart from another build's.
    if (parts[4]!.length === 0) return null;
    const hash = createHash('sha256');
    for (const p of parts) {
      hash.update(String(p.length));
      hash.update(':');
      hash.update(p);
    }
    return hash.digest('hex').slice(0, 32);
  } catch (error) {
    console.warn('[MSP] Settings fingerprint unavailable, setting metadata will not be kept:', error);
    return null;
  }
}

function isSettingInfo(name: string, v: unknown): v is SettingInfo {
  if (!v || typeof v !== 'object') return false;
  const s = v as Record<string, unknown>;
  return s.name === name
    && TYPES.has(s.type as SettingInfo['type'])
    && [s.mode, s.min, s.max, s.index].every((n) => typeof n === 'number' && Number.isFinite(n))
    && (s.table === undefined || (Array.isArray(s.table) && s.table.every((t) => typeof t === 'string')));
}

/** Parses a cache file; anything malformed is dropped rather than trusted. */
export function parseCacheFile(text: string): { settings: Map<string, SettingInfo>; missing: Set<string> } {
  const out = { settings: new Map<string, SettingInfo>(), missing: new Set<string>() };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return out;
  }
  const file = data as { version?: unknown; settings?: Record<string, unknown>; missing?: unknown };
  if (file?.version !== FILE_VERSION || !file.settings || typeof file.settings !== 'object') return out;
  for (const [name, info] of Object.entries(file.settings)) {
    if (isSettingInfo(name, info)) out.settings.set(name, info);
  }
  if (Array.isArray(file.missing)) {
    for (const name of file.missing) if (typeof name === 'string' && !out.settings.has(name)) out.missing.add(name);
  }
  return out;
}

async function load(key: string, s: Session, isCurrent: () => boolean): Promise<void> {
  try {
    const text = await readFile(join(await cacheDir(), `${key}.json`), 'utf8');
    if (!isCurrent()) return;
    const file = parseCacheFile(text);
    for (const [name, info] of file.settings) {
      if (!ctx.settingsCache.has(name)) ctx.settingsCache.set(name, info);
    }
    for (const name of file.missing) s.missing.add(name);
  } catch {
    // First connection to this build.
  }
}

/**
 * Starts the session for this connection once: fingerprints the board and loads what is known
 * about its build into the in-memory cache. Every setting lookup awaits this first.
 */
export function ensureSettingsCacheLoaded(): Promise<string | null> {
  if (session && session.transport !== ctx.currentTransport) {
    // Reconnected without a cleanup: nothing learned on the old link may be used on this one.
    endSettingsCacheSession();
    ctx.settingsCache.clear();
  }
  // Started before detection finished: fingerprint again now that the board is known.
  if (session && !session.inav && ctx.isInavFirmware) endSettingsCacheSession();
  if (session) return session.ready;
  const s: Session = { transport: ctx.currentTransport, inav: ctx.isInavFirmware, ready: Promise.resolve(null), key: null, saveTimer: null, missing: new Set() };
  session = s;
  const isCurrent = (): boolean => session === s;
  s.ready = (async () => {
    const key = await fetchSettingsFingerprint();
    if (key && isCurrent()) {
      await load(key, s, isCurrent);
      if (isCurrent()) s.key = key;
    }
    return s.key;
  })();
  return s.ready;
}

async function write(key: string, snapshot: string): Promise<void> {
  try {
    const dir = await cacheDir();
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${key}.json`), snapshot, 'utf8');
    await prune(dir);
  } catch (error) {
    console.warn('[MSP] Could not save setting metadata:', error);
  }
}

/** Keeps the newest files so a pilot who flashes often does not collect them forever. */
async function prune(dir: string): Promise<void> {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.json'));
  if (files.length <= MAX_FILES) return;
  const dated = await Promise.all(files.map(async (f) => ({ f, t: (await stat(join(dir, f))).mtimeMs })));
  dated.sort((a, b) => b.t - a.t);
  await Promise.all(dated.slice(MAX_FILES).map(({ f }) => unlink(join(dir, f)).catch(() => {})));
}

function snapshot(s: Session): string | null {
  if (ctx.settingsCache.size === 0 && s.missing.size === 0) return null;
  return JSON.stringify({ version: FILE_VERSION, settings: Object.fromEntries(ctx.settingsCache), missing: [...s.missing] });
}

/** True when this build already said it has no setting by this name. */
export function isSettingKnownMissing(name: string): boolean {
  return !!session?.missing.has(name);
}

/** Remember that the FC rejected this name (not a timeout, which proves nothing). */
export function markSettingMissing(name: string): void {
  if (!session) return;
  session.missing.add(name);
  scheduleSettingsCacheSave();
}

/** Call after a lookup added to the in-memory cache; writes are batched. */
export function scheduleSettingsCacheSave(): void {
  const s = session;
  if (!s?.key || s.saveTimer) return;
  s.saveTimer = setTimeout(() => {
    s.saveTimer = null;
    const text = session === s && s.key ? snapshot(s) : null;
    if (text) void write(s.key!, text);
  }, SAVE_DELAY_MS);
}

/** On disconnect: write anything not yet saved, then forget the session. */
export function endSettingsCacheSession(): void {
  const s = session;
  session = null;
  if (s?.saveTimer) {
    clearTimeout(s.saveTimer);
    s.saveTimer = null;
    const text = s.key ? snapshot(s) : null;
    if (text) void write(s.key!, text);
  }
}
