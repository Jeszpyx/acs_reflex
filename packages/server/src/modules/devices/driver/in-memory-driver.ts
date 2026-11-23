import { createHash } from 'node:crypto';
import { IsapiError } from '../isapi/isapi-errors';
import { buildFaceDataRecord, faceSetUpBody, type TerminalCardInfo } from '../payload/card-face';
import { userInfoSetUpBody, type TerminalUser, type TerminalUserInfo } from '../payload/user-info';
import { buildWeekPlan, type TerminalPlanTemplate, type TerminalWeekPlan } from '../payload/week-plan';
import type {
  AccessDeviceDriver,
  DeleteUsersOptions,
  DriverCallOptions,
  TerminalUserPage,
} from './access-device-driver';
import type { DriverLimits } from './driver-limits';

/**
 * A terminal in memory (stage2 plan, «Архитектура», driver/): the round
 * planner and the executor are tested on it without HTTP (step 111). The
 * contract is the one of IsapiDriver — the same local refusals (numbers outside
 * the device range, a template on another plan, a bad employeeNo) — and the
 * state is what the terminal would hold after the calls.
 *
 * The pin is not kept: only whether one was set. Even in a test double a pin
 * has nowhere to be (AGENTS.md, ban №6).
 *
 * Cards (step 113) are unique per terminal, as the terminal keeps them: a card
 * held by another person is the `conflict` IsapiDriver makes of the terminal's
 * refusal. So are faces (step 114): «the same face» is the same JPEG here —
 * the terminal compares faces, not bytes (`alreadyExistThisFace`, class b).
 */
export class InMemoryDriver implements AccessDeviceDriver {
  readonly weekPlans = new Map<number, TerminalWeekPlan>();
  /** employeeNo → sha256 of its face's JPEG. */
  readonly faces = new Map<string, string>();
  /** As the terminal holds a template — switched off too, which the builder never produces. */
  readonly templates = new Map<number, { readonly enable: boolean; readonly templateName: string; readonly weekPlanNo: number }>();
  readonly users = new Map<string, { readonly userInfo: TerminalUserInfo; readonly hasPin: boolean }>();
  /** Card number → employeeNo of its holder. */
  readonly cards = new Map<string, string>();
  /** Every call in order, `method arg` — for tests of the order of phases. */
  readonly calls: string[] = [];
  /**
   * Called after each call has changed the state — tests check their
   * invariants on every intermediate state, not only at the end.
   */
  afterCall: (() => void) | null = null;

  constructor(private readonly limits: DriverLimits) {}

  async writeWeekPlan(planNo: number, plan: TerminalWeekPlan, _options?: DriverCallOptions): Promise<void> {
    this.assertTemplateNo(planNo);
    this.weekPlans.set(planNo, plan);
    this.done(`writeWeekPlan ${planNo}`);
  }

  async writePlanTemplate(templateNo: number, template: TerminalPlanTemplate, _options?: DriverCallOptions): Promise<void> {
    this.assertTemplateNo(templateNo);
    if (template.UserRightPlanTemplate.weekPlanNo !== templateNo) {
      throw new RangeError('template must point at the week plan of its own number');
    }
    this.templates.set(templateNo, template.UserRightPlanTemplate);
    this.done(`writePlanTemplate ${templateNo}`);
  }

  async disableTemplate(templateNo: number, _options?: DriverCallOptions): Promise<void> {
    this.assertTemplateNo(templateNo);
    // The same order as IsapiDriver: the plan emptied first, then the template off.
    this.weekPlans.set(templateNo, buildWeekPlan([]));
    this.templates.set(templateNo, { enable: false, templateName: '', weekPlanNo: templateNo });
    this.done(`disableTemplate ${templateNo}`);
  }

  async setUpUser(user: TerminalUser, pin: string | null, _options?: DriverCallOptions): Promise<void> {
    // The same checks as the body that goes to the terminal; the body itself is dropped.
    userInfoSetUpBody(user, pin);
    this.assertEmployeeNo(user.userInfo.employeeNo);
    this.users.set(user.userInfo.employeeNo, { userInfo: user.userInfo, hasPin: pin !== null });
    this.done(`setUpUser ${user.userInfo.employeeNo}`);
  }

  async deleteUsers(employeeNos: readonly string[], options: DeleteUsersOptions = {}): Promise<void> {
    const unique = [...new Set(employeeNos)];
    for (const employeeNo of unique) this.assertEmployeeNo(employeeNo);
    if (unique.length === 0) return;
    // The person goes with everything bound to them (ISAPI 7.11.2.6) — in the same call.
    for (const employeeNo of unique) {
      this.users.delete(employeeNo);
      this.dropCards(employeeNo);
      this.faces.delete(employeeNo);
    }
    options.onProgress?.({ done: unique.length, total: unique.length });
    this.done(`deleteUsers ${unique.join(',')}`);
  }

  async deleteCards(employeeNo: string, _options?: DriverCallOptions): Promise<void> {
    this.assertEmployeeNo(employeeNo);
    this.dropCards(employeeNo);
    this.done(`deleteCards ${employeeNo}`);
  }

