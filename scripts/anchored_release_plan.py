"""Local-only plan storage; callers supply a trusted private directory descriptor.

This module is not a deployment entry point. It does not verify live inventories,
backup contents or encryption, nor protect against privileged/same-UID writers.
"""

import hashlib
import json
import os
import re
import stat

_DIGEST = re.compile(r"[0-9a-f]{64}\Z")
_TRANSACTION = re.compile(r"[A-Za-z0-9_-]{1,100}\Z")
_ASSET = re.compile(r"crm/assets/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_.-]+\.(?:m?js|css|png|jpe?g|webp|avif|gif|svg|ico|woff2?|ttf|otf)(?:\.(?:gz|br))?\Z", re.IGNORECASE)
_INDEX = re.compile(r"crm/index\.html(?:\.(?:gz|br))?\Z")
_MAX_BYTES = 1024 * 1024
_PLAN_FILE = "plan.json"


def _hash(data):
    return hashlib.sha256(data).hexdigest()


def _digest(value):
    return isinstance(value, str) and _DIGEST.fullmatch(value) is not None


def _path(value):
    if (not isinstance(value, str) or not value or not value.isascii()
            or value.startswith("/") or "\\" in value
            or any(ord(char) < 32 or ord(char) == 127 for char in value)
            or any(part in ("", ".", "..") for part in value.split("/"))):
        raise ValueError("Unsafe release path")
    return value


def _public_path(value):
    name = _path(value)
    if name != ".htaccess" and any(part.startswith(".") or part.lower() in {"private", "backup", "uploads"} for part in name.split("/")):
        raise ValueError("Private path in public inventory")
    return name


def _inventory(entries, public=False):
    if not isinstance(entries, dict) or not entries:
        raise ValueError("Verified inventory required")
    normalized = {}
    for name, checksum in entries.items():
        name = _public_path(name) if public else _path(name)
        if not _digest(checksum):
            raise ValueError("Invalid inventory digest")
        normalized[name] = checksum
    return normalized


def inventory_digest(entries: dict[str, str]) -> str:
    """Return this module's deterministic inventory hash; callers verify origin."""
    normalized = _inventory(entries)
    return _hash(json.dumps(sorted(normalized.items()), ensure_ascii=True, separators=(",", ":")).encode())


def _canonical_plan(plan, full_entries, public_entries, candidate_entries):
    required = {"transaction", "baseline", "publicBaseline", "candidate", "finance", "backup", "operations"}
    if not isinstance(plan, dict) or set(plan) != required:
        raise ValueError("Invalid plan fields")
    transaction = plan["transaction"]
    if not isinstance(transaction, str) or not _TRANSACTION.fullmatch(transaction):
        raise ValueError("Invalid transaction")
    if any(not _digest(plan[key]) for key in ("baseline", "publicBaseline", "candidate", "finance", "backup")):
        raise ValueError("Invalid plan digest")
    full = _inventory(full_entries)
    prior = _inventory(public_entries, public=True)
    candidate = _inventory(candidate_entries, public=True)
    if (inventory_digest(full) != plan["baseline"] or inventory_digest(prior) != plan["publicBaseline"]
            or inventory_digest(candidate) != plan["candidate"]):
        raise ValueError("Inventory digest mismatch")
    if any(full.get(name) != checksum or name not in candidate for name, checksum in prior.items()):
        raise ValueError("Public baseline ownership mismatch")
    if not all(name in prior and name in candidate for name in ("crm/index.html", "release-manifest.json")):
        raise ValueError("Required CRM release files missing")
    for name, checksum in candidate.items():
        old = prior.get(name)
        if not name.startswith("crm/") and name != "release-manifest.json" and old != checksum:
            raise ValueError("Unrelated public change")
        if name.startswith("crm/"):
            if old and not _INDEX.fullmatch(name) and old != checksum:
                raise ValueError("Existing CRM asset changed")
            if not old and (not _ASSET.fullmatch(name) or re.search(r"\.(?:php\d*|phtml|phar|cgi|pl|py|sh|asp|aspx|jsp)(?:\.|$)", name, re.IGNORECASE)):
                raise ValueError("Unsafe new CRM asset")
            if name.endswith((".gz", ".br")) and name.rsplit(".", 1)[0] not in candidate:
                raise ValueError("Orphaned compression sibling")
    operations = plan["operations"]
    if not isinstance(operations, list) or not operations:
        raise ValueError("Release operations required")
    normalized = []
    for item in operations:
        if not isinstance(item, dict) or set(item) != {"source", "target", "oldHash", "newHash"}:
            raise ValueError("Invalid release operation")
        target = _path(item["target"])
        source = _path(item["source"])
        if (source != f".hsst-stage-{transaction}/{target}" or candidate.get(target) != item["newHash"]
                or full.get(target) != item["oldHash"] or (target in full and prior.get(target) != item["oldHash"])):
            raise ValueError("Release target ownership mismatch")
        normalized.append({"source": source, "target": target, "oldHash": item["oldHash"], "newHash": item["newHash"]})
    targets = [item["target"] for item in normalized]
    changed = sorted(name for name, checksum in candidate.items() if prior.get(name) != checksum)
    if len(targets) != len(set(targets)) or sorted(targets) != changed or targets[-1] != "release-manifest.json":
        raise ValueError("Incomplete or unordered release operations")
    if "crm/index.html" in targets and any(name.startswith("crm/") for name in targets[targets.index("crm/index.html") + 1:]):
        raise ValueError("CRM entry point must follow its assets")
    pinned = {key: plan[key] for key in ("transaction", "baseline", "publicBaseline", "candidate", "finance", "backup")}
    pinned["stage"] = f".hsst-stage-{transaction}"
    pinned["quarantine"] = f".hsst-quarantine-{transaction}"
    pinned["operations"] = normalized
    encoded = json.dumps(pinned, ensure_ascii=True, separators=(",", ":")).encode()
    if len(encoded) > _MAX_BYTES:
        raise ValueError("Release plan too large")
    return encoded


