// Mainboard: follows the ROV through a CM5 software install or rollback.
// Each poll is a pure step through the install, the reboot and the reconnect.
// The ROV reports the attempt under the request id the app sent with it.
// After the reboot the booted system (deviceInfo.systemPath) decides.
import type { SoftwareUpdate } from '@/stores/rovStatus';

import * as m from '@/paraglide/messages';

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const RESTART_TIMEOUT_MINUTES = 10;
const START_TIMEOUT_SECONDS = 30;
// After the ROV reboots, how long it may take to come back with the new image.
export const RESTART_TIMEOUT_MS = RESTART_TIMEOUT_MINUTES * SECONDS_PER_MINUTE * MS_PER_SECOND;
// How long the ROV may take to report the attempt (or why it refused it).
export const START_TIMEOUT_MS = START_TIMEOUT_SECONDS * MS_PER_SECOND;

export type RestartTarget = {
  // The image version the ROV should report, null for a rollback to an unknown one.
  version: string | null;
  // The uploaded system's store path; null for a rollback.
  systemPath: string | null;
};

export type RestartWatch = {
  requestId: string;
  targetVersion: string | null;
  targetSystemPath: string | null;
  fromVersion: string | null;
  fromSystemPath: string | null;
  startedAt: number;
  // The ROV reported this attempt since the watch began.
  seen: boolean;
  // The connection dropped since the ROV last reported this attempt running.
  disconnected: boolean;
  // When the ROV began rebooting, stopped running the attempt or dropped the connection.
  restartAt: number | null;
};

export type RestartSnapshot = {
  connected: boolean;
  // Set once deviceInfo arrives on this connection; until then imageVersion is stale.
  deviceInfoReported: boolean;
  softwareUpdate: SoftwareUpdate | null;
  imageVersion: string | null;
  // The booted system's store path; null when the ROV does not report one.
  systemPath: string | null;
  now: number;
};

export type RestartVerdict =
  | { state: 'waiting' }
  | { state: 'succeeded' }
  | { state: 'failed'; error: string };

const WAITING: RestartVerdict = { state: 'waiting' };
const SUCCEEDED: RestartVerdict = { state: 'succeeded' };

export const startRestartWatch = (
  requestId: string,
  target: RestartTarget,
  snapshot: RestartSnapshot,
): RestartWatch => ({
  requestId,
  targetVersion: target.version,
  targetSystemPath: target.systemPath,
  fromVersion: snapshot.imageVersion,
  fromSystemPath: snapshot.systemPath,
  startedAt: snapshot.now,
  seen: false,
  disconnected: false,
  restartAt: null,
});

// The ROV's state of this attempt, if it reports it.
export const ownUpdate = (
  requestId: string,
  update: SoftwareUpdate | null,
): SoftwareUpdate | null => (update && update.requestId === requestId ? update : null);

const stillRuns = (version: string | null): RestartVerdict => ({
  state: 'failed',
  error: m.rov_update_status_still_running({ version: version ?? m.common_not_available() }),
});

const didNotStart = (): RestartVerdict => ({
  state: 'failed',
  error: m.rov_update_status_rov_did_not_start(),
});

// An install succeeds when the ROV booted the uploaded system.
// A rollback succeeds when it booted another system that runs the previous version, if known.
// Without a system reported before the rollback, another version counts as another system.
const runsTarget = (watch: RestartWatch, snapshot: RestartSnapshot): boolean => {
  if (watch.targetSystemPath !== null) {
    return snapshot.systemPath === watch.targetSystemPath;
  }
  const changed =
    watch.fromSystemPath === null
      ? snapshot.imageVersion !== watch.fromVersion
      : snapshot.systemPath !== watch.fromSystemPath;
  return changed && (watch.targetVersion === null || snapshot.imageVersion === watch.targetVersion);
};

const track = (watch: RestartWatch, snapshot: RestartSnapshot): RestartWatch => {
  if (!snapshot.connected) {
    return { ...watch, disconnected: true, restartAt: watch.restartAt ?? snapshot.now };
  }
  const own = ownUpdate(watch.requestId, snapshot.softwareUpdate);
  if (!own) {
    return watch;
  }
  return {
    ...watch,
    seen: true,
    // Still the process that runs the attempt, perhaps after a tether glitch.
    disconnected: watch.disconnected && !own.active,
    restartAt: own.active && own.phase !== 'rebooting' ? null : (watch.restartAt ?? snapshot.now),
  };
};

const judgeReconnect = (watch: RestartWatch, snapshot: RestartSnapshot): RestartVerdict => {
  if (!snapshot.deviceInfoReported) {
    return WAITING;
  }
  return runsTarget(watch, snapshot) ? SUCCEEDED : stillRuns(snapshot.imageVersion);
};

const judge = (watch: RestartWatch, snapshot: RestartSnapshot): RestartVerdict => {
  const update = snapshot.softwareUpdate;
  const own = ownUpdate(watch.requestId, update);
  if (own && own.phase === 'failed') {
    return own.error === null ? didNotStart() : { state: 'failed', error: own.error };
  }
  // Also an update the ROV adopted after a service restart without its request id.
  if (!snapshot.connected || (update && update.active)) {
    return WAITING;
  }
  if (watch.disconnected) {
    return judgeReconnect(watch, snapshot);
  }
  return !watch.seen && snapshot.now - watch.startedAt > START_TIMEOUT_MS ? didNotStart() : WAITING;
};

export const stepRestartWatch = (
  previous: RestartWatch,
  snapshot: RestartSnapshot,
): { watch: RestartWatch; verdict: RestartVerdict } => {
  const watch = track(previous, snapshot);
  const verdict = judge(watch, snapshot);
  const timedOut = watch.restartAt !== null && snapshot.now - watch.restartAt > RESTART_TIMEOUT_MS;
  if (verdict.state === 'waiting' && timedOut) {
    return {
      watch,
      verdict: stillRuns(
        snapshot.connected && snapshot.deviceInfoReported
          ? snapshot.imageVersion
          : watch.fromVersion,
      ),
    };
  }
  return { watch, verdict };
};

export type CancelStep = 'waiting' | 'resume' | 'ended';

// After a cancel the ROV may still have received the whole upload.
// Resume once it reports the attempt past receiving under its request id.
// Stop once it reports the attempt ended, or after START_TIMEOUT_MS.
export const stepCancelWatch = (
  requestId: string,
  cancelledAt: number,
  snapshot: RestartSnapshot,
): CancelStep => {
  const own = ownUpdate(requestId, snapshot.softwareUpdate);
  if (own && own.active && own.phase !== 'receiving') {
    return 'resume';
  }
  if (own && !own.active) {
    return 'ended';
  }
  return snapshot.now - cancelledAt > START_TIMEOUT_MS ? 'ended' : 'waiting';
};
