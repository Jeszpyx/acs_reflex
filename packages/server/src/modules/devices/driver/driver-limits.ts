import type { DeviceCapabilitiesRow } from '../connection/device-capabilities';

/**
 * The device limits the ISAPI driver works within (step 110). They come from
 * `device_capabilities` (AGENTS.md, «Устройства», п. 5): another firmware
 * pages and deletes by other numbers.
 */
export interface DriverLimits {
  /** Template and week plan numbers the system may write — the factory ones are outside. */
  readonly templateNoFirst: number;
  readonly templateNoLast: number;
  readonly employeeNoMaxLength: number;
  /** `UserInfo/Search` page. */
  readonly userSearchPageSize: number;
  /** `UserInfo/Delete` list (`UserInfoDelCond`). */
  readonly userDeleteBatchSize: number;
}

type LimitColumns = Pick<
  DeviceCapabilitiesRow,
  'templateNoFirst' | 'templateNoLast' | 'employeeNoMaxLength' | 'userSearchPageSize' | 'userDeleteBatchSize'
>;

export type DriverLimitsResult =
  | { readonly limits: DriverLimits; readonly missing?: never }
  | { readonly limits: null; readonly missing: readonly string[] };

/**
 * No guessing (AGENTS.md, «Устройства», п. 10), as `terminalPayloadProfile`:
 * a guessed page size makes the terminal refuse the search, a guessed delete
 * list refuses the whole list. `missing` names the ISAPI fields for the
 * operator's message.
 */
export function driverLimits(row: LimitColumns): DriverLimitsResult {
  const missing: string[] = [];
  if (row.templateNoFirst === null || row.templateNoLast === null) missing.push('UserRightPlanTemplate.templateNo');
  if (row.employeeNoMaxLength === null) missing.push('UserInfo.employeeNo');
  if (row.userSearchPageSize === null) missing.push('UserInfo.UserInfoSearchCond.maxResults');
  if (row.userDeleteBatchSize === null) missing.push('UserInfo.UserInfoDelCond.EmployeeNoList');
  if (missing.length > 0) return { limits: null, missing };
  return {
    limits: {
      templateNoFirst: row.templateNoFirst!,
      templateNoLast: row.templateNoLast!,
      employeeNoMaxLength: row.employeeNoMaxLength!,
      userSearchPageSize: row.userSearchPageSize!,
      userDeleteBatchSize: row.userDeleteBatchSize!,
    },
  };
}
