use semver::{BuildMetadata, Version};

use crate::constants::APP_RELEASE_TAG_PREFIX;

fn version_from_git_describe(description: &str) -> Option<Version> {
  let (description, dirty) = description
    .strip_suffix("-dirty")
    .map_or((description, false), |clean| (clean, true));
  let (tag_and_commits, commit_hash) = description.rsplit_once('-')?;
  let (tag, commits) = tag_and_commits.rsplit_once('-')?;
  let commit_count = commits.parse::<u64>().ok()?;
  let commit_hash = commit_hash.strip_prefix('g')?;
  if commit_hash.is_empty() || !commit_hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
    return None;
  }

  let mut version = Version::parse(version_from_tag(tag)).ok()?;
  if commit_count == 0 && !dirty {
    return Some(version);
  }

  let mut build = Vec::new();
  if !version.build.is_empty() {
    build.push(version.build.as_str().to_string());
  }
  build.push(commit_count.to_string());
  build.push(format!("g{commit_hash}"));
  if dirty {
    build.push("dirty".to_string());
  }
  version.build = BuildMetadata::new(&build.join(".")).ok()?;
  Some(version)
}

pub(crate) fn current_app_version() -> String {
  // Mainboard: release builds report the MANAFISH_RELEASE_VERSION (X.Y.Z-mb.N)
  // that app-release.yml sets.
  let release_version =
    option_env!("MANAFISH_RELEASE_VERSION").unwrap_or(env!("CARGO_PKG_VERSION"));
  option_env!("MANAFISH_GIT_DESCRIBE")
    .and_then(version_from_git_describe)
    .map_or_else(|| release_version.to_string(), |version| version.to_string())
}

fn version_from_tag(tag: &str) -> &str {
  // Mainboard: development builds describe the monorepo's app-v* tags.
  tag
    .strip_prefix(APP_RELEASE_TAG_PREFIX)
    .or_else(|| tag.strip_prefix('v'))
    .unwrap_or(tag)
}

// Release tags are only parsed for desktop updates and SD-card firmware.
fn is_canonical_release_candidate(version: &Version) -> bool {
  let prerelease = version.pre.as_str();
  if !prerelease.to_ascii_lowercase().starts_with("rc") {
    return true;
  }
  let Some(number) = prerelease.strip_prefix("rc.") else {
    return false;
  };
  !number.is_empty()
    && !number.starts_with('0')
    && number.bytes().all(|character| character.is_ascii_digit())
}

/// Mainboard: the upstream version and the release counter N of a monorepo
/// release `X.Y.Z[-pre]-mb.N` (e.g. 1.1.0-mb.1, 1.2.0-rc.3-mb.1). A version
/// without `-mb.N` (an upstream or development build) and a manual test build
/// (`-mb.0`) have N = 0. The tuple
/// orders releases by upstream version first and N second, so 1.2.0-mb.1 is
/// newer than 1.2.0-rc.3-mb.4, and only an upstream pre-release part makes a
/// release a prerelease.
pub(crate) fn split_mainboard(version: &Version) -> Option<(Version, u64)> {
  let pre = version.pre.as_str();
  let (upstream_pre, mainboard) =
    match pre.strip_prefix("mb.").map(|n| ("", n)).or_else(|| pre.rsplit_once("-mb.")) {
      Some((head, n)) => (head, n.parse::<u64>().ok()?),
      None => (pre, 0),
    };
  let mut upstream = Version::new(version.major, version.minor, version.patch);
  upstream.pre = semver::Prerelease::new(upstream_pre).ok()?;
  is_canonical_release_candidate(&upstream).then_some((upstream, mainboard))
}

/// Mainboard: parse a release tag of this monorepo into its version and its
/// `split_mainboard` ordering key. Tags without `prefix` (other components'
/// releases, upstream's bare `v*` tags) or without a trailing `-mb.N` are not
/// releases of that component.
#[cfg(desktop)]
pub(crate) fn parse_release_version(tag: &str, prefix: &str) -> Option<(Version, (Version, u64))> {
  let version = Version::parse(tag.strip_prefix(prefix)?).ok()?;
  let key = split_mainboard(&version)?;
  (key.1 > 0).then_some((version, key))
}

/// Mainboard: whether `remote` is newer than the app version `current` by
/// mainboard ordering; the updater plugin's default comparator.
#[cfg(desktop)]
pub(crate) fn is_newer_app_version(remote: &Version, current: &str) -> bool {
  let Some(remote) = split_mainboard(remote) else {
    return false;
  };
  Version::parse(current)
    .ok()
    .and_then(|current| split_mainboard(&current))
    .is_none_or(|current| remote > current)
}

#[cfg(test)]
mod tests {
  use super::*;

