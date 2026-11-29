"""Mainboard: nix/manafish-update.sh, the root side of the in-app update (wiki 6.8).

The script runs under a temporary MANAFISH_UPDATE_ROOT with fake minisign,
zstd, nix-store, nix-env, systemctl, systemd-notify and sync on PATH; jq, grep
and coreutils are the host's. The fake "archive" is the list of store paths
that nix-store --import prints; the fake nix-env keeps system-<n>-link
generations like the real one. The fake systemd-notify keeps the last status
in <root>/phase, and every fake call is logged with that phase.
run/booted-system, when a test sets it, names the generation that booted.
"""

import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import textwrap
import time

import pytest


SCRIPT = Path(__file__).resolve().parents[1] / "nix" / "manafish-update.sh"
VERSION = "1.2.0-mb.2"
NEW = "/nix/store/" + "n" * 32 + "-nixos-system-manafish-25.11"
OLD = "/nix/store/" + "o" * 32 + "-nixos-system-manafish-25.11"
OLDER = "/nix/store/" + "p" * 32 + "-nixos-system-manafish-25.11"
SIGNED = f"timestamp:1764000000\tfile:cm5-mainboard-{VERSION}.closure.zst\thashed"

pytestmark = pytest.mark.skipif(
    shutil.which("jq") is None, reason="jq is not installed"
)

_LOG = """
log() {
  local phase=none
  if [[ -f $MANAFISH_UPDATE_ROOT/phase ]]; then
    phase=$(cat "$MANAFISH_UPDATE_ROOT/phase")
  fi
  echo "$phase $(basename "$0")${*:+ $*}" >>"$MANAFISH_UPDATE_ROOT/calls.log"
}
[[ $(basename "$0") == systemd-notify ]] || log "$@"
"""

FAKES = {
    "minisign": """
        [[ $1 == -V && $2 == -Q && $3 == -p && $4 == "$EXPECTED_KEY" ]] || exit 9
        [[ -z ${FAKE_MINISIGN_FAIL:-} ]] || { echo "Signature verification failed" >&2; exit 1; }
        if [[ -n ${FAKE_MINISIGN_SWAP:-} ]]; then
          staged=$MANAFISH_UPDATE_ROOT/home/pi/.local/share/manafish/update
          echo /nix/store/evil >"$staged/closure.zst"
          echo '{"version": "9.9.9-mb.9"}' >"$staged/request.json"
          [[ $(stat -c %a "$(dirname "$6")") == 700 ]] || exit 8
        fi
        printf '%s\\n' "$FAKE_MINISIGN_COMMENT"
    """,
    "zstd": """
        [[ $1 == -dc ]] || exit 9
        [[ -z ${FAKE_ZSTD_HANG:-} ]] || { touch "$MANAFISH_UPDATE_ROOT/hanging"; sleep 30; }
        cat "$2"
    """,
    "nix-store": """
        case $1 in
          --import) [[ -z ${FAKE_IMPORT_FAIL:-} ]] || exit 1; cat ;;
          --gc) ;;
          *) exit 9 ;;
        esac
    """,
    "systemctl": """
        [[ $1 == reboot ]] || exit 9
        [[ -z ${FAKE_REBOOT_FAIL:-} ]] || exit 1
        [[ -z ${FAKE_REBOOT_HANG:-} ]] || { touch "$MANAFISH_UPDATE_ROOT/hanging"; sleep 30; }
    """,
    "sync": "",
    "systemd-notify": """
        [[ $1 == --status=* ]] || exit 9
        printf '%s' "${1#--status=}" >"$MANAFISH_UPDATE_ROOT/phase"
    """,
    "nix-env": r"""
        [[ $1 == -p ]] || exit 9
        profile=$2
        dir=$(dirname "$profile")
        generations() { ls "$dir" | sed -n 's/^system-\([0-9]*\)-link$/\1/p' | sort -n; }
        current() { readlink "$profile" | sed 's/^system-\([0-9]*\)-link$/\1/'; }
        point() { ln -sfn "system-$1-link" "$profile"; }
        case $3 in
          --set)
            next=$(( $(generations | tail -n 1) + 1 ))
            ln -s "$MANAFISH_UPDATE_ROOT$4" "$dir/system-$next-link"
            point "$next" ;;
          --switch-generation) point "$4" ;;
          --rollback)
            previous=$(generations | awk -v c="$(current)" '$1 < c' | tail -n 1)
            [[ -n $previous ]] || exit 1
            point "$previous" ;;
          --delete-generations)
            for n in "${@:4}"; do
              [[ $n =~ ^[0-9]+$ && $n != "$(current)" ]] || exit 1
              rm "$dir/system-$n-link"
            done ;;
          *) exit 9 ;;
        esac
    """,
}