def plan_digest(
    plan: dict[str, object],
    full_entries: dict[str, str],
    public_entries: dict[str, str],
    candidate_entries: dict[str, str],
) -> str:
    return _hash(_canonical_plan(plan, full_entries, public_entries, candidate_entries))


def _private_directory(directory_fd):
    result = os.fstat(directory_fd)
    if not stat.S_ISDIR(result.st_mode) or result.st_uid != os.geteuid() or stat.S_IMODE(result.st_mode) != 0o700:
        raise PermissionError("Trusted private directory descriptor required")


def open_private_child(parent_fd: int, name: str) -> int:
    """Open a private direct child of a trusted descriptor, without symlink traversal."""
    _private_directory(parent_fd)
    if _path(name) != name or "/" in name:
        raise ValueError("Direct child name required")
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_fd)
    try:
        _private_directory(fd)
        return fd
    except BaseException:
        os.close(fd)
        raise


def create_plan(
    directory_fd: int,
    plan: dict[str, object],
    full_entries: dict[str, str],
    public_entries: dict[str, str],
    candidate_entries: dict[str, str],
    expected_digest: str,
) -> str:
    """Exclusively write and sync a verified plan under the supplied trusted descriptor."""
    _private_directory(directory_fd)
    encoded = _canonical_plan(plan, full_entries, public_entries, candidate_entries)
    if not _digest(expected_digest) or _hash(encoded) != expected_digest:
        raise ValueError("Approved plan digest mismatch")
    fd = os.open(_PLAN_FILE, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory_fd)
    try:
        view = memoryview(encoded)
        while view:
            written = os.write(fd, view)
            if written <= 0:
                raise OSError("Could not write complete plan")
            view = view[written:]
        os.fsync(fd)
    finally:
        os.close(fd)
    os.fsync(directory_fd)
    return expected_digest


def read_plan(
    directory_fd: int,
    expected_digest: str,
    full_entries: dict[str, str],
    public_entries: dict[str, str],
    candidate_entries: dict[str, str],
) -> dict[str, object]:
    """Read only through the same trusted descriptor and check an external digest."""
    _private_directory(directory_fd)
    if not _digest(expected_digest):
        raise ValueError("Approved plan digest required")
    fd = os.open(_PLAN_FILE, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=directory_fd)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > _MAX_BYTES:
            raise PermissionError("Invalid private plan file")
        chunks = []
        remaining = _MAX_BYTES + 1
        while remaining:
            chunk = os.read(fd, min(65536, remaining))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        encoded = b"".join(chunks)
        if len(encoded) > _MAX_BYTES or _hash(encoded) != expected_digest:
            raise ValueError("Release plan digest mismatch")
        result = json.loads(encoded)
        required = {"transaction", "baseline", "publicBaseline", "candidate", "finance", "backup", "stage", "quarantine", "operations"}
        if not isinstance(result, dict) or set(result) != required:
            raise ValueError("Invalid stored plan fields")
        source = {key: result[key] for key in ("transaction", "baseline", "publicBaseline", "candidate", "finance", "backup", "operations")}
        if _canonical_plan(source, full_entries, public_entries, candidate_entries) != encoded:
            raise ValueError("Stored plan scope or encoding mismatch")
        return result
    finally:
        os.close(fd)
