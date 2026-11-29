// Mainboard: CM5 software update over the tether, with rollback.
// The app downloads and uploads the release, and the ROV installs it and reboots.
// The app then waits for the ROV to come back running the uploaded system.
// Each attempt carries a random request id; the ROV reports its state under it.
// Cancel is offered until the last chunk of the upload has gone to the ROV.
import { invoke } from '@tauri-apps/api/core';
import { createStore, produce } from 'solid-js/store';

import type { VersionEntryState } from '@/stores/sdFlash';

import { logError } from '@/lib/log';
import {
  ownUpdate,
  startRestartWatch,
  stepCancelWatch,
  stepRestartWatch,
  type RestartSnapshot,
  type RestartWatch,
} from '@/lib/rovUpdateWatch';
import { capabilityStore } from '@/stores/capabilities';
import { rovStatusStore, type SoftwareUpdate } from '@/stores/rovStatus';
import { createListener } from '@/tauri/core';
import { manifestUrlForRelease } from '@/tauri/sdFlash';

const UPLOAD_PROGRESS_EVENT = 'rov_update_progress';
// The release download reports here, keyed by the request id.
const DOWNLOAD_PROGRESS_EVENT = 'firmware_download_progress';
const SOFTWARE_UPDATE_READING = 'rov.softwareUpdate';
const DEVICE_INFO_READING = 'rov.deviceInfo';
const WATCH_INTERVAL_MS = 1000;
const PERCENT_FULL = 100;
const REQUEST_ID_BYTES = 16;
const HEX_RADIX = 16;
const HEX_DIGITS = 2;
const [UNSET]: undefined[] = [];

export type RovUpdateAction = 'install' | 'rollback';
export type RovUpdateStage =
  | 'idle'
  | 'downloading'
  | 'uploading'
  // The whole archive has gone to the ROV; it can no longer be cancelled.
  | 'sent'
  | 'installing'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

type RovUpdateState = {
  stage: RovUpdateStage;
  action: RovUpdateAction | null;
  requestId: string | null;
  targetVersion: string | null;
  percent: number;
  error: string | null;
};

type DownloadProgressPayload = { version: string; phase: string; percent: number };
type UploadProgressPayload = { requestId: string; percent: number; sent: boolean };
// The result of rov_software_update_install.
type InstalledUpdate = { version: string; storePath: string };

const idleState: RovUpdateState = {
  stage: 'idle',
  action: null,
  requestId: null,
  targetVersion: null,
  percent: 0,
  error: null,
};

const [rovUpdateStore, setRovUpdateStoreInternal] = createStore<RovUpdateState>({ ...idleState });

const setRovUpdateState = (value: Partial<RovUpdateState>): void => {
  setRovUpdateStoreInternal(
    produce((state) => {
      Object.assign(state, value);
    }),
  );
};

export { rovUpdateStore };

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const newRequestId = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(REQUEST_ID_BYTES)), (byte) =>
    byte.toString(HEX_RADIX).padStart(HEX_DIGITS, '0'),
  ).join('');

// The reading resets on disconnect, so an older image after a rollback reports none.
export const currentSoftwareUpdate = (): SoftwareUpdate | null =>
  SOFTWARE_UPDATE_READING in capabilityStore.samples
    ? (rovStatusStore.softwareUpdate ?? null)
    : null;

export const isRovUpdateSupported = (): boolean =>
  capabilityStore.connected &&
  capabilityStore.catalog.readings.some((reading) => reading.id === SOFTWARE_UPDATE_READING);

export const canCancelRovUpdate = (): boolean =>
  rovUpdateStore.stage === 'downloading' || rovUpdateStore.stage === 'uploading';

export const isRovUpdateBusy = (): boolean => {
  const update = currentSoftwareUpdate();
  return (
    canCancelRovUpdate() ||
    rovUpdateStore.stage === 'sent' ||
    rovUpdateStore.stage === 'installing' ||
    (update ? update.active : false)
  );
};

const isCurrent = (requestId: string): boolean => rovUpdateStore.requestId === requestId;

const takeSnapshot = (): RestartSnapshot => ({
  connected: capabilityStore.connected,
  deviceInfoReported: DEVICE_INFO_READING in capabilityStore.samples,
  softwareUpdate: currentSoftwareUpdate(),
  imageVersion: rovStatusStore.deviceInfo.imageVersion ?? null,
  systemPath: rovStatusStore.deviceInfo.systemPath ?? null,
  now: Date.now(),
});

let watchTimer: ReturnType<typeof setInterval> | undefined = UNSET;

const stopWatching = (): void => {
  clearInterval(watchTimer);
  watchTimer = UNSET;
};

const fail = (error: string): void => {
  stopWatching();
  setRovUpdateState({ stage: 'failed', error });
};

const watchRestart = (initial: RestartWatch): void => {
  stopWatching();
  let watch = initial;
  watchTimer = setInterval(() => {
    const step = stepRestartWatch(watch, takeSnapshot());
    ({ watch } = step);
    if (step.verdict.state === 'succeeded') {
      stopWatching();
      setRovUpdateState({ stage: 'succeeded' });
    } else if (step.verdict.state === 'failed') {
      fail(step.verdict.error);
    }
  }, WATCH_INTERVAL_MS);
};

