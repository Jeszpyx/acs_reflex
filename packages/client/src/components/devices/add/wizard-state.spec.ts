import { describe, expect, test } from 'bun:test';
import type { DeviceItem, DiscoveredDevice } from '@reflex/shared';
import { initialWizardState, wizardReducer, type ConnectedProbe } from './wizard-state';

const MODEL = 'iflow.f-kd-3323pmc';
const draft = { id: 'd1', name: 'F-KD-3323PMC 192.168.0.64' } as DeviceItem;

describe('wizardReducer', () => {
  test('ручной ввод запоминается: «Назад» вернёт к введённому', () => {
    const state = wizardReducer(initialWizardState(MODEL), {
      type: 'toConnect',
      target: { catalogModel: MODEL, host: '192.168.0.70', found: null },
    });
    expect(state.step).toBe('connect');
    expect(state.manualValues).toEqual({ catalogModel: MODEL, host: '192.168.0.70', serialNumber: '' });
    expect(wizardReducer(state, { type: 'back' }).manualValues.host).toBe('192.168.0.70');
  });

  test('выбор из поиска ручной ввод не трогает', () => {
    const found = { macAddress: '02:00:00:00:00:01' } as DiscoveredDevice;
    const state = wizardReducer(
      { ...initialWizardState(MODEL), manualValues: { catalogModel: MODEL, host: '10.0.0.5', serialNumber: 'SN-TEST' } },
      { type: 'toConnect', target: { catalogModel: MODEL, host: '192.168.0.64', found } },
    );
    expect(state.manualValues.host).toBe('10.0.0.5');
    expect(state.manualValues.serialNumber).toBe('SN-TEST');
  });

  test('«Назад» забывает черновик, подтверждённый отпечаток и итог проверки, но не выбор', () => {
    let state = wizardReducer(initialWizardState(MODEL), { type: 'select', macAddress: '02:00:00:00:00:01' });
    state = wizardReducer(state, { type: 'toConnect', target: { catalogModel: MODEL, host: '192.168.0.64', found: null } });
    state = wizardReducer(state, { type: 'created', device: draft });
    state = wizardReducer(state, { type: 'trusted', fingerprint: 'AB:CD' });
    state = wizardReducer(state, { type: 'back' });
    expect(state).toMatchObject({ step: 'find', target: null, device: null, trustedFingerprint: null, connected: null });
    expect(state.selected).toBe('02:00:00:00:00:01');
  });

  test('«Дверь» и «Принять»: назад не забывает черновик и карточку', () => {
    let state = wizardReducer(initialWizardState(MODEL), {
      type: 'toConnect',
      target: { catalogModel: MODEL, host: '192.168.0.64', found: null },
    });
    state = wizardReducer(state, { type: 'created', device: draft });
    state = wizardReducer(state, { type: 'connected', result: { outcome: 'connected' } as ConnectedProbe });
    state = wizardReducer(state, { type: 'toDoor' });
    expect(state.step).toBe('door');
    state = wizardReducer(state, { type: 'toAdopt' });
    expect(state.step).toBe('adopt');
    state = wizardReducer(state, { type: 'backToDoor' });
    expect(state).toMatchObject({ step: 'door', device: draft });
    state = wizardReducer(state, { type: 'backToConnect' });
    expect(state.step).toBe('connect');
    expect(state.device?.id).toBe('d1');
    expect(state.connected?.outcome).toBe('connected');
  });
});
