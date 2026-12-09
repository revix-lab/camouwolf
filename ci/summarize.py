#!/usr/bin/env python3
"""Fold the static checks' result files into one verdict and one readable table.

In CI the verdict on the whole run is the `All tests passed` job's, not this
one's. A required suite that produced no result file is a failure, not a skip
-- otherwise deleting a job would be the cheapest way to a green tick.

Run:
    python3 -m ci.summarize --results-dir .ci-work/results --require native_rules patch_guards
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path
from typing import Dict, List, Optional

from . import results
from ._util import RESULTS_DIR, log, read_upstream_sh, summary, write_json


def render(records: Dict[str, dict], required: List[str], problems: List[str]) -> str:
    up = read_upstream_sh()
    lines = [
        "## " + ("❌ Static checks failed" if problems else "✅ Static checks passed"),
        "",
        f"DCodeBrowser `{up.get('version')}` (`{up.get('release')}`).",
        "",
        "| Suite | Result | Detail |",
        "| --- | --- | --- |",
    ]
    for name, record in sorted(records.items()):
        status = record.get("status", "error")
        icon = {"pass": "✅", "fail": "❌", "error": "💥"}.get(status, "❓")
        tally = (record.get("metrics") or {}).get("tally")
        if tally:
            failed = tally.get("fail", 0) + tally.get("error", 0)
            detail = f"{tally.get('pass', 0)} passed, {failed} failed, {tally.get('total', 0)} collected"
        else:
            detail = (record.get("notes") or ["—"])[-1]
        lines.append(f"| `{name}` | {icon} {status} | {detail} |")

    for name in required:
        if name not in records:
            lines.append(f"| `{name}` | 🚫 missing | required, but produced no result |")

    if problems:
        lines += ["", "### What failed", ""]
        lines += [f"- {p}" for p in problems]
    return "\n".join(lines)


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--results-dir", type=Path, default=RESULTS_DIR)
    parser.add_argument("--require", nargs="*", default=[], help="suites that must have reported")
    parser.add_argument("--markdown", type=Path)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args(argv)

    records = results.load_all(args.results_dir)
    problems = [
        f"`{name}` is required but produced no result file. A suite that did not run has not passed."
        for name in args.require if name not in records
    ]
    problems += [
        f"`{name}` reported {record.get('status')}: {(record.get('notes') or ['see the job log'])[-1]}"
        for name, record in sorted(records.items()) if record.get("status") != results.PASS
    ]

    markdown = render(records, args.require, problems)
    summary(markdown)

    if args.markdown:
        args.markdown.parent.mkdir(parents=True, exist_ok=True)
        args.markdown.write_text(markdown + "\n", encoding="utf-8")
    if args.out:
        write_json(args.out, {
            "ok": not problems,
            "problems": problems,
            "suites": {
                name: {"status": r.get("status"), "metrics": r.get("metrics"), "notes": r.get("notes")}
                for name, r in records.items()
            },
        })

    for problem in problems:
        log(problem, level="ERROR")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
