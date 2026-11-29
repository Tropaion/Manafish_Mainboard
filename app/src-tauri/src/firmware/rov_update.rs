//! Mainboard: installs a CM5 software release over the tether.
//!
//! The app downloads the release's signed `NixOS` system closure (checked
//! against the signed manifest like the SD image) and uploads it with its
//! signature in one `PUT /update` to the ROV's update port. The ROV checks the
//! signature itself, installs the closure as its next system generation and
//! reboots; its progress reaches the app as the `rov.softwareUpdate` reading,
//! which carries the request id the app sent.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use base64::Engine;
use futures_util::StreamExt;
use minisign_verify::{PublicKey, Signature};
use reqwest::{Body, Client};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use tokio_util::io::ReaderStream;
use tokio_util::sync::CancellationToken;

use super::download::{percent_of, resolve_download_path, signature_path_for, to_hex};
use super::manifest::FirmwareReleaseManifest;
use super::{FirmwareDownloadRequest, download_firmware, fetch_manifest};
use crate::config::get_config_from_file;
use crate::constants::SIGNING_PUBLIC_KEY;
use crate::websocket::capabilities::CapabilityState;
use crate::websocket::client::MessageSendChannelState;
use crate::websocket::message::SoftwareRollbackRequest;
use crate::websocket::send::handle_rollback_software_update;
use crate::{log_info, log_warn};

/// Port of the ROV's update upload server (firmware `software_update.UPDATE_PORT`).
pub const UPDATE_PORT: u16 = 9002;
/// Upload progress; the download reports on the firmware download event,
/// keyed by the request id.
pub const PROGRESS_EVENT: &str = "rov_update_progress";
const PRODUCT: &str = "cm5-mainboard";
const CLOSURE_KIND: &str = "system-closure";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// The upload may take this long plus one second per mebibyte. It includes
/// the ROV switching ESC power off before it reads the body.
const UPLOAD_BASE_TIMEOUT: Duration = Duration::from_secs(300);
const CHUNK_BYTES: usize = 256 * 1024;

/// One running install.
struct Attempt {
  cancel: CancellationToken,
  /// The last chunk went into the request body: the ROV may already have the
  /// whole archive, so Cancel no longer stops it.
  sent: bool,
}

/// The running install, so a second one is refused and Cancel can stop it.
#[derive(Default)]
pub struct RovUpdateState {
  attempt: Mutex<Option<Attempt>>,
}

impl RovUpdateState {
  /// # Errors
  /// Returns an error if an update is already running.
  fn begin(&self) -> Result<CancellationToken, String> {
    let mut attempt = self.attempt.lock().map_err(|error| error.to_string())?;
    if attempt.is_some() {
      return Err("A software update is already running".into());
    }
    let cancel = CancellationToken::new();
    *attempt = Some(Attempt {
      cancel: cancel.clone(),
      sent: false,
    });
    Ok(cancel)
  }

  fn finish(&self) {
    if let Ok(mut attempt) = self.attempt.lock() {
      *attempt = None;
    }
  }

  fn running(&self) -> bool {
    self.attempt.lock().is_ok_and(|attempt| attempt.is_some())
  }

  /// Lets the last chunk go into the request body unless Cancel came first.
  /// Under the same lock as `cancel`, so exactly one of them wins.
  fn release_last_chunk(&self) -> bool {
    let Ok(mut attempt) = self.attempt.lock() else {
      return false;
    };
    match attempt.as_mut() {
      Some(attempt) if !attempt.cancel.is_cancelled() => {
        attempt.sent = true;
        true
      },
      _ => false,
    }
  }

  /// Stops the running download or upload. Returns false when there is none
  /// or its last chunk has already gone to the ROV, which then installs it.
  pub fn cancel(&self) -> bool {
    let Ok(attempt) = self.attempt.lock() else {
      return false;
    };
    match attempt.as_ref() {
      Some(attempt) if !attempt.sent => {
        attempt.cancel.cancel();
        true
      },
      _ => false,
    }
  }
}

