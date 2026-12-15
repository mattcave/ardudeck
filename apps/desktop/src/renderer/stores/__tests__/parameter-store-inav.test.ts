import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { MspSettingRow, MspSettingWriteResult } from '../../../shared/msp-settings-types';

// --- A fake INAV board behind window.electronAPI --------------------------------------------

let board: MspSettingRow[] = [];
let armed = false;
/** Values the board corrects when the config is re-applied on save. */
let correctOnSave: Record<string, number> = {};
const calls: string[] = [];

function row(r: Partial<MspSettingRow> & Pick<MspSettingRow, 'name' | 'type' | 'value'>): MspSettingRow {
  return { index: board.length, section: 0, min: 0, max: 255, profile: 0, profileCount: 0, ...r };
}

const api = {
  mspReadAllSettings: vi.fn(async () => {
    calls.push('read-all');
    return { success: true as const, settings: board.map((r) => ({ ...r })) };
  }),
  onMspSettingsProgress: vi.fn(() => () => {}),
  onMspSettingsWriteProgress: vi.fn(() => () => {}),
  mspWriteSettings: vi.fn(async (writes: Array<{ name: string; value: number | string }>): Promise<MspSettingWriteResult[]> => {
    calls.push(`write:${writes.map((w) => `${w.name}=${w.value}`).join(',')}`);
    return writes.map(({ name, value }) => {
      if (armed) return { name, ok: false, error: 'The vehicle is armed; disarm before changing settings' };
      const r = board.find((b) => b.name === name);
      if (!r) return { name, ok: false, error: `${name} does not exist on this firmware` };
      r.value = value;
      return { name, ok: true, value };
    });
  }),
  mspSaveSettings: vi.fn(async () => {
    calls.push('save');
    if (armed) return { success: false, error: 'armed' };
    for (const [name, v] of Object.entries(correctOnSave)) board.find((b) => b.name === name)!.value = v;
    return { success: true };
  }),
  mspReadSettingValues: vi.fn(async (names: string[]) => {
    calls.push(`read:${names.join(',')}`);
    return Object.fromEntries(names.map((n) => [n, board.find((b) => b.name === n)?.value ?? null]));
  }),
  mspReboot: vi.fn(async () => true),
  setParameterBatch: vi.fn(async (params: Array<{ paramId: string }>) => ({ success: true, sent: params.length, confirmed: params.length, failed: [] as string[] })),
  writeParamsToFlash: vi.fn(async () => ({ success: true })),
};

vi.stubGlobal('window', { electronAPI: api });

const { useParameterStore } = await import('../parameter-store');
const { useConnectionStore } = await import('../connection-store');

function connectInav(): void {
  useConnectionStore.setState({
    connectionState: { ...useConnectionStore.getState().connectionState, isConnected: true, protocol: 'msp', fcVariant: 'INAV' },
  });
}

beforeEach(() => {
  board = [];
  board.push(row({ name: 'nav_fw_cruise_thr', type: 'uint16_t', min: 1000, max: 2000, value: 1450 }));
  board.push(row({ name: 'osd_video_system', type: 'uint8_t', min: 0, max: 3, table: ['AUTO', 'PAL', 'NTSC', 'HDZERO'], value: 1 }));
  board.push(row({ name: 'battery_capacity', type: 'uint32_t', section: 24, max: 4294967295, profile: 1, profileCount: 3, value: 4_000_000_000 }));
  board.push(row({ name: 'fw_p_pitch', type: 'uint8_t', section: 8, profile: 0, profileCount: 3, value: 5 }));
  board.push(row({ name: 'name', type: 'string', max: 16, value: 'WING' }));
  board.push(row({ name: 'throttle_scale', type: 'float', section: 24, max: 1, profile: 1, profileCount: 3, value: 0.8500000238418579 }));
  armed = false;
  correctOnSave = {};
  calls.length = 0;
  vi.clearAllMocks();
  useParameterStore.getState().reset();
  connectInav();
});

async function load(): Promise<void> {
  await useParameterStore.getState().fetchParameters({ force: true });
}

