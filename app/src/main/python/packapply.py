"""Provider-pack applicator for the embedded build.

Same pack format and validation rules as the Termux apply_pack.py
(hash manifest + Python syntax checks, timestamped backups, swap),
but targeting the in-app locations: the Chaquopy Python package
directory for .py files and the extracted Node project for vm/*.js.
Called from Java via Chaquopy; returns "ok v<version>" or "error: ...".
"""

from __future__ import annotations

import ast
import hashlib
import json
import pathlib
import shutil
import tempfile
import time
import zipfile

API_FILES = [
    "api_first.py", "apilearn.py", "embeds.py", "embed.py", "pipeline.py",
    "resolve.py", "classify.py", "vmengine.py",
    "vm/vmbrowser.js", "vm/vmdom.js", "vm/vmnet.js", "vm/streamfind.js",
    "vm/vmextract.js",
]


def _sha(p: pathlib.Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def _find_pack_root(extracted: pathlib.Path) -> pathlib.Path | None:
    if (extracted / "provider-pack.json").is_file():
        return extracted
    cand = extracted / "api-pack" / "provider-pack.json"
    if cand.is_file():
        return extracted / "api-pack"
    return None


def apply_pack_zip(zip_path: str, pkg_dir_hint: str, node_dir: str,
                   version_file: str = "") -> str:
    try:
        return _apply(zip_path, pkg_dir_hint, node_dir, version_file)
    except Exception as e:  # never throw across the JNI boundary
        return f"error: {type(e).__name__}: {e}"


def _apply(zip_path: str, pkg_dir_hint: str, node_dir: str, version_file: str) -> str:
    zp = pathlib.Path(zip_path)
    if not zp.is_file():
        return "error: pack file not found"
    if pkg_dir_hint:
        pkg_dir = pathlib.Path(pkg_dir_hint)
    else:
        import mediafinder
        pkg_dir = pathlib.Path(mediafinder.__file__).resolve().parent
    node_root = pathlib.Path(node_dir) if node_dir else None

    tmp = pathlib.Path(tempfile.mkdtemp(prefix="pack-", dir=str(zp.parent)))
    try:
        with zipfile.ZipFile(zp) as z:
            z.extractall(tmp)
        pack = _find_pack_root(tmp)
        if pack is None:
            return "error: no provider-pack.json in pack"
        manifest = json.loads((pack / "provider-pack.json").read_text())
        if manifest.get("format") != "netszsu-api-pack":
            return "error: bad pack format"
        files = manifest.get("files") or {}

        # 1) validate presence + hashes + Python syntax for every file
        for name in API_FILES:
            src = pack / "files" / name
            if not src.is_file():
                return f"error: missing files/{name}"
            if name in files and _sha(src) != files[name]:
                return f"error: hash mismatch: {name}"
            if name.endswith(".py"):
                try:
                    ast.parse(src.read_text())
                except SyntaxError as e:
                    return f"error: syntax error in {name}: {e}"

        # 2) backup current generation (python pkg + node vm files)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        backup = pkg_dir.parent / ".pack-backups" / stamp
        backup.mkdir(parents=True, exist_ok=True)
        for name in API_FILES:
            if name.startswith("vm/"):
                if node_root is None:
                    continue
                cur = node_root / name
                if cur.is_file():
                    dst = backup / name
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(cur, dst)
            else:
                cur = pkg_dir / name
                if cur.is_file():
                    shutil.copy2(cur, backup / name)

        # 3) swap in (with rollback on any failure)
        swapped: list[tuple[pathlib.Path, pathlib.Path]] = []
        try:
            for name in API_FILES:
                src = pack / "files" / name
                if name.startswith("vm/"):
                    if node_root is None:
                        continue
                    dst = node_root / name
                else:
                    dst = pkg_dir / name
                dst.parent.mkdir(parents=True, exist_ok=True)
                tmp_dst = dst.with_suffix(dst.suffix + ".tmp")
                shutil.copy2(src, tmp_dst)
                tmp_dst.replace(dst)
                swapped.append((dst, backup / name))
                if _sha(dst) != _sha(src):
                    raise RuntimeError(f"post-swap hash mismatch: {name}")
        except Exception as e:
            for dst, old in swapped:
                if old.is_file():
                    shutil.copy2(old, dst)
            return f"error: swap failed: {e}"

        version = manifest.get("version")
        if version_file:
            try:
                pathlib.Path(version_file).write_text(f"v{version} · {manifest.get('name', 'pack')}")
            except Exception:
                pass
        return f"ok v{version}"
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
