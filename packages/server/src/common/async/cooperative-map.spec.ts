import { describe, expect, it } from 'bun:test';
import { cooperativeGroupBy, cooperativeMap } from './cooperative-map';
import { expectRejects } from '../../testing/expect-rejects';

/** Занимает процессор `ms` миллисекунд — как расчёт дня одного сотрудника. */
function busy(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // ждём
  }
}

describe('cooperativeMap', () => {
  it('результат и порядок — как у Array.map, индекс передаётся', async () => {
    expect(await cooperativeMap([3, 1, 2], (value, index) => `${index}:${value * 2}`)).toEqual(['0:6', '1:2', '2:4']);
    expect(await cooperativeMap([], (value: number) => value)).toEqual([]);
  });

  it('долгий расчёт не держит цикл событий: таймер срабатывает посреди него, а не после', async () => {
    let timerFiredAt: number | null = null;
    let finishedAt = 0;
    setTimeout(() => {
      timerFiredAt = performance.now();
    }, 0);

    await cooperativeMap(Array.from({ length: 40 }), () => busy(5), 10);
    finishedAt = performance.now();

    expect(timerFiredAt).not.toBeNull();
    // ~200 мс расчёта; таймер должен успеть в первом же окне, задолго до конца.
    expect(finishedAt - timerFiredAt!).toBeGreaterThan(100);
  });

  it('ошибка в map отклоняет обещание, остальное не считается', async () => {
    const seen: number[] = [];
    const failure = await expectRejects(() =>
      cooperativeMap([1, 2, 3], (value) => {
        seen.push(value);
        if (value === 2) throw new Error('boom');
        return value;
      }),
    );
    expect((failure as Error).message).toBe('boom');
    expect(seen).toEqual([1, 2]);
  });
});


describe('cooperativeGroupBy', () => {
  it('preserves first-seen key order and item order within each group', async () => {
    const result = await cooperativeGroupBy(
      [{ key: 'b', value: 1 }, { key: 'a', value: 2 }, { key: 'b', value: 3 }],
      (item) => item.key,
    );
    expect([...result.keys()]).toEqual(['b', 'a']);
    expect(result.get('b')?.map((item) => item.value)).toEqual([1, 3]);
  });

  it('yields to the event loop while grouping a large input', async () => {
    let timerFiredAt: number | null = null;
    setTimeout(() => { timerFiredAt = performance.now(); }, 0);

    await cooperativeGroupBy(Array.from({ length: 40 }, (_, index) => index), (value) => {
      busy(5);
      return value % 2;
    }, 10);

    expect(timerFiredAt).not.toBeNull();
  });

  it('propagates key errors', async () => {
    const failure = await expectRejects(() =>
      cooperativeGroupBy([1, 2, 3], (value) => {
        if (value === 2) throw new Error('group-key-failed');
        return value % 2;
      }),
    );
    expect((failure as Error).message).toBe('group-key-failed');
  });
});
