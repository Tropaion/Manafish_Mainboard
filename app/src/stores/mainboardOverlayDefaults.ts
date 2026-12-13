import { OverlayAnchor, OverlayWidgetType, type OverlayWidget } from '@/stores/overlayTypes';

/*
 * Mainboard: default capability widgets for the readings of the mainboard
 * service (software/src/rov_firmware). They render as compact readouts
 * (features/overlay/MainboardReading.tsx): ESC power, which toggles when
 * clicked, alone at the top centre, and two columns at the top right: power
 * (battery, charger, PoE, charger temperature) and hull (temperature, humidity, pressure, SoC temperature). 10x2 is a supported text
 * footprint (overlayWidgetSizes.ts), the size of the built-in readouts.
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

/* oxlint-disable no-magic-numbers -- grid coordinates are the data itself */
const COLUMNS: readonly (readonly [id: string, sourceId: string, label: string])[][] = [
  [
    ['battery-voltage', 'rov.batteryVoltage', 'Battery voltage'],
    ['charger-state', 'rov.chargerState', 'Charger state'],
    ['poe-type', 'rov.poeType', 'PoE'],
    ['charger-temperature', 'rov.chargerTemperature', 'Charger temperature'],
  ],
  [
    ['hull-temperature', 'rov.hullTemperature', 'Hull temperature'],
    ['hull-humidity', 'rov.hullHumidity', 'Hull humidity'],
    ['hull-pressure', 'rov.hullPressure', 'Hull pressure'],
    ['soc-temperature', 'rov.socTemperature', 'SoC temperature'],
  ],
];

export const createMainboardOverlayWidgets = (): OverlayWidget[] => [
  capability('esc-power', [28, 1, 10, 2, OverlayAnchor.top], reading('rov.escPower', 'ESC power')),
  ...COLUMNS.flatMap((column, columnIndex) =>
    column.map(([id, sourceId, label], index) =>
      capability(
        id,
        [45 + 10 * columnIndex, 1 + 2 * index, 10, 2, OverlayAnchor.topRight],
        reading(sourceId, label),
      ),
    ),
  ),
];
/* oxlint-enable no-magic-numbers */
