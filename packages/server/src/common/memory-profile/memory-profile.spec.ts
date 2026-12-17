import { describe, expect, it } from 'bun:test';
import {
  DEFAULT_DEVICE_RUNTIME_LIMITS,
  deviceRuntimeLimitsFor,
} from '../../modules/devices/runtime/device-runtime.constants';
import {
  MEMORY_PROFILE_NAMES,
  MEMORY_PROFILES,
  pickMemoryProfile,
  renderPostgresConf,
  renderServerEnv,
} from './memory-profile';

const MIB = 1024 * 1024;

/** Единицы systemd (K/M/G) → байты. */
function systemdBytes(value: string): number {
  const match = /^(\d+)([KMG])$/.exec(value);
  if (!match) throw new Error(`unexpected systemd size ${value}`);
  return Number(match[1]) * { K: 1024, M: MIB, G: 1024 * MIB }[match[2] as 'K' | 'M' | 'G'];
}

describe('профиль памяти (ADR-0039)', () => {
  it('выбирается по MemTotal реальных плат «1 ГБ», «2 ГБ», «4 ГБ», «8 ГБ»', () => {
    expect(pickMemoryProfile(984 * MIB)).toBe('small');
    expect(pickMemoryProfile(1535 * MIB)).toBe('small');
    expect(pickMemoryProfile(1536 * MIB)).toBe('medium');
    expect(pickMemoryProfile(1900 * MIB)).toBe('medium');
    expect(pickMemoryProfile(3780 * MIB)).toBe('large');
    expect(pickMemoryProfile(7900 * MIB)).toBe('large');
  });

  it('тяжёлые отчёты получают ограниченный локальный work_mem по профилю платы', () => {
    expect(MEMORY_PROFILES.small.reportWorkMem).toBe('8MB');
    expect(MEMORY_PROFILES.medium.reportWorkMem).toBe('16MB');
    expect(MEMORY_PROFILES.large.reportWorkMem).toBe('16MB');
  });

  it('одновременных вызовов домофона — 2, 4 и 8 по платам', () => {
    expect(MEMORY_PROFILES.small.intercomCalls).toBe(2);
    expect(MEMORY_PROFILES.medium.intercomCalls).toBe(4);
    expect(MEMORY_PROFILES.large.intercomCalls).toBe(8);
  });

  it('фоновых потоков 1, 2 и 2, потолок памяти пула ниже memoryHigh юнита', () => {
    expect(MEMORY_PROFILE_NAMES.map((name) => MEMORY_PROFILES[name].workerThreads)).toEqual([1, 2, 2]);
    for (const name of MEMORY_PROFILE_NAMES) {
      const profile = MEMORY_PROFILES[name];
      const memoryHighMb = Number.parseInt(profile.systemd.memoryHigh, 10) * (profile.systemd.memoryHigh.endsWith('G') ? 1024 : 1);
      expect(profile.workerMemoryCeilingMb).toBeLessThan(memoryHighMb);
    }
  });

  it('устройства берут из пула меньше соединений, чем в нём есть: интерфейсу всегда остаётся', () => {
    for (const name of MEMORY_PROFILE_NAMES) {
      const profile = MEMORY_PROFILES[name];
      expect(deviceRuntimeLimitsFor(name).database).toBeLessThan(profile.databasePoolSize);
    }
  });

  it('пул сервера помещается в max_connections базы с запасом на миграции, psql и копию', () => {
    for (const name of MEMORY_PROFILE_NAMES) {
      const profile = MEMORY_PROFILES[name];
      expect(profile.postgres.maxConnections - profile.databasePoolSize).toBeGreaterThanOrEqual(10);
    }
  });

  it('MemoryHigh ниже MemoryMax, а предел сервера растёт с профилем', () => {
    let previousMax = 0;
    for (const name of MEMORY_PROFILE_NAMES) {
      const { memoryHigh, memoryMax } = MEMORY_PROFILES[name].systemd;
      expect(systemdBytes(memoryHigh)).toBeLessThan(systemdBytes(memoryMax));
      expect(systemdBytes(memoryMax)).toBeGreaterThan(previousMax);
      previousMax = systemdBytes(memoryMax);
    }
  });

  it('small: сервер и база вместе укладываются в ~1 ГБ с запасом на ОС, Docker и nginx', () => {
    const small = MEMORY_PROFILES.small;
    const sharedBuffers = Number.parseInt(small.postgres.sharedBuffers, 10) * MIB;
    expect(systemdBytes(small.systemd.memoryMax) + sharedBuffers).toBeLessThanOrEqual(700 * MIB);
    expect(small.bunFlags).toEqual(['--smol']);
  });

  it('лимиты устройств: small — уменьшенные, остальные — прежние', () => {
    expect(deviceRuntimeLimitsFor('small').reconcile).toBe(1);
    expect(deviceRuntimeLimitsFor('medium')).toEqual(DEFAULT_DEVICE_RUNTIME_LIMITS);
    expect(deviceRuntimeLimitsFor('large')).toEqual(DEFAULT_DEVICE_RUNTIME_LIMITS);
  });

  it('файл настроек базы и переменные сервера', () => {
    const conf = renderPostgresConf(MEMORY_PROFILES.small);
    expect(conf).toContain('shared_buffers = 64MB');
    expect(conf).toContain('max_connections = 20');
    expect(conf.endsWith('\n')).toBe(true);

    expect(renderServerEnv(MEMORY_PROFILES.small)).toBe('MEMORY_PROFILE=small\nREFLEX_BUN_FLAGS=--smol\n');
    expect(renderServerEnv(MEMORY_PROFILES.large)).toBe('MEMORY_PROFILE=large\nREFLEX_BUN_FLAGS=\n');
  });
});
