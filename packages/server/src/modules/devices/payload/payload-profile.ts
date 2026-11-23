import type { DeviceCapabilitiesRow } from '../connection/device-capabilities';

/**
 * The device limits the `UserInfo` builder depends on (step 107). They come
 * from `device_capabilities` (AGENTS.md, «Устройства», item 5); the same
 * persona gives another body on a device with another name limit, so the
 * limits are part of the reconciliation hash — as `payloadProfileKey`.
 */
export interface TerminalPayloadProfile {
  readonly employeeNoMaxLength: number;
  readonly nameMaxBytes: number;
  /** `Valid` range, 'YYYY-MM-DD'. */
  readonly validMin: string;
  readonly validMax: string;
}

type ProfileColumns = Pick<DeviceCapabilitiesRow, 'employeeNoMaxLength' | 'nameMaxBytes' | 'validMinDate' | 'validMaxDate'>;

export type PayloadProfileResult =
  | { readonly profile: TerminalPayloadProfile; readonly missing?: never }
  | { readonly profile: null; readonly missing: readonly string[] };

/**
 * No guessing for a limit the terminal did not report (AGENTS.md, «Устройства»,
 * item 10): a guessed name limit either cuts names needlessly or makes the
 * terminal refuse with a bare `badJsonContent` (ADR-0011, item 6). Such a
 * device gets nobody — `missing` names the capability fields for the
 * operator's message, the caller reports it.
 */
export function terminalPayloadProfile(row: ProfileColumns): PayloadProfileResult {
  const missing: string[] = [];
  if (row.employeeNoMaxLength === null) missing.push('UserInfo.employeeNo');
  if (row.nameMaxBytes === null) missing.push('UserInfo.name');
  if (row.validMinDate === null || row.validMaxDate === null) missing.push('UserInfo.Valid');
  if (missing.length > 0) return { profile: null, missing };
  return {
    profile: {
      employeeNoMaxLength: row.employeeNoMaxLength!,
      nameMaxBytes: row.nameMaxBytes!,
      validMin: row.validMinDate!,
      validMax: row.validMaxDate!,
    },
  };
}

/**
 * The profile as the `deviceProfile` text of the reconciliation hash (plan,
 * «Сверка в SQL»). Every field the builders read is here — a limit left out
 * would let a firmware update change the body without anybody noticing.
 * Changing this format re-sends every person once, like a version bump; no
 * version is needed for that.
 */
export function payloadProfileKey(profile: TerminalPayloadProfile): string {
  // Keyed by the profile's fields: a field added to the profile and forgotten
  // here does not compile.
  const parts: { readonly [K in keyof TerminalPayloadProfile]: string } = {
    employeeNoMaxLength: `employeeNo=${profile.employeeNoMaxLength}`,
    nameMaxBytes: `name=${profile.nameMaxBytes}`,
    validMin: `validMin=${profile.validMin}`,
    validMax: `validMax=${profile.validMax}`,
  };
  return [parts.employeeNoMaxLength, parts.nameMaxBytes, parts.validMin, parts.validMax].join(';');
}
