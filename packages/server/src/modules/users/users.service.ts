import { Inject, Injectable } from '@nestjs/common';
import {
  AppException,
  findExcessPermissions,
  formatErrorMessage,
  type ChangeOwnPasswordDto,
  type ChangePasswordDto,
  type CreateUserDto,
  type Permission,
  type UpdateUserDto,
  type UserDetail,
  type UserListItem,
} from '@reflex/shared';
import { Prisma, type User } from '../../../generated/prisma/client';
import { DomainEventsService, type PendingDomainEvent } from '../../common/events/domain-events.service';
import { RateLimitService } from '../../common/rate-limit/rate-limit.service';
import { OUTBOX_POKER, type OutboxPoker } from '../../common/events/outbox-poker';
import { withDomainEvents } from '../../common/events/with-domain-events';
import { PrismaService } from '../../database/prisma.service';
import { AuditWriter } from '../audit/audit.writer';
import { PasswordService } from '../auth/password.service';
import { SessionCacheService } from '../auth/session-cache.service';
import { PermissionsService } from '../permissions/permissions.service';
import { UsersRepository, type UserWithPermissions } from './users.repository';

/** Уникальный индекс Postgres, который нарушается при повторном логине. */
const UNIQUE_VIOLATION = 'P2002';

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: UsersRepository,
    private readonly passwords: PasswordService,
    private readonly permissionsService: PermissionsService,
    private readonly sessionCache: SessionCacheService,
    private readonly rateLimit: RateLimitService,
    private readonly audit: AuditWriter,
    private readonly domainEvents: DomainEventsService,
    @Inject(OUTBOX_POKER) private readonly outbox: OutboxPoker,
  ) {}

  async list(): Promise<UserListItem[]> {
    const users = await this.repository.findAll(this.prisma);
    return users.map(toListItem);
  }

  async get(id: string): Promise<UserDetail> {
    const user = await this.repository.findById(this.prisma, id);
    if (!user) throw new AppException('common.notFound');
    return toDetail(user);
  }

  /**
   * Создаёт оператора вместе с его правами.
   *
   * `actor` — тот, кто создаёт: его эффективные права ограничивают,
   * что можно выдать (иначе любой, кто умеет создавать пользователей,
   * повысил бы себе привилегии через подставную учётку).
   */
  async create(dto: CreateUserDto, actor: User): Promise<UserDetail> {
    await this.assertPermissionsGrantable(dto.permissions, actor);

    // Хэширование — сотни миллисекунд (Bun.password), до транзакции:
    // соединения пула на Pi дороги, держать их занятыми ради CPU-работы не нужно.
    const passwordHash = await this.passwords.hash(dto.password);

    const user = await this.wrapUniqueViolation(dto.login, () =>
      withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
        const created = await this.repository.createWithPermissions(
          tx,
          { login: dto.login, passwordHash, displayName: dto.displayName, isActive: dto.isActive },
          dto.permissions,
          actor.id,
        );

        await this.audit.write(tx, {
          type: 'user.created',
          actor,
          target: { user: { id: created.id, login: created.login } },
          params: { login: created.login },
        });

        return { result: created };
      }),
    );

    return this.get(user.id);
  }

  /**
   * Изменяет оператора.
   *
   * Суперадмина может менять только он сам (логин, пароль, displayName) —
   * см. assertSuperadminNotTouched. Его права всё равно не хранятся
   * строками и не редактируются, а `isSuperadmin` через API выставить
   * нельзя в принципе — этого схема не позволяет.
   */
  async update(id: string, dto: UpdateUserDto, actor: User): Promise<UserDetail> {
    const existing = await this.repository.findById(this.prisma, id);
    if (!existing) throw new AppException('common.notFound');
    this.assertSuperadminNotTouched(actor, existing);
    await this.assertWithinActorRights(actor, existing);

    if (dto.permissions !== undefined) {
      await this.assertPermissionsGrantable(dto.permissions, actor);
    }

    const { permissions, ...rest } = dto;
    // isActive выделяется из "обычных" полей — его смена в false
    // отмечена собственным событием (user.deactivated), а не user.updated,
    // и не должна задваивать событие, если в теле запроса больше нет полей.
    const { isActive, ...otherFields } = rest;
    const deactivating = isActive === false;

    await this.wrapUniqueViolation(dto.login ?? existing.login, () =>
      withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
        const updated = await this.repository.updateWithPermissions(tx, id, rest, permissions);
        const pending: PendingDomainEvent[] = [];

        if (Object.keys(otherFields).length > 0) {
          await this.audit.write(tx, {
            type: 'user.updated',
            actor,
            target: { user: { id: updated.id, login: updated.login } },
            params: { login: updated.login },
          });
        }

        if (permissions !== undefined) {
          await this.audit.write(tx, {
            type: 'user.permissionsChanged',
            actor,
            target: { user: { id: updated.id, login: updated.login } },
            params: { login: updated.login },
          });
          // Отзыв прав должен подействовать немедленно, а не через TTL
          // кэша PermissionsService — сброс подписан на это событие
          // (шаг 37) и сработает после коммита, за пределами withDomainEvents.
          pending.push({ event: 'user.permissionsChanged', payload: { userId: updated.id } });
        }

        // Отключённый оператор обязан терять доступ немедленно — ради
        // этого в проекте серверные сессии, а не JWT. Строки сессий
        // удаляются в той же транзакции, что и событие; сброс
        // SessionCacheService (in-memory) — подписчик на user.deactivated,
        // сработает после коммита.
        if (deactivating) {
          const sessionTokenHashes = await this.repository.findSessionTokenHashes(tx, id);
          await this.repository.deleteSessions(tx, id);
          await this.audit.write(tx, {
            type: 'user.deactivated',
            actor,
            target: { user: { id: updated.id, login: updated.login } },
            params: { login: updated.login },
          });
          pending.push({ event: 'user.deactivated', payload: { userId: updated.id, sessionTokenHashes } });
        }

        return { result: updated, events: pending };
      }),
    );

    return this.get(id);
  }

  async changePassword(id: string, dto: ChangePasswordDto, actor: User): Promise<void> {
    // Свой пароль — только с вводом текущего (changeOwnPassword): иначе
    // перехваченная сессия меняла бы пароль и забирала учётку насовсем.
    if (id === actor.id) throw new AppException('user.ownPasswordViaProfile');

    const existing = await this.repository.findById(this.prisma, id);
    if (!existing) throw new AppException('common.notFound');
    this.assertSuperadminNotTouched(actor, existing);
    await this.assertWithinActorRights(actor, existing);

    // Хэширование — до транзакции, см. комментарий в create().
    const passwordHash = await this.passwords.hash(dto.password);

    const tokenHashes = await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
      await this.repository.updatePasswordHash(tx, id, passwordHash);
      // Смена пароля обязана обесценить уже открытые сессии немедленно.
      const hashes = await this.repository.findSessionTokenHashes(tx, id);
      await this.repository.deleteSessions(tx, id);

      // Факт смены пароля фиксируется без самого пароля и без хэша
      // (запрет №6 в AGENTS.md).
      await this.audit.write(tx, {
        type: 'user.passwordChanged',
        actor,
        target: { user: { id: existing.id, login: existing.login } },
        params: { login: existing.login },
      });

      return { result: hashes };
    });

    // Смена пароля не эмитит доменное событие: шаг 37 просит подписчиков
    // только на user.deactivated/user.deleted, а заводить третье
    // (user.passwordChanged) под единственного текущего подписчика —
    // это и есть "событие на будущее" из ограничений шага. Прямой вызов
    // здесь честнее: он один, локальный, и не прячет действие за
    // событие с единственным слушателем.
    tokenHashes.forEach((tokenHash) => this.sessionCache.invalidateCache(tokenHash));
  }

  /**
   * Смена своего пароля — с проверкой текущего.
   *
   * Неверный текущий пароль засчитывается в лимит попыток входа с этого
   * адреса: по перехваченной сессии его иначе можно было бы перебирать.
   * Остальные сессии оператора закрываются — вход того, кто знал старый
   * пароль, больше не действует; текущая остаётся, чтобы не выкинуть
   * оператора из системы посреди работы.
   */
  async changeOwnPassword(
    actor: User,
    dto: ChangeOwnPasswordDto,
    context: { ipAddress?: string; currentTokenHash: string },
  ): Promise<void> {
    await this.rateLimit.checkLogin(context.ipAddress);

    if (!(await this.passwords.verify(dto.currentPassword, actor.passwordHash))) {
      await this.rateLimit.recordAttempt(context.ipAddress);
      throw new AppException('auth.currentPasswordInvalid', undefined, {
        fieldErrors: { currentPassword: formatErrorMessage('auth.currentPasswordInvalid') },
      });
    }

    // Хэширование — до транзакции, см. комментарий в create().
    const passwordHash = await this.passwords.hash(dto.password);

    const closedTokenHashes = await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
      await this.repository.updatePasswordHash(tx, actor.id, passwordHash);
      const hashes = (await this.repository.findSessionTokenHashes(tx, actor.id)).filter(
        (tokenHash) => tokenHash !== context.currentTokenHash,
      );
      await this.repository.deleteSessionsExcept(tx, actor.id, context.currentTokenHash);

      await this.audit.write(tx, {
        type: 'user.passwordChanged',
        actor,
        target: { user: { id: actor.id, login: actor.login } },
        params: { login: actor.login },
      });

      return { result: hashes };
    });

    closedTokenHashes.forEach((tokenHash) => this.sessionCache.invalidateCache(tokenHash));
  }

  async remove(id: string, actor: User): Promise<void> {
    const existing = await this.repository.findById(this.prisma, id);
    if (!existing) throw new AppException('common.notFound');
    // Удаление суперадмина запрещено безусловно, даже ему самому:
    // отключённый или удалённый суперадмин при отсутствии других
    // администраторов оставляет систему без администратора вовсе.
    if (existing.isSuperadmin) {
      throw new AppException('permission.superadminProtected');
    }
    await this.assertWithinActorRights(actor, existing);

    await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
      // Сессии закрываются до удаления пользователя: после физического
      // delete строки user уже нет, найти их по userId станет нельзя
      // (хотя каскад и так их удалит) — а инвалидация кэша сессий должна
      // произойти в любом случае.
      const sessionTokenHashes = await this.repository.findSessionTokenHashes(tx, id);
      await this.repository.deleteSessions(tx, id);

      await this.audit.write(tx, {
        type: 'user.deleted',
        actor,
        target: { user: { id: existing.id, login: existing.login } },
        params: { login: existing.login },
      });

      await this.repository.deleteById(tx, id);

      return {
        result: undefined,
        events: [{ event: 'user.deleted', payload: { userId: id, sessionTokenHashes } }],
      };
    });
  }

  /**
   * Защита главного администратора от чужого вмешательства (5 инвариантов
   * из 6 — шестой, запрет удаления, проверяется прямо в remove, потому что
   * действует безусловно, даже для самого суперадмина).
   *
   * Собрана в одном месте, а не рассыпана по методам контроллера/сервиса:
   * разрозненные проверки — способ однажды забыть одну из них.
   *
   * Правило одно и то же для любого поля (права, isActive, login,
   * displayName, пароль): карточку суперадмина редактирует только он сам,
   * весь update — целиком под запретом для остальных. Суперадмин не
   * защищён от собственных действий — он может сменить себе логин, пароль
   * и displayName.
   */
  private assertSuperadminNotTouched(actor: User, target: User): void {
    if (!target.isSuperadmin) return;
    if (actor.id === target.id) return;

    throw new AppException('permission.superadminProtected');
  }

  /**
   * Права цели не шире прав действующего оператора.
   *
   * Без этой проверки оператор с `users.update` сбросил бы пароль учётке с
   * правами шире своих и вошёл под ней (эскалация прав), а с `users.delete`
   * или отключением — убрал бы того, кто может его остановить. Правило то
   * же, что при выдаче прав (`assertPermissionsGrantable`): нельзя распоряжаться
   * тем, чего нет у тебя самого. Своя учётка права оператора не превосходит.
   */
  private async assertWithinActorRights(actor: User, target: UserWithPermissions): Promise<void> {
    if (actor.id === target.id) return;

    const available = await this.permissionsService.getEffectivePermissions(actor);
    const excess = findExcessPermissions(target.permissions, available);
    if (excess.length > 0) {
      throw new AppException('permission.targetExceedsOwn', {
        userId: target.id,
        login: target.login,
        permissions: excess.join(', '),
      });
    }
  }

  /**
   * Проверяет, что выдаваемые права не выходят за пределы эффективных
   * прав `actor`, с учётом `implies` (выдача `personas.bulk` без
   * собственного `personas.update` тоже отклоняется — bulk тянет
   * update за собой).
   */
  private async assertPermissionsGrantable(
    permissions: readonly Permission[],
    actor: User,
  ): Promise<void> {
    const available = await this.permissionsService.getEffectivePermissions(actor);
    const excess = findExcessPermissions(permissions, available);
    if (excess.length > 0) {
      throw new AppException('permission.notSubset', { permissions: excess.join(', ') });
    }
  }

  /**
   * Переводит нарушение уникального индекса логина в доменную ошибку.
   * Сырую ошибку Prisma наружу отдавать нельзя — у неё нет ни кода
   * из реестра, ни текста для пользователя.
   */
  private async wrapUniqueViolation<T>(login: string, operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === UNIQUE_VIOLATION
      ) {
        throw new AppException('user.loginTaken', { login }, { cause: error });
      }
      throw error;
    }
  }
}

function toListItem(user: User): UserListItem {
  return {
    id: user.id,
    login: user.login,
    displayName: user.displayName,
    isSuperadmin: user.isSuperadmin,
    isActive: user.isActive,
    createdAt: user.createdAt.toISOString(),
  };
}

function toDetail(user: User & { permissions: Permission[] }): UserDetail {
  return { ...toListItem(user), permissions: [...user.permissions].sort() };
}
