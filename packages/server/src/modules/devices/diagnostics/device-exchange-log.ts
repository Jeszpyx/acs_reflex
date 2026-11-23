import { Injectable } from '@nestjs/common';
import {
  DEVICE_EXCHANGE_ERRORS_KEPT,
  DEVICE_EXCHANGE_TIMINGS_KEPT,
  type DeviceExchangeError,
  type DeviceExchangeStats,
} from '@reflex/shared';
import type { IsapiExchange } from '../isapi/isapi-client';
import type { IsapiErrorKind } from '../isapi/isapi-errors';

/**
 * Errors that are not the terminal's: `aborted` — we cut the request
 * (shutdown, a cut stream); `authStopped` — refused locally, nothing was sent
 * (the connection state already says «пароль не принят»). Kept, they would
 * push the terminal's own errors out of the ring.
 */
const NOT_THE_TERMINAL: ReadonlySet<IsapiErrorKind> = new Set(['aborted', 'authStopped']);

/**
 * The terminal did answer: a refusal in ResponseStatus or a bad HTTP status,
 * a body we could not take. Their time is a response time; a timeout or a
 * dropped connection has none.
 */
export const ANSWERED: ReadonlySet<IsapiErrorKind> = new Set(['status', 'authFailed', 'authExpired', 'authProtocol', 'tooLarge', 'badResponse', 'taskFailed']);

/** Told of every exchange of a device's clients, before the log filters it. */
export type DeviceExchangeListener = (deviceId: string, exchange: IsapiExchange, at: number) => void;

type Entry = {
  answered: number;
  failed: number;
  lastAt: number | null;
  lastMs: number | null;
  /** Ring of the latest response times; `next` — where the next one goes. */
  timings: number[];
  next: number;
  /** Newest first. */
  errors: DeviceExchangeError[];
};

/**
 * What the device's exchanges looked like — response time and the latest
 * errors (step 125; plan, «Права, аудит, SSE, health»: «время ответа,
 * последние ошибки кольцом»). Memory only: a line per exchange in the
 * database or a file would wear the SD out (AGENTS.md, «Целевое железо»).
 *
 * Fed by every client DeviceClients builds for the device (lane, stream,
 * door). Not by the operator's probe and not by the IP change's look at
 * another address: neither is the device as the runtime knows it.
 *
 * Holds only what IsapiError carries — method, path without query, kind,
 * class and the terminal's codes (isapi-errors.ts): nothing of a body.
 */
@Injectable()
export class DeviceExchangeLog {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners: DeviceExchangeListener[] = [];

  /**
   * Every exchange of the device's clients is also a sign of life or of
   * trouble — DeviceConnections listens, so a failure on any channel brings
   * the liveness check forward and an answer on any channel puts it off.
   */
  listen(listener: DeviceExchangeListener): void {
    this.listeners.push(listener);
  }

  observerOf(deviceId: string): (exchange: IsapiExchange) => void {
    return (exchange) => this.record(deviceId, exchange);
  }

  record(deviceId: string, exchange: IsapiExchange, now: number = Date.now()): void {
    for (const listener of this.listeners) listener(deviceId, exchange, now);
    const error = exchange.error;
    if (error && NOT_THE_TERMINAL.has(error.kind)) return;
    const entry = this.entryOf(deviceId);

    if (!error || ANSWERED.has(error.kind)) {
      entry.answered += 1;
      entry.lastAt = now;
      entry.lastMs = exchange.ms;
      if (entry.timings.length < DEVICE_EXCHANGE_TIMINGS_KEPT) entry.timings.push(exchange.ms);
      else entry.timings[entry.next] = exchange.ms;
      entry.next = (entry.next + 1) % DEVICE_EXCHANGE_TIMINGS_KEPT;
    }
    if (!error) return;

    entry.failed += 1;
    entry.errors.unshift({
      at: new Date(now).toISOString(),
      method: exchange.method,
      path: exchange.path,
      kind: error.kind,
      errorClass: error.errorClass,
      httpStatus: error.httpStatus ?? null,
      subStatusCode: error.subStatusCode ?? null,
      ms: exchange.ms,
    });
    if (entry.errors.length > DEVICE_EXCHANGE_ERRORS_KEPT) entry.errors.length = DEVICE_EXCHANGE_ERRORS_KEPT;
  }

  statsOf(deviceId: string): DeviceExchangeStats {
    const entry = this.entries.get(deviceId);
    if (!entry) return { answered: 0, failed: 0, lastAt: null, lastMs: null, avgMs: null, maxMs: null };
    const timings = entry.timings;
    return {
      answered: entry.answered,
      failed: entry.failed,
      lastAt: entry.lastAt === null ? null : new Date(entry.lastAt).toISOString(),
      lastMs: entry.lastMs,
      avgMs: timings.length === 0 ? null : Math.round(timings.reduce((sum, ms) => sum + ms, 0) / timings.length),
      maxMs: timings.length === 0 ? null : Math.max(...timings),
    };
  }

  /** Newest first. A copy: the ring changes under the caller. */
  errorsOf(deviceId: string): DeviceExchangeError[] {
    return [...(this.entries.get(deviceId)?.errors ?? [])];
  }

  /** Forgets devices outside `deviceIds` (removed) — as DeviceClients does. */
  retainOnly(deviceIds: ReadonlySet<string>): void {
    for (const id of this.entries.keys()) if (!deviceIds.has(id)) this.entries.delete(id);
  }

  private entryOf(deviceId: string): Entry {
    let entry = this.entries.get(deviceId);
    if (!entry) {
      entry = { answered: 0, failed: 0, lastAt: null, lastMs: null, timings: [], next: 0, errors: [] };
      this.entries.set(deviceId, entry);
    }
    return entry;
  }
}
