// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';

import { mainboardReadingSpec } from './MainboardReading';

vi.mock('@/lib/log', () => ({ logError: vi.fn() }));
vi.mock('@/tauri/capabilities', () => ({ invokeAction: vi.fn() }));

// Mainboard: compact readouts for the mainboard readings.
/* oxlint-disable no-magic-numbers -- representative sensor values */
const specOf = (sourceId: string): NonNullable<ReturnType<typeof mainboardReadingSpec>> => {
  const spec = mainboardReadingSpec(sourceId);
  if (!spec) {
    throw new Error(`${sourceId} has no readout`);
  }
  return spec;
};
const shown = (sourceId: string, value: unknown, unit = ''): string =>
  specOf(sourceId).format(value, unit);
const never = (): boolean => false;
const noAction = (): string => '';
const noClass = (): string => '';

describe('mainboard readouts', () => {
  it('cover only the mainboard readings', () => {
    expect(mainboardReadingSpec('rov.batteryVoltage')).toBeDefined();
    expect(mainboardReadingSpec('rov.depth')).toBeUndefined();
  });

  it('show numbers with one decimal and their unit, and a dash when missing', () => {
    expect(shown('rov.batteryVoltage', 19.84, 'V')).toBe('19.8V');
    expect(shown('rov.hullHumidity', 26.6, '%')).toBe('26.6%');
    expect(shown('rov.hullPressure', 978.76, 'hPa')).toBe('978.8hPa');
    expect(shown('rov.socTemperature', null, '°C')).toBe('—');
  });

  it('shorten the charger, PoE and ESC power states', () => {
    expect(shown('rov.chargerState', 'charger_suspended')).toBe('—');
    expect(shown('rov.chargerState', 'cc_cv_charge')).toBe('Charge');
    expect(shown('rov.chargerState', 'bat_missing_fault')).toBe('Fault');
    expect(shown('rov.chargerState', '0x1000')).toBe('0x1000');
    expect(shown('rov.poeType', 'none')).toBe('—');
    expect(shown('rov.poeType', 'type3')).toBe('T3');
    expect(shown('rov.poeType', 'unknown')).toBe('?');
    expect(shown('rov.escPower', 'ramping')).toBe('Ramp');
    expect(shown('rov.escPower', 'unavailable')).toBe('—');
  });

  it('mark charger faults as critical', () => {
    const { critical = never } = specOf('rov.chargerState');
    expect(critical('bat_short_fault')).toBe(true);
    expect(critical('precharge')).toBe(false);
    expect(critical('no_battery')).toBe(false);
  });

  it('show a missing pack in grey', () => {
    const { valueClass = noClass } = specOf('rov.chargerState');
    expect(shown('rov.chargerState', 'no_battery')).toBe('No pack');
    expect(valueClass('no_battery')).toBe('text-muted-foreground');
    expect(valueClass('cc_cv_charge')).toBe('');
  });

  it('switch ESC power only from a definite state', () => {
    const { action = noAction } = specOf('rov.escPower');
    expect(action('off')).toBe('rov.escPower.on');
    expect(action('on')).toBe('rov.escPower.off');
    expect(action('ramping')).toBe('rov.escPower.off');
    expect(action('stopping')).toBe('');
    expect(action('unavailable')).toBe('');
    expect(action(null)).toBe('');
  });
});

describe('charger temperature readout', () => {
  it('shows the LTC4162 die temperature with one decimal', () => {
    expect(shown('rov.chargerTemperature', 108.94, '°C')).toBe('108.9°C');
    expect(specOf('rov.chargerTemperature').label()).toBe('ChgT');
  });
});