/// Ends the running install however its future ends.
struct Running<'a>(&'a RovUpdateState);

impl Drop for Running<'_> {
  fn drop(&mut self) {
    self.0.finish();
  }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress<'a> {
  request_id: &'a str,
  percent: u8,
  /// The whole archive is in the request body; the app stops offering Cancel.
  sent: bool,
}

fn emit_progress(app: &AppHandle, request_id: &str, percent: u8, sent: bool) {
  let _ = app.emit(
    PROGRESS_EVENT,
    Progress {
      request_id,
      percent,
      sent,
    },
  );
}

/// What the app tells the ROV to install, to recognise it after the reboot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledUpdate {
  pub version: String,
  /// The system the ROV should boot (`deviceInfo.systemPath`).
  pub store_path: String,
}

/// What the ROV needs to install a release, taken from the signed manifest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClosureUpdate {
  pub version: String,
  pub name: String,
  pub url: String,
  pub signature_url: String,
  pub size: u64,
  pub sha256: String,
  pub store_path: String,
  pub closure_size: u64,
}

/// Picks the release's system closure. The manifest is signed, and the ROV
/// checks every field again, so only what the app itself relies on is checked.
///
/// # Errors
/// Returns an error if the release has no usable system closure.
pub fn closure_update(manifest: &FirmwareReleaseManifest) -> Result<ClosureUpdate, String> {
  if manifest.product != PRODUCT {
    return Err(format!("The release is for {}, not {PRODUCT}", manifest.product));
  }
  let version = manifest.version.as_str();
  let artifact = manifest
    .artifacts
    .iter()
    .find(|artifact| artifact.kind == CLOSURE_KIND)
    .ok_or_else(|| {
      "This release cannot be installed over the tether; flash it by SD card".to_string()
    })?;
  let invalid = |what: &str| format!("The release's system closure has {what}");
  // The name becomes a file in the download cache.
  if artifact.name != format!("{PRODUCT}-{version}.closure.zst") {
    return Err(invalid(&format!("the unexpected name {}", artifact.name)));
  }
  let store_path = artifact.store_path.clone().ok_or_else(|| invalid("no store path"))?;
  let closure_size = artifact.closure_size.ok_or_else(|| invalid("no closure size"))?;
  let signature_url = artifact
    .signature
    .as_ref()
    .map(|signature| signature.url.clone())
    .ok_or_else(|| invalid("no signature"))?;
  Ok(ClosureUpdate {
    version: version.to_string(),
    name: artifact.name.clone(),
    url: artifact.url.clone(),
    signature_url,
    size: artifact.size,
    sha256: artifact.sha256.to_lowercase(),
    store_path,
    closure_size,
  })
}

/// The signature of a closure already in the download cache that still
/// matches the manifest, checked (sha256 and minisign) in one read, so a retry
/// does not download it again. Blocking.
fn cached_signature(path: &Path, update: &ClosureUpdate) -> Option<Vec<u8>> {
  let metadata = std::fs::symlink_metadata(path).ok()?;
  if !metadata.is_file() || metadata.len() != update.size {
    return None;
  }
  let signature = std::fs::read(signature_path_for(path)).ok()?;
  let public_key = PublicKey::from_base64(SIGNING_PUBLIC_KEY).ok()?;
  let decoded = Signature::decode(std::str::from_utf8(&signature).ok()?).ok()?;
  let mut verifier = public_key.verify_stream(&decoded).ok()?;
  let mut hasher = Sha256::new();
  let mut file = std::fs::File::open(path).ok()?;
  let mut buffer = vec![0_u8; CHUNK_BYTES];
  loop {
    let read = file.read(&mut buffer).ok()?;
    if read == 0 {
      break;
    }
    hasher.update(&buffer[..read]);
    verifier.update(&buffer[..read]);
  }
  (to_hex(&hasher.finalize()) == update.sha256 && verifier.finalize().is_ok()).then_some(signature)
}

