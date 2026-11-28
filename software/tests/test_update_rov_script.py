"""Guard software/scripts/update-rov.sh, the tether update of the CM5 (wiki 7.8).

No test reaches a device: they check the syntax, shellcheck (skipped where it
is missing; GitHub's Ubuntu runners have it) and the refusals that come before
any build or ssh connection.
"""

import os
from pathlib import Path
import shutil
import subprocess

import pytest


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "update-rov.sh"


def test_script_is_executable_bash():
    assert os.access(SCRIPT, os.X_OK)
    assert SCRIPT.read_text().startswith("#!/usr/bin/env bash\n")
    subprocess.run(["bash", "-n", SCRIPT], check=True)  # noqa: S603, S607


def test_script_is_shellcheck_clean():
    shellcheck = shutil.which("shellcheck")
    if shellcheck is None:
        pytest.skip("shellcheck is not installed")
    subprocess.run([shellcheck, SCRIPT], check=True)  # noqa: S603


@pytest.fixture
def repo(tmp_path):
    def git(*args):
        subprocess.run(  # noqa: S603
            ["git", "-c", "user.name=t", "-c", "user.email=t@t", *args],  # noqa: S607
            cwd=tmp_path,
            check=True,
            capture_output=True,
        )

    (tmp_path / "software" / "scripts").mkdir(parents=True)
    script = tmp_path / "software" / "scripts" / SCRIPT.name
    shutil.copy2(SCRIPT, script)
    git("init", "-q")
    git("add", ".")
    git("commit", "-qm", "init")
    return tmp_path, script


def run(script, *args):
    return subprocess.run(  # noqa: S603
        [script, *args],
        capture_output=True,
        text=True,
        stdin=subprocess.DEVNULL,
        check=False,
    )


def test_dirty_software_tree_is_refused_without_an_explicit_rev(repo):
    root, script = repo
    (root / "software" / "new.nix").write_text("{}")

    result = run(script)

    assert result.returncode == 1
    assert "uncommitted changes" in result.stderr


def test_unknown_rev_and_option_are_refused(repo):
    _, script = repo

    result = run(script, "--rev", "no-such-commit")
    assert result.returncode == 1
    assert "Unknown commit: no-such-commit" in result.stderr

    assert run(script, "--no-such-option").returncode == 2
