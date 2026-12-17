/**
 * Сколько расчёт в JS держит цикл событий подряд. Сервер один процесс: пока
 * считается табель на 1000 человек, не идут ни приём событий терминалов, ни
 * SSE, ни остальные запросы (хвост шага 157: до 4–5 с на dev-машине, на Pi —
 * вчетверо дольше). Порог — по времени, а не по числу элементов: на медленном
 * железе кусок короче, задержка остальной работы та же.
 *
 * 1 мс, а не 10: приём событий — десятки шагов «запрос → ответ», и каждый ждёт
 * конца текущего куска. Замер `reports.load` (приём 100 событий во время
 * табеля): 10 мс — ×5,1 к приёму без отчёта, 3 мс — ×2,35, 1 мс — ×1,18; табель
 * при этом те же ~4 с — пауза стоит одного `setImmediate`.
 */
export const COOPERATIVE_SLICE_MS = 1;

/** Отдаёт управление циклу событий: ждущий ввод-вывод и таймеры успевают выполниться. */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * `items.map(map)`, который каждые `sliceMs` отдаёт управление циклу событий.
 * Для долгих расчётов в памяти над тысячами элементов; порядок и результат —
 * как у `Array.prototype.map`.
 */
export async function cooperativeMap<T, R>(
  items: readonly T[],
  map: (item: T, index: number) => R,
  sliceMs = COOPERATIVE_SLICE_MS,
): Promise<R[]> {
  const result: R[] = [];
  let sliceStart = performance.now();
  for (let index = 0; index < items.length; index += 1) {
    if (performance.now() - sliceStart >= sliceMs) {
      await yieldToEventLoop();
      sliceStart = performance.now();
    }
    result.push(map(items[index]!, index));
  }
  return result;
}


/**
 * Группировка больших наборов без длинного синхронного участка в event loop.
 * Сохраняет порядок ключей первого появления и порядок элементов внутри группы.
 */
export async function cooperativeGroupBy<T, K>(
  items: readonly T[],
  key: (item: T, index: number) => K,
  sliceMs = COOPERATIVE_SLICE_MS,
): Promise<Map<K, T[]>> {
  const groups = new Map<K, T[]>();
  let sliceStart = performance.now();
  for (let index = 0; index < items.length; index += 1) {
    if (performance.now() - sliceStart >= sliceMs) {
      await yieldToEventLoop();
      sliceStart = performance.now();
    }
    const item = items[index]!;
    const groupKey = key(item, index);
    const group = groups.get(groupKey);
    if (group) group.push(item);
    else groups.set(groupKey, [item]);
  }
  return groups;
}