  async setUpCard(card: TerminalCardInfo, _options?: DriverCallOptions): Promise<void> {
    const { employeeNo, cardNo } = card.CardInfo;
    this.assertEmployeeNo(employeeNo);
    // What the terminal does then was not checked in recon; the sync never
    // sends it (phase 5 writes cards of people on the terminal only) — a bug.
    if (!this.users.has(employeeNo)) throw new Error('card for a person who is not on the terminal');
    const holder = this.cards.get(cardNo);
    if (holder !== undefined && holder !== employeeNo) {
      throw new IsapiError({
        kind: 'status',
        errorClass: 'conflict',
        method: 'PUT',
        path: '/ISAPI/AccessControl/CardInfo/SetUp',
        httpStatus: 400,
        statusCode: 6,
        subStatusCode: 'cardNoAlreadyExist',
      });
    }
    this.cards.set(cardNo, employeeNo);
    this.done(`setUpCard ${employeeNo} ${cardNo}`);
  }

  async setUpFace(employeeNo: string, jpeg: Uint8Array, _options?: DriverCallOptions): Promise<void> {
    this.assertEmployeeNo(employeeNo);
    // The same local refusal as IsapiDriver: the body is built, then dropped.
    faceSetUpBody(buildFaceDataRecord(employeeNo, '1'), jpeg);
    // As with cards: the sync writes a face to a person on the terminal only.
    if (!this.users.has(employeeNo)) throw new Error('face for a person who is not on the terminal');
    const face = faceDigest(jpeg);
    for (const [holder, held] of this.faces) {
      if (held === face && holder !== employeeNo) {
        throw new IsapiError({
          kind: 'status',
          errorClass: 'conflict',
          method: 'PUT',
          path: '/ISAPI/Intelligent/FDLib/FDSetUp',
          httpStatus: 400,
          statusCode: 4,
          subStatusCode: 'alreadyExistThisFace',
        });
      }
    }
    this.faces.set(employeeNo, face);
    this.done(`setUpFace ${employeeNo}`);
  }

  async deleteFace(employeeNo: string, _options?: DriverCallOptions): Promise<void> {
    this.assertEmployeeNo(employeeNo);
    this.faces.delete(employeeNo);
    this.done(`deleteFace ${employeeNo}`);
  }

  /** Cards of one person, sorted. */
  cardsOf(employeeNo: string): string[] {
    return [...this.cards].filter(([, holder]) => holder === employeeNo).map(([cardNo]) => cardNo).sort();
  }

  async listUsers(_searchId: string, position: number, _options?: DriverCallOptions): Promise<TerminalUserPage> {
    const all = [...this.users.values()].map(({ userInfo }) => ({ employeeNo: userInfo.employeeNo, name: userInfo.name }));
    const page = all.slice(position, position + this.limits.userSearchPageSize);
    return { users: page, totalMatches: all.length, more: position + page.length < all.length };
  }

  async deleteAllUsers(_options?: DriverCallOptions): Promise<void> {
    this.users.clear();
    this.cards.clear();
    this.faces.clear();
    this.done('deleteAllUsers');
  }

  async clearAll(_options?: DriverCallOptions): Promise<void> {
    this.users.clear();
    this.cards.clear();
    this.faces.clear();
    this.weekPlans.clear();
    this.templates.clear();
    this.done('clearAll');
  }

  /** As the terminal (recon В32 (г)): plans gone, templates switched off; people, cards and faces stay. */
  async clearPlans(_options?: DriverCallOptions): Promise<void> {
    this.weekPlans.clear();
    for (const templateNo of this.templates.keys()) {
      this.templates.set(templateNo, { enable: false, templateName: '', weekPlanNo: 0 });
    }
    this.done('clearPlans');
  }

  /** Заглушка (шаг 176): разговор проверяется на фейковом ISAPI-терминале, не здесь. */
  async openTalk(_options?: DriverCallOptions): Promise<{ sessionId: string | null }> {
    this.done('openTalk');
    return { sessionId: 'in-memory' };
  }

  async closeTalk(sessionId: string | null, _options?: DriverCallOptions): Promise<void> {
    this.done(`closeTalk ${sessionId ?? '-'}`);
  }

  /** Enabled template N whose week plan was written — what `RightPlan` N lets through by. */
  hasUsableTemplate(templateNo: number): boolean {
    return this.templates.get(templateNo)?.enable === true && this.weekPlans.has(templateNo);
  }

  private dropCards(employeeNo: string): void {
    for (const [cardNo, holder] of this.cards) if (holder === employeeNo) this.cards.delete(cardNo);
  }

  private done(call: string): void {
    this.calls.push(call);
    this.afterCall?.();
  }

  private assertTemplateNo(templateNo: number): void {
    if (!Number.isSafeInteger(templateNo) || templateNo < this.limits.templateNoFirst || templateNo > this.limits.templateNoLast) {
      throw new RangeError('template number is outside the range the device gives the system');
    }
  }

  private assertEmployeeNo(employeeNo: string): void {
    if (!/^[A-Za-z0-9]+$/.test(employeeNo) || employeeNo.length > this.limits.employeeNoMaxLength) {
      throw new RangeError('employeeNo is not a terminal number');
    }
  }
}

/** What the in-memory terminal calls one face: the JPEG's sha256. Tests compare faces by it. */
export function faceDigest(jpeg: Uint8Array): string {
  return createHash('sha256').update(jpeg).digest('hex');
}
