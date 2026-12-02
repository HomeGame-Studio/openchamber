"""Exercise the exported installer with real filesystem state and a fake package installer."""
import json
import os
import pathlib
import subprocess
import sys
import tempfile
from unittest.mock import patch

namespace = {"__name__": "fixture"}
exec(sys.stdin.read(), namespace)
provision = namespace["provision"]
scenario = sys.argv[1]
real_run = subprocess.run

with tempfile.TemporaryDirectory(prefix="teamforge-artifact-installer-") as temporary:
    parent = pathlib.Path(temporary)
    base = parent / "tools"
    alias = parent / "teamforge-python"
    config = {"base": str(base), "python": str(alias), "version": "fixture-v2", "requirements": "fixture==1 --hash=sha256:test", "verify": "import fixture"}
    calls = []
    old = base / "releases" / "fixture-v1"
    old.mkdir(parents=True)
    (old / "keep.txt").write_text("previous working release")
    current = base / "current"
    current.symlink_to(old)
    new = base / "releases" / config["version"]
    if scenario == "interrupted":
        new.mkdir()
        (new / ".installing").write_text(config["version"])
        (new / "incomplete.txt").write_text("incomplete")
    if scenario == "unmanaged":
        new.mkdir()
        (new / "user.txt").write_text("preserve")
    if scenario == "alias-conflict":
        alias.write_text("preserve executable")
    if scenario == "unsafe-directory":
        base.chmod(0o777)

    def run(args, **options):
        calls.append(args)
        assert options["cwd"] == "/"
        assert "FAKE_CLOUD_SECRET" not in options["env"]
        assert options["env"]["PIP_CONFIG_FILE"] == "/dev/null"
        if "venv" in args:
            if scenario == "advertised-alias":
                real_run([sys.executable, '-I', '-m', 'venv', '--without-pip', '--copies', str(new)], check=True)
            else:
                (new / "bin").mkdir()
                (new / "bin/python").write_text("fixture executable")
        elif "pip" in args:
            assert "--require-hashes" in args and "--only-binary=:all:" in args
            assert "--isolated" in args and "--no-cache-dir" in args
            assert args[args.index("--index-url")+1] == "https://pypi.org/simple"
            if scenario == "pip-failure":
                raise subprocess.CalledProcessError(1, args)
        else:
            assert args[:4] == ["runuser", "-u", "builder", "--"]
            assert options["env"]["HOME"] == "/home/builder"
            assert pathlib.Path(os.readlink(current)) == old or scenario == "success"
            if scenario == "builder-failure":
                raise subprocess.CalledProcessError(1, args)

    failed = scenario in {"pip-failure", "builder-failure", "unmanaged", "alias-conflict", "unsafe-directory"}
    with patch.dict(os.environ, {"FAKE_CLOUD_SECRET": "fixture-only"}), patch("subprocess.run", run):
        try:
            provision(config)
            assert not failed, "expected provisioning refusal"
        except (RuntimeError, subprocess.CalledProcessError):
            assert failed, "unexpected provisioning failure"
        if not failed:
            assert pathlib.Path(os.readlink(current)) == new
            assert alias.is_file() and not alias.is_symlink()
            assert os.access(alias, os.X_OK)
            assert (new / ".ready").read_text() == config["version"]
            assert not (new / "incomplete.txt").exists()
            installs = len([call for call in calls if "pip" in call])
            if scenario == "success":
                provision(config)
                assert len([call for call in calls if "pip" in call]) == installs == 1
        else:
            assert pathlib.Path(os.readlink(current)) == old
            if scenario in {"pip-failure", "builder-failure"}:
                assert not new.exists()
            if scenario == "unmanaged":
                assert (new / "user.txt").read_text() == "preserve"
            if scenario == "alias-conflict":
                assert alias.read_text() == "preserve executable"
        assert (old / "keep.txt").read_text() == "previous working release"
    if scenario == "advertised-alias":
        result = real_run([str(alias), '-I', '-c', 'import sys; print(sys.prefix)'], check=True, capture_output=True, text=True)
        assert pathlib.Path(result.stdout.strip()).resolve() == new.resolve(), 'advertised executable must retain venv package lookup'
    print(json.dumps({"scenario": scenario, "passed": True}))
