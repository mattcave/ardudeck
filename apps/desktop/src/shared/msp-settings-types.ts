/** One INAV setting as read for the settings table. */
export interface MspSettingRow {
  name: string;
  index: number;
  type: 'uint8_t' | 'int8_t' | 'uint16_t' | 'int16_t' | 'uint32_t' | 'float' | 'string';
  /** 0 global, 8 profile, 16 control, 24 battery, 32 mixer, 40 ez_tune. */
  section: number;
  min: number;
  max: number;
  /** Enum labels: value v is table[v - min]. */
  table?: string[];
  /** Active profile of the section and how many profiles it has (0 and 0 for global settings). */
  profile: number;
  profileCount: number;
  /** As stored: enums are numbers, text settings are strings. */
  value: number | string;
}

export interface MspSettingWriteResult {
  name: string;
  ok: boolean;
  /** The value read back after the write, raw. */
  value?: number | string;
  error?: string;
}
