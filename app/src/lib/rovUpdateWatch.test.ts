/* oxlint-disable no-magic-numbers -- explicit poll times and versions */
import { describe, expect, it, vi } from 'vitest';

import type { SoftwareUpdate, SoftwareUpdatePhase } from '@/stores/rovStatus';

vi.mock('@/paraglide/messages', () => ({
  common_not_available: (): string => 'N/A',
  rov_update_status_still_running: ({ version }: { version: string }): string =>
    `ROV still runs ${version}`,
  rov_update_status_rov_did_not_start: (): string => 'The ROV did not start the update.',
}));

import {
  RESTART_TIMEOUT_MS,
  START_TIMEOUT_MS,
  startRestartWatch,
  stepCancelWatch,
  stepRestartWatch,
  type RestartSnapshot,
  type RestartVerdict,
  type RestartWatch,
} from '@/lib/rovUpdateWatch';

const OURS = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);
const SYSTEM_1 = `/nix/store/${'1'.repeat(32)}-nixos-system-manafish-26.05`;
const SYSTEM_2 = `/nix/store/${'2'.repeat(32)}-nixos-system-manafish-26.05`;
const SYSTEM_0 = `/nix/store/${'0'.repeat(32)}-nixos-system-manafish-26.05`;
// The system each image version boots in these tests.
const SYSTEMS: Record<string, string> = {
  '1.1.0-mb.3': SYSTEM_0,
  '1.2.0-mb.1': SYSTEM_1,
  '1.2.0-mb.2': SYSTEM_2,
};

const update = (
  phase: SoftwareUpdatePhase,
  error: string | null = null,
  requestId: string | null = OURS,
): SoftwareUpdate => ({
  active: phase !== 'idle' && phase !== 'failed',
  phase,
  requestId,
  error,
});

const connected = (
  now: number,
  softwareUpdate: SoftwareUpdate | null,
  imageVersion: string | null = '1.2.0-mb.1',
): RestartSnapshot => ({
  connected: true,
  deviceInfoReported: true,
  softwareUpdate,
  imageVersion,
  systemPath: imageVersion === null ? null : (SYSTEMS[imageVersion] ?? null),
  now,
});

// The same snapshot with another booted system.
const booting = (systemPath: string | null, snapshot: RestartSnapshot): RestartSnapshot => ({
  ...snapshot,
  systemPath,
});

const offline = (now: number): RestartSnapshot => ({
  connected: false,
  deviceInfoReported: false,
  softwareUpdate: null,
  imageVersion: '1.2.0-mb.1',
  systemPath: SYSTEM_1,
  now,
});

// Runs the snapshots in order and returns the first verdict that is not waiting.
const run = (watch: RestartWatch, snapshots: RestartSnapshot[]): RestartVerdict => {
  let current = watch;
  let verdict: RestartVerdict = { state: 'waiting' };
  for (const snapshot of snapshots) {
    ({ watch: current, verdict } = stepRestartWatch(current, snapshot));
    if (verdict.state !== 'waiting') {
      return verdict;
    }
  }
  return verdict;
};

const IDLE = update('idle', null, null);
const installWatch = (): RestartWatch =>
  startRestartWatch(
    OURS,
    { version: '1.2.0-mb.2', systemPath: SYSTEM_2 },
    connected(0, update('verifying')),
  );
const rollbackWatch = (version: string | null): RestartWatch =>
  startRestartWatch(OURS, { version, systemPath: null }, connected(0, IDLE, '1.2.0-mb.2'));

describe('waiting for the ROV after a software update', () => {
  it('succeeds once the ROV comes back with the new image', () => {
    const verdict = run(installWatch(), [
      connected(1000, update('importing')),
      connected(2000, update('rebooting')),
      offline(3000),
      // Connected again, but deviceInfo still holds the version from before.
      { ...connected(60_000, null), deviceInfoReported: false },
      connected(61_000, IDLE, '1.2.0-mb.2'),
    ]);
    expect(verdict).toEqual({ state: 'succeeded' });
  });

  it('reports the image the ROV still runs after its reboot', () => {
    const verdict = run(installWatch(), [
      connected(1000, update('rebooting')),
      offline(2000),
      connected(90_000, IDLE, '1.2.0-mb.1'),
    ]);
    expect(verdict).toEqual({ state: 'failed', error: 'ROV still runs 1.2.0-mb.1' });
  });

  it('reports the failure of this attempt but not of another one', () => {
    const other = run(installWatch(), [connected(1000, update('failed', 'Busy', OTHER))]);
    expect(other).toEqual({ state: 'waiting' });
    const own = run(installWatch(), [connected(1000, update('failed', 'Signature check failed'))]);
    expect(own).toEqual({ state: 'failed', error: 'Signature check failed' });
  });

  it('keeps waiting through a tether glitch and an adopted install', () => {
    const verdict = run(installWatch(), [
      offline(1000),
      connected(5000, update('importing')),
      // After a service restart the ROV may report the running install without the id.
      connected(6000, update('installing', null, null)),
      connected(7000, update('rebooting')),
      offline(8000),
      connected(60_000, IDLE, '1.2.0-mb.2'),
    ]);
    expect(verdict).toEqual({ state: 'succeeded' });
  });

  it('gives up when the ROV does not come back in time', () => {
    const reboot = [connected(1000, update('rebooting')), offline(2000)];
    const inTime = run(installWatch(), [...reboot, offline(1000 + RESTART_TIMEOUT_MS)]);
    expect(inTime).toEqual({ state: 'waiting' });
    const late = run(installWatch(), [...reboot, offline(1001 + RESTART_TIMEOUT_MS)]);
    expect(late).toEqual({ state: 'failed', error: 'ROV still runs 1.2.0-mb.1' });
  });
});

