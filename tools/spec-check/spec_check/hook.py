"""`spec-check hook`: the pre-commit hook of a service repository (spec/README.md § MAP and matrix).

When the commit touches the binding, a bound path (`paths.code`, `paths.tests`, a domain's `watch`) or the generated
files, the hook regenerates `spec/MAP.<domain>.md` and `spec/matrix.json` with the spec-check of the pinned docs
revision (the version CI runs) and fails if they changed, so the developer adds them to the commit. It saves a CI
run; it is not the guarantee — CI is. Anything missing on the workstation (the docs clone, the pinned commit, a
spec-check at that revision that knows `map --write`) is a message and a skip, never a failure.

The docs clone: `--docs`, else `$SPEC_DOCS_DIR`, else `../<name>` next to the repository, where `<name>` is the
repository part of the binding's `docs.repo`. The pinned revision is materialised once per SHA under
`$SPEC_CHECK_CACHE` (default `${XDG_CACHE_HOME:-~/.cache}/spec-check`) as a `--shared` clone of that docs clone.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

from .binding import load_binding
from .labels import BINDING_FILE, is_generated

PREFIX = "spec-check hook"


def _git(cwd: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True, check=False)


def _say(msg: str) -> None:
    print(f"{PREFIX}: {msg}", file=sys.stderr)


def _under(path: str, prefix: str) -> bool:
    prefix = prefix.strip("/")
    return prefix in ("", ".") or path == prefix or path.startswith(prefix + "/")


def relevant(rel: str, code: tuple[str, ...], tests: tuple[str, ...], watch: list[str]) -> bool:
    """A service-relative path the MAP or the matrix may depend on."""
    if rel == BINDING_FILE or is_generated(rel):
        return True
    return any(_under(rel, p) for p in (*code, *tests)) or any(rel.startswith(w) for w in watch if w)


def staged(repo: Path) -> list[str]:
    out = _git(repo, "diff", "--cached", "--name-only", "--diff-filter=ACMRD")
    return [line for line in out.stdout.splitlines() if line]


def find_docs(explicit: str | None, repo_top: Path, docs_repo: str) -> Path | None:
    for cand in (explicit, os.environ.get("SPEC_DOCS_DIR")):
        if cand:
            return Path(cand).expanduser().resolve()
    return (repo_top.parent / docs_repo.split("/")[-1]).resolve()


def cache_root() -> Path:
    if os.environ.get("SPEC_CHECK_CACHE"):
        return Path(os.environ["SPEC_CHECK_CACHE"]).expanduser()
    base = os.environ.get("XDG_CACHE_HOME") or str(Path.home() / ".cache")
    return Path(base) / "spec-check"


def pinned_tree(docs: Path, docs_repo: str, sha: str) -> Path | None:
    """A checkout of the docs at `sha` (cached per SHA); None with a message when the commit is not available."""
    if _git(docs, "cat-file", "-e", f"{sha}^{{commit}}").returncode != 0:
        _git(docs, "fetch", "--quiet", "origin")
        if _git(docs, "cat-file", "-e", f"{sha}^{{commit}}").returncode != 0:
            _say(f"commit {sha[:12]} is not in {docs} (even after a fetch); MAP and matrix not regenerated, CI will verify them")
            return None
    target = cache_root() / "docs" / docs_repo.replace("/", "__") / sha
    if (target / ".git").exists() and _git(target, "rev-parse", "HEAD").stdout.strip() == sha:
        return target
    tmp = target.with_name(f"{sha}.tmp-{os.getpid()}")
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.parent.mkdir(parents=True, exist_ok=True)
    steps = (
        ["git", "clone", "--quiet", "--shared", "--no-checkout", str(docs), str(tmp)],
        ["git", "-C", str(tmp), "checkout", "--quiet", "--detach", sha],
    )
    for cmd in steps:
        r = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if r.returncode != 0:
            shutil.rmtree(tmp, ignore_errors=True)
            _say(f"cannot check out {docs_repo}@{sha[:12]}: {r.stderr.strip()}")
            return None
    shutil.rmtree(target, ignore_errors=True)
    tmp.rename(target)
    return target


def run(service: Path, files: list[str] | None, *, docs: str | None = None) -> int:
    top_out = _git(service, "rev-parse", "--show-toplevel")
    if top_out.returncode != 0:
        _say(f"{service} is not in a git repository")
        return 0
    top = Path(top_out.stdout.strip()).resolve()
    root = service.resolve() if service.is_absolute() else (top / service).resolve()
    if not (root / BINDING_FILE).is_file():
        return 0
    binding, findings = load_binding(root)
    if binding is None:
        for f in findings:
            print(f)
        return 1
    prefix = root.relative_to(top).as_posix()
    prefix = "" if prefix == "." else prefix + "/"
    watch = [str(w) for block in binding.domains.values() for w in (block.get("watch") or []) if isinstance(w, str)]
    changed = [f[len(prefix):] for f in (files if files else staged(top)) if f.startswith(prefix)]
    if not any(relevant(rel, binding.code, binding.tests, watch) for rel in changed):
        return 0
    docs_dir = find_docs(docs, top, binding.docs_repo)
    if docs_dir is None or not (docs_dir / ".git").exists():
        _say(f"no clone of {binding.docs_repo} at {docs_dir} (set SPEC_DOCS_DIR or clone it next to this repository); "
             "MAP and matrix not regenerated, CI will verify them")
        return 0
    tree = pinned_tree(docs_dir, binding.docs_repo, binding.docs_sha)
    if tree is None:
        return 0
    env = dict(os.environ, PYTHONPATH=os.pathsep.join(p for p in (str(tree / "tools/spec-check"), os.environ.get("PYTHONPATH")) if p))
    cmd = [sys.executable, "-m", "spec_check.cli", "map", "--service", str(root), "--docs", str(tree), "--write"]
    r = subprocess.run(cmd, capture_output=True, text=True, check=False, env=env, cwd=str(tree))
    if r.returncode == 2 and "--write" in r.stderr:
        _say(f"the spec-check of {binding.docs_repo}@{binding.docs_sha[:12]} predates `map --write`; skipped (bump docs.sha)")
        return 0
    if r.returncode != 0:
        sys.stdout.write(r.stdout)
        sys.stderr.write(r.stderr)
        return 1
    written = [line for line in r.stdout.splitlines() if line]
    if written:
        shown = ", ".join(f"{prefix}{p}" for p in written)
        _say(f"regenerated {shown} — review and `git add` them, then commit again")
        return 1
    return 0