/// Downloads and checks the closure with the SD image's download code, which
/// reports under `request_id`, or reuses a checked copy from its cache.
/// Returns the archive and its signature.
///
/// # Errors
/// Returns download, checksum and signature errors.
async fn obtain_closure(
  app: &AppHandle,
  update: &ClosureUpdate,
  request_id: &str,
) -> Result<(PathBuf, Vec<u8>), String> {
  let path = resolve_download_path(&update.name)?;
  let (cache_path, cache_update) = (path.clone(), update.clone());
  if let Ok(Some(signature)) =
    tokio::task::spawn_blocking(move || cached_signature(&cache_path, &cache_update)).await
  {
    log_info!("Using the cached {}", update.name);
    return Ok((path, signature));
  }
  let path = download_firmware(
    app,
    FirmwareDownloadRequest {
      version: request_id.to_string(),
      artifact_url: update.url.clone(),
      signature_url: Some(update.signature_url.clone()),
      file_name: update.name.clone(),
      sha256: update.sha256.clone(),
      size: update.size,
    },
  )
  .await?;
  let signature = tokio::fs::read(signature_path_for(&path))
    .await
    .map_err(|error| format!("Cannot read the downloaded signature: {error}"))?;
  Ok((path, signature))
}

/// Streams the archive to the ROV in one `PUT /update` with an exact
/// Content-Length and the update's fields as headers, calling `progress`
/// with each new percentage sent before the last chunk. The last chunk goes
/// into the body only if `release_last` returns true; otherwise the upload
/// fails, and the ROV never has the whole archive.
///
/// # Errors
/// Returns file and network errors and the ROV's refusal with its reason.
pub async fn put_update(
  base: &str,
  path: &Path,
  update: &ClosureUpdate,
  request_id: &str,
  signature: &[u8],
  mut progress: impl FnMut(u8) + Send + 'static,
  mut release_last: impl FnMut() -> bool + Send + 'static,
) -> Result<(), String> {
  let client = Client::builder()
    .connect_timeout(CONNECT_TIMEOUT)
    .build()
    .map_err(|error| format!("Cannot prepare the upload: {error}"))?;
  let file = tokio::fs::File::open(path)
    .await
    .map_err(|error| format!("Cannot open {}: {error}", path.display()))?;
  let total = update.size;
  let mut sent: u64 = 0;
  let mut last_percent = None;
  let body = ReaderStream::with_capacity(file, CHUNK_BYTES).map(move |chunk| {
    let bytes = chunk?;
    let before = sent;
    sent += bytes.len() as u64;
    if sent >= total && before < total {
      if !release_last() {
        return Err(std::io::Error::other("The upload was cancelled"));
      }
    } else {
      let percent = percent_of(sent, total);
      if last_percent.replace(percent) != Some(percent) {
        progress(percent);
      }
    }
    Ok(bytes)
  });
  let response = client
    .put(format!("{base}/update"))
    .header(reqwest::header::CONTENT_LENGTH, total)
    .header("X-Manafish-Version", &update.version)
    .header("X-Manafish-Store-Path", &update.store_path)
    .header("X-Manafish-Sha256", &update.sha256)
    .header("X-Manafish-Closure-Size", update.closure_size)
    .header("X-Manafish-Request-Id", request_id)
    .header(
      "X-Manafish-Signature",
      base64::engine::general_purpose::STANDARD.encode(signature),
    )
    .timeout(UPLOAD_BASE_TIMEOUT + Duration::from_secs(total / (1024 * 1024)))
    .body(Body::wrap_stream(body))
    .send()
    .await
    .map_err(|error| format!("Sending the update to the ROV failed: {error}"))?;
  let status = response.status();
  if status.is_success() {
    return Ok(());
  }
  let reason = response.text().await.unwrap_or_default();
  let reason = reason.trim();
  Err(if reason.is_empty() {
    format!("The ROV refused the update ({status})")
  } else {
    format!("The ROV refused the update: {reason}")
  })
}

