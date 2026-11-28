use semver::Version;
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, command};
use tauri_plugin_updater::UpdaterExt;
use url::Url;

use crate::constants::{
  APP_RELEASE_TAG_PREFIX, APP_REPO_NAME, APP_REPO_OWNER, MAX_PRERELEASES, MAX_STABLE_RELEASES,
};
use crate::firmware::releases::fetch_github_json;
use crate::log_warn;
use crate::version::parse_release_version;

#[derive(Deserialize)]
struct GitHubRelease {
  tag_name: String,
  published_at: Option<String>,
  draft: bool,
  body: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AppRelease {
  pub version: String,
  pub tag: String,
  pub published_at: String,
  pub prerelease: bool,
  pub legacy: bool,
  pub release_notes: Option<String>,
}

/// Mirrors `@tauri-apps/plugin-updater`'s `DownloadEvent` so the frontend reuses
/// the same progress handler as the default update flow.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase", tag = "event", content = "data")]
pub enum InstallProgress {
  Started { content_length: Option<u64> },
  Progress { chunk_length: usize },
  Finished,
}

fn releases_api_url() -> String {
  format!("https://api.github.com/repos/{APP_REPO_OWNER}/{APP_REPO_NAME}/releases")
}

/// # Errors
/// Returns an error if the base URL cannot be parsed or extended.
fn latest_json_url_for_tag(tag: &str) -> Result<Url, String> {
  let mut url = Url::parse(&format!(
    "https://github.com/{APP_REPO_OWNER}/{APP_REPO_NAME}/releases/download/"
  ))
  .map_err(|e| e.to_string())?;
  // Mainboard: pop the empty segment of the trailing slash, which otherwise
  // gives `download//<tag>`.
  url
    .path_segments_mut()
    .map_err(|()| "Invalid base URL".to_string())?
    .pop_if_empty()
    .push(tag)
    .push("latest.json");
  Ok(url)
}

/// # Errors
/// Returns an error if the `GitHub` releases cannot be fetched or parsed.
#[command]
pub async fn fetch_app_releases(legacy_tag: Option<String>) -> Result<Vec<AppRelease>, String> {
  let url = releases_api_url();
  let all: Vec<GitHubRelease> = fetch_github_json(&format!("{url}?per_page=100")).await?;
  let mut selected = select_releases(
    all.into_iter().filter(|release| Some(&release.tag_name) != legacy_tag.as_ref()),
  );
  // The legacy release is fetched by tag so it stays listed no matter how many
  // releases follow it.
  if let Some(tag) = legacy_tag {
    match fetch_github_json::<GitHubRelease>(&format!("{url}/tags/{tag}")).await {
      Ok(release) => selected.extend(to_app_release(release).map(|(_, release)| AppRelease {
        legacy: true,
        ..release
      })),
      Err(error) => log_warn!("Failed to fetch legacy app release {tag}: {error}"),
    }
  }
  Ok(selected)
}

/// Mainboard: only app-v* releases are app releases; `version` is the tag
/// without that prefix (e.g. 1.1.0-mb.1).
fn to_app_release(release: GitHubRelease) -> Option<((Version, u64), AppRelease)> {
  if release.draft {
    return None;
  }
  let (parsed, key) = parse_release_version(&release.tag_name, APP_RELEASE_TAG_PREFIX)?;
  let version = parsed.to_string();
  let prerelease = !key.0.pre.is_empty();
  let release_notes =
    release.body.map(|body| body.trim().to_string()).filter(|body| !body.is_empty());
  release.published_at.map(|published_at| {
    (
      key,
      AppRelease {
        version,
        tag: release.tag_name,
        published_at,
        prerelease,
        legacy: false,
        release_notes,
      },
    )
  })
}

/// Take the newest `MAX_STABLE_RELEASES` stable and `MAX_PRERELEASES` prerelease
/// versions independently, merged newest-first, so prereleases never hide
/// stable versions.
fn select_releases(all: impl Iterator<Item = GitHubRelease>) -> Vec<AppRelease> {
  let mut stable = Vec::new();
  let mut prerelease = Vec::new();
  for release in all.filter_map(to_app_release) {
    if release.1.prerelease {
      prerelease.push(release);
    } else {
      stable.push(release);
    }
  }
  stable.sort_by(|a, b| b.0.cmp(&a.0));
  stable.truncate(MAX_STABLE_RELEASES);
  prerelease.sort_by(|a, b| b.0.cmp(&a.0));
  prerelease.truncate(MAX_PRERELEASES);
  let mut selected: Vec<AppRelease> =
    stable.into_iter().chain(prerelease).map(|(_, release)| release).collect();
  selected.sort_by(|a, b| b.published_at.cmp(&a.published_at));
  selected
}

/// # Errors
/// Returns an error if the tag is not valid semver, the updater cannot be built,
/// the release manifest does not match the requested version, or the download or
/// install fails.
#[command]
pub async fn install_app_release(
  app: AppHandle,
  tag: String,
  on_progress: Channel<InstallProgress>,
) -> Result<(), String> {
  let expected = parse_release_version(&tag, APP_RELEASE_TAG_PREFIX)
    .ok_or_else(|| format!("Release tag {tag} is not a supported SemVer version"))?
    .0;
  let endpoint = latest_json_url_for_tag(&tag)?;

  let comparator_expected = expected.clone();
  let updater = app
    .updater_builder()
    .endpoints(vec![endpoint])
    .map_err(|e| e.to_string())?
    .version_comparator(move |_current, release| release.version == comparator_expected)
    .build()
    .map_err(|e| e.to_string())?;

  let update = updater
    .check()
    .await
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("Release manifest for {tag} does not match version {expected}"))?;