describe('judging the system after the reboot', () => {
  it('judges by the booted system, not only by the version', () => {
    const reboot = [connected(1000, update('rebooting')), offline(2000)];
    // Same version string, but not the uploaded system.
    const other = run(installWatch(), [
      ...reboot,
      booting(SYSTEM_1, connected(60_000, IDLE, '1.2.0-mb.2')),
    ]);
    expect(other).toEqual({ state: 'failed', error: 'ROV still runs 1.2.0-mb.2' });
    const unknown = run(installWatch(), [
      ...reboot,
      booting(null, connected(60_000, IDLE, '1.2.0-mb.2')),
    ]);
    expect(unknown).toEqual({ state: 'failed', error: 'ROV still runs 1.2.0-mb.2' });
  });
});

describe('starting a software update', () => {
  it('fails when the ROV never reports the attempt', () => {
    const watch = rollbackWatch('1.1.0-mb.3');
    expect(run(watch, [connected(START_TIMEOUT_MS, IDLE)])).toEqual({ state: 'waiting' });
    expect(run(watch, [connected(START_TIMEOUT_MS + 1, IDLE)])).toEqual({
      state: 'failed',
      error: 'The ROV did not start the update.',
    });
  });
});

describe('waiting for the ROV after a rollback', () => {
  it('accepts any other system when the previous version is unknown', () => {
    const watch = rollbackWatch(null);
    const older = run(watch, [
      connected(1000, update('installing')),
      offline(2000),
      connected(60_000, null, null),
    ]);
    expect(older).toEqual({ state: 'succeeded' });
    const same = run(watch, [offline(2000), connected(60_000, IDLE, '1.2.0-mb.2')]);
    expect(same).toEqual({ state: 'failed', error: 'ROV still runs 1.2.0-mb.2' });
  });

  it('needs another booted system that runs the previous version', () => {
    const watch = rollbackWatch('1.1.0-mb.3');
    const back = run(watch, [offline(2000), connected(60_000, IDLE, '1.1.0-mb.3')]);
    expect(back).toEqual({ state: 'succeeded' });
    // The system changed, but to a version that is not the previous one.
    const elsewhere = run(watch, [offline(2000), connected(60_000, IDLE, '1.2.0-mb.1')]);
    expect(elsewhere).toEqual({ state: 'failed', error: 'ROV still runs 1.2.0-mb.1' });
    // The version matches, but the ROV still boots the system it ran before.
    const unchanged = run(watch, [
      offline(2000),
      booting(SYSTEM_2, connected(60_000, IDLE, '1.1.0-mb.3')),
    ]);
    expect(unchanged).toEqual({ state: 'failed', error: 'ROV still runs 1.1.0-mb.3' });
  });
});

const step = (snapshot: RestartSnapshot): string => stepCancelWatch(OURS, 0, snapshot);

describe('after a cancel', () => {
  it('resumes once the ROV reports the attempt past receiving', () => {
    const receiving = connected(1000, update('receiving'));
    const another = connected(1000, update('verifying', null, OTHER));
    const verifying = connected(1000, update('verifying'));
    expect([step(receiving), step(offline(1000)), step(another)]).toEqual([
      'waiting',
      'waiting',
      'waiting',
    ]);
    expect(step(verifying)).toBe('resume');
  });

  it('ends when the ROV ends the attempt or never reports it', () => {
    const ended = connected(1000, update('failed', 'The upload ended early'));
    const inTime = connected(START_TIMEOUT_MS, IDLE);
    const late = connected(START_TIMEOUT_MS + 1, IDLE);
    expect([step(ended), step(inTime), step(late)]).toEqual(['ended', 'waiting', 'ended']);
  });
});
