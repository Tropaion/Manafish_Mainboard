import { describe, expect, it } from 'vitest';

import {
  compareVersions,
  formatVersionForDisplay,
  isPrereleaseVersion,
  newestVersion,
  parseVersion,
  stripMainboardSuffix,
} from './version';

const VERSION_GREATER_THAN = 1;
const VERSION_LESS_THAN = -1;

describe('version parsing', () => {
  it('hides development build metadata from the displayed version', () => {
    expect(formatVersionForDisplay('1.0.17-rc.7+4.ge6196a8')).toBe('v1.0.17-rc.7');
    expect(formatVersionForDisplay('v1.0.17-rc.7')).toBe('v1.0.17-rc.7');
    expect(formatVersionForDisplay('N/A')).toBe('N/A');
  });

  it.each(['1.2.3-rc1', '1.2.3-rc-1', '1.2.3-RC.1', 'v1.2.3-rc1', '1.2', '1.2.03'])(
    'rejects non-canonical version %s',
    (version) => {
      expect(parseVersion(version)).toBeUndefined();
    },
  );

  it.each(['1.2.3', 'v1.2.3', '1.2.3-rc.1', '1.2.3-beta.2', '1.2.3+build.4'])(
    'accepts strict SemVer %s',
    (version) => {
      expect(parseVersion(version)).toBeDefined();
    },
  );

  it('orders numeric prerelease identifiers numerically', () => {
    expect(compareVersions('1.2.3-rc.10', '1.2.3-rc.9')).toBe(VERSION_GREATER_THAN);
    expect(compareVersions('1.2.3-rc.1', '1.2.3')).toBe(VERSION_LESS_THAN);
  });

  it('picks the newest version', () => {
    expect(newestVersion(['v1.1.4', 'v1.1.6', 'v1.0.27'])).toBe('v1.1.6');
    expect(newestVersion([])).toBeUndefined();
  });

  it('identifies prereleases from their version instead of release metadata', () => {
    expect(isPrereleaseVersion('1.2.3-rc.1')).toBe(true);
    expect(isPrereleaseVersion('1.2.3')).toBe(false);
    expect(isPrereleaseVersion('1.2.3-rc1')).toBeNull();
    expect(isPrereleaseVersion('N/A')).toBeNull();
  });
});

// Mainboard: releases end in -mb.N.
describe('mainboard version parsing', () => {
  it('treats a trailing mainboard counter as a stable release', () => {
    expect(isPrereleaseVersion('1.1.0-mb.1')).toBe(false);
    expect(isPrereleaseVersion('v1.2.0-mb.12')).toBe(false);
    expect(isPrereleaseVersion('1.2.0-rc.3-mb.1')).toBe(true);
    expect(isPrereleaseVersion('1.2.0-rc3-mb.1')).toBeNull();
    expect(formatVersionForDisplay('1.1.0-mb.1')).toBe('v1.1.0-mb.1');
  });

  it('orders mainboard releases by upstream version, then counter', () => {
    expect(compareVersions('1.1.0-mb.2', '1.1.0-mb.1')).toBe(VERSION_GREATER_THAN);
    expect(compareVersions('1.1.0-mb.10', '1.1.0-mb.9')).toBe(VERSION_GREATER_THAN);
    expect(compareVersions('1.1.0-mb.1', '1.1.0')).toBe(VERSION_GREATER_THAN);
    expect(compareVersions('1.2.0-mb.1', '1.2.0-rc.3-mb.4')).toBe(VERSION_GREATER_THAN);
    expect(compareVersions('1.2.0-rc.3-mb.1', '1.1.0-mb.9')).toBe(VERSION_GREATER_THAN);
    expect(compareVersions('1.1.0-mb.1', '1.1.0-mb.1+4.gabc1234')).toBe(0);
    expect(newestVersion(['1.1.0-mb.1', '1.1.0-mb.2', '1.2.0-rc.1-mb.1'])).toBe('1.2.0-rc.1-mb.1');
  });

  it('strips the mainboard counter to the upstream version', () => {
    expect(stripMainboardSuffix('1.1.0-mb.1')).toBe('1.1.0');
    expect(stripMainboardSuffix('1.2.0-rc.3-mb.12')).toBe('1.2.0-rc.3');
    expect(stripMainboardSuffix('1.2.0-rc.3')).toBe('1.2.0-rc.3');
    expect(stripMainboardSuffix('1.2.0')).toBe('1.2.0');
  });
});