  let progress = on_progress.clone();
  let mut started = false;
  update
    .download_and_install(
      move |chunk_length, content_length| {
        if !started {
          started = true;
          let _ = progress.send(InstallProgress::Started { content_length });
        }
        let _ = progress.send(InstallProgress::Progress { chunk_length });
      },
      move || {
        let _ = on_progress.send(InstallProgress::Finished);
      },
    )
    .await
    .map_err(|e| e.to_string())?;

  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;

  fn release(tag: &str, published_at: &str) -> GitHubRelease {
    GitHubRelease {
      tag_name: tag.to_string(),
      published_at: Some(published_at.to_string()),
      draft: false,
      body: None,
    }
  }

  /// # Panics
  /// Panics if release tags and updater manifests do not require exact identity.
  #[test]
  fn release_versions_require_canonical_rc_identity() {
    let parse = |tag: &str| parse_release_version(tag, APP_RELEASE_TAG_PREFIX);
    assert!(parse("app-v1.2.3-mb.1").is_some());
    assert!(parse("app-v1.2.3-rc.2-mb.1").is_some());
    assert!(parse("app-v1.2.3-beta.2-mb.1").is_some());
    assert!(parse("app-v1.2.3-rc2-mb.1").is_none());
    assert!(parse("app-v1.2.3-rc-2-mb.1").is_none());
    assert!(parse("app-v1.2.3-rc.02-mb.1").is_none());
    assert!(parse("app-v1.2.3-RC.2-mb.1").is_none());
    assert!(parse("v1.2.3").is_none());
    assert!(parse("software-v1.2.0-mb.1").is_none());
  }

  /// # Panics
  /// Panics if other releases of the monorepo are listed as app releases.
  #[test]
  fn lists_only_app_releases() {
    let selected = select_releases(
      [
        release("app-v1.1.0-mb.2", "2026-12-03T00:00:00Z"),
        release("software-v1.2.0-mb.1", "2026-12-02T00:00:00Z"),
        release("firmware-v1.0.4-mb.1", "2026-12-01T00:00:00Z"),
        release("app-v1.2.0-rc.1-mb.1", "2026-11-30T00:00:00Z"),
        release("v1.1.0", "2026-11-29T00:00:00Z"),
      ]
      .into_iter(),
    );
    let listed: Vec<(&str, &str, bool)> = selected
      .iter()
      .map(|release| (release.tag.as_str(), release.version.as_str(), release.prerelease))
      .collect();
    assert_eq!(
      listed,
      vec![
        ("app-v1.1.0-mb.2", "1.1.0-mb.2", false),
        ("app-v1.2.0-rc.1-mb.1", "1.2.0-rc.1-mb.1", true)
      ]
    );
  }

  /// # Panics
  /// Panics if the manifest URL of a release tag is malformed.
  #[test]
  fn latest_json_url_names_the_release_tag() {
    assert_eq!(
      latest_json_url_for_tag("app-v1.1.0-mb.2").unwrap().as_str(),
      "https://github.com/Tropaion/Manafish_Mainboard/releases/download/app-v1.1.0-mb.2/latest.json"
    );
  }
}
