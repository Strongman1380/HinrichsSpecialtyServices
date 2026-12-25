import copy
import importlib.util
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

_MODULE_PATH = Path(__file__).resolve().parents[2] / "scripts" / "anchored_release_plan.py"
_SPEC = importlib.util.spec_from_file_location("anchored_release_plan", _MODULE_PATH)
store = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(store)


def fixture():
    old_index, old_manifest, asset, new_index, new_manifest = [str(i) * 64 for i in range(1, 6)]
    prior = {"crm/index.html": old_index, "release-manifest.json": old_manifest, "index.html": "6" * 64}
    full = {**prior, "private/data": "7" * 64}
    candidate = {**prior, "crm/index.html": new_index, "crm/assets/invoice.js": asset, "release-manifest.json": new_manifest}
    transaction = "test123"
    operations = [
        {"source": f".hsst-stage-{transaction}/crm/assets/invoice.js", "target": "crm/assets/invoice.js", "oldHash": None, "newHash": asset},
        {"source": f".hsst-stage-{transaction}/crm/index.html", "target": "crm/index.html", "oldHash": old_index, "newHash": new_index},
        {"source": f".hsst-stage-{transaction}/release-manifest.json", "target": "release-manifest.json", "oldHash": old_manifest, "newHash": new_manifest},
    ]
    plan = {"transaction": transaction, "baseline": store.inventory_digest(full), "publicBaseline": store.inventory_digest(prior),
            "candidate": store.inventory_digest(candidate), "finance": "8" * 64, "backup": "9" * 64, "operations": operations}
    return plan, full, prior, candidate


class AnchoredPlanTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        os.chmod(self.root, 0o700)
        self.fd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        self.plan, self.full, self.prior, self.candidate = fixture()
        self.expected = store.plan_digest(self.plan, self.full, self.prior, self.candidate)

    def tearDown(self):
        os.close(self.fd)
        self.temp.cleanup()

    def create(self):
        return store.create_plan(self.fd, self.plan, self.full, self.prior, self.candidate, self.expected)

    def read(self, expected=None):
        return store.read_plan(self.fd, expected or self.expected, self.full, self.prior, self.candidate)

    def test_exclusive_private_write_and_digest_pinned_read(self):
        self.assertEqual(self.create(), self.expected)
        actual = self.read()
        self.assertEqual(actual["quarantine"], ".hsst-quarantine-test123")
        self.assertEqual(actual["operations"], self.plan["operations"])
        self.assertEqual((self.root / "plan.json").stat().st_mode & 0o777, 0o600)
        with self.assertRaises(FileExistsError):
            self.create()
        with self.assertRaises(ValueError):
            self.read("0" * 64)

    def test_rename_of_parent_does_not_redirect_open_descriptor(self):
        moved = self.root.parent / (self.root.name + "-moved")
        os.rename(self.root, moved)
        try:
            self.root.symlink_to(moved.parent)
            self.create()
            self.assertTrue((moved / "plan.json").is_file())
            self.assertFalse((moved.parent / "plan.json").exists())
        finally:
            self.root.unlink()
            os.rename(moved, self.root)

    def test_direct_child_symlink_is_rejected(self):
        (self.root / "link").symlink_to(self.root)
        with self.assertRaises(OSError):
            store.open_private_child(self.fd, "link")
        with self.assertRaises(ValueError):
            store.open_private_child(self.fd, "../outside")

    def test_plan_symlink_and_hardlink_are_rejected(self):
        target = self.root / "target"
        target.write_text("not a plan")
        (self.root / "plan.json").symlink_to(target)
        with self.assertRaises(OSError):
            self.read()
        (self.root / "plan.json").unlink()
        self.create()
        os.link(self.root / "plan.json", self.root / "hardlink")
        with self.assertRaises(PermissionError):
            self.read()

    def test_tamper_and_truncation_are_rejected(self):
        self.create()
        with (self.root / "plan.json").open("wb") as output:
            output.write(b"{}")
        with self.assertRaises(ValueError):
            self.read()

    def test_nonprivate_directory_and_file_modes_are_rejected(self):
        os.chmod(self.root, 0o755)
        with self.assertRaises(PermissionError):
            self.create()
        os.chmod(self.root, 0o700)
        self.create()
        os.chmod(self.root / "plan.json", 0o644)
        with self.assertRaises(PermissionError):
            self.read()

    def test_invalid_or_unowned_scope_cannot_be_approved(self):
        bad = copy.deepcopy(self.plan)
        bad["operations"][0]["source"] = ".hsst-stage-other/crm/assets/invoice.js"
        with self.assertRaises(ValueError):
            store.plan_digest(bad, self.full, self.prior, self.candidate)
        bad = copy.deepcopy(self.plan)
        bad["operations"][0]["target"] = "../outside"
        with self.assertRaises(ValueError):
            store.plan_digest(bad, self.full, self.prior, self.candidate)
        occupied = {**self.full, "crm/assets/invoice.js": "a" * 64}
        bad = copy.deepcopy(self.plan)
        bad["baseline"] = store.inventory_digest(occupied)
        bad["operations"][0]["oldHash"] = "a" * 64
        with self.assertRaises(ValueError):
            store.plan_digest(bad, occupied, self.prior, self.candidate)

    def test_incomplete_reordered_or_unrelated_change_is_rejected(self):
        bad = copy.deepcopy(self.plan)
        bad["operations"] = bad["operations"][:-1]
        with self.assertRaises(ValueError):
            store.plan_digest(bad, self.full, self.prior, self.candidate)
        bad = copy.deepcopy(self.plan)
        bad["operations"][0], bad["operations"][1] = bad["operations"][1], bad["operations"][0]
        with self.assertRaises(ValueError):
            store.plan_digest(bad, self.full, self.prior, self.candidate)
        changed = {**self.candidate, "index.html": "b" * 64}
        bad = copy.deepcopy(self.plan)
        bad["candidate"] = store.inventory_digest(changed)
        with self.assertRaises(ValueError):
            store.plan_digest(bad, self.full, self.prior, changed)

    def test_sync_failure_prevents_success(self):
        with patch.object(store.os, "fsync", side_effect=OSError("sync failed")), self.assertRaises(OSError):
            self.create()


if __name__ == "__main__":
    unittest.main()