/// # Errors
/// Returns every error of the download and the upload.
async fn run_install(
  app: &AppHandle,
  manifest_url: &str,
  request_id: &str,
) -> Result<InstalledUpdate, String> {
  let manifest = fetch_manifest(manifest_url).await?;
  let update = closure_update(&manifest)?;
  let (path, signature) = obtain_closure(app, &update, request_id).await?;

  emit_progress(app, request_id, 0, false);
  let base = format!("http://{}:{UPDATE_PORT}", get_config_from_file().ip_address);
  let (progress_app, release_app) = (app.clone(), app.clone());
  let (progress_id, release_id) = (request_id.to_string(), request_id.to_string());
  put_update(
    &base,
    &path,
    &update,
    request_id,
    &signature,
    move |percent| emit_progress(&progress_app, &progress_id, percent, false),
    move || {
      let released = release_app.state::<RovUpdateState>().release_last_chunk();
      if released {
        emit_progress(&release_app, &release_id, 100, true);
      }
      released
    },
  )
  .await?;
  log_info!("Uploaded software {} to the ROV", update.version);

  let signature_path = signature_path_for(&path);
  let removed = tokio::task::spawn_blocking(move || {
    std::fs::remove_file(&path).and_then(|()| std::fs::remove_file(&signature_path))
  })
  .await;
  if !matches!(removed, Ok(Ok(()))) {
    log_warn!("Could not delete the uploaded {} from the cache", update.name);
  }
  Ok(InstalledUpdate {
    version: update.version,
    store_path: update.store_path,
  })
}

/// Downloads a release and hands it to the ROV, which then installs it and
/// reboots. Returns the version and system the ROV should report after its
/// reboot.
///
/// # Errors
/// Returns an error if not connected, another update runs, or any step fails.
pub async fn install(
  app: &AppHandle,
  manifest_url: &str,
  request_id: &str,
) -> Result<InstalledUpdate, String> {
  if !app.state::<CapabilityState>().is_connected() {
    return Err("Connect to the ROV before updating it".into());
  }
  let state = app.state::<RovUpdateState>();
  let cancel = state.begin()?;
  let _running = Running(&state);
  // Dropping the upload closes the connection, and the ROV fails the attempt.
  // Biased: once cancelled, the upload is not polled again.
  tokio::select! {
    biased;
    () = cancel.cancelled() => Err("The software update was cancelled".to_string()),
    result = run_install(app, manifest_url, request_id) => result,
  }
}

/// Asks the ROV to boot its previous system generation.
///
/// # Errors
/// Returns an error if not connected, an install runs, or the message fails.
pub async fn rollback(app: &AppHandle, request_id: String) -> Result<(), String> {
  if !app.state::<CapabilityState>().is_connected() {
    return Err("Connect to the ROV before rolling it back".into());
  }
  if app.state::<RovUpdateState>().running() {
    return Err("A software update is already running".into());
  }
  let tx = app.state::<MessageSendChannelState>().tx.clone();
  handle_rollback_software_update(&tx, SoftwareRollbackRequest { request_id }).await
}

#[cfg(test)]
mod tests {
  use std::sync::Arc;
  use std::sync::atomic::{AtomicU8, Ordering};

  use tokio::io::{AsyncReadExt, AsyncWriteExt};
  use tokio::net::{TcpListener, TcpStream};

  use super::*;
  use crate::firmware::manifest::{FirmwareArtifact, FirmwareArtifactSignature, FirmwareSigning};

  type TestResult = Result<(), Box<dyn std::error::Error>>;

  const STORE_PATH: &str =
    "/nix/store/0123456789abcdfghijklmnpqrsvwxyz-nixos-system-manafish-26.05";
  const REQUEST_ID: &str = "0123456789abcdef0123456789abcdef";

