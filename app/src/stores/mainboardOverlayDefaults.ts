import { OverlayAnchor, OverlayWidgetType, type OverlayWidget } from '@/stores/overlayTypes';

/*
 * Mainboard: default capability widgets for the readings and actions of the
 * mainboard service (software/src/rov_firmware). ESC power sits above the
 * controls on the left; the power and hull readings form a column above the
 * thrusters on the right. Sizes must be supported footprints
 * (overlayWidgetSizes.ts: text 10x2, 13x3, 16x4, 24x2, 48x2; button 8x4, 12x4,
 * 8x8), or normaliseLayout refits and moves them.
 */
type Placement = [
  column: number,
  row: number,
  columnSpan: number,
  rowSpan: number,
  anchor: OverlayAnchor,
];

const capability = (
  id: string,
  [column, row, columnSpan, rowSpan, anchor]: Placement,
  options: OverlayWidget['options'],
): OverlayWidget => ({
  id,
  type: OverlayWidgetType.capability,
  column,
  row,
  columnSpan,
  rowSpan,
  anchor,
  options,
});

const reading = (sourceId: string, label: string): OverlayWidget['options'] => ({
  sourceId,
  sourceKind: 'reading',
  label,
  display: 'text',
});

const action = (sourceId: string, label: string): OverlayWidget['options'] => ({
  sourceId,
  sourceKind: 'action',
  label,
  display: 'button',
});

/* oxlint-disable no-magic-numbers -- grid coordinates are the data itself */
const RIGHT_COLUMN_READINGS: readonly [id: string, sourceId: string, label: string][] = [
  ['battery-voltage', 'rov.batteryVoltage', 'Battery'],
  ['poe-type', 'rov.poeType', 'PoE'],
  ['hull-temperature', 'rov.hullTemperature', 'Hull temp'],
  ['hull-humidity', 'rov.hullHumidity', 'Hull humidity'],
  ['soc-temperature', 'rov.socTemperature', 'SoC temp'],
];

export const createMainboardOverlayWidgets = (): OverlayWidget[] => [
  capability('esc-power', [1, 12, 24, 2, OverlayAnchor.left], reading('rov.escPower', 'ESC power')),
  capability(
    'esc-power-on',
    [1, 14, 12, 4, OverlayAnchor.left],
    action('rov.escPower.on', 'ESC on'),
  ),
  capability(
    'esc-power-off',
    [1, 18, 12, 4, OverlayAnchor.left],
    action('rov.escPower.off', 'ESC off'),
  ),
  capability(
    'charger-state',
    [41, 1, 24, 2, OverlayAnchor.topRight],
    reading('rov.chargerState', 'Charger state'),
  ),
  ...RIGHT_COLUMN_READINGS.map(([id, sourceId, label], index) =>
    capability(id, [41, 3 + 2 * index, 24, 2, OverlayAnchor.right], reading(sourceId, label)),
  ),
];
/* oxlint-enable no-magic-numbers */
