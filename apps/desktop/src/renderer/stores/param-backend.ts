/**
 * Where the parameter store reads and writes: MAVLink parameters (ArduPilot, PX4) or INAV
 * settings over MSP. The store keeps one shape for both, so the table, review dialog and AI
 * tools need not know which one they are looking at.
 */

import type { MspSettingRow } from '../../shared/msp-settings-types.js';
import type { ParameterMetadataStore } from '../../shared/parameter-metadata.js';
import type { ParameterWithMeta, ProfileScope } from '../../shared/parameter-types.js';
import { useConnectionStore } from './connection-store';

export type ParamBackendKind = 'mavlink' | 'inav';

export interface ParamWrite {
  paramId: string;
  value: number;
  type: number;
}

export interface ParamWriteOutcome {
  confirmed: number;
  failed: string[];
  /** Value each confirmed parameter holds now, as the vehicle reports it. */
  values: Record<string, number>;
  /** Why a write failed, where the vehicle said. */
  errors: Record<string, string>;
}

export interface ParamBackend {
  kind: ParamBackendKind;
  /** INAV boards apply most settings only after a reboot, and say not which. */
  everyChangeNeedsReboot: boolean;
  writeBatch(writes: ParamWrite[], onProgress?: (p: { confirmed: number; total: number }) => void): Promise<ParamWriteOutcome>;
  /** Make written values survive a reboot. */
  persist(): Promise<{ success: boolean; unconfirmed?: boolean; error?: string }>;
  reboot(): Promise<boolean>;
}

/** Which backend the current connection uses. */
export function paramBackendKind(): ParamBackendKind {
  const c = useConnectionStore.getState().connectionState;
  return c.protocol === 'msp' && c.fcVariant === 'INAV' ? 'inav' : 'mavlink';
}

export function paramBackend(kind: ParamBackendKind = paramBackendKind()): ParamBackend {
  return kind === 'inav' ? inavBackend : mavlinkBackend;
}

const mavlinkBackend: ParamBackend = {
  kind: 'mavlink',
  everyChangeNeedsReboot: false,
  async writeBatch(writes, onProgress) {
    // In dev the preload is not hot-reloaded, so a stale bundle may lack the progress hook.
    let unsubscribe: (() => void) | undefined;
    if (onProgress && typeof window.electronAPI?.onParamSetBatchProgress === 'function') {
      unsubscribe = window.electronAPI.onParamSetBatchProgress(({ confirmed, total }) => {
        if (total === writes.length) onProgress({ confirmed, total });
      });
    }
    try {
      const result = await window.electronAPI?.setParameterBatch(writes);
      const failed = new Set(result?.failed ?? writes.map((w) => w.paramId));
      const values: Record<string, number> = {};
      for (const w of writes) if (!failed.has(w.paramId)) values[w.paramId] = w.value;
      return { confirmed: result?.confirmed ?? 0, failed: [...failed], values, errors: {} };
    } finally {
      unsubscribe?.();
    }
  },
  async persist() {
    // PX4 persists each PARAM_SET on receipt; ArduPilot needs a flash flush.
    if (useConnectionStore.getState().connectionState.firmware === 'px4') return { success: true };
    return (await window.electronAPI?.writeParamsToFlash()) ?? { success: false };
  },
  async reboot() {
    return (await window.electronAPI?.mavlinkReboot()) ?? false;
  },
};

const inavBackend: ParamBackend = {
  kind: 'inav',
  everyChangeNeedsReboot: true,
  async writeBatch(writes, onProgress) {
    const unsubscribe = onProgress
      ? window.electronAPI?.onMspSettingsWriteProgress(({ confirmed, total }) => {
        if (total === writes.length) onProgress({ confirmed, total });
      })
      : undefined;
    try {
      const results = (await window.electronAPI?.mspWriteSettings(writes.map((w) => ({ name: w.paramId, value: w.value })))) ?? [];
      const outcome: ParamWriteOutcome = { confirmed: 0, failed: [], values: {}, errors: {} };
      const byName = new Map(results.map((r) => [r.name, r]));
      for (const w of writes) {
        const r = byName.get(w.paramId);
        if (r?.ok && typeof r.value === 'number') {
          outcome.confirmed++;
          outcome.values[w.paramId] = r.value;
        } else {
          outcome.failed.push(w.paramId);
          outcome.errors[w.paramId] = r?.error ?? 'not written'; // i18n-exempt
        }
      }
      return outcome;
    } finally {
      unsubscribe?.();
    }
  },
  async persist() {
    return (await window.electronAPI?.mspSaveSettings()) ?? { success: false };
  },
  async reboot() {
    return (await window.electronAPI?.mspReboot()) ?? false;
  },
};

// ---- INAV settings as parameters ----------------------------------------------------------

/** MAV_PARAM_TYPE codes, so the store treats INAV types like their MAVLink counterparts. */
const INAV_TYPE_CODES: Record<Exclude<MspSettingRow['type'], 'string'>, number> = {
  uint8_t: 1, int8_t: 2, uint16_t: 3, int16_t: 4, uint32_t: 5, float: 9,
};

/** Which profile a setting section belongs to; null for global settings. */
export function profileKindOfSection(section: number): ProfileScope['kind'] | null {
  switch (section) {
    case 8: case 16: case 40: return 'control'; // profile, control and ez_tune all switch with the control profile
    case 24: return 'battery';
    case 32: return 'mixer';
    default: return null;
  }
}

/**
 * Settings from the board as store entries plus their metadata (range or enum labels).
 * Text settings (craft name, OSD labels) are left out: the store holds numbers only.
 */
export function inavSettingsToParameters(rows: MspSettingRow[]): {
  parameters: Map<string, ParameterWithMeta>;
  metadata: ParameterMetadataStore;
  skipped: string[];
} {
  const parameters = new Map<string, ParameterWithMeta>();
  const metadata: ParameterMetadataStore = {};
  const skipped: string[] = [];
  for (const row of rows) {
    if (row.type === 'string' || typeof row.value !== 'number') {
      skipped.push(row.name);
      continue;
    }
    const kind = profileKindOfSection(row.section);
    const value = row.type === 'float' ? parseFloat(Math.fround(row.value).toPrecision(7)) : row.value;
    parameters.set(row.name, {
      id: row.name,
      value,
      type: INAV_TYPE_CODES[row.type],
      index: row.index,
      originalValue: value,
      isModified: false,
      isReadOnly: false,
      ...(kind && row.profileCount > 0 ? { profileScope: { kind, profile: row.profile, count: row.profileCount } } : {}),
    });
    metadata[row.name] = {
      name: row.name,
      humanName: row.name,
      description: '',
      ...(row.table
        ? { values: Object.fromEntries(row.table.map((label, i) => [row.min + i, label])) }
        : { range: { min: row.min, max: row.max } }),
      ...(row.type !== 'float' ? { increment: 1 } : {}),
    };
  }
  return { parameters, metadata, skipped };
}