  fn closure_artifact() -> FirmwareArtifact {
    FirmwareArtifact {
      name: "cm5-mainboard-1.2.0-mb.2.closure.zst".into(),
      kind: "system-closure".into(),
      format: "nix-export-zstd".into(),
      url: "https://example.invalid/cm5-mainboard-1.2.0-mb.2.closure.zst".into(),
      size: 1234,
      sha256: "AB".repeat(32),
      signature: Some(FirmwareArtifactSignature {
        url: "https://example.invalid/cm5-mainboard-1.2.0-mb.2.closure.zst.minisig".into(),
        format: "minisign".into(),
      }),
      store_path: Some(STORE_PATH.into()),
      closure_size: Some(5678),
    }
  }

  fn manifest(artifacts: Vec<FirmwareArtifact>) -> FirmwareReleaseManifest {
    FirmwareReleaseManifest {
      version: "1.2.0-mb.2".into(),
      product: "cm5-mainboard".into(),
      published_at: "2026-11-29T00:00:00Z".into(),
      release_url: "https://example.invalid".into(),
      signing: FirmwareSigning {
        enabled: true,
        scheme: Some("minisign".into()),
      },
      artifacts,
    }
  }

  /// # Errors
  /// Returns an error if the artifacts cannot be parsed.
  ///
  /// # Panics
  /// Panics if older manifests or the closure fields stop parsing.
  #[test]
  fn manifests_without_closure_fields_still_parse() -> TestResult {
    let artifact: FirmwareArtifact = serde_json::from_value(serde_json::json!({
      "name": "cm5-mainboard-1.2.0-mb.1.img.zst", "kind": "sd-image",
      "format": "nixos-sd-image", "url": "u", "size": 1, "sha256": "s", "signature": null,
    }))?;
    assert_eq!(artifact.store_path, None);
    let artifact: FirmwareArtifact = serde_json::from_value(serde_json::json!({
      "name": "n", "kind": "system-closure", "format": "nix-export-zstd", "url": "u",
      "size": 1, "sha256": "s", "signature": null,
      "storePath": STORE_PATH, "closureSize": 99,
    }))?;
    assert_eq!(artifact.store_path.as_deref(), Some(STORE_PATH));
    assert_eq!(artifact.closure_size, Some(99));
    Ok(())
  }

  /// # Errors
  /// Returns an error if the closure is not picked.
  ///
  /// # Panics
  /// Panics if the closure's fields are not passed on.
  #[test]
  fn picks_the_system_closure() -> TestResult {
    let mut image = closure_artifact();
    image.kind = "sd-image".into();
    let update = closure_update(&manifest(vec![image, closure_artifact()]))?;
    assert_eq!(update.version, "1.2.0-mb.2");
    assert_eq!(update.store_path, STORE_PATH);
    assert_eq!(update.closure_size, 5678);
    assert_eq!(update.sha256, "ab".repeat(32));
    assert!(update.signature_url.ends_with(".minisig"));
    Ok(())
  }

  /// # Panics
  /// Panics if a release without a usable closure is accepted.
  #[test]
  fn refuses_releases_without_a_usable_closure() {
    let refused = |change: fn(&mut FirmwareReleaseManifest)| {
      let mut release = manifest(vec![closure_artifact()]);
      change(&mut release);
      closure_update(&release).is_err()
    };
    assert!(refused(|release| release.artifacts.clear()));
    assert!(refused(|release| release.product = "pi5".into()));
    assert!(refused(|release| release.artifacts[0].name = "../x.closure.zst".into()));
    assert!(refused(|release| release.artifacts[0].store_path = None));
    assert!(refused(|release| release.artifacts[0].closure_size = None));
    assert!(refused(|release| release.artifacts[0].signature = None));
  }

  /// A request as the mock ROV saw it.
  #[derive(Debug, Clone)]
  struct Seen {
    request_line: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
  }

