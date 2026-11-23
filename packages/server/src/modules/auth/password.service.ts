import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';

/**
 * Хэширование и проверка паролей.
 *
 * Единственная точка входа к `Bun.password` в приложении: ни один
 * другой модуль не должен вызывать его напрямую — иначе при смене
 * алгоритма пришлось бы искать вызовы по всему коду.
 */
@Injectable()
export class PasswordService {
  /**
   * Хэширует пароль.
   *
   * `Bun.password.hash` по умолчанию использует argon2id — отдельная
   * библиотека (bcrypt/argon2) не нужна, встроенное в Bun покрывает
   * требование AGENTS.md.
   */
  async hash(password: string): Promise<string> {
    return Bun.password.hash(password);
  }

  /**
   * Сверяет пароль с хэшем.
   *
   * `Bun.password.verify` сам распознаёт алгоритм по префиксу хэша,
   * поэтому дополнительный параметр не нужен.
   */
  async verify(password: string, hash: string): Promise<boolean> {
    return Bun.password.verify(password, hash);
  }

  /** Хэш случайной строки — «учётка», которой нет; считается один раз. */
  private dummyHash: Promise<string> | undefined;

  /**
   * Проверка пароля «вхолостую» — для логина, которого нет. Без неё ответ
   * на несуществующий логин приходил бы на сотни миллисекунд быстрее
   * (argon2id не считается), и по времени было бы видно, какие логины есть.
   */
  async verifyAgainstNothing(password: string): Promise<void> {
    this.dummyHash ??= Bun.password.hash(randomUUID());
    await Bun.password.verify(password, await this.dummyHash);
  }
}