describe('INAV settings in the parameter store', () => {
  it('loads every numeric setting with its range, enum labels and profile', async () => {
    await load();
    const s = useParameterStore.getState();
    expect(s.paramBackend).toBe('inav');
    expect(s.hasFullParameterSet()).toBe(true);
    expect([...s.parameters.keys()].sort()).toEqual(['battery_capacity', 'fw_p_pitch', 'nav_fw_cruise_thr', 'osd_video_system', 'throttle_scale']);
    expect(s.getParameterMetadata('osd_video_system')?.values).toEqual({ 0: 'AUTO', 1: 'PAL', 2: 'NTSC', 3: 'HDZERO' });
    expect(s.getParameterMetadata('nav_fw_cruise_thr')?.range).toEqual({ min: 1000, max: 2000 });
    expect(s.parameters.get('battery_capacity')?.profileScope).toEqual({ kind: 'battery', profile: 1, count: 3 });
    expect(s.parameters.get('fw_p_pitch')?.profileScope).toEqual({ kind: 'control', profile: 0, count: 3 });
    expect(s.parameters.get('nav_fw_cruise_thr')?.profileScope).toBeUndefined();
    expect(s.parameters.get('throttle_scale')?.value).toBe(0.85);
    expect(s.parameters.get('battery_capacity')?.type).toBe(5);
    expect(s.isRebootRequired('nav_fw_cruise_thr')).toBe(true);
  });

  it('holds edits until committed, then saves and takes the value the board settled on', async () => {
    await load();
    const store = useParameterStore.getState();
    await store.setParameter('nav_fw_cruise_thr', 1500);
    expect(api.mspWriteSettings).not.toHaveBeenCalled();
    expect(useParameterStore.getState().modifiedCount()).toBe(1);

    expect(await useParameterStore.getState().commitStagedParams()).toEqual({ written: 1, failed: [] });
    correctOnSave = { nav_fw_cruise_thr: 1490 };
    expect(await useParameterStore.getState().persistParameters()).toEqual({ success: true });
    expect(calls).toEqual(['read-all', 'write:nav_fw_cruise_thr=1500', 'save', 'read:nav_fw_cruise_thr']);
    const p = useParameterStore.getState().parameters.get('nav_fw_cruise_thr')!;
    expect(p).toMatchObject({ value: 1490, originalValue: 1490, isModified: false });
    expect(useParameterStore.getState().rebootPending).toContain('nav_fw_cruise_thr');
  });

  it('tells apart uint32 values that float32 would merge', async () => {
    await load();
    await useParameterStore.getState().setParameter('battery_capacity', 4_000_000_001);
    expect(useParameterStore.getState().parameters.get('battery_capacity')?.isModified).toBe(true);
  });

  it('keeps a refused write staged and does not save', async () => {
    await load();
    armed = true;
    await useParameterStore.getState().setParameter('nav_fw_cruise_thr', 1500);
    const result = await useParameterStore.getState().commitStagedParams();
    expect(result).toEqual({ written: 0, failed: ['nav_fw_cruise_thr'] });
    expect(useParameterStore.getState().error).toMatch(/armed/);
    expect(useParameterStore.getState().parameters.get('nav_fw_cruise_thr')?.isModified).toBe(true);
    expect(api.mspSaveSettings).not.toHaveBeenCalled();
  });

  it('a batch apply (review dialog, proposals) writes, saves and asks for a reboot', async () => {
    await load();
    // an unrelated edit the user has not written yet must stay staged
    await useParameterStore.getState().setParameter('fw_p_pitch', 9);
    useParameterStore.getState().loadFileForCompare([{ id: 'osd_video_system', value: 2 }, { id: 'nav_fw_cruise_thr', value: 1600 }]);
    const out = await useParameterStore.getState().applySelectedFileParams();
    expect(out).toMatchObject({ applied: 2, failed: 0 });
    expect(out.rebootRequired.sort()).toEqual(['nav_fw_cruise_thr', 'osd_video_system']);
    expect(calls).toContain('save');
    expect(api.setParameterBatch).not.toHaveBeenCalled();
    const s = useParameterStore.getState();
    expect(s.parameters.get('osd_video_system')).toMatchObject({ value: 2, isModified: false });
    expect(s.parameters.get('fw_p_pitch')).toMatchObject({ value: 9, isModified: true });
    expect(s.lastFileApplyOutcome).toMatchObject({ applied: 2, failedParams: [], saved: true });
  });

  it('a reboot marks the set for a fresh download', async () => {
    await load();
    expect(await useParameterStore.getState().rebootVehicle()).toBe(true);
    expect(api.mspReboot).toHaveBeenCalled();
    expect(useParameterStore.getState().needsParameterFetch()).toBe(true);
  });

  it('MAVLink links keep their own batch write and flash save', async () => {
    useConnectionStore.setState({
      connectionState: { ...useConnectionStore.getState().connectionState, protocol: 'mavlink', fcVariant: undefined, firmware: 'ardupilot' },
    });
    useParameterStore.setState({
      paramBackend: 'mavlink',
      parameters: new Map([['ARSPD_FBW_MIN', { id: 'ARSPD_FBW_MIN', value: 9, type: 9, index: 0, originalValue: 9 }]]),
    });
    useParameterStore.getState().loadFileForCompare([{ id: 'ARSPD_FBW_MIN', value: 11 }]);
    await useParameterStore.getState().applySelectedFileParams();
    expect(api.setParameterBatch).toHaveBeenCalledWith([{ paramId: 'ARSPD_FBW_MIN', value: 11, type: 9 }]);
    expect(api.mspWriteSettings).not.toHaveBeenCalled();
    expect(await useParameterStore.getState().persistParameters()).toEqual({ success: true });
    expect(api.writeParamsToFlash).toHaveBeenCalled();
  });
});