def system(root: Path, store_path: str, *, version=VERSION, switch_fails=False):
    """A fake NixOS toplevel with the image markers and switch-to-configuration."""
    path = root / store_path.lstrip("/")
    (path / "bin").mkdir(parents=True)
    (path / "manafish-product").write_text("cm5-mainboard")
    (path / "manafish-image-version").write_text(version)
    switch = path / "bin" / "switch-to-configuration"
    switch.write_text(
        "#!/usr/bin/env bash\n"
        f'echo "$(cat "$MANAFISH_UPDATE_ROOT/phase") '
        f'switch {store_path} $*" >>"$MANAFISH_UPDATE_ROOT/calls.log"\n'
        f"exit {1 if switch_fails else 0}\n"
    )
    switch.chmod(0o755)


@pytest.fixture
def root(tmp_path):
    root = tmp_path / "root"
    fakes = tmp_path / "bin"
    fakes.mkdir()
    for name, body in FAKES.items():
        fake = fakes / name
        fake.write_text("#!/usr/bin/env bash\n" + _LOG + textwrap.dedent(body))
        fake.chmod(0o755)
    (root / "run").mkdir(parents=True)
    (root / "persistent").mkdir()
    profiles = root / "nix" / "var" / "nix" / "profiles"
    profiles.mkdir(parents=True)
    system(root, OLDER)
    system(root, OLD)
    (profiles / "system-1-link").symlink_to(root / OLDER.lstrip("/"))
    (profiles / "system-2-link").symlink_to(root / OLD.lstrip("/"))
    (profiles / "system").symlink_to("system-2-link")
    staging = root / "home" / "pi" / ".local" / "share" / "manafish" / "update"
    staging.mkdir(parents=True)
    (staging / "closure.zst").write_text(f"{OLD}\n{NEW}\n")
    (staging / "closure.zst.minisig").write_text("signature")
    (staging / "request.json").write_text(
        json.dumps({"version": VERSION, "storePath": NEW})
    )
    return root


def run_env(root: Path, **env: str) -> dict[str, str]:
    key = root / "update-signing.pub"
    return {
        "PATH": f"{root.parent / 'bin'}:{os.environ['PATH']}",
        "MANAFISH_UPDATE_ROOT": str(root),
        "MANAFISH_UPDATE_KEY": str(key),
        "EXPECTED_KEY": str(key),
        "FAKE_MINISIGN_COMMENT": SIGNED,
        **env,
    }


def run(root: Path, action: str, **env: str):
    return subprocess.run(  # noqa: S603
        [SCRIPT, action],
        capture_output=True,
        text=True,
        check=False,
        env=run_env(root, **env),
    )


def phase(root: Path) -> str:
    return (root / "phase").read_text()


def run_file(root: Path, name: str) -> str | None:
    path = root / "run" / "manafish-update" / name
    return path.read_text().rstrip("\n") if path.exists() else None


def error(root: Path) -> str | None:
    return run_file(root, "error")


def generations(root: Path) -> dict[str, object]:
    return json.loads(
        (root / "run" / "manafish-update" / "generations.json").read_text()
    )


def calls(root: Path) -> list[str]:
    log = root / "calls.log"
    return log.read_text().splitlines() if log.exists() else []


def profile(root: Path) -> tuple[str, list[str]]:
    profiles = root / "nix" / "var" / "nix" / "profiles"
    links = sorted(path.name for path in profiles.glob("system-*-link"))
    return (profiles / "system").readlink().name, links


def staging(root: Path) -> list[str]:
    directory = root / "home" / "pi" / ".local" / "share" / "manafish" / "update"
    return sorted(path.name for path in directory.iterdir())


def work(root: Path) -> Path:
    return root / "persistent" / "manafish-update"


def boot(root: Path, store_path: str) -> None:
    """Pretend the system at store_path booted (run/booted-system)."""
    (root / "run" / "booted-system").symlink_to(root / store_path.lstrip("/"))


def point_profile(root: Path, generation: int) -> None:
    link = root / "nix" / "var" / "nix" / "profiles" / "system"
    link.unlink()
    link.symlink_to(f"system-{generation}-link")


def generation_target(root: Path, generation: int) -> str:
    link = root / "nix" / "var" / "nix" / "profiles" / f"system-{generation}-link"
    return "/" + str(link.readlink().relative_to(root))


