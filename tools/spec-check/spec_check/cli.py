"""Command line: `spec-check <command> --docs <path> [...]`. One line per finding; exit 1 on any finding, 2 on bad input."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from . import ac, basis, impact, labels, mapdoc, norm
from . import matrix as mx
from .load import Docs
from .service import open_service


def _cmd_basis(args: argparse.Namespace) -> int:
    if not (Path(args.docs) / "spec").is_dir():
        print(f"{args.docs}: no spec/ directory", file=sys.stderr)
        return 2
    docs = Docs(Path(args.docs).resolve())
    if args.product and not (docs.root / "spec" / args.product).is_dir():
        print(f"spec/{args.product}: no such product", file=sys.stderr)
        return 2
    findings = basis.run(docs, args.product)
    for f in findings:
        print(f)
    return 1 if findings else 0


def _cmd_norm(args: argparse.Namespace) -> int:
    if not (Path(args.docs) / "spec").is_dir():
        print(f"{args.docs}: no spec/ directory", file=sys.stderr)
        return 2
    docs = Docs(Path(args.docs).resolve())
    if args.product and not (docs.root / "spec" / args.product).is_dir():
        print(f"spec/{args.product}: no such product", file=sys.stderr)
        return 2
    findings = norm.run(docs, args.product)
    for f in findings:
        print(f)
    return 1 if findings else 0


def _open(args: argparse.Namespace):  # noqa: ANN202
    service, findings, errors = open_service(
        Path(args.service).resolve(), Path(args.docs).resolve(), name=args.name, allow_sha_mismatch=args.allow_sha_mismatch
    )
    usage = [e for e in errors if not e.startswith("warning:")]
    for e in errors:
        print(e, file=sys.stderr)
    if usage or service is None:
        for f in findings:
            print(f)
        return None, findings, 2 if usage or not findings else 1
    return service, findings, 0


def _cmd_check(args: argparse.Namespace) -> int:
    service, findings, code = _open(args)
    if service is None:
        return code
    findings = findings + basis.run(service.docs, service.binding.product) + norm.layout(service.docs, service.binding.product)
    for ctx in service.contexts:
        findings += ctx.plugin.check_norm(service.docs, ctx.norm) + ctx.plugin.check(ctx)
    for f in findings:
        print(f)
    return 1 if findings else 0


def _cmd_scan(args: argparse.Namespace) -> int:
    service, findings, code = _open(args)
    if service is None:
        return code
    rows = [{"domain": c.domain, "type": "code", "label": m.name, "id": m.id, "ref": m.ref, "on": list(m.on)} for c in service.contexts for m in c.labels]
    rows += [{"domain": c.domain, "type": "test", "label": m.name, "id": m.id, "ref": m.ref, "kind": m.kind, "xfail": m.xfail} for c in service.contexts for m in c.marks]
    if args.json:
        print(json.dumps(rows, ensure_ascii=False, indent=2))
    else:
        for r in rows:
            extra = f" kind={r['kind']}" if r.get("kind", "definition") != "definition" else ""
            print(f"{r['domain']}/{r['id']}\t{r['type']}\t{r['ref']}{extra}")
    return 0


def _cmd_matrix(args: argparse.Namespace) -> int:
    service, _, code = _open(args)
    if service is None:
        return code
    m = mx.build(service, [Path(p) for p in args.e2e or []])
    print(json.dumps(m.to_json(), ensure_ascii=False, indent=2) if args.format == "json" else "\n".join(mx.markdown(m)))
    return 1 if args.strict and m.to_json()["not_verified"] else 0


def _cmd_map(args: argparse.Namespace) -> int:
    service, _, code = _open(args)
    if service is None:
        return code
    files = mapdoc.outputs(service, [Path(p) for p in args.e2e or []])
    root = service.binding.root
    if args.check:
        stale = mapdoc.diff(root, files)
        for path in stale:
            print(f"{path}: {'stale' if path in files else 'not generated (no such domain)'}: run `spec-check map --write`")
        return 1 if stale else 0
    if args.write:
        for path in mapdoc.write(root, files):
            print(path)
        return 0
    for path, text in files.items():
        if path.endswith(".md"):
            print(text)
    return 0


def _cmd_hook(args: argparse.Namespace) -> int:
    from . import hook

    return hook.run(Path(args.service), args.files, docs=args.docs)


def _cmd_impact(args: argparse.Namespace) -> int:
    service, _, code = _open(args)
    if service is None:
        return code
    try:
        found = impact.impact(service, impact.changed_lines(impact.git_diff(service.binding.root, args.base)))
    except labels.YamlLabelError as exc:
        print(exc, file=sys.stderr)
        return 2
    sys.stdout.write(impact.as_json(service, found) if args.json else impact.report(service, found))
    return 0


def _cmd_golden(args: argparse.Namespace) -> int:
    from .profiles import calc_golden

    service, _, code = _open(args)
    if service is None:
        return code
    ctx = next((c for c in service.contexts if c.domain == "calc"), None)
    if ctx is None or not isinstance(ctx.block.get("golden"), dict):
        print("spec-binding.yaml: no domains.calc.golden", file=sys.stderr)
        return 2
    return calc_golden.run(service.binding.root, ctx.block["golden"], update=args.update)


def _service_args(p: argparse.ArgumentParser, docs_required: bool = True) -> None:
    p.add_argument("--service", default=".", help="service repository root (holds spec-binding.yaml)")
    p.add_argument("--docs", required=docs_required, help="docs repository checkout at the pinned docs.sha")
    p.add_argument("--name", help="service name in the MAP and the matrix (default: binding 'service', else the directory name)")
    p.add_argument("--allow-sha-mismatch", action="store_true", help="local run: accept a docs checkout at another revision (warns)")


def _repo_arg(value: str) -> tuple[str, Path]:
    name, sep, path = value.partition("=")
    if not sep or not name or not path:
        raise argparse.ArgumentTypeError(f"'{value}' is not <name>=<path>")
    return name, Path(path)


def _cmd_ac(args: argparse.Namespace) -> int:
    docs = Docs(Path(args.docs).resolve())
    if not (docs.root / "plans" / f"{args.plan}.md").is_file():
        print(f"plans/{args.plan}.md: no such plan in {args.docs}", file=sys.stderr)
        return 2
    repos = dict(args.repo or [])
    bad = [f"{n}={p}" for n, p in repos.items() if not p.is_dir()]
    if bad:
        print(f"not a directory: {', '.join(bad)}", file=sys.stderr)
        return 2
    findings = ac.run(docs, args.plan, {n: p.resolve() for n, p in repos.items()}, args.complete)
    for f in findings:
        print(f)
    return 1 if findings else 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="spec-check", description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("basis", help="every norm record has a structured basis that resolves")
    p.add_argument("--docs", required=True, help="docs repository root")
    p.add_argument("--product", help="check only spec/<product>/")
    p.set_defaults(func=_cmd_basis)

    p = sub.add_parser("norm", help="docs side: structured basis, record layout and each profile's norm checks")
    p.add_argument("--docs", required=True, help="docs repository root")
    p.add_argument("--product", help="check only spec/<product>/")
    p.set_defaults(func=_cmd_norm)

    p = sub.add_parser("scan", help="labels in the service's code and tests")
    _service_args(p)
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=_cmd_scan)

    p = sub.add_parser("check", help="service: the binding and labels against the norm of the pinned docs revision")
    _service_args(p)
    p.set_defaults(func=_cmd_check)

    p = sub.add_parser("matrix", help="REQ → norm records → tests → e2e cases of the service")
    _service_args(p)
    p.add_argument("--format", choices=("json", "markdown"), default="markdown")
    p.add_argument("--e2e", action="append", metavar="PATH", help="another checkout holding e2e/cases/ (repeatable)")
    p.add_argument("--strict", action="store_true", help="exit 1 when an active REQ is not verified")
    p.set_defaults(func=_cmd_matrix)

    p = sub.add_parser("map", help="the service's MAP per domain and its matrix JSON, at their service paths (spec/)")
    _service_args(p)
    mode = p.add_mutually_exclusive_group()
    mode.add_argument("--write", action="store_true", help="write spec/MAP.<domain>.md and spec/matrix.json into the service")
    mode.add_argument("--check", action="store_true", help="exit 1 when the files in the service differ from a regeneration")
    p.add_argument("--e2e", action="append", metavar="PATH", help="another checkout holding e2e/cases/ (repeatable)")
    p.set_defaults(func=_cmd_map)

    p = sub.add_parser("hook", help="pre-commit: regenerate the MAP and the matrix when the commit touches bound paths")
    p.add_argument("--service", default=".", help="service root (holds spec-binding.yaml), relative to the repository root")
    p.add_argument("--docs", help="docs repository clone (default: $SPEC_DOCS_DIR, else ../<docs repo name>)")
    p.add_argument("files", nargs="*", help="changed files, repository-relative (default: the staged files)")
    p.set_defaults(func=_cmd_hook)

    p = sub.add_parser("impact", help="norm records a diff touches, their dependents, surfaces and tests")
    _service_args(p)
    p.add_argument("--base", default="origin/main", help="diff against the merge base with this ref")
    p.add_argument("--json", action="store_true", help="record refs as JSON")
    p.set_defaults(func=_cmd_impact)

    p = sub.add_parser("golden", help="calc profile: run the service's golden test (compare, or rewrite with --update)")
    _service_args(p)
    p.add_argument("--update", action="store_true")
    p.set_defaults(func=_cmd_golden)

    p = sub.add_parser("ac", help="a plan's acceptance criteria have their tags in the given repositories")
    p.add_argument("--docs", required=True, help="docs repository root (holds plans/<slug>.md)")
    p.add_argument("--plan", required=True, help="plan slug")
    p.add_argument("--repo", action="append", type=_repo_arg, metavar="NAME=PATH",
                   help="a checkout of a repository the plan names in Verified by; repeat per repository")
    p.add_argument("--complete", action="store_true",
                   help="the given repos are all of the plan's: rows naming another repo and e2e cases found nowhere are findings")
    p.set_defaults(func=_cmd_ac)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
