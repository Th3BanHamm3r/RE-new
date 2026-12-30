"""Export working files, or explicitly sign and compare an allowlisted runtime."""

import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
WEB_EXT = ROOT / "node_modules" / "web-ext" / "bin" / "web-ext.js"
RUNTIME = (
    "manifest.json",
    "background.js",
    "contentScript.js",
    "renew.js",
    "media.js",
    "icon16.png",
    "icon48.png",
    "icon128.png",
    "assets/overlay.css",
    "assets/brand-glyph.png",
)
SIGNATURE = {
    "META-INF/" + name
    for name in (
        "manifest.mf",
        "mozilla.sf",
        "mozilla.rsa",
        "cose.manifest",
        "cose.sig",
    )
}
# This extension is a few hundred KiB. Leave room for larger artwork and
# Mozilla metadata, while bounding work even on an untrusted local XPI.
MAX_XPI_BYTES = 32 * 1024 * 1024
MAX_METADATA_BYTES = 1024 * 1024


def safe_file(name):
    path = ROOT / name
    if path.resolve() != path or not stat.S_ISREG(path.lstat().st_mode):
        raise ValueError(f"Expected a regular file without links: {name}")
    return path


def source_files():
    # An empty temporary index means tracked-but-ignored files are excluded too.
    # Ignore rules come from this tree, independent of global Git preferences.
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    with tempfile.TemporaryDirectory() as gitdir:
        config = Path(gitdir) / "empty-config"
        config.touch()
        env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=str(config))
        subprocess.run(
            ["git", "init", "--quiet", "--bare", "--template=", gitdir],
            check=True,
            env=env,
        )
        data = subprocess.check_output(
            [
                "git",
                "--git-dir",
                gitdir,
                "--work-tree",
                str(ROOT),
                "-c",
                "core.excludesFile=" + os.devnull,
                "ls-files",
                "--others",
                "--exclude-standard",
                "-z",
            ],
            cwd=ROOT,
            env=env,
        )
    files = []
    for raw in data.split(b"\0"):
        if not raw:
            continue
        name = os.fsdecode(raw)
        parts = name.lower().split("/")
        # Never follow links or include Git internals, secrets or an earlier export.
        if ".git" in parts or "node_modules" in parts or name.lower().endswith(".zip"):
            continue
        if any(p.startswith(".env") and p != ".env.example" for p in parts):
            continue
        if "\\" in name or ".." in parts or ":" in name or name.startswith("/"):
            raise ValueError("Unsafe archive path")
        if name.endswith("/"):
            raise ValueError(f"Nested repository or unsupported directory: {name}")
        path = safe_file(name)
        if parts[-1] == ".env.example":
            for line in path.read_text(encoding="utf8").splitlines():
                if (
                    line.strip()
                    and not line.lstrip().startswith("#")
                    and not re.fullmatch(
                        r"WEB_EXT_API_(KEY|SECRET)\s*=\s*", line.strip()
                    )
                ):
                    raise ValueError("Refusing populated credential template")
        files.append((name, path))
    if not files or len({n.casefold() for n, _ in files}) != len(files):
        raise ValueError("Empty export or colliding paths")
    return sorted(files)


def export_source(version):
    files = source_files()
    out = DIST / f"REnew-source-v{version}.zip"
    with tempfile.TemporaryDirectory(dir=DIST) as tmp:
        draft = Path(tmp) / "source.zip"
        with zipfile.ZipFile(draft, "w", zipfile.ZIP_DEFLATED) as archive:
            for name, path in files:
                archive.write(path, name)
        with zipfile.ZipFile(draft) as archive:
            if archive.testzip() or archive.namelist() != [n for n, _ in files]:
                raise ValueError("Source ZIP validation failed")
        os.replace(draft, out)
    print(f"Created dist/{out.name} ({len(files)} files)")


