// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';

import { POE_LIMIT_OPTIONS, poeReadout } from './PoeLimitMenu';

vi.mock('@/lib/log', () => ({ logError: vi.fn() }));
vi.mock('@/tauri/capabilities', () => ({ invokeAction: vi.fn() }));

// Mainboard: the PoE readout's menu for the charger input limit.
describe('PoE limit menu', () => {
  it('mark a PoE limit set by hand', () => {
    expect(poeReadout('type4', 'type1')).toEqual({ text: 'T4*', overridden: true });
    expect(poeReadout('type1', 'type4')).toEqual({ text: 'T1*', overridden: true });
    expect(poeReadout('auto', 'type1')).toEqual({ text: 'T1', overridden: false });
    // An image without rov.poeLimit: the detected type, as before.
    expect(poeReadout(null, 'none')).toEqual({ text: '—', overridden: false });
    expect(poeReadout('bogus', 'unknown')).toEqual({ text: '?', overridden: false });
  });

  it('list Auto and the four PSE types', () => {
    expect(POE_LIMIT_OPTIONS.map((option) => option.value)).toEqual([
      'auto',
      'type1',
      'type2',
      'type3',
      'type4',
    ]);
    expect(POE_LIMIT_OPTIONS.map((option) => option.label('T1'))).toEqual([
      'Auto (detected T1)',
      'T1 · 10 W · 0.44 A',
      'T2 · 22 W · 0.94 A',
      'T3 · 45 W · 1.9 A',
      'T4 · 63 W · 2.6 A',
    ]);
  });
});
