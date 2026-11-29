import { createStore, reconcile } from 'solid-js/store';

type SystemHealth = {
  imuHealthy: boolean;
  pressureSensorHealthy: boolean;
  mcuHealthy: boolean;
};

type EscFirmwareVersions = [
  string | null,
  string | null,
  string | null,
  string | null,
  string | null,
  string | null,
  string | null,
  string | null,
];

type DeviceInfo = {
  mcuFirmwareVersion: string;
  mcuFirmwareVersionStatus: 'querying' | 'reported' | 'notReported';
  escFirmwareVersions: EscFirmwareVersions;
  escFirmwareVersionStatus: 'discovering' | 'reported' | 'notReported';
  // Mainboard: the exact image release (1.2.0-mb.1); older images leave it out.
  imageVersion?: string | null | undefined;
  // Mainboard: the image of the generation a rollback boots; older images leave both out.
  previousImageVersion?: string | null | undefined;
  rollbackAvailable?: boolean | undefined;
  // Mainboard: the booted system's store path, which decides a tether update; null if unknown.
  systemPath?: string | null | undefined;
};

// Mainboard: the ROV's side of a CM5 software update over the tether.
type SoftwareUpdatePhase =
  | 'idle'
  | 'receiving'
  | 'verifying'
  | 'importing'
  | 'installing'
  | 'rebooting'
  | 'failed';

type SoftwareUpdate = {
  active: boolean;
  phase: SoftwareUpdatePhase;
  // The app's id of the attempt; null while idle.
  requestId: string | null;
  error: string | null;
};

type EscFirmwareUpdate = {
  active: boolean;
  stage:
    | 'idle'
    | 'preflight'
    | 'uploading'
    | 'programming'
    | 'awaitingTelemetry'
    | 'succeeded'
    | 'unconfirmed'
    | 'versionMismatch'
    | 'failed';
  progress: number;
  currentEsc: number | null;
  targetVersion: string | null;
  error: string | null;
  recoveryRequired: boolean;
};

const isEscFirmwareUpdatePending = (
  update: Pick<EscFirmwareUpdate, 'active' | 'recoveryRequired' | 'stage'>,
): boolean => update.active || update.recoveryRequired || update.stage === 'awaitingTelemetry';

type RovStatus = {
  autoStabilization: boolean;
  depthHold: boolean;
  batteryPercentage: number;
  currentDraw: number | null;
  piUndervoltage: boolean;
  thrusterControlReady: boolean;
  thrusterProtocolState: 'disconnected' | 'synchronizing' | 'applying' | 'ready' | 'failed';
  thrusterProtocolError: string | null;
  health: SystemHealth;
  deviceInfo: DeviceInfo;
  escFirmwareUpdate: EscFirmwareUpdate;
  // Mainboard: absent on images that cannot be updated over the tether.
  softwareUpdate?: SoftwareUpdate | undefined;
};

const defaultDeviceInfo: DeviceInfo = {
  mcuFirmwareVersion: '',
  mcuFirmwareVersionStatus: 'querying',
  escFirmwareVersions: [null, null, null, null, null, null, null, null],
  escFirmwareVersionStatus: 'discovering',
};

const defaultEscFirmwareUpdate: EscFirmwareUpdate = {
  active: false,
  stage: 'idle',
  progress: 0,
  currentEsc: null,
  targetVersion: null,
  error: null,
  recoveryRequired: false,
};

const [rovStatusStore, setRovStatusStoreInternal] = createStore<RovStatus>({
  autoStabilization: false,
  depthHold: false,
  batteryPercentage: 0,
  currentDraw: null,
  piUndervoltage: false,
  thrusterControlReady: false,
  thrusterProtocolState: 'disconnected',
  thrusterProtocolError: null,
  deviceInfo: defaultDeviceInfo,
  escFirmwareUpdate: defaultEscFirmwareUpdate,
  health: {
    imuHealthy: false,
    pressureSensorHealthy: false,
    mcuHealthy: false,
  },
});

const setRovStatusStore = (value: RovStatus): void => {
  setRovStatusStoreInternal(reconcile(value));
};

const setAutoStabilizationOptimistic = (value: boolean): void => {
  setRovStatusStoreInternal('autoStabilization', value);
};

const setDepthHoldOptimistic = (value: boolean): void => {
  setRovStatusStoreInternal('depthHold', value);
};

export {
  rovStatusStore,
  isEscFirmwareUpdatePending,
  setAutoStabilizationOptimistic,
  setDepthHoldOptimistic,
  setRovStatusStore,
  type DeviceInfo,
  type EscFirmwareVersions,
  type EscFirmwareUpdate,
  type RovStatus,
  type SoftwareUpdate,
  type SoftwareUpdatePhase,
  type SystemHealth,
};