def verify(path, stage):
    if path.stat().st_size > MAX_XPI_BYTES:
        raise ValueError("XPI exceeds size limit")
    with zipfile.ZipFile(path) as archive:
        entries = archive.infolist()
        expected_names = set(RUNTIME) | SIGNATURE
        if (
            len(entries) != len(expected_names)
            or {entry.filename for entry in entries} != expected_names
        ):
            raise ValueError("Unexpected or missing XPI files")
        total = 0
        for entry in entries:
            name = entry.filename
            mode = stat.S_IFMT(entry.external_attr >> 16)
            if (
                mode not in (0, stat.S_IFREG)
                or entry.orig_filename != name
                or entry.flag_bits & 1
                or entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
            ):
                raise ValueError("Unsupported XPI entry")
            total += entry.file_size
            if total > MAX_XPI_BYTES:
                raise ValueError("Expanded XPI exceeds size limit")
            if name in SIGNATURE or name == "manifest.json":
                if entry.file_size > MAX_METADATA_BYTES:
                    raise ValueError("XPI metadata exceeds size limit")
            elif entry.file_size != (stage / name).stat().st_size:
                raise ValueError(f"XPI differs from source: {name}")
        # Reading each member to EOF checks its CRC. Do not inflate it twice.
        for entry in entries:
            name = entry.filename
            with archive.open(entry) as member:
                actual = member.read(entry.file_size + 1)
            if len(actual) != entry.file_size:
                raise ValueError("Truncated XPI entry")
            if name in SIGNATURE:
                if not actual:
                    raise ValueError("Empty XPI signature metadata")
                continue
            expected = (stage / name).read_bytes()
            if name == "manifest.json":
                expected, actual = json.loads(expected), json.loads(actual)
            if expected != actual:
                raise ValueError(f"XPI differs from source: {name}")
    print("XPI payload matches staged source. Firefox checks signature trust.")


def web_ext_env():
    # Do not inherit web-ext options (notably API endpoints) or load local JS configs.
    env = {k: v for k, v in os.environ.items() if not k.startswith("WEB_EXT_")}
    env["NO_UPDATE_NOTIFIER"] = "1"
    return env


def signing_env():
    env = web_ext_env()
    keys = ("WEB_EXT_API_KEY", "WEB_EXT_API_SECRET")
    env.update({key: os.environ[key] for key in keys if os.environ.get(key)})
    if (ROOT / ".env").exists():
        for line in safe_file(".env").read_text(encoding="utf8").splitlines():
            key, _, value = line.partition("=")
            if key.strip() in keys:
                env.setdefault(key.strip(), value.strip().strip("\"'"))
    if not all(env.get(k) for k in keys):
        raise ValueError(
            "Set WEB_EXT_API_KEY and WEB_EXT_API_SECRET in .env or the environment."
        )
    return env


def main(command):
    if command == "files":
        # Share Git ignore handling with the formatter, including unstaged files.
        print(json.dumps([name for name, _ in source_files()]))
        return
    if DIST.is_symlink() or DIST.resolve() != DIST:
        raise ValueError("Refusing linked dist directory")
    if command != "lint":
        DIST.mkdir(exist_ok=True)
    version = json.loads(safe_file("manifest.json").read_bytes())["version"]
    if not isinstance(version, str) or not re.fullmatch(
        r"(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)", version, re.ASCII
    ):
        raise ValueError("Invalid version")
    if command == "source":
        return export_source(version)
    if command not in ("sign", "verify", "lint"):
        raise ValueError("Expected files, source, lint, sign or verify")
    target = DIST / f"REnew-firefox-v{version}.xpi"
    with tempfile.TemporaryDirectory(dir=DIST if command == "sign" else None) as tmp:
        stage, signed = Path(tmp) / "extension", Path(tmp) / "signed"
        for name in RUNTIME:
            output = stage / name
            output.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(safe_file(name), output)
        if command == "verify":
            return verify(safe_file(target.relative_to(ROOT)), stage)
        if command == "sign" and (target.exists() or target.is_symlink()):
            raise ValueError(
                "Existing release must be preserved. Increment the version."
            )
        if not WEB_EXT.is_file():
            raise ValueError("Missing local web-ext. Run make install.")
        # Also check the exact bytes submitted for signing, including direct invocations.
        options = ["--no-config-discovery", "--source-dir", str(stage)]
        subprocess.run(
            ["node", WEB_EXT, "lint", "--warnings-as-errors", *options],
            env=web_ext_env(),
            check=True,
            cwd=tmp,
        )
        if command == "lint":
            return
        signed.mkdir()
        subprocess.run(
            [
                "node",
                WEB_EXT,
                "sign",
                "--channel=unlisted",
                *options,
                "--artifacts-dir",
                str(signed),
                "--no-input",
            ],
            env=signing_env(),
            check=True,
            cwd=tmp,
        )
        artifacts = list(signed.glob("*.xpi"))
        if len(artifacts) != 1:
            raise ValueError("Expected exactly one signed XPI from Mozilla.")
        artifact = artifacts[0]
        if artifact.is_symlink():
            raise ValueError("Linked signing result")
        verify(artifact, stage)
        os.link(artifact, target)
        print(f"Created dist/{target.name}")


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except (
        ValueError,
        OSError,
        subprocess.CalledProcessError,
        zipfile.BadZipFile,
    ) as error:
        sys.exit(f"RE:new: {error}")
