import { describe, expect, it, vi } from 'vitest';

import { createDefaultOverlayLayout } from '@/stores/overlayDefaults';
import { normaliseLayout } from '@/stores/overlayLayout';
import { OverlayWidgetType, type OverlayWidget } from '@/stores/overlayTypes';

import { getOverlayWidgetPlacement, overlayWidgetPlacements } from './definitions';

vi.mock('@/lib/log', () => ({ logWarn: vi.fn() }));

const [undef] = [] as undefined[];
// Mainboard: the mainboard capability widgets follow the built-in defaults.
const isBuiltIn = (widget: OverlayWidget): boolean => widget.type !== OverlayWidgetType.capability;

describe('overlay widget placements', () => {
  it('covers every widget type', () => {
    expect(new Set(Object.keys(overlayWidgetPlacements))).toEqual(
      new Set(Object.values(OverlayWidgetType)),
    );
  });

  it('gives every widget a usable default span', () => {
    for (const placement of Object.values(overlayWidgetPlacements)) {
      expect(placement.defaultColumnSpan).toBeGreaterThan(0);
      expect(placement.defaultRowSpan).toBeGreaterThan(0);
    }
  });

  it('keeps every attitude footprint square', () => {
    for (const type of [
      OverlayWidgetType.attitudeClassic,
      OverlayWidgetType.attitudeModel3D,
      OverlayWidgetType.attitudeScientific,
    ]) {
      for (const size of overlayWidgetPlacements[type].sizes) {
        expect(size.columns).toBe(size.rows);
      }
    }
  });

  it('returns undefined for a type it does not know', () => {
    // A layout stored by a newer build can reference a type this build lacks.
    // The renderer must skip it rather than throw.
    expect(getOverlayWidgetPlacement('fromTheFuture')).toBe(undef);
  });
});

describe('default overlay layout', () => {
  const layout = createDefaultOverlayLayout('Default');

  it('only places widget types the registry knows', () => {
    for (const widget of layout.widgets) {
      expect(getOverlayWidgetPlacement(widget.type)).not.toBe(undef);
    }
  });

  it('keeps every widget inside the grid', () => {
    for (const widget of layout.widgets) {
      expect(widget.column).toBeGreaterThanOrEqual(1);
      expect(widget.row).toBeGreaterThanOrEqual(1);
      expect(widget.column + widget.columnSpan - 1).toBeLessThanOrEqual(layout.columns);
      expect(widget.row + widget.rowSpan - 1).toBeLessThanOrEqual(layout.rows);
    }
  });

  it('gives every widget a unique id', () => {
    const ids = layout.widgets.map((widget) => widget.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('keeps the default placement order', () => {
    expect(layout.widgets.filter(isBuiltIn).map((widget) => [widget.id, widget.type])).toEqual([
      ['connection-status', OverlayWidgetType.connectionStatus],
      ['recording', OverlayWidgetType.recording],
      ['stabilization', OverlayWidgetType.autoStabilization],
      ['depth-hold', OverlayWidgetType.depthHold],
      ['take-photo', OverlayWidgetType.takePhoto],
      ['attitude', OverlayWidgetType.attitudeScientific],
      ['thruster-rpm-1', OverlayWidgetType.thrusterRpm1],
      ['thruster-rpm-2', OverlayWidgetType.thrusterRpm2],
      ['thruster-rpm-3', OverlayWidgetType.thrusterRpm3],
      ['thruster-rpm-4', OverlayWidgetType.thrusterRpm4],
      ['thruster-rpm-5', OverlayWidgetType.thrusterRpm5],
      ['thruster-rpm-6', OverlayWidgetType.thrusterRpm6],
      ['thruster-rpm-7', OverlayWidgetType.thrusterRpm7],
      ['thruster-rpm-8', OverlayWidgetType.thrusterRpm8],
      ['depth', OverlayWidgetType.currentDepth],
      ['target-depth', OverlayWidgetType.desiredDepth],
      ['water-temperature', OverlayWidgetType.waterTemperature],
      ['electronics-temperature', OverlayWidgetType.electronicsTemperature],
      ['current-draw', OverlayWidgetType.currentDraw],
      ['battery', OverlayWidgetType.batteryLevel],
      ['work', OverlayWidgetType.workIndicator],
    ]);
  });
});

// Mainboard: the added placements must not cover each other or need refitting.
describe('mainboard default overlay layout', () => {
  const layout = createDefaultOverlayLayout('Default');

  it('places widgets without overlaps at supported sizes', () => {
    for (const [index, first] of layout.widgets.entries()) {
      for (const second of layout.widgets.slice(index + 1)) {
        const overlaps =
          first.column < second.column + second.columnSpan &&
          second.column < first.column + first.columnSpan &&
          first.row < second.row + second.rowSpan &&
          second.row < first.row + first.rowSpan;
        expect(overlaps, `${first.id} overlaps ${second.id}`).toBe(false);
      }
    }
    expect(normaliseLayout(layout)).toEqual(layout);
  });

  it('places the mainboard widgets after the built-in ones, pointing at ROV capabilities', () => {
    const builtInCount = layout.widgets.findIndex(
      (widget) => widget.type === OverlayWidgetType.capability,
    );
    const sources = layout.widgets
      .slice(builtInCount)
      .map((widget) => [widget.id, widget.options.sourceKind, widget.options.sourceId]);
    expect(sources).toEqual([
      ['esc-power', 'reading', 'rov.escPower'],
      ['battery-voltage', 'reading', 'rov.batteryVoltage'],
      ['charger-state', 'reading', 'rov.chargerState'],
      ['poe-type', 'reading', 'rov.poeType'],
      ['charger-temperature', 'reading', 'rov.chargerTemperature'],
      ['hull-temperature', 'reading', 'rov.hullTemperature'],
      ['hull-humidity', 'reading', 'rov.hullHumidity'],
      ['hull-pressure', 'reading', 'rov.hullPressure'],
      ['soc-temperature', 'reading', 'rov.socTemperature'],
    ]);
  });
});
