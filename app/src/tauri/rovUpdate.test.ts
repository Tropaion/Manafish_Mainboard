/* oxlint-disable no-magic-numbers, max-lines -- explicit progress values and poll times; one mocked harness for the whole update flow */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { SoftwareUpdate } from '@/stores/rovStatus';

type Mocks = {
  invoke: Mock<(command: string, args?: Record<string, unknown>) => Promise<unknown>>;
  listeners: Record<string, ((payload: unknown) => void)[]>;
  capabilities: {
    connected: boolean;
    catalog: { readings: { id: string }[] };
    samples: Record<string, unknown>;
  };
  status: {
    softwareUpdate: SoftwareUpdate | null;
    deviceInfo: {
      imageVersion: string | null;
      previousImageVersion: string | null;
      systemPath: string | null;
    };
  };
};

const mocks = vi.hoisted((): Mocks => ({
  invoke: vi.fn(),
  listeners: {},
  capabilities: {
    connected: true,
    catalog: { readings: [{ id: 'rov.softwareUpdate' }] },
    samples: {},
  },
  status: {
    softwareUpdate: null,
    deviceInfo: { imageVersion: null, previousImageVersion: null, systemPath: null },
  },
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@/lib/log', () => ({ logError: vi.fn() }));
vi.mock('@/paraglide/messages', () => ({
  common_not_available: (): string => 'N/A',
  rov_update_status_still_running: ({ version }: { version: string }): string =>
    `ROV still runs ${version}`,
  rov_update_status_rov_did_not_start: (): string => 'The ROV did not start the update.',
}));
vi.mock('@/stores/capabilities', () => ({ capabilityStore: mocks.capabilities }));
vi.mock('@/stores/rovStatus', () => ({ rovStatusStore: mocks.status }));
vi.mock('@/tauri/core', () => ({
  createListener: (event: string, handler: (payload: unknown) => void): Promise<() => void> => {
    (mocks.listeners[event] ??= []).push(handler);
    return Promise.resolve(vi.fn());
  },
}));
vi.mock('@/tauri/sdFlash', () => ({
  manifestUrlForRelease: ({ tag, version }: { tag: string; version: string }): string =>
    `https://example.invalid/${tag}/cm5-mainboard-${version}.json`,
}));

import {
  canCancelRovUpdate,
  cancelRovSoftwareUpdate,
  installRovSoftwareUpdate,
  isRovUpdateBusy,
  newRequestId,
  resetRovUpdate,
  rollbackRovSoftwareUpdate,
  rovUpdateStore,
  setupRovUpdateProgressListener,
} from '@/tauri/rovUpdate';

const ENTRY = {
  version: '1.2.0-mb.2',
  tag: 'software-v1.2.0-mb.2',
  publishedAt: '2026-11-29T00:00:00Z',
  prerelease: false,
  legacy: false,
};
const POLL_MS = 1000;
// The system each image version boots in these tests.
const systemOf = (version: string): string =>
  `/nix/store/${version.replaceAll(/[^0-9]/gu, '').padEnd(32, '0')}-nixos-system-manafish-26.05`;
const INSTALLED = { version: '1.2.0-mb.2', storePath: systemOf('1.2.0-mb.2') };

const requestId = (): string => rovUpdateStore.requestId ?? '';

const rovPhase = (phase: SoftwareUpdate['phase'], error: string | null = null): SoftwareUpdate => ({
  active: phase !== 'idle' && phase !== 'failed',
  phase,
  requestId: phase === 'idle' ? null : requestId(),
  error,
});

const emit = (event: string, payload: unknown): void => {
  for (const handler of mocks.listeners[event] ?? []) {
    handler(payload);
  }
};

const comeBack = (imageVersion: string, systemPath = systemOf(imageVersion)): void => {
  mocks.capabilities.connected = true;
  mocks.capabilities.samples = { 'rov.softwareUpdate': {}, 'rov.deviceInfo': {} };
  mocks.status.softwareUpdate = rovPhase('idle');
  mocks.status.deviceInfo.imageVersion = imageVersion;
  mocks.status.deviceInfo.systemPath = systemPath;
  vi.advanceTimersByTime(POLL_MS);
};

const reboot = (): void => {
  mocks.status.softwareUpdate = rovPhase('rebooting');
  vi.advanceTimersByTime(POLL_MS);
  mocks.capabilities.connected = false;
  mocks.capabilities.samples = {};
  vi.advanceTimersByTime(POLL_MS);
};

type PendingCommand = { resolve: (value: unknown) => void; reject: (error: string) => void };

// A Tauri command that stays pending until the test ends it.
const pendingCommand = (): PendingCommand => {
  const control: PendingCommand = { resolve: vi.fn(), reject: vi.fn() };
  mocks.invoke.mockReturnValueOnce(
    new Promise((resolve, reject) => {
      control.resolve = resolve;
      control.reject = reject;
    }),
  );
  return control;
};

const acceptInstall = (): void => {
  mocks.invoke.mockImplementation((): Promise<typeof INSTALLED> => {
    mocks.status.softwareUpdate = rovPhase('verifying');
    return Promise.resolve(INSTALLED);
  });
};

type CancelledUpload = { install: PendingCommand; done: Promise<void> };

// Cancels an upload at 99 %; the cancel command answers `cancelled`.
const cancelUpload = (cancelled: boolean): Promise<CancelledUpload> => {
  const install = pendingCommand();
  mocks.invoke.mockResolvedValueOnce(cancelled);
  const done = installRovSoftwareUpdate(ENTRY);
  emit('rov_update_progress', { requestId: requestId(), percent: 99, sent: false });
  return cancelRovSoftwareUpdate().then(() => ({ install, done }));
};

const stillRuns = (version: string): [string, string] => ['failed', `ROV still runs ${version}`];

beforeEach(() => {
  vi.useFakeTimers();
  mocks.invoke.mockReset();
  mocks.listeners = {};
  comeBack('1.2.0-mb.1');
  mocks.status.deviceInfo.previousImageVersion = '1.1.0-mb.3';
  resetRovUpdate();
  return setupRovUpdateProgressListener().then(vi.fn());
});

afterEach(() => {
  resetRovUpdate();
  vi.useRealTimers();
});

describe('software update over the tether', () => {
  it('uses a random 32 hex character request id', () => {
    expect(newRequestId()).toMatch(/^[0-9a-f]{32}$/u);
    expect(newRequestId()).not.toBe(newRequestId());
  });

  it('sends its request id and follows only its own progress', () => {
    pendingCommand();
    installRovSoftwareUpdate(ENTRY).catch(vi.fn());
    expect(mocks.invoke).toHaveBeenCalledWith('rov_software_update_install', {
      manifestUrl: 'https://example.invalid/software-v1.2.0-mb.2/cm5-mainboard-1.2.0-mb.2.json',
      requestId: requestId(),
    });
    emit('firmware_download_progress', { version: '1.2.0-mb.2', phase: 'downloading', percent: 9 });
    emit('firmware_download_progress', { version: requestId(), phase: 'downloading', percent: 40 });
    expect([rovUpdateStore.stage, rovUpdateStore.percent]).toEqual(['downloading', 40]);
    emit('rov_update_progress', { requestId: requestId(), percent: 70, sent: false });
    expect([rovUpdateStore.stage, rovUpdateStore.percent]).toEqual(['uploading', 70]);
  });

  it('waits for the ROV to come back with the new image', () => {
    acceptInstall();
    return installRovSoftwareUpdate(ENTRY).then(() => {
      expect(rovUpdateStore.stage).toBe('installing');
      reboot();
      vi.advanceTimersByTime(30 * POLL_MS);
      expect(rovUpdateStore.stage).toBe('installing');
      comeBack('1.2.0-mb.2');
      expect(rovUpdateStore.stage).toBe('succeeded');
    });
  });

  it('fails when the ROV boots another system with the same version', () => {
    acceptInstall();
    return installRovSoftwareUpdate(ENTRY).then(() => {
      reboot();
      comeBack('1.2.0-mb.2', systemOf('1.2.0-mb.1'));
      expect([rovUpdateStore.stage, rovUpdateStore.error]).toEqual(stillRuns('1.2.0-mb.2'));
    });
  });
});

describe('cancelling a software update', () => {
  it('stops offering Cancel once the last chunk has gone to the ROV', () => {
    pendingCommand();
    installRovSoftwareUpdate(ENTRY).catch(vi.fn());
    emit('rov_update_progress', { requestId: requestId(), percent: 99, sent: false });
    expect(canCancelRovUpdate()).toBe(true);
    emit('rov_update_progress', { requestId: requestId(), percent: 100, sent: true });
    expect([rovUpdateStore.stage, canCancelRovUpdate(), isRovUpdateBusy()]).toEqual([
      'sent',
      false,
      true,
    ]);
    return cancelRovSoftwareUpdate().then(() => {
      expect(mocks.invoke).not.toHaveBeenCalledWith('rov_software_update_cancel');
      expect(rovUpdateStore.stage).toBe('sent');
    });
  });
});

describe('after cancelling a software update', () => {
  it('reports a cancelled upload as cancelled', () =>
    cancelUpload(true)
      .then(({ install, done }) => {
        expect(mocks.invoke).toHaveBeenLastCalledWith('rov_software_update_cancel');
        install.reject('The software update was cancelled');
        return done;
      })
      .then(() => {
        mocks.status.softwareUpdate = rovPhase('failed', 'The upload ended early');
        vi.advanceTimersByTime(POLL_MS);
        expect(rovUpdateStore.stage).toBe('cancelled');
      }));

  it('follows the install again when the ROV got the whole upload after all', () =>
    cancelUpload(true)
      .then(({ install, done }) => {
        install.reject('The software update was cancelled');
        return done;
      })
      .then(() => {
        mocks.status.softwareUpdate = rovPhase('receiving');
        vi.advanceTimersByTime(POLL_MS);
        expect(rovUpdateStore.stage).toBe('cancelled');
        mocks.status.softwareUpdate = rovPhase('verifying');
        vi.advanceTimersByTime(POLL_MS);
        expect(rovUpdateStore.stage).toBe('installing');
        reboot();
        comeBack('1.2.0-mb.2');
        expect(rovUpdateStore.stage).toBe('succeeded');
      }));

  it('keeps following the install when Cancel came too late', () =>
    cancelUpload(false)
      .then(({ install, done }) => {
        expect(rovUpdateStore.stage).toBe('sent');
        mocks.status.softwareUpdate = rovPhase('verifying');
        install.resolve(INSTALLED);
        return done;
      })
      .then(() => {
        expect(rovUpdateStore.stage).toBe('installing');
      }));
});

describe('software update failures', () => {
  it('shows the ROV reason for this attempt, else the app error', () => {
    mocks.invoke.mockImplementationOnce((): Promise<string> => {
      mocks.status.softwareUpdate = rovPhase('failed', 'sha256 mismatch');
      return Promise.reject(new Error('The ROV refused the update: bad hash'));
    });
    return installRovSoftwareUpdate(ENTRY)
      .then(() => {
        expect(rovUpdateStore.error).toBe('sha256 mismatch');
        mocks.status.softwareUpdate = { ...rovPhase('failed', 'Old failure'), requestId: 'x' };
        mocks.invoke.mockRejectedValueOnce('The ROV refused the update: depth hold is active');
        return installRovSoftwareUpdate(ENTRY);
      })
      .then(() => {
        expect(rovUpdateStore.error).toBe('The ROV refused the update: depth hold is active');
      });
  });
});

describe('software rollback over the tether', () => {
  it('does not start while the ROV runs an update', () => {
    mocks.status.softwareUpdate = { ...rovPhase('importing'), requestId: 'b'.repeat(32) };
    // TetherUpdate disables both buttons with it.
    expect(isRovUpdateBusy()).toBe(true);
    return Promise.all([installRovSoftwareUpdate(ENTRY), rollbackRovSoftwareUpdate()]).then(() => {
      expect(mocks.invoke).not.toHaveBeenCalled();
    });
  });

  it('rolls back with its request id and reports the image the ROV still runs', () => {
    mocks.invoke.mockResolvedValue(null);
    return rollbackRovSoftwareUpdate().then(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('rov_software_update_rollback', {
        requestId: requestId(),
      });
      expect(rovUpdateStore.targetVersion).toBe('1.1.0-mb.3');
      mocks.status.softwareUpdate = rovPhase('installing');
      reboot();
      comeBack('1.2.0-mb.1');
      expect([rovUpdateStore.stage, rovUpdateStore.error]).toEqual(stillRuns('1.2.0-mb.1'));
    });
  });

  it('succeeds when the ROV boots another system with the previous version', () => {
    mocks.invoke.mockResolvedValue(null);
    return rollbackRovSoftwareUpdate().then(() => {
      mocks.status.softwareUpdate = rovPhase('installing');
      reboot();
      comeBack('1.1.0-mb.3');
      expect(rovUpdateStore.stage).toBe('succeeded');
    });
  });
});
