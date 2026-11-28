type PrereleaseIdentifier = number | string;

type ParsedVersion = {
  numbers: [number, number, number];
  prerelease: PrereleaseIdentifier[];
  // Mainboard: N of a trailing `-mb.N`, 0 without one.
  mainboard: number;
};

const [UNSET]: undefined[] = [];
const VERSION_GREATER_THAN = 1;
const VERSION_LESS_THAN = -1;
const VERSION_PARTS = 3;
const STRICT_SEMVER_PATTERN =
  /^v?(?<major>0|[1-9]\d*)\.(?<minor>0|[1-9]\d*)\.(?<patch>0|[1-9]\d*)(?:-(?<prerelease>(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+(?<build>[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const RELEASE_CANDIDATE_PATTERN = /^rc\.[1-9]\d*$/;
// Mainboard: releases end in `-mb.N` (1.1.0-mb.1, 1.2.0-rc.3-mb.1).
// The suffix alone is not a prerelease; it orders after the upstream version.
const MAINBOARD_SUFFIX_PATTERN = /^(?:(?<upstream>.+)-)?mb\.(?<mainboard>[1-9]\d*)$/;

export const formatVersionForDisplay = (version: string): string => {
  const trimmed = version.trim();
  const [releaseVersion = trimmed] = trimmed.split('+', 1);
  if (
    releaseVersion === '' ||
    releaseVersion.toUpperCase() === 'N/A' ||
    releaseVersion.startsWith('v')
  ) {
    return releaseVersion;
  }
  return `v${releaseVersion}`;
};

const compareNumberParts = (left: ParsedVersion, right: ParsedVersion): number => {
  for (let index = 0; index < VERSION_PARTS; index += 1) {
    const leftPart = left.numbers[index] ?? 0;
    const rightPart = right.numbers[index] ?? 0;
    if (leftPart !== rightPart) {
      return leftPart > rightPart ? VERSION_GREATER_THAN : VERSION_LESS_THAN;
    }
  }

  return 0;
};

const comparePrereleaseIdentifier = (
  left: PrereleaseIdentifier,
  right: PrereleaseIdentifier,
): number => {
  if (left === right) {
    return 0;
  }
  if (typeof left === 'number' && typeof right === 'string') {
    return VERSION_LESS_THAN;
  }
  if (typeof left === 'string' && typeof right === 'number') {
    return VERSION_GREATER_THAN;
  }
  return left > right ? VERSION_GREATER_THAN : VERSION_LESS_THAN;
};

const comparePrereleaseParts = (
  left: PrereleaseIdentifier[],
  right: PrereleaseIdentifier[],
): number => {
  const sharedLength = Math.min(left.length, right.length);
  for (let index = 0; index < sharedLength; index += 1) {
    const leftPart = left[index] ?? 0;
    const rightPart = right[index] ?? 0;
    const comparison = comparePrereleaseIdentifier(leftPart, rightPart);
    if (comparison !== 0) {
      return comparison;
    }
  }
  if (left.length === right.length) {
    return 0;
  }
  return left.length > right.length ? VERSION_GREATER_THAN : VERSION_LESS_THAN;
};

const comparePrerelease = (left: PrereleaseIdentifier[], right: PrereleaseIdentifier[]): number => {
  if (left.length === 0 && right.length === 0) {
    return 0;
  }
  if (left.length === 0) {
    return VERSION_GREATER_THAN;
  }
  if (right.length === 0) {
    return VERSION_LESS_THAN;
  }

  return comparePrereleaseParts(left, right);
};

const parsePrerelease = (value: string | undefined): PrereleaseIdentifier[] | undefined => {
  if (typeof value !== 'string') {
    return [];
  }
  if (value.toLowerCase().startsWith('rc') && !RELEASE_CANDIDATE_PATTERN.test(value)) {
    return;
  }
  return value
    .split('.')
    .map((identifier) => (/^\d+$/.test(identifier) ? Number(identifier) : identifier));
};

// Mainboard: split a trailing `-mb.N` off the prerelease part.
const splitMainboard = (
  prerelease: string | undefined,
): { upstream: string | undefined; mainboard: number } => {
  const match = MAINBOARD_SUFFIX_PATTERN.exec(prerelease ?? '');
  if (!match || !match.groups) {
    return { upstream: prerelease, mainboard: 0 };
  }
  return { upstream: match.groups['upstream'], mainboard: Number(match.groups['mainboard']) };
};

// Mainboard: the upstream version of a mainboard release (1.2.0-rc.3-mb.1 is 1.2.0-rc.3).
export const stripMainboardSuffix = (version: string): string => {
  const [core = '', ...prerelease] = version.split('-');
  const { upstream } = splitMainboard(prerelease.join('-') || UNSET);
  return upstream === UNSET ? core : `${core}-${upstream}`;
};

export const parseVersion = (version: string): ParsedVersion | undefined => {
  const trimmed = version.trim();
  const match = STRICT_SEMVER_PATTERN.exec(trimmed);
  if (!match || !match.groups) {
    return;
  }
  const { groups } = match;
  const { upstream, mainboard } = splitMainboard(groups['prerelease']);
  const prerelease = parsePrerelease(upstream);
  if (!prerelease) {
    return;
  }
  return {
    numbers: [Number(groups['major']), Number(groups['minor']), Number(groups['patch'])],
    prerelease,
    mainboard,
  };
};

export const compareVersions = (left: string, right: string): number | undefined => {
  const normalizedLeft = parseVersion(left);
  const normalizedRight = parseVersion(right);
  if (!normalizedLeft || !normalizedRight) {
    return;
  }

  const numberComparison = compareNumberParts(normalizedLeft, normalizedRight);
  if (numberComparison !== 0) {
    return numberComparison;
  }

  // Mainboard: equal upstream versions order by their -mb.N counter.
  return (
    comparePrerelease(normalizedLeft.prerelease, normalizedRight.prerelease) ||
    Math.sign(normalizedLeft.mainboard - normalizedRight.mainboard)
  );
};

export const isNewerVersion = (latestVersion: string, currentVersion: string): boolean => {
  const comparison = compareVersions(latestVersion, currentVersion);
  return typeof comparison === 'number' && comparison > 0;
};

export const isPrereleaseVersion = (version: string): boolean | null => {
  const parsed = parseVersion(version);
  if (!parsed) {
    return null;
  }
  return parsed.prerelease.length > 0;
};

export const newestVersion = (versions: string[]): string | undefined => {
  let [newest] = versions;
  for (const version of versions) {
    if (newest === UNSET || isNewerVersion(version, newest)) {
      newest = version;
    }
  }
  return newest;
};
