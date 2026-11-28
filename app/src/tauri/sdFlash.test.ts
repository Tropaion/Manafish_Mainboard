import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('@manafishrov/ui/toaster', () => ({ toast: { create: vi.fn() } }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));
vi.mock('@/lib/log', () => ({ logError: vi.fn() }));
vi.mock('@/paraglide/messages', () => ({
  sd_flash_flash_status_cancelled: (): string => 'Cancelled',
}));

import { sdFlashStore } from '@/stores/sdFlash';
import { loadFirmwareVersions, manifestUrlForRelease } from '@/tauri/sdFlash';

const RELEASES_URL = 'https://github.com/Tropaion/Manafish_Mainboard/releases/download';

describe('software image releases', () => {
  beforeEach(() => {
    mocks.invoke.mockReset();
  });

  it('builds manifest URLs from the release tag and version', () => {
    expect(manifestUrlForRelease({ tag: 'software-v1.2.0-mb.1', version: '1.2.0-mb.1' })).toBe(
      `${RELEASES_URL}/software-v1.2.0-mb.1/cm5-mainboard-1.2.0-mb.1.json`,
    );
    expect(
      manifestUrlForRelease({ tag: 'software-v1.2.0-rc.3-mb.1', version: '1.2.0-rc.3-mb.1' }),
    ).toBe(`${RELEASES_URL}/software-v1.2.0-rc.3-mb.1/cm5-mainboard-1.2.0-rc.3-mb.1.json`);
  });

  it('lists the releases of this repository without a legacy release', () => {
    mocks.invoke.mockResolvedValue([
      {
        version: '1.2.0-mb.1',
        tag: 'software-v1.2.0-mb.1',
        publishedAt: '2026-12-01T00:00:00Z',
        prerelease: false,
        legacy: false,
      },
    ]);

    return loadFirmwareVersions().then(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('list_firmware_releases', {
        payload: { repoUrl: 'https://github.com/Tropaion/Manafish_Mainboard' },
      });
      expect(sdFlashStore.versions.map((entry) => [entry.tag, entry.version])).toEqual([
        ['software-v1.2.0-mb.1', '1.2.0-mb.1'],
      ]);
    });
  });
});