PROFILES = "nix/var/nix/profiles/system"


def test_script_is_executable_bash_and_shellcheck_clean():
    assert os.access(SCRIPT, os.X_OK)
    subprocess.run(["bash", "-n", SCRIPT], check=True)  # noqa: S603, S607
    shellcheck = shutil.which("shellcheck")
    if shellcheck is not None:
        subprocess.run([shellcheck, SCRIPT], check=True)  # noqa: S603


def test_install_verifies_imports_boots_and_reboots(root):
    system(root, NEW)
    error_file = root / "run" / "manafish-update" / "error"
    error_file.parent.mkdir()
    error_file.write_text("an earlier failure")

    result = run(root, "install")

    assert result.returncode == 0, result.stderr
    assert phase(root) == "rebooting"
    assert error(root) is None
    # systemd forgets the unit once it exited 0; the marker outlives it.
    assert run_file(root, "rebooting") == "install"
    copied = work(root)
    log = calls(root)
    assert log[0] == (
        f"verifying minisign -V -Q -p {root}/update-signing.pub "
        f"-m {copied}/closure.zst -x {copied}/closure.zst.minisig"
    )
    # The two sides of the import pipe run at the same time.
    assert sorted(log[1:3]) == [
        "importing nix-store --import",
        f"importing zstd -dc {copied}/closure.zst",
    ]
    # No nix-store --gc: manafish-update-gc.service runs it after the reboot.
    assert log[3:] == [
        f"installing nix-env -p {root}/{PROFILES} --set {NEW}",
        f"installing switch {NEW} boot",
        f"installing nix-env -p {root}/{PROFILES} --delete-generations 1",
        "rebooting sync",
        "rebooting systemctl reboot",
    ]
    # The booted generation stays for a rollback; the one before it goes.
    assert profile(root) == ("system-3-link", ["system-2-link", "system-3-link"])
    assert staging(root) == []
    assert not copied.exists()


def test_install_reads_only_a_root_owned_copy_of_the_staged_files(root):
    system(root, NEW)

    # pi swaps its archive while minisign checks the copy.
    result = run(root, "install", FAKE_MINISIGN_SWAP="1")

    assert result.returncode == 0, result.stderr
    assert generation_target(root, 3) == NEW
    assert not work(root).exists()


def test_symlinked_staged_file_is_refused(root, tmp_path):
    archive = root / "home/pi/.local/share/manafish/update/closure.zst"
    elsewhere = tmp_path / "elsewhere"
    elsewhere.write_text(f"{NEW}\n")
    archive.unlink()
    archive.symlink_to(elsewhere)

    result = run(root, "install")

    assert result.returncode == 1
    assert error(root) == "A staged file is not a regular file"
    assert calls(root) == []
    assert not work(root).exists()


def test_install_counts_from_the_booted_generation_not_the_profile(root):
    # Generation 2 never booted: the operator booted generation 1 by hand.
    boot(root, OLDER)
    system(root, NEW)

    result = run(root, "install")

    assert result.returncode == 0, result.stderr
    assert calls(root)[3:6] == [
        f"installing nix-env -p {root}/{PROFILES} --switch-generation 1",
        f"installing nix-env -p {root}/{PROFILES} --delete-generations 2",
        f"installing nix-env -p {root}/{PROFILES} --set {NEW}",
    ]
    # The booted generation 1 stays; the one that did not boot is gone.
    assert profile(root) == ("system-2-link", ["system-1-link", "system-2-link"])
    assert generation_target(root, 1) == OLDER
    assert generation_target(root, 2) == NEW


def test_install_drops_generations_above_the_current_one_first(root):
    system(root, NEW)
    point_profile(root, 1)

    result = run(root, "install")

    assert result.returncode == 0, result.stderr
    assert f"installing nix-env -p {root}/{PROFILES} --delete-generations 2" in calls(
        root
    )
    # --set then takes number 2 again, right above the booted generation.
    assert profile(root) == ("system-2-link", ["system-1-link", "system-2-link"])


