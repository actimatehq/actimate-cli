"""Builds one wheel for each system from the programs of a release.

Usage: python3 pypi/build_wheels.py <folder with the programs> <new folder>

A wheel is a zip file with a fixed layout, so this needs no other package:
https://packaging.python.org/specifications/binary-distribution-format/
"""

import base64
import hashlib
import json
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS = "actimate-{version}.data/scripts/"
INFO = "actimate-{version}.dist-info/"
METADATA = """\
Metadata-Version: 2.4
Name: actimate
Version: {version}
Summary: {summary}
Home-page: https://actimate.io
Author: Actimate
Author-email: support@actimate.io
License-Expression: LicenseRef-Proprietary
License-File: LICENSE
Keywords: actimate,productivity,tasks,habits,cli
Classifier: Environment :: Console
Classifier: Operating System :: MacOS
Classifier: Operating System :: Microsoft :: Windows
Classifier: Operating System :: POSIX :: Linux
Project-URL: Repository, https://github.com/actimatehq/actimate-cli
Requires-Python: >=3.8
Description-Content-Type: text/markdown

"""


class ReleaseError(Exception):
    """Something about the release is not as it has to be."""


def read_checksums(path: Path) -> dict[str, str]:
    lines = path.read_text(encoding="utf-8").splitlines()
    pairs = [line.split("  ") for line in lines]
    return {name: checksum for checksum, name in pairs}


def read_program(folder: Path, name: str, checksums: dict[str, str]) -> bytes:
    content = (folder / name).read_bytes()
    if hashlib.sha256(content).hexdigest() != checksums.get(name):
        raise ReleaseError(f"the checksum of {name} is wrong")
    return content


def wheel_name(version: str, tag: str) -> str:
    return f"actimate-{version}-py3-none-{tag}.whl"


def record_line(name: str, content: bytes) -> str:
    digest = base64.urlsafe_b64encode(hashlib.sha256(content).digest())
    return f"{name},sha256={digest.rstrip(b'=').decode()},{len(content)}\n"


def add(archive: zipfile.ZipFile, name: str, content: bytes, mode: int) -> None:
    # A fixed time, so that the same input gives the same file.
    entry = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
    entry.create_system = 3
    entry.external_attr = (0o100000 | mode) << 16
    entry.compress_type = zipfile.ZIP_DEFLATED
    archive.writestr(entry, content)


def build_wheel(root: Path, target: dict, program: bytes, version: str, output: Path) -> Path:
    """Writes the wheel for one system and returns its path."""
    info = INFO.format(version=version)
    summary = json.loads((root / "npm/cli/package.json").read_text(encoding="utf-8"))["description"]
    metadata = METADATA.format(version=version, summary=summary)
    # A tag can stand for several.
    tags = "".join(f"Tag: py3-none-{tag}\n" for tag in target["wheelTag"].split("."))
    files = {
        SCRIPTS.format(version=version) + target["executable"]: program,
        info + "METADATA": metadata.encode() + (root / "README.md").read_bytes(),
        info + "WHEEL": f"Wheel-Version: 1.0\nGenerator: actimate\nRoot-Is-Purelib: false\n{tags}".encode(),
        info + "licenses/LICENSE": (root / "LICENSE").read_bytes(),
    }
    record = "".join(record_line(name, content) for name, content in files.items())
    files[info + "RECORD"] = f"{record}{info}RECORD,,\n".encode()
    path = output / wheel_name(version, target["wheelTag"])
    with zipfile.ZipFile(path, "x") as archive:
        for name, content in files.items():
            add(archive, name, content, 0o755 if "/scripts/" in name else 0o644)
    return path


def build_all(root: Path, programs: Path, output: Path) -> list[Path]:
    version = json.loads((root / "package.json").read_text(encoding="utf-8"))["version"]
    targets = json.loads((root / "platforms.json").read_text(encoding="utf-8"))
    checksums = read_checksums(root / "crates/actimate/SHA256SUMS")
    # Nothing is written before every program is known to be right.
    contents = [read_program(programs, target["releaseFile"], checksums) for target in targets]
    output.mkdir()
    return [
        build_wheel(root, target, content, version, output)
        for target, content in zip(targets, contents, strict=True)
    ]


def main(arguments: list[str]) -> int:
    if len(arguments) != 2:
        print(__doc__.strip().splitlines()[2], file=sys.stderr)
        return 2
    try:
        wheels = build_all(ROOT, Path(arguments[0]), Path(arguments[1]))
    except (ReleaseError, OSError) as error:
        print(f"building the wheels failed: {error}", file=sys.stderr)
        return 1
    for wheel in wheels:
        print(f"{wheel.name} {wheel.stat().st_size} bytes")
        for entry in zipfile.ZipFile(wheel).infolist():
            print(f"  {entry.external_attr >> 16 & 0o777:04o} {entry.file_size} {entry.filename}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