  /// # Panics
  /// Panics if development builds cannot express their nearest release and
  /// commit distance as valid `SemVer`.
  #[test]
  fn development_version_uses_release_ancestry() {
    assert_eq!(
      version_from_git_describe("v1.0.17-rc.7-4-ge6196a8").map(|version| version.to_string()),
      Some("1.0.17-rc.7+4.ge6196a8".to_string())
    );
    assert_eq!(
      version_from_git_describe("v1.0.17-rc.7-0-g405a6d3").map(|version| version.to_string()),
      Some("1.0.17-rc.7".to_string())
    );
    assert_eq!(
      version_from_git_describe("v1.0.17-rc.7-4-ge6196a8-dirty").map(|version| version.to_string()),
      Some("1.0.17-rc.7+4.ge6196a8.dirty".to_string())
    );
    assert!(version_from_git_describe("not-a-version").is_none());
    assert_eq!(
      version_from_git_describe("app-v1.1.0-mb.1-4-ge6196a8").map(|version| version.to_string()),
      Some("1.1.0-mb.1+4.ge6196a8".to_string())
    );
  }

  fn software(tag: &str) -> Option<String> {
    parse_release_version(tag, "software-v").map(|(version, _)| version.to_string())
  }

  /// # Panics
  /// Panics if mainboard release tags are not filtered by prefix and parsed
  /// after it.
  #[test]
  fn release_tags_need_their_prefix_and_mainboard_counter() {
    assert_eq!(software("software-v1.2.0-mb.1"), Some("1.2.0-mb.1".to_string()));
    assert_eq!(software("software-v1.2.0-rc.3-mb.1"), Some("1.2.0-rc.3-mb.1".to_string()));
    assert_eq!(software("software-v1.2.0-mb.12"), Some("1.2.0-mb.12".to_string()));
    assert!(software("firmware-v1.0.4-mb.1").is_none());
    assert!(software("app-v1.1.0-mb.1").is_none());
    assert!(software("v1.2.0").is_none());
    assert!(software("v1.2.0-mb.1").is_none());
    assert!(software("software-v1.2.0").is_none());
    assert!(software("software-v1.2.0-rc.3").is_none());
    assert!(software("software-v1.2.0-mb.0").is_none());
    assert!(software("software-v1.2.0-mb.01").is_none());
    assert!(software("software-v1.2.0-mb").is_none());
    assert!(software("software-v1.2.0-rc3-mb.1").is_none());
    assert!(software("software-v1.2.0-rc.03-mb.1").is_none());
    assert!(software("software-v1.2.0-rc.3mb.1").is_none());
  }

  /// # Panics
  /// Panics if a trailing `-mb.N` alone makes a release a prerelease.
  #[test]
  fn only_upstream_pre_releases_are_prereleases() {
    let upstream_pre = |tag: &str| !parse_release_version(tag, "app-v").unwrap().1.0.pre.is_empty();
    assert!(!upstream_pre("app-v1.1.0-mb.1"));
    assert!(upstream_pre("app-v1.2.0-rc.3-mb.1"));
  }

  /// # Panics
  /// Panics if mainboard releases do not order by upstream version, then N.
  #[test]
  fn mainboard_releases_order_by_upstream_version_then_counter() {
    let parse = |tag: &str| parse_release_version(tag, "app-v").unwrap().1;
    assert!(parse("app-v1.1.0-mb.2") > parse("app-v1.1.0-mb.1"));
    assert!(parse("app-v1.1.0-mb.10") > parse("app-v1.1.0-mb.9"));
    assert!(parse("app-v1.2.0-mb.1") > parse("app-v1.2.0-rc.3-mb.4"));
    assert!(parse("app-v1.2.0-rc.4-mb.1") > parse("app-v1.2.0-rc.3-mb.2"));
    assert!(parse("app-v1.2.0-rc.3-mb.1") > parse("app-v1.1.0-mb.9"));
    let development = split_mainboard(&Version::new(1, 1, 0)).unwrap();
    assert!(parse("app-v1.1.0-mb.1") > development);
    let manual_build = split_mainboard(&Version::parse("1.1.0-mb.0").unwrap()).unwrap();
    assert_eq!(manual_build, development);
  }

  /// # Panics
  /// Panics if the update check offers a release that is not newer than the
  /// running app by mainboard ordering.
  #[test]
  fn update_check_uses_mainboard_ordering() {
    let newer =
      |remote: &str, current: &str| is_newer_app_version(&Version::parse(remote).unwrap(), current);
    assert!(newer("1.1.0-mb.2", "1.1.0-mb.1"));
    assert!(newer("1.1.0-mb.2", "1.1.0"));
    assert!(newer("1.1.0-mb.2", "1.1.0-rc.14-mb.3"));
    assert!(newer("1.1.0-mb.10", "1.1.0-mb.9"));
    assert!(!newer("1.1.0-mb.2", "1.1.0-mb.2"));
    // A manual test build (-mb.0) is only offered newer releases.
    assert!(newer("1.1.0-mb.1", "1.1.0-mb.0"));
    assert!(!newer("1.0.9-mb.3", "1.1.0-mb.0"));
    assert!(!newer("1.1.0-mb.2", "1.1.0-mb.2+4.ge6196a8"));
    assert!(!newer("1.1.0-mb.2", "1.2.0-rc.1-mb.1"));
  }
}
