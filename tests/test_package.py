"""Exercise the payload verifier locally, without a signer or network."""

import importlib.util
import io
from contextlib import ExitStack
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch
import warnings
import zipfile

SPEC = importlib.util.spec_from_file_location(
    "renew_package", Path(__file__).resolve().parents[1] / "scripts/package.py"
)
package = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(package)


class PayloadTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.archive = self.root / "fixture.xpi"
        self.files = {name: b"placeholder" for name in package.RUNTIME}
        self.files["manifest.json"] = b'{"version":"1.0.0"}'
        for name, raw in self.files.items():
            source = self.root / name
            source.parent.mkdir(exist_ok=True, parents=True)
            source.write_bytes(raw)
        self.files.update({name: b"fixture" for name in package.SIGNATURE})

    def build(self, duplicate=False, link=False):
        with zipfile.ZipFile(self.archive, "w", zipfile.ZIP_DEFLATED) as archive:
            for name, data in self.files.items():
                if link and name == "contentScript.js":
                    entry = zipfile.ZipInfo(name)
                    entry.external_attr = (stat.S_IFLNK | 0o777) << 16
                    archive.writestr(entry, data)
                else:
                    archive.writestr(name, data)
            if duplicate:
                with warnings.catch_warnings():
                    warnings.filterwarnings("ignore", "Duplicate name:", UserWarning)
                    archive.writestr("manifest.json", self.files["manifest.json"])

    def reject_before_read(self, message, **options):
        self.build(**options)
        with patch.object(zipfile.ZipFile, "open", side_effect=AssertionError):
            with self.assertRaisesRegex(ValueError, message):
                package.verify(self.archive, self.root)

    def test_entry_checks_precede_decompression(self):
        self.reject_before_read("Unexpected or missing", duplicate=True)
        self.reject_before_read("Unsupported", link=True)
        self.files["background.js"] += b"extra"
        self.reject_before_read("differs from source")

    def test_caps_on_metadata_and_total_bytes(self):
        with patch.object(package, "MAX_METADATA_BYTES", 100):
            self.files["META-INF/mozilla.sf"] = b"X" * 101
            self.reject_before_read("metadata exceeds")
            self.files["META-INF/mozilla.sf"] = b"fixture"
            self.files["manifest.json"] = b" " * 101
            self.reject_before_read("metadata exceeds")
        with patch.object(package, "MAX_XPI_BYTES", 4096):
            self.files["manifest.json"] = b" " * 4097
            self.reject_before_read("Expanded XPI exceeds")
        with patch.object(package, "MAX_XPI_BYTES", 100):
            self.reject_before_read("XPI exceeds size limit")

    def test_verifier_compares_bytes_and_parsed_manifest(self):
        self.files["manifest.json"] = b'{ "version": "1.0.0" }'
        self.build()
        package.verify(self.archive, self.root)
        self.files["background.js"] = b"Placeholder"
        self.build()
        with self.assertRaisesRegex(ValueError, "differs from source"):
            package.verify(self.archive, self.root)

    def test_signature_and_truncation_checks(self):
        self.files["META-INF/mozilla.sf"] = b""
        self.build()
        with self.assertRaisesRegex(ValueError, "Empty XPI signature"):
            package.verify(self.archive, self.root)
        with patch.object(zipfile.ZipFile, "open", return_value=io.BytesIO()):
            with self.assertRaisesRegex(ValueError, "Truncated XPI entry"):
                package.verify(self.archive, self.root)

    def test_commands_reject_invalid_inputs_before_launching_tools(self):
        with ExitStack() as stack:
            stack.enter_context(
                patch.multiple(
                    package,
                    ROOT=self.root,
                    DIST=self.root / "dist",
                    WEB_EXT=self.root / "missing.js",
                )
            )
            run = stack.enter_context(patch.object(package.subprocess, "run"))
            with self.assertRaisesRegex(ValueError, "Expected files"):
                package.main("invalid")
            with self.assertRaisesRegex(ValueError, "Missing local web-ext"):
                package.main("lint")
            (self.root / "manifest.json").write_text('{"version":"01.0.0"}')
            with self.assertRaisesRegex(ValueError, "Invalid version"):
                package.main("sign")
            run.assert_not_called()

    def test_signer_must_produce_exactly_one_regular_file(self):
        def fake_tool(args, **kwargs):
            if "sign" not in args:
                return
            output = Path(args[args.index("--artifacts-dir") + 1])
            for i in range(count):
                (output / f"signed{i}.xpi").write_bytes(b"fixture")

        with ExitStack() as stack:
            stack.enter_context(
                patch.multiple(
                    package,
                    ROOT=self.root,
                    DIST=self.root / "dist",
                    WEB_EXT=self.root / "background.js",
                )
            )
            stack.enter_context(patch.object(package, "signing_env", return_value={}))
            stack.enter_context(
                patch.object(package.subprocess, "run", side_effect=fake_tool)
            )
            for count in (0, 2):
                with self.assertRaisesRegex(ValueError, "exactly one signed XPI"):
                    package.main("sign")
            count = 1
            # No Windows symlink privileges are necessary for this branch.
            real_link = Path.is_symlink
            with patch.object(
                Path,
                "is_symlink",
                lambda path: path.name == "signed0.xpi" or real_link(path),
            ):
                with self.assertRaisesRegex(ValueError, "Linked signing result"):
                    package.main("sign")
            self.assertFalse(list(package.DIST.glob("*.xpi")))


if __name__ == "__main__":
    unittest.main()