// After a cancel the ROV may still install what it received: follow it then.
// The cancel lost if the stage went back to 'sent'; the install's error stands then.
const followCancelled = (requestId: string, error: unknown): void => {
  stopWatching();
  const cancelledAt = Date.now();
  watchTimer = setInterval(() => {
    const snapshot = takeSnapshot();
    const step = stepCancelWatch(requestId, cancelledAt, snapshot);
    if (step === 'resume') {
      setRovUpdateState({ stage: 'installing', percent: PERCENT_FULL });
      const target = { version: rovUpdateStore.targetVersion, systemPath: null };
      watchRestart(startRestartWatch(requestId, target, snapshot));
    } else if (step === 'ended') {
      stopWatching();
      if (rovUpdateStore.stage !== 'cancelled') {
        const own = ownUpdate(requestId, snapshot.softwareUpdate);
        fail(own && own.error !== null ? own.error : errorMessage(error));
      }
    }
  }, WATCH_INTERVAL_MS);
};

// Returns the new attempt's request id, or null while an update runs.
const begin = (action: RovUpdateAction, targetVersion: string | null): string | null => {
  if (isRovUpdateBusy()) {
    return null;
  }
  stopWatching();
  const requestId = newRequestId();
  setRovUpdateState({
    ...idleState,
    stage: action === 'install' ? 'downloading' : 'installing',
    action,
    requestId,
    targetVersion,
  });
  return requestId;
};

export const setupRovUpdateProgressListener = (): Promise<() => void> =>
  Promise.all([
    createListener<DownloadProgressPayload>(
      DOWNLOAD_PROGRESS_EVENT,
      (payload) => {
        if (
          payload.phase === 'downloading' &&
          rovUpdateStore.stage === 'downloading' &&
          isCurrent(payload.version)
        ) {
          setRovUpdateState({ percent: payload.percent });
        }
      },
      { warnOnly: true },
    ),
    createListener<UploadProgressPayload>(
      UPLOAD_PROGRESS_EVENT,
      (payload) => {
        if (canCancelRovUpdate() && isCurrent(payload.requestId)) {
          setRovUpdateState({
            stage: payload.sent ? 'sent' : 'uploading',
            percent: payload.percent,
          });
        }
      },
      { warnOnly: true },
    ),
  ]).then((unlisteners) => (): void => {
    for (const unlisten of unlisteners) {
      unlisten();
    }
  });

export const installRovSoftwareUpdate = (entry: VersionEntryState): Promise<void> => {
  const requestId = begin('install', entry.version);
  if (requestId === null) {
    return Promise.resolve();
  }
  return invoke<InstalledUpdate>('rov_software_update_install', {
    manifestUrl: manifestUrlForRelease(entry),
    requestId,
  })
    .then(({ version, storePath }) => {
      // Also after a late cancel: the ROV has the whole upload and installs it.
      if (isCurrent(requestId)) {
        setRovUpdateState({ stage: 'installing', targetVersion: version, percent: PERCENT_FULL });
        const target = { version, systemPath: storePath };
        watchRestart(startRestartWatch(requestId, target, takeSnapshot()));
      }
    })
    .catch((error: unknown) => {
      if (!isCurrent(requestId)) {
        return;
      }
      if (rovUpdateStore.stage === 'cancelled') {
        followCancelled(requestId, error);
        return;
      }
      logError('Software update over the tether failed:', error);
      // The ROV's own reason, when it reported one for this attempt.
      const own = ownUpdate(requestId, currentSoftwareUpdate());
      fail(own && own.phase === 'failed' && own.error !== null ? own.error : errorMessage(error));
    });
};

export const rollbackRovSoftwareUpdate = (): Promise<void> => {
  const target = rovStatusStore.deviceInfo.previousImageVersion ?? null;
  const requestId = begin('rollback', target);
  if (requestId === null) {
    return Promise.resolve();
  }
  const watch = startRestartWatch(requestId, { version: target, systemPath: null }, takeSnapshot());
  return invoke<undefined>('rov_software_update_rollback', { requestId })
    .then(() => {
      if (isCurrent(requestId)) {
        watchRestart(watch);
      }
    })
    .catch((error: unknown) => {
      if (isCurrent(requestId)) {
        logError('Software rollback failed:', error);
        fail(errorMessage(error));
      }
    });
};

// Stops the download or upload; the ROV fails the attempt when the upload closes.
// Too late once the last chunk has gone: the app then waits for the ROV again.
export const cancelRovSoftwareUpdate = (): Promise<void> => {
  const { requestId } = rovUpdateStore;
  if (!canCancelRovUpdate() || requestId === null) {
    return Promise.resolve();
  }
  setRovUpdateState({ stage: 'cancelled' });
  return invoke<boolean>('rov_software_update_cancel')
    .then((cancelled) => {
      if (!cancelled && isCurrent(requestId) && rovUpdateStore.stage === 'cancelled') {
        setRovUpdateState({ stage: 'sent', percent: PERCENT_FULL });
      }
    })
    .catch((error: unknown) => {
      logError('Cancelling the software update failed:', error);
    });
};

export const resetRovUpdate = (): void => {
  stopWatching();
  setRovUpdateState({ ...idleState });
};
