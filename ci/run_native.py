#!/usr/bin/env python3
"""Run the repository's static native rules without starting a browser.

Browser coverage uses the Node suites under tests/. Run the rules with
python3 -m ci.run_native --subset rules.
"""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path
from typing import List, Optional

from . import results
from ._pytest import parse_junit, run_pytest
from ._util import REPO_ROOT, RESULTS_DIR, work_dir

SUITE_DIR = REPO_ROOT / "tests" / "native"

def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--subset", choices=["rules"], default="rules")
    parser.add_argument("--python", type=Path, default=Path(os.environ.get("CI_SUITE_PYTHON") or sys.executable),
                        help="interpreter with pytest and PyYAML")
    parser.add_argument("--results-dir", type=Path, default=RESULTS_DIR)
    parser.add_argument("--timeout", type=int, default=1800)
    args = parser.parse_args(argv)

    name = f"native_{args.subset}"
    result = results.GateResult(gate=name)
    env = {"PYTHONPATH": os.pathsep.join(filter(None, [str(REPO_ROOT), os.environ.get("PYTHONPATH", "")]))}
    junit = work_dir() / f"junit-{name}.xml"
    junit.unlink(missing_ok=True)
    proc = run_pytest(
        cwd=SUITE_DIR,
        python=args.python,
        args=["-p", "no:cacheprovider", "--timeout", "300", "test_tribal_rules.py"],
        junit=junit,
        env=env,
        timeout=args.timeout,
    )
    outcomes = parse_junit(junit)
    if not outcomes:
        result.note(f"pytest exited {proc.code} and produced no junit results; the suite did not run")
        result.finish(results.ERROR).save(args.results_dir)
        return 1
    for tid, outcome in outcomes.items():
        result.record(tid, outcome)
    tally = result.tally()
    result.artifacts.append(junit.name)
    result.note(f"{tally.get('pass', 0)} passed, {tally.get('fail', 0)} failed, "
                f"{tally.get('error', 0)} errored, {tally.get('skip', 0)} skipped")
    failing = tally.get("fail", 0) + tally.get("error", 0)
    status = results.PASS if failing == 0 else results.FAIL
    result.finish(status).save(args.results_dir)
    return 0 if status == results.PASS else 1


if __name__ == "__main__":
    sys.exit(main())
