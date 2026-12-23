"""Builds wheels from small stand-ins for the programs and installs one."""

import base64
import csv
import email
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import sysconfig
import tempfile
import unittest
import zipfile
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

import build_wheels

ROOT = build_wheels.ROOT
VERSION = json.loads((ROOT / "package.json").read_text())["version"]
TARGETS = json.loads((ROOT / "platforms.json").read_text())
STAND_IN = "#!/bin/sh\necho \"{name} got $*\"\nexit 7\n"


class WheelsTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name) / "repository"
        self.programs = Path(folder.name) / "programs"
        self.output = Path(folder.name) / "wheels"
        for name in ["package.json", "platforms.json", "README.md", "LICENSE", "npm/cli/package.json"]:
            (self.root / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(ROOT / name, self.root / name)
        self.programs.mkdir()
        sums = ""
        for target in TARGETS:
            name = target["releaseFile"]
            content = STAND_IN.format(name=name).encode()
            (self.programs / name).write_bytes(content)
            sums += f"{hashlib.sha256(content).hexdigest()}  {name}\n"
        self.sums = self.root / "crates/actimate/SHA256SUMS"
        self.sums.parent.mkdir(parents=True)
        self.sums.write_text(sums)

    def build(self, output=None):
        return build_wheels.build_all(self.root, self.programs, output or self.output)

    def test_there_is_one_wheel_for_each_system(self):
        names = [wheel.name for wheel in self.build()]
        tags = [
            "macosx_11_0_arm64",
            "macosx_11_0_x86_64",
            "manylinux_2_17_x86_64.manylinux2014_x86_64",
            "manylinux_2_17_aarch64.manylinux2014_aarch64",
            "win_amd64",
        ]
        self.assertEqual(names, [f"actimate-{VERSION}-py3-none-{tag}.whl" for tag in tags])
        self.assertEqual(sorted(os.listdir(self.output)), sorted(names))

    def test_a_wheel_contains_its_program_and_nothing_unexpected(self):
        for wheel, target in zip(self.build(), TARGETS, strict=True):
            program = f"actimate-{VERSION}.data/scripts/{target['executable']}"
            info = f"actimate-{VERSION}.dist-info"
            with zipfile.ZipFile(wheel) as archive:
                modes = {entry.filename: entry.external_attr >> 16 for entry in archive.infolist()}
                self.assertEqual(
                    archive.read(program), (self.programs / target["releaseFile"]).read_bytes()
                )
            self.assertEqual(
                modes,
                {
                    program: 0o100755,
                    f"{info}/METADATA": 0o100644,
                    f"{info}/WHEEL": 0o100644,
                    f"{info}/licenses/LICENSE": 0o100644,
                    f"{info}/RECORD": 0o100644,
                },
            )

    def test_the_record_lists_the_checksum_of_every_file(self):
        for wheel in self.build():
            with zipfile.ZipFile(wheel) as archive:
                [record] = [name for name in archive.namelist() if name.endswith("/RECORD")]
                rows = list(csv.reader(archive.read(record).decode().splitlines()))
                self.assertEqual([row[0] for row in rows], archive.namelist())
                self.assertEqual(rows.pop(), [record, "", ""])
                for name, checksum, size in rows:
                    content = archive.read(name)
                    digest = base64.urlsafe_b64encode(hashlib.sha256(content).digest())
                    self.assertEqual(checksum, f"sha256={digest.decode().rstrip('=')}")
                    self.assertEqual(int(size), len(content))

    def test_the_description_names_the_license_and_the_public_repository(self):
        wheel = self.build()[2]
        with zipfile.ZipFile(wheel) as archive:
            info = f"actimate-{VERSION}.dist-info"
            metadata = email.message_from_bytes(archive.read(f"{info}/METADATA"))
            tags = email.message_from_bytes(archive.read(f"{info}/WHEEL")).get_all("Tag")
        self.assertEqual(metadata["Name"], "actimate")
        self.assertEqual(metadata["Version"], VERSION)
        self.assertEqual(metadata["License-Expression"], "LicenseRef-Proprietary")
        self.assertEqual(
            metadata["Project-URL"], "Repository, https://github.com/actimatehq/actimate-cli"
        )
        self.assertIn("uv tool install actimate", metadata.get_payload())
        self.assertEqual(
            tags, ["py3-none-manylinux_2_17_x86_64", "py3-none-manylinux2014_x86_64"]
        )

    def test_the_same_programs_give_the_same_wheels(self):
        first = [wheel.read_bytes() for wheel in self.build()]
        for name in os.listdir(self.programs):
            os.utime(self.programs / name, (0, 0))
        second = [wheel.read_bytes() for wheel in self.build(self.output.with_name("again"))]
        self.assertEqual(first, second)

    def test_a_program_with_another_checksum_stops_everything(self):
        last = self.programs / TARGETS[-1]["releaseFile"]
        last.write_bytes(last.read_bytes() + b"\n")
        with self.assertRaisesRegex(build_wheels.ReleaseError, f"the checksum of {last.name} is wrong"):
            self.build()
        self.assertFalse(self.output.exists())
        lines = self.sums.read_text().splitlines(keepends=True)
        self.sums.write_text("".join(lines[:-1]))
        with self.assertRaises(build_wheels.ReleaseError):
            self.build()

    def test_existing_wheels_are_never_replaced(self):
        self.output.mkdir()
        (self.output / "keep").write_text("keep")
        with self.assertRaises(FileExistsError):
            self.build()
        self.assertEqual(os.listdir(self.output), ["keep"])

    def test_the_command_reports_problems(self):
        output, errors = io.StringIO(), io.StringIO()
        with redirect_stdout(output), redirect_stderr(errors):
            self.assertEqual(build_wheels.main([]), 2)
            self.assertEqual(build_wheels.main([str(self.root / "missing"), str(self.output)]), 1)
        self.assertIn("Usage: ", errors.getvalue())
        self.assertIn("building the wheels failed: ", errors.getvalue())
        self.assertEqual(output.getvalue(), "")
        self.assertFalse(self.output.exists())

    def test_an_installed_wheel_runs_its_program(self):
        """Uses the wheel of this system, with a script as the program."""
        system = sysconfig.get_platform().replace("-", "_").replace(".", "_")
        architecture = re.search(r"(arm64|aarch64|x86_64|universal2)$", system).group()
        architecture = os.uname().machine if architecture == "universal2" else architecture
        self.build()
        environment = self.output.with_name("environment")
        subprocess.run([sys.executable, "-m", "venv", environment], check=True)
        pip = [environment / "bin/python", "-m", "pip", "--disable-pip-version-check"]
        install = ["install", "--quiet", "--no-index", "--find-links", self.output, "actimate"]
        subprocess.run([*pip, *install], check=True)
        ran = subprocess.run(
            [environment / "bin/actimate", "task", "list"], capture_output=True, text=True, check=False
        )
        prefix = "actimate-darwin" if sys.platform == "darwin" else "actimate-linux"
        suffix = "x64" if architecture == "x86_64" else "arm64"
        self.assertEqual(ran.stdout, f"{prefix}-{suffix} got task list\n")
        self.assertEqual(ran.returncode, 7)
        subprocess.run([*pip, "uninstall", "--quiet", "--yes", "actimate"], check=True)
        self.assertFalse((environment / "bin/actimate").exists())


if __name__ == "__main__":
    unittest.main()