  impl Seen {
    fn header(&self, name: &str) -> Option<&str> {
      self
        .headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
    }
  }

  /// # Errors
  /// Returns an error if the request cannot be read.
  async fn read_request(stream: &mut TcpStream) -> Result<Seen, Box<dyn std::error::Error>> {
    let mut data = Vec::new();
    let mut buffer = [0_u8; 4096];
    let header_end = loop {
      let read = stream.read(&mut buffer).await?;
      if read == 0 {
        return Err("connection closed before the headers".into());
      }
      data.extend_from_slice(&buffer[..read]);
      if let Some(end) = data.windows(4).position(|window| window == b"\r\n\r\n") {
        break end + 4;
      }
    };
    let head = String::from_utf8(data[..header_end].to_vec())?;
    let mut lines = head.split("\r\n");
    let request_line = lines.next().unwrap_or_default().to_string();
    let headers: Vec<(String, String)> = lines
      .filter_map(|line| line.split_once(':'))
      .map(|(key, value)| (key.trim().to_string(), value.trim().to_string()))
      .collect();
    let length: usize = headers
      .iter()
      .find(|(key, _)| key.eq_ignore_ascii_case("content-length"))
      .map_or(Ok(0), |(_, value)| value.parse())?;
    let mut body = data[header_end..].to_vec();
    while body.len() < length {
      let read = stream.read(&mut buffer).await?;
      if read == 0 {
        break;
      }
      body.extend_from_slice(&buffer[..read]);
    }
    Ok(Seen {
      request_line,
      headers,
      body,
    })
  }

