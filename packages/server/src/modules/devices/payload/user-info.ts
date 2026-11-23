import { pinSchema } from '@reflex/shared';
import type { TerminalPayloadProfile } from './payload-profile';
import { formatEmployeeNo, formatTerminalName, formatTerminalValidity, type TerminalValidity } from './persona-fields';

/**
 * Persona → `UserInfo` (step 107; stage2 plan, «Желаемое состояние»;
 * ADR-0011, items 11–13; ADR-0018).
 *
 * The pin is NOT in what `buildTerminalUser` returns — only whether there is
 * one. It is put in by `userInfoSetUpBody` at the moment the request body is
 * made, straight into the string that goes to the terminal: the object the
 * round plans with, compares and may log or put in an error never holds it
 * (AGENTS.md, ban №6; «Устройства», item 1).
 */

/**
 * The only door of the terminal. Not a capability: `device_capabilities` does
 * not keep a door count, and every terminal the plan targets is one-door
 * (recon: one door, one lock). A multi-door controller is outside stage 2.
 */
const DOOR_NO = 1;

export interface TerminalUserInput {
  readonly terminalNo: number;
  readonly lastName: string;
  readonly firstName: string;
  readonly middleName: string | null;
  /** 'YYYY-MM-DD' or open («Даты без времени» in docs/PATTERNS.md). */
  readonly validFrom: string | null;
  readonly validUntil: string | null;
  /** The group's template number ON THIS DEVICE (`device_templates`). */
  readonly templateNo: number;
  /** A `persona_pins` row exists. */
  readonly hasPin: boolean;
}

/** `UserInfo` without `password` — the order of keys is the order on the wire. */
export interface TerminalUserInfo {
  readonly employeeNo: string;
  readonly name: string;
  readonly userType: 'normal';
  readonly Valid: TerminalValidity;
  readonly doorRight: string;
  readonly RightPlan: ReadonlyArray<{ readonly doorNo: number; readonly planTemplateNo: string }>;
}

export interface TerminalUser {
  readonly userInfo: TerminalUserInfo;
  readonly hasPin: boolean;
}

export function buildTerminalUser(input: TerminalUserInput, profile: TerminalPayloadProfile): TerminalUser {
  assertTemplateNo(input.templateNo);
  return {
    userInfo: {
      employeeNo: formatEmployeeNo(input.terminalNo, profile.employeeNoMaxLength),
      name: formatTerminalName(input, profile.nameMaxBytes),
      userType: 'normal',
      Valid: formatTerminalValidity(input, { min: profile.validMin, max: profile.validMax }),
      doorRight: String(DOOR_NO),
      // The terminal takes one plan per person (recon В8, `maxSize 1`) and does
      // not check that the template exists — a wrong number is silent, which
      // is why it comes from `device_templates` and nowhere else.
      RightPlan: [{ doorNo: DOOR_NO, planTemplateNo: String(input.templateNo) }],
    },
    hasPin: input.hasPin,
  };
}

/**
 * The `UserInfo/SetUp` body with the pin put in.
 *
 * `password` is ALWAYS in the body (recon В8): left out, the terminal keeps
 * the previous pin — a removed pin would keep opening the door. `""` removes it.
 *
 * @param pin the decrypted pin, or `null` to send none. `null` for a person
 *   with a pin is allowed: the key does not decrypt it (step 115 — «""» and an
 *   error at the person), and no pin is safer than a stale one. A pin for a
 *   person without one is a programming error: the database has no such pin.
 *
 * Errors never carry the pin — neither the value nor its length.
 */
export function userInfoSetUpBody(user: TerminalUser, pin: string | null): string {
  if (pin !== null) {
    if (!user.hasPin) throw new RangeError('pin given for a person without a pin');
    // The system's own rule (4–8 digits), not the device's: it is what the
    // database can hold, and the terminal takes it (recon В8: 3–8 digits).
    if (!pinSchema.safeParse(pin).success) throw new RangeError('pin is not a valid pin');
  }
  return JSON.stringify({ UserInfo: { ...user.userInfo, password: pin ?? '' } });
}

function assertTemplateNo(templateNo: number): void {
  if (!Number.isSafeInteger(templateNo) || templateNo < 1) throw new RangeError('templateNo must be a positive integer');
}
