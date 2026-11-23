import type { TerminalCardInfo } from '../payload/card-face';
import type { TerminalUser } from '../payload/user-info';
import type { TerminalPlanTemplate, TerminalWeekPlan } from '../payload/week-plan';

/**
 * What the sync asks of a terminal (stage2 plan, «Архитектура», driver/;
 * «Раунды»). Narrow and in ISAPI terms: its worth is that the round planner
 * (step 111) can be tested on an in-memory implementation, not "many vendors".
 *
 * Step 110 — templates and people, step 113 — cards, step 114 — faces,
 * step 116 — the full wipe of adoption.
 *
 * A driver says WHAT to send, never WHEN: every call is made from inside a
 * task of the device's lane (DeviceLane), and passes that task's `signal`
 * (AGENTS.md, «Устройства», п. 2). A failure is an `IsapiError` whose class
 * (`data`, `conflict`, `device`, `transient`, `unknownOutcome`) tells the
 * caller what to do; every write here is idempotent, so `unknownOutcome` is
 * "send it again".
 */
export interface AccessDeviceDriver {
  /** Replaces week plan N whole — all 56 slots (ADR-0011, п. 14). */
  writeWeekPlan(planNo: number, plan: TerminalWeekPlan, options?: DriverCallOptions): Promise<void>;

  /** Template N (it points at week plan N — one number for the pair). */
  writePlanTemplate(templateNo: number, template: TerminalPlanTemplate, options?: DriverCallOptions): Promise<void>;

  /**
   * Retires number N (phase 7): the week plan left with no slot, then the
   * template switched off. Only for a number nobody on the terminal refers to.
   */
  disableTemplate(templateNo: number, options?: DriverCallOptions): Promise<void>;

  /**
   * `UserInfo/SetUp` — adds or changes (idempotent, recon В8).
   *
   * @param pin the pin to put on the terminal, or `null` for none — see
   *   `userInfoSetUpBody`. It exists only for the time of this call: the
   *   driver keeps it nowhere and puts it in no error.
   */
  setUpUser(user: TerminalUser, pin: string | null, options?: DriverCallOptions): Promise<void>;

  /**
   * Deletes people with everything bound to them — cards, faces, rights.
   * `UserInfo/Delete` пачками размера устройства (30 у F-KD-3323PMC), каждая
   * синхронно (разведка В22: 63–155 мс один, ~2,4 с пачка из 30); один человек —
   * пачка из одного. A number that is not on the terminal is not an error.
   */
  deleteUsers(employeeNos: readonly string[], options?: DeleteUsersOptions): Promise<void>;

  /**
   * Все люди с терминала — с картами и лицами (`UserInfoDetail/Delete`
   * `mode: all`, до `success`): 0,3 с на 229 людей против 24 с списком
   * (разведка В22). Сверка зовёт его, когда уходят все, кто на терминале.
   */
  deleteAllUsers(options?: DriverCallOptions): Promise<void>;

  /**
   * Takes all cards off one person (`CardInfo/Delete` by employeeNo, recon В9).
   * A person with no cards, or not on the terminal, is not an error. Cards are
   * rewritten whole on any change (stage2 plan, «Сверка в SQL»): the hash says
   * that they changed, not which.
   */
  deleteCards(employeeNo: string, options?: DriverCallOptions): Promise<void>;

  /**
   * `CardInfo/SetUp` — one card of a person already on the terminal
   * (idempotent, recon В9 `card-setup-twice`). A card another person holds is
   * a `conflict` (class b): the terminal refuses it with a bare
   * `badJsonContent`, and the driver tells the two apart (ADR-0011, п. 6).
   */
  setUpCard(card: TerminalCardInfo, options?: DriverCallOptions): Promise<void>;

