// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';

import { CHARGE_LIMIT_OPTIONS, chargerReadout } from './ChargeLimitMenu';

vi.mock('@/lib/log', () => ({ logError: vi.fn() }));
vi.mock('@/tauri/capabilities', () => ({ invokeAction: vi.fn() }));

// Mainboard: the charger readout's menu for the charge current limit.
/* oxlint-disable no-magic-numbers -- the ROV's charge limits in amps */
describe('charge limit menu', () => {
  it('lists charging off and the four charge limits in amps', () => {
    expect(CHARGE_LIMIT_OPTIONS.map((option) => option.value)).toEqual([
      '0.0',
      '0.5',
      '1.0',
      '1.5',
      '2.0',
    ]);
    expect(CHARGE_LIMIT_OPTIONS.map((option) => option.label())).toEqual([
      'Off',
      '0.5 A',
      '1.0 A',
      '1.5 A',
      '2.0 A',
    ]);
  });

  it('marks a limited charge current with an asterisk', () => {
    expect(chargerReadout('cc_cv_charge', 2)).toEqual({ text: 'Charge', limited: false });
    expect(chargerReadout('cc_cv_charge', 1)).toEqual({ text: 'Charge*', limited: true });
    expect(chargerReadout('charger_suspended', 0.5)).toEqual({ text: '—*', limited: true });
  });

  it('shows charging switched off in yellow, unless a pack is missing or faulty', () => {
    expect(chargerReadout('charger_suspended', 0)).toEqual({ text: 'Off', limited: true });
    expect(chargerReadout('no_battery', 0)).toEqual({ text: 'No pack', limited: false });
    expect(chargerReadout('bat_short_fault', 0)).toEqual({ text: 'Fault', limited: false });
  });

  it('shows a missing pack and faults without the asterisk', () => {
    expect(chargerReadout('no_battery', 1)).toEqual({ text: 'No pack', limited: false });
    expect(chargerReadout('bat_missing_fault', 1)).toEqual({ text: 'Fault', limited: false });
    expect(chargerReadout(null, 1)).toEqual({ text: '—', limited: false });
  });
});
