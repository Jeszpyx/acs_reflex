import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { AppException, isAppException, type SessionInfo } from '@reflex/shared';
import type { Session, User } from '../../../generated/prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { RateLimitService } from '../../common/rate-limit/rate-limit.service';
import { DomainEventsService } from '../../common/events/domain-events.service';
import { OUTBOX_POKER, type OutboxPoker } from '../../common/events/outbox-poker';
import { withDomainEvents } from '../../common/events/with-domain-events';
import { AuditWriter } from '../audit/audit.writer';
import { PasswordService } from './password.service';
import { SessionCacheService } from './session-cache.service';
import { SESSION_TTL_MS } from './session-cookie';

/** Данные для создания сессии, известные только на HTTP-слое. */
export interface LoginContext {
  userAgent?: string;
  ipAddress?: string;
}

export interface LoginResult {
  sessionId: string;
  csrfToken: string;
}

/**
 * Вход и выход операторов.
 *
 * Сессия — случайный токен, в БД хранится только его хэш (как с паролями):
 * утечка таблицы sessions не должна давать чужие сессии.
 */
@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwordService: PasswordService,
    private readonly sessionCache: SessionCacheService,
    private readonly rateLimit: RateLimitService,
    private readonly audit: AuditWriter,
    private readonly domainEvents: DomainEventsService,
    @Inject(OUTBOX_POKER) private readonly outbox: OutboxPoker,
  ) {}

  async login(login: string, password: string, context: LoginContext = {}): Promise<LoginResult> {
    // Сначала проверка лимитов — иначе неудачная попытка не защитит от атаки:
    // по адресу и по учётке (её могут перебирать с разных адресов).
    await this.rateLimit.checkLogin(context.ipAddress);
    this.rateLimit.checkAccount(login);

    let foundUser: Pick<User, 'id' | 'login'> | null = null;

    try {
      const user = await this.prisma.user.findUnique({ where: { login } });
      if (!user) {
        // Хэш считается и для несуществующего логина: иначе по времени
        // ответа было бы видно, какие логины есть в системе.
        await this.passwordService.verifyAgainstNothing(password);
        throw new AppException('auth.invalidCredentials');
      }
      foundUser = user;

      const passwordValid = await this.passwordService.verify(password, user.passwordHash);
      if (!passwordValid) {
        throw new AppException('auth.invalidCredentials');
      }

      // Отключение — после пароля: иначе ответ без пароля показывал бы,
      // какие учётки существуют и отключены.
      if (!user.isActive) {
        throw new AppException('auth.userDeactivated');
      }

      // Случайный токен уходит клиенту (в cookie), в БД остаётся только
      // его хэш — как с паролями: утечка таблицы sessions не должна
      // давать действующие сессии.
      const sessionToken = randomUUID();
      const csrfToken = randomUUID();

      await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
        // Истёкшие сессии (всех операторов) убираются здесь, а не таймером:
        // вход редок, а без уборки строки копились бы бессрочно.
        await tx.session.deleteMany({ where: { expiresAt: { lt: new Date() } } });

        await tx.session.create({
          data: {
            userId: user.id,
            tokenHash: hashToken(sessionToken),
            csrfToken,
            userAgent: context.userAgent,
            ipAddress: context.ipAddress,
            expiresAt: new Date(Date.now() + SESSION_TTL_MS),
          },
        });

        await this.audit.write(tx, {
          type: 'auth.loginSucceeded',
          actor: user,
          context,
          target: { user: { id: user.id, login: user.login } },
          params: { login: user.login },
        });

        return { result: undefined };
      });

      // Успешный вход в лимит попыток не засчитывается: лимит — от подбора
      // пароля. Иначе пост с пересменкой, терминальный сервер или NAT (все
      // с одного адреса) на шестом верном входе за 15 минут получали отказ.
      return { sessionId: sessionToken, csrfToken };
    } catch (error) {
      // Неудачная попытка (неверный пароль/логин, отключённый пользователь)
      // засчитывается сразу — иначе от неё и не было бы защиты brute-force.
      // Повторный клик с тем же неверным паролем — это по сути новая
      // попытка атакующего, её тоже стоит учитывать.
      if (isAppException(error) && (error.code === 'auth.invalidCredentials' || error.code === 'auth.userDeactivated')) {
        await this.recordFailedAttempt(login, context, foundUser);
      }
      throw error;
    }
  }

  /**
   * Регистрирует неудачную попытку и решает, нужно ли новое событие
   * аудита — агрегация подряд идущих неудач одного IP (шаг 36).
   *
   * `UPDATE` по `events` запрещён (запрет №4 AGENTS.md), поэтому счётчик
   * в уже записанном событии не увеличить. Вместо этого: только первая
   * неудача в окне 15 минут пишет `auth.loginFailed`, последующие
   * (до истечения того же окна) — молча агрегируются в счётчике
   * RateLimitService, а момент, когда попытки исчерпали лимит,
   * фиксируется отдельным событием `auth.tooManyAttempts`. Это проще
   * второго варианта (одно итоговое событие по истечении окна) и не
   * требует отложенной записи после ответа клиенту.
   */
  private async recordFailedAttempt(
    login: string,
    context: LoginContext,
    foundUser: Pick<User, 'id' | 'login'> | null,
  ): Promise<void> {
    const attemptsBefore = this.rateLimit.recentAttemptsCount(context.ipAddress);
    await this.rateLimit.recordAttempt(context.ipAddress);
    const accountJustLocked = this.rateLimit.recordAccountFailure(login);

    // Актор — null: неудачная попытка не означает, что действовал именно
    // владелец этого логина (запрет ошибочно связывать чужую попытку
    // с найденным пользователем). Если пользователь с таким логином
    // существует — он идёт как target (по нему смотрят в журнале
    // «кого пытались взломать»), но не как actor.
    if (attemptsBefore === 0) {
      await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
        await this.audit.write(tx, {
          type: 'auth.loginFailed',
          actor: null,
          context,
          target: foundUser ? { user: foundUser } : undefined,
          params: { login },
        });
        return { result: undefined };
      });
    }

    if (this.rateLimit.isJustBlocked(context.ipAddress)) {
      await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
        await this.audit.write(tx, {
          type: 'auth.tooManyAttempts',
          actor: null,
          context,
          params: { ipAddress: context.ipAddress ?? '' },
        });
        return { result: undefined };
      });
    }

    if (accountJustLocked) {
      await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
        await this.audit.write(tx, {
          type: 'auth.accountLocked',
          actor: null,
          context,
          target: foundUser ? { user: foundUser } : undefined,
          params: { login },
        });
        return { result: undefined };
      });
    }
  }

  async logout(sessionId: string, actor: User): Promise<void> {
    // sessionId — тот же случайный токен, что вернул login, а не id
    // строки в БД: ищем по хэшу, как и при проверке сессии.
    const tokenHash = hashToken(sessionId);

    await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
      await tx.session.deleteMany({ where: { tokenHash } });
      await this.audit.write(tx, {
        type: 'auth.logout',
        actor,
        target: { user: { id: actor.id, login: actor.login } },
        params: { login: actor.login },
      });
      return { result: undefined };
    });

    // Иначе SessionGuard ещё до 5 минут пускал бы по кэшу уже отозванный токен.
    this.sessionCache.invalidateCache(tokenHash);
  }

  /** Сессии пользователя, отсортированные по последней активности. Без tokenHash и csrfToken. */
  async listSessions(userId: string, currentSessionId: string): Promise<SessionInfo[]> {
    const sessions = await this.prisma.session.findMany({
      // Истёкшие не показываются: они уже не дают входа, а закрыть их нечем.
      where: { userId, expiresAt: { gt: new Date() } },
      orderBy: { lastSeenAt: 'desc' },
    });

    return sessions.map((session) => toSessionInfo(session, session.id === currentSessionId));
  }

  /** Закрывает чужую (в смысле «другую свою») сессию. Закрытие текущей — через logout. */
  async revokeSession(actor: User, sessionId: string, currentSessionId: string): Promise<void> {
    if (sessionId === currentSessionId) {
      throw new AppException('auth.sessionNotOwned');
    }

    const session = await this.prisma.session.findUnique({ where: { id: sessionId } });
    if (!session) {
      throw new AppException('common.notFound');
    }
    if (session.userId !== actor.id) {
      throw new AppException('auth.sessionNotOwned');
    }

    await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
      await tx.session.delete({ where: { id: sessionId } });
      await this.audit.write(tx, {
        type: 'auth.sessionRevoked',
        actor,
        target: { user: { id: actor.id, login: actor.login } },
        params: { login: actor.login },
      });
      return { result: undefined };
    });

    this.sessionCache.invalidateCache(session.tokenHash);
  }
}

function toSessionInfo(session: Session, current: boolean): SessionInfo {
  return {
    id: session.id,
    userAgent: session.userAgent,
    ipAddress: session.ipAddress,
    createdAt: session.createdAt.toISOString(),
    lastSeenAt: session.lastSeenAt.toISOString(),
    expiresAt: session.expiresAt.toISOString(),
    current,
  };
}

/**
 * Хэш токена сессии, а не сам токен — как с паролями: утечка БД
 * не должна давать действующие сессии.
 */
function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