  /**
   * The face of a person already on the terminal (step 114): multipart
   * `FDSetUp` into the visible-light library, `FPID = employeeNo` (recon В10);
   * the library is made when the terminal has none. A face is bound to its
   * FPID, so a new face replaces the old one of the person.
   *
   * The same face on another person is a `conflict` (`alreadyExistThisFace`,
   * class b); a picture the terminal finds no face in is `data` (class a).
   *
   * @param jpeg within the device's byte limit — the caller's (TerminalFaces):
   *   a larger one the terminal cuts off without an answer, which would look
   *   like "try again" (ADR-0011, п. 16).
   */
  setUpFace(employeeNo: string, jpeg: Uint8Array, options?: DriverCallOptions): Promise<void>;

  /**
   * Takes the face off one person (by FPID) — phase 2, so that it can move to
   * another person in the same round (ADR-0011, п. 16). A person without a
   * face is not an error.
   */
  deleteFace(employeeNo: string, options?: DriverCallOptions): Promise<void>;

  /**
   * One page of the people on the terminal — for the deep reconciliation and
   * the adoption (steps 116–117, 221). Number and name only: the search answer
   * carries every pin in plain text (ADR-0011, п. 13), and nothing of it but
   * `employeeNo` and `name` leaves the driver.
   *
   * @param searchId the same for all pages of one listing.
   * @param position how many were already read.
   */
  listUsers(searchId: string, position: number, options?: DriverCallOptions): Promise<TerminalUserPage>;

  /**
   * Adoption (step 116): everybody off the terminal — with their cards and
   * faces — and the user-right week plans and templates cleared: ours and
   * whatever another program left. The sync then writes the terminal from
   * scratch. Idempotent: an empty terminal stays empty.
   */
  clearAll(options?: DriverCallOptions): Promise<void>;

  /**
   * Принятие «Оставить сотрудников системы» (шаг 221, ADR-0044, п. 12):
   * `ClearPlansCfg` — недельные планы и шаблоны прав, люди, карты и лица
   * остаются. Шаблоны, заводские 1–2 тоже, — `enable false`, `weekPlanNo 0`;
   * человек на стёртом шаблоне получает отказ `0x7`, пока шаблон его группы
   * не записан снова (разведка В32 (г)).
   */
  clearPlans(options?: DriverCallOptions): Promise<void>;

  /**
   * Канал звука к терминалу (шаг 176, ADR-0033, п. 3): `PUT
   * TwoWayAudio/channels/1/open` → `sessionId` (разведка 173, Д5). Короткая
   * управляющая операция — через `DeviceLane` с приоритетом `door`; сам звук
   * идёт мимо очереди (`TalkAudioSink`). Канал уже открыт — `IsapiError`
   * `invalidOperation` (Д12).
   */
  openTalk(options?: DriverCallOptions): Promise<{ sessionId: string | null }>;

  /**
   * `…/close`. `sessionId` `null` — без него: так терминал освобождает
   * застрявший сеанс, чей `close` не дошёл (Д5).
   */
  closeTalk(sessionId: string | null, options?: DriverCallOptions): Promise<void>;
}

export type DriverCallOptions = {
  /** The lane task's signal: aborted on shutdown or when the device is removed. */
  signal?: AbortSignal;
};

/**
 * Progress of a deletion, in people: the batches done plus the part of the
 * current batch the terminal reports (`percent`, when it does). For the round
 * progress (`device.syncProgress`, step 112) — the first sync of a replaced
 * terminal may delete a thousand people.
 */
export type DeleteProgress = { readonly done: number; readonly total: number };

export type DeleteUsersOptions = DriverCallOptions & {
  onProgress?: (progress: DeleteProgress) => void;
};

/** A person as the search lists them: `name` is not a secret, the pin is not here (ADR-0011, п. 13). */
export type ListedTerminalUser = { readonly employeeNo: string; readonly name: string };

export type TerminalUserPage = {
  readonly users: readonly ListedTerminalUser[];
  /** All people the search found, not only this page. */
  readonly totalMatches: number;
  /** `MORE` — another page follows. */
  readonly more: boolean;
};
