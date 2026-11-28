use reqwest::Client;
use semver::Version;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::constants::{
  ASSETS_MARKER_END, ASSETS_MARKER_START, MAX_PRERELEASES, MAX_STABLE_RELEASES,
  SOFTWARE_RELEASE_TAG_PREFIX,
};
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
pub struct FirmwareRelease {
  pub version: String,
  // Mainboard: the release tag, from which the app builds the manifest URL.
  pub tag: String,
  pub published_at: String,
  pub prerelease: bool,
  pub legacy: bool,
  pub release_notes: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FirmwareReleasesRequest {
  pub repo_url: String,
  pub legacy_tag: Option<String>,
}

/// Strip the CI-generated artifact-links section (between the asset markers)
/// from a release body, keeping only the changelog.
fn strip_artifacts_section(body: &str) -> String {
  let Some(start) = body.find(ASSETS_MARKER_START) else {
    return body.trim().to_string();
  };
  let before = &body[..start];
  let after = body[start..]
    .find(ASSETS_MARKER_END)
    .map_or("", |offset| &body[start + offset + ASSETS_MARKER_END.len()..]);
  format!("{}\n{}", before.trim(), after.trim()).trim().to_string()
}

/// # Errors
///
/// Returns an error if the repository URL is not a supported `GitHub`
/// repository URL.
fn api_url_from_repo(repo_url: &str) -> Result<String, String> {
  let trimmed = repo_url.trim_end_matches('/');
  let path = trimmed
    .strip_prefix("https://github.com/")
    .ok_or_else(|| format!("Unsupported repo URL: {repo_url}"))?;
  Ok(format!("https://api.github.com/repos/{path}/releases"))
}

/// # Errors
/// Returns an error if the request fails or the response cannot be parsed.
pub(crate) async fn fetch_github_json<T: DeserializeOwned>(url: &str) -> Result<T, String> {
  let response = Client::new()
    .get(url)
    .header("Accept", "application/vnd.github+json")
    .header("User-Agent", "manafish")
    .send()
    .await
    .map_err(|e| e.to_string())?;
  let status = response.status();
  if !status.is_success() {
    return Err(format!("GitHub API returned status {status}"));
  }
  response.json().await.map_err(|e| e.to_string())
}

/// # Errors
/// Returns an error if the `GitHub` releases cannot be fetched or parsed.
pub async fn fetch_releases(
  repo_url: &str,
  legacy_tag: Option<&str>,
) -> Result<Vec<FirmwareRelease>, String> {
  let url = api_url_from_repo(repo_url)?;
  let all: Vec<GitHubRelease> = fetch_github_json(&format!("{url}?per_page=100")).await?;
  let mut selected = select_releases(
    all.into_iter().filter(|release| Some(release.tag_name.as_str()) != legacy_tag),
  );
  // The legacy release is fetched by tag so it stays listed no matter how many
  // releases follow it.
  if let Some(tag) = legacy_tag {
    match fetch_github_json::<GitHubRelease>(&format!("{url}/tags/{tag}")).await {
      Ok(release) => {
        selected.extend(to_firmware_release(release).map(|(_, release)| FirmwareRelease {
          legacy: true,
          ..release
        }));
      },
      Err(error) => log_warn!("Failed to fetch legacy firmware release {tag}: {error}"),
    }
  }
  Ok(selected)
}

/// Convert a single `GitHub` release into a `FirmwareRelease`, dropping drafts
/// and releases without a publish date.
/// Mainboard: only software-v* releases are CM5 images; `version` is the tag
/// without that prefix (e.g. 1.2.0-mb.1).
fn to_firmware_release(release: GitHubRelease) -> Option<((Version, u64), FirmwareRelease)> {
  if release.draft {
    return None;
  }
  let (parsed, key) = parse_release_version(&release.tag_name, SOFTWARE_RELEASE_TAG_PREFIX)?;
  let prerelease = !key.0.pre.is_empty();
  let version = parsed.to_string();
  let release_notes = release
    .body
    .map(|body| strip_artifacts_section(&body))
    .filter(|body| !body.is_empty());
  release.published_at.map(|published_at| {
    (
      key,
      FirmwareRelease {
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

fn select_releases(all: impl Iterator<Item = GitHubRelease>) -> Vec<FirmwareRelease> {
  let mut stable = Vec::new();
  let mut prerelease = Vec::new();
  for release in all.filter_map(to_firmware_release) {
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
  let mut selected: Vec<FirmwareRelease> =
    stable.into_iter().chain(prerelease).map(|(_, release)| release).collect();
  selected.sort_by(|a, b| b.published_at.cmp(&a.published_at));
  selected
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
  /// Panics if releases of other components or upstream tags are listed as CM5
  /// images, or a trailing `-mb.N` alone counts as a prerelease.
  #[test]
  fn lists_only_software_releases() {
    let selected = select_releases(
      [
        release("software-v1.2.0-mb.2", "2026-12-03T00:00:00Z"),
        release("firmware-v1.0.4-mb.2", "2026-12-02T00:00:00Z"),
        release("app-v1.1.0-mb.1", "2026-12-01T00:00:00Z"),
        release("software-v1.2.0-rc.3-mb.1", "2026-11-30T00:00:00Z"),
        release("v1.2.0", "2026-11-29T00:00:00Z"),
        release("software-v1.2.0-mb.1", "2026-11-28T00:00:00Z"),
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
        ("software-v1.2.0-mb.2", "1.2.0-mb.2", false),
        ("software-v1.2.0-rc.3-mb.1", "1.2.0-rc.3-mb.1", true),
        ("software-v1.2.0-mb.1", "1.2.0-mb.1", false)
      ]
    );
  }

  /// # Panics
  /// Panics if the newest stable images are not chosen by mainboard ordering.
  #[test]
  fn keeps_the_newest_stable_releases() {
    let selected = select_releases(
      [
        release("software-v1.2.0-mb.9", "2026-12-01T00:00:00Z"),
        release("software-v1.2.0-mb.10", "2026-12-02T00:00:00Z"),
        release("software-v1.2.0-mb.8", "2026-11-30T00:00:00Z"),
        release("software-v1.2.0-mb.7", "2026-12-03T00:00:00Z"),
      ]
      .into_iter(),
    );
    let mut listed: Vec<&str> = selected.iter().map(|release| release.version.as_str()).collect();
    listed.sort_unstable();
    assert_eq!(listed, vec!["1.2.0-mb.10", "1.2.0-mb.8", "1.2.0-mb.9"]);
  }
}