  /// Answers one request with `response` ("status|reason") and records it.
  ///
  /// # Errors
  /// Returns an error if the mock ROV cannot listen.
  async fn mock_rov(
    response: &'static str,
  ) -> Result<(String, tokio::task::JoinHandle<Option<Seen>>), Box<dyn std::error::Error>> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let base = format!("http://{}", listener.local_addr()?);
    let task = tokio::spawn(async move {
      let (mut stream, _) = listener.accept().await.ok()?;
      let request = read_request(&mut stream).await.ok()?;
      let (status, reason) = response.split_once('|').unwrap_or((response, ""));
      let reply = format!(
        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reason}",
        reason.len()
      );
      let _ = stream.write_all(reply.as_bytes()).await;
      Some(request)
    });
    Ok((base, task))
  }

  /// # Errors
  /// Returns an error if the closure is not picked.
  fn update_of(size: usize) -> Result<ClosureUpdate, String> {
    let mut artifact = closure_artifact();
    artifact.size = size as u64;
    closure_update(&manifest(vec![artifact]))
  }

  /// # Errors
  /// Returns an error if the mock ROV or the upload fails.
  ///
  /// # Panics
  /// Panics if the archive is not streamed with its exact length and headers.
  #[tokio::test]
  async fn the_update_streams_in_one_request_with_its_headers() -> TestResult {
    let directory = tempfile::tempdir()?;
    let archive = directory.path().join("closure.zst");
    let content: Vec<u8> = (0..700_000_u32).map(|value| (value % 251) as u8).collect();
    std::fs::write(&archive, &content)?;
    let update = update_of(content.len())?;
    let signature = b"untrusted comment: x\nsig\ntrusted comment: y\nsig2\n";
    let (base, rov) = mock_rov("202 Accepted").await?;
    let reported = Arc::new(AtomicU8::new(0));
    let progress = Arc::clone(&reported);
    let releases = Arc::new(AtomicU8::new(0));
    let release = Arc::clone(&releases);
    put_update(
      &base,
      &archive,
      &update,
      REQUEST_ID,
      signature,
      move |percent| progress.store(percent, Ordering::Release),
      move || {
        release.fetch_add(1, Ordering::AcqRel);
        true
      },
    )
    .await?;
    let request = rov.await?.ok_or("no request")?;
    assert_eq!(request.request_line, "PUT /update HTTP/1.1");
    assert_eq!(request.header("content-length"), Some(content.len().to_string().as_str()));
    assert_eq!(request.header("transfer-encoding"), None);
    assert_eq!(request.header("x-manafish-version"), Some("1.2.0-mb.2"));
    assert_eq!(request.header("x-manafish-store-path"), Some(STORE_PATH));
    assert_eq!(request.header("x-manafish-sha256"), Some("ab".repeat(32).as_str()));
    assert_eq!(request.header("x-manafish-closure-size"), Some("5678"));
    assert_eq!(request.header("x-manafish-request-id"), Some(REQUEST_ID));
    let sent_signature = base64::engine::general_purpose::STANDARD
      .decode(request.header("x-manafish-signature").unwrap_or_default())?;
    assert_eq!(sent_signature, signature);
    assert_eq!(request.body, content);
    // 256 KiB chunks: 37 %, 74 %, then the last chunk asks to be released.
    assert_eq!(reported.load(Ordering::Acquire), 74);
    assert_eq!(releases.load(Ordering::Acquire), 1);
    Ok(())
  }

  /// # Errors
  /// Returns an error if the mock ROV fails.
  ///
  /// # Panics
  /// Panics if a withheld last chunk still reaches the ROV.
  #[tokio::test]
  async fn a_withheld_last_chunk_never_reaches_the_rov() -> TestResult {
    let directory = tempfile::tempdir()?;
    let archive = directory.path().join("closure.zst");
    let content = vec![7_u8; 3 * CHUNK_BYTES];
    std::fs::write(&archive, &content)?;
    let (base, rov) = mock_rov("202 Accepted").await?;
    let result = put_update(
      &base,
      &archive,
      &update_of(content.len())?,
      REQUEST_ID,
      b"sig",
      |_| {},
      || false,
    )
    .await;
    assert!(result.is_err());
    let request = rov.await?.ok_or("no request")?;
    assert!(request.body.len() <= 2 * CHUNK_BYTES);
    Ok(())
  }

  /// # Errors
  /// Returns an error if the mock ROV fails.
  ///
  /// # Panics
  /// Panics if a refusal loses the ROV's reason.
  #[tokio::test]
  async fn refusals_carry_the_rovs_reason() -> TestResult {
    let directory = tempfile::tempdir()?;
    let archive = directory.path().join("closure.zst");
    std::fs::write(&archive, b"x")?;
    let (base, rov) = mock_rov("409 Conflict|depth hold is active\n").await?;
    let error = put_update(&base, &archive, &update_of(1)?, REQUEST_ID, b"sig", |_| {}, || true)
      .await
      .err()
      .unwrap_or_default();
    assert_eq!(error, "The ROV refused the update: depth hold is active");
    rov.await?;
    Ok(())
  }

  /// # Errors
  /// Returns an error if an update cannot begin.
  ///
  /// # Panics
  /// Panics if a second update can begin.
  #[test]
  fn only_one_update_runs_at_a_time() -> TestResult {
    let state = RovUpdateState::default();
    let _token = state.begin()?;
    assert!(state.begin().is_err());
    state.finish();
    assert!(!state.running());
    state.begin()?;
    Ok(())
  }

  /// # Errors
  /// Returns an error if an update cannot begin.
  ///
  /// # Panics
  /// Panics if Cancel and the last chunk can both win.
  #[test]
  fn cancel_and_the_last_chunk_exclude_each_other() -> TestResult {
    let state = RovUpdateState::default();
    assert!(!state.cancel());
    let token = state.begin()?;
    assert!(state.release_last_chunk());
    // The ROV may have the whole archive: Cancel no longer stops the install.
    assert!(!state.cancel());
    assert!(!token.is_cancelled());
    state.finish();

    let token = state.begin()?;
    assert!(state.cancel());
    assert!(token.is_cancelled());
    assert!(!state.release_last_chunk());
    Ok(())
  }
}