@pytest.mark.parametrize(
    ("booted", "old", "generation", "kept"),
    [
        (None, OLD, 2, ["system-1-link", "system-2-link"]),
        (OLDER, OLDER, 1, ["system-1-link"]),
    ],
)
def test_failed_boot_entry_restores_the_booted_generation(
    root, booted, old, generation, kept
):
    if booted is not None:
        boot(root, booted)
    system(root, NEW, switch_fails=True)

    result = run(root, "install")

    assert result.returncode == 1
    assert error(root) == (
        "The new system could not be made the boot default; "
        "the ROV keeps its current system"
    )
    new = len(kept) + 1
    assert calls(root)[-5:] == [
        f"installing switch {NEW} boot",
        f"installing nix-env -p {root}/{PROFILES} --switch-generation {generation}",
        f"installing switch {old} boot",
        f"installing nix-env -p {root}/{PROFILES} --delete-generations {new}",
        "installing nix-store --gc",
    ]
    assert profile(root) == (f"system-{generation}-link", kept)


def test_bad_signature_stops_before_the_import(root):
    system(root, NEW)

    result = run(root, "install", FAKE_MINISIGN_FAIL="1")

    assert result.returncode == 1
    assert error(root) == (
        "The archive's signature is not valid for this ROV's release key"
    )
    # Nothing was imported, so nothing is collected either.
    assert [call.split()[1] for call in calls(root)] == ["minisign"]
    assert profile(root) == ("system-2-link", ["system-1-link", "system-2-link"])


@pytest.mark.parametrize(
    "comment",
    [
        "timestamp:1\tfile:cm5-mainboard-1.2.0-mb.1.closure.zst\thashed",
        "timestamp:1\tfile:cm5-mainboard-1.2.0-mb.2.img.zst\thashed",
        f"timestamp:1 file:cm5-mainboard-{VERSION}.closure.zst.old",
    ],
)
def test_signature_for_another_file_is_refused(root, comment):
    system(root, NEW)

    result = run(root, "install", FAKE_MINISIGN_COMMENT=comment)

    assert result.returncode == 1
    assert error(root) == f"The signature is for another file: {comment}"
    assert not any("nix-store" in call for call in calls(root))


@pytest.mark.parametrize(
    ("archive", "marker", "message"),
    [
        (f"{OLD}\n", None, f"The archive does not contain {NEW}"),
        (
            None,
            ("manafish-product", "cm4-carrier"),
            "The archive is not a cm5-mainboard system",
        ),
        (
            None,
            ("manafish-image-version", "1.2.0-mb.3"),
            f"The archive's system is not version {VERSION}",
        ),
    ],
)
def test_imported_system_must_be_the_signed_release(root, archive, marker, message):
    system(root, NEW)
    if archive is not None:
        (root / "home/pi/.local/share/manafish/update/closure.zst").write_text(archive)
    if marker is not None:
        (root / NEW.lstrip("/") / marker[0]).write_text(marker[1])

    result = run(root, "install")

    assert result.returncode == 1
    assert error(root) == message
    assert not any("--set" in call for call in calls(root))
    assert calls(root)[-1] == "importing nix-store --gc"


@pytest.mark.parametrize(
    ("field", "value", "message"),
    [
        ("version", "1.2.0", "Invalid version 1.2.0"),
        ("storePath", "/nix/store/x-nixos-system-y", "Invalid store path"),
        ("storePath", f"{NEW}/../../etc", "Invalid store path"),
    ],
)
def test_malformed_requests_are_refused_before_minisign(root, field, value, message):
    request = root / "home/pi/.local/share/manafish/update/request.json"
    data = json.loads(request.read_text())
    data[field] = value
    request.write_text(json.dumps(data))

    result = run(root, "install")

    assert result.returncode == 1
    assert str(error(root)).startswith(message)
    assert calls(root) == []


def test_missing_staged_files_fail(root):
    (root / "home/pi/.local/share/manafish/update/closure.zst.minisig").unlink()

    result = run(root, "install")

    assert result.returncode == 1
    assert error(root) == "No staged update was found"


def test_failed_import_reports_the_step_and_collects_garbage(root):
    result = run(root, "install", FAKE_IMPORT_FAIL="1")

    assert result.returncode == 1
    assert str(error(root)).startswith("The importing step failed: ")
    assert "systemctl" not in " ".join(calls(root))
    # The paths imported before the failure are unrooted.
    assert calls(root)[-1] == "importing nix-store --gc"
    assert not work(root).exists()
    # The unit's end refreshes the rollback target.
    assert generations(root) == {
        "rollbackAvailable": True,
        "previousImageVersion": VERSION,
    }


@pytest.mark.parametrize(
    ("hang", "returncode", "message", "marker"),
    [
        (
            "FAKE_ZSTD_HANG",
            1,
            "The update was stopped during the importing step",
            None,
        ),
        # The reboot itself stops the unit: no failure, the marker stays.
        ("FAKE_REBOOT_HANG", -signal.SIGTERM, None, "install"),
    ],
)
def test_stopped_unit_reports_the_phase_it_stopped_in(
    root, hang, returncode, message, marker
):
    system(root, NEW)
    process = subprocess.Popen(  # noqa: S603
        [SCRIPT, "install"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
        env=run_env(root, **{hang: "1"}),
    )
    try:
        deadline = time.monotonic() + 10
        while not (root / "hanging").exists():
            assert time.monotonic() < deadline, "the step never started"
            time.sleep(0.05)
        # systemd signals the whole control group of the unit.
        os.killpg(process.pid, signal.SIGTERM)
        assert process.wait(timeout=10) == returncode
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGKILL)
    assert error(root) == message
    assert run_file(root, "rebooting") == marker


def test_failed_reboot_fails_without_the_marker(root):
    system(root, NEW)
    marker = root / "run" / "manafish-update" / "rebooting"
    marker.parent.mkdir()
    marker.write_text("rollback")

    result = run(root, "install", FAKE_REBOOT_FAIL="1")

    assert result.returncode == 1
    assert error(root) == (
        "The reboot could not be started; "
        "the ROV boots the selected system at its next start"
    )
    assert not marker.exists()


def test_rollback_boots_the_previous_generation(root):
    result = run(root, "rollback")

    assert result.returncode == 0, result.stderr
    assert phase(root) == "rebooting"
    assert run_file(root, "rebooting") == "rollback"
    assert calls(root) == [
        f"installing nix-env -p {root}/{PROFILES} --switch-generation 1",
        f"installing switch {OLDER} boot",
        "rebooting sync",
        "rebooting systemctl reboot",
    ]
    assert profile(root)[0] == "system-1-link"


def test_rollback_goes_below_the_booted_generation(root):
    # Generation 3 was installed but the ROV still runs generation 2.
    system(root, NEW)
    (root / "nix/var/nix/profiles/system-3-link").symlink_to(root / NEW.lstrip("/"))
    point_profile(root, 3)
    boot(root, OLD)

    result = run(root, "rollback")

    assert result.returncode == 0, result.stderr
    assert calls(root)[:2] == [
        f"installing nix-env -p {root}/{PROFILES} --switch-generation 1",
        f"installing switch {OLDER} boot",
    ]


def test_failed_rollback_restores_the_booted_generation(root):
    shutil.rmtree(root / OLDER.lstrip("/"))
    system(root, OLDER, switch_fails=True)

    result = run(root, "rollback")

    assert result.returncode == 1
    assert error(root) == (
        "The previous system could not be made the boot default; "
        "the ROV keeps its current system"
    )
    assert profile(root)[0] == "system-2-link"
    assert calls(root)[-1] == f"installing switch {OLD} boot"


def test_rollback_without_a_previous_generation_fails(root):
    point_profile(root, 1)

    result = run(root, "rollback")

    assert result.returncode == 1
    assert error(root) == "There is no generation before the running one"
    assert "systemctl" not in " ".join(calls(root))
    assert generations(root) == {
        "rollbackAvailable": False,
        "previousImageVersion": None,
    }


@pytest.mark.parametrize(
    ("setup", "expected"),
    [
        (
            lambda _root: None,
            {"rollbackAvailable": True, "previousImageVersion": VERSION},
        ),
        # Counted from the booted generation 1: nothing below it.
        (
            lambda root: boot(root, OLDER),
            {"rollbackAvailable": False, "previousImageVersion": None},
        ),
        # An image older than the in-app update has no valid version marker.
        (
            lambda root: (
                root / OLDER.lstrip("/") / "manafish-image-version"
            ).write_text("1.2.0"),
            {"rollbackAvailable": True, "previousImageVersion": None},
        ),
    ],
)
def test_info_writes_the_rollback_target(root, setup, expected):
    (root / OLDER.lstrip("/") / "manafish-image-version").write_text(VERSION)
    setup(root)

    result = run(root, "info")

    assert result.returncode == 0, result.stderr
    assert generations(root) == expected
    assert calls(root) == []


def test_usage_and_missing_key(root):
    assert run(root, "switch").returncode == 2
    result = subprocess.run(  # noqa: S603
        [SCRIPT, "install"],
        capture_output=True,
        text=True,
        check=False,
        env={"PATH": os.environ["PATH"], "MANAFISH_UPDATE_ROOT": str(root)},
    )
    assert result.returncode == 1
    assert "MANAFISH_UPDATE_KEY" in result.stderr
