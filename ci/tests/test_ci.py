"""Self-tests for the pipeline: the parts that decide what a run means.

No browser, no network. Run with `python -m pytest ci/tests`.
"""

from __future__ import annotations

import difflib
import importlib.util
import json
import re
import subprocess
from pathlib import Path

import pytest
import yaml

from ci import _pytest as pytest_helpers
from ci import results, summarize
from ci._util import REPO_ROOT, read_upstream_sh

WORKFLOWS = sorted((REPO_ROOT / ".github" / "workflows").glob("*.yml"))


# ---------------------------------------------------------------- the pin


def test_upstream_sh_is_coherent() -> None:
    # package-dcodebrowser.sh writes these into the version.json the launcher reads.
    up = read_upstream_sh()
    assert re.fullmatch(r"\d+\.\d+\.\d+\.\d+", up["version"])
    assert up["milestone"] == up["version"].split(".")[0]
    assert up["release"]


# -------------------------------------------------------------------- junit


def test_junit_outcomes(tmp_path: Path) -> None:
    junit = tmp_path / "j.xml"
    junit.write_text(
        '<testsuites><testsuite>'
        '<testcase classname="tests.async.test_a" name="test_ok[chromium]"/>'
        '<testcase classname="tests.async.test_a" name="test_bad"><failure message="x"/></testcase>'
        '<testcase classname="tests.async.test_a" name="test_err"><error message="x"/></testcase>'
        '<testcase classname="tests.async.test_a" name="test_skip"><skipped/></testcase>'
        '</testsuite></testsuites>'
    )
    outcomes = pytest_helpers.parse_junit(junit)
    assert sorted(outcomes.values()) == ["error", "fail", "pass", "skip"]
    assert pytest_helpers.parse_junit(tmp_path / "missing.xml") == {}


# ------------------------------------------------------------------- results


def test_a_failure_is_never_upgraded_within_a_gate() -> None:
    gate = results.GateResult(gate="g")
    gate.record("t", results.FAIL)
    gate.record("t", results.PASS)
    gate.record("u", results.PASS)
    gate.record("u", results.ERROR)
    assert gate.tests == {"t": results.FAIL, "u": results.ERROR}


def test_summary_fails_on_a_missing_required_suite(tmp_path: Path) -> None:
    results.GateResult(gate="patch_guards").finish(results.PASS).save(tmp_path)
    out = ["--markdown", str(tmp_path / "s.md"), "--out", str(tmp_path / "s.json")]
    assert summarize.main(["--results-dir", str(tmp_path), "--require", "patch_guards", "native_rules", *out]) == 1
    assert "native_rules" in (tmp_path / "s.md").read_text()
    assert summarize.main(["--results-dir", str(tmp_path), "--require", "patch_guards", *out]) == 0


def test_summary_treats_a_failed_suite_as_a_failure(tmp_path: Path) -> None:
    gate = results.GateResult(gate="native_rules")
    gate.record("x", results.FAIL)
    gate.finish(results.FAIL).save(tmp_path)
    assert summarize.main(["--results-dir", str(tmp_path), "--require", "native_rules",
                           "--markdown", str(tmp_path / "s.md"), "--out", str(tmp_path / "s.json")]) == 1


# ------------------------------------------------------------------ workflows


def test_workflows_parse_and_only_call_stages_that_exist() -> None:
    assert WORKFLOWS, "no workflows"
    for path in WORKFLOWS:
        document = yaml.safe_load(path.read_text())
        assert isinstance(document, dict) and document.get("jobs"), path.name
        for module in re.findall(r"python3? -m (ci\.[a-z_]+)", path.read_text()):
            assert importlib.util.find_spec(module) is not None, f"{path.name} calls {module}, which does not exist"


def _step(job: str, name: str) -> dict:
    tests = yaml.safe_load((REPO_ROOT / ".github" / "workflows" / "tests.yml").read_text())
    return next(step for step in tests["jobs"][job]["steps"] if step.get("name") == name)


def test_the_summary_refuses_two_copies_of_one_result(tmp_path: Path) -> None:
    # A self-hosted job once uploaded a shard's result left over from an earlier
    # run beside its own, and the summary judged whichever copy it found first.
    script = _step("summary", "Collect every result file")["run"]
    for artifact, tally in (("results-launcher", "stale"), ("results-static", "fresh")):
        (tmp_path / "downloaded" / artifact).mkdir(parents=True)
        (tmp_path / "downloaded" / artifact / "patch_guards.json").write_text(json.dumps({"tally": tally}))
    proc = subprocess.run(["bash", "-e", "-c", script], cwd=tmp_path, capture_output=True, text=True)
    assert proc.returncode != 0, proc.stdout
    assert "patch_guards.json" in proc.stderr


def test_branch_protection_names_the_gate_job() -> None:
    contexts = json.loads((REPO_ROOT / "ci" / "branch-protection.json").read_text())["required_status_checks"]["contexts"]
    tests = yaml.safe_load((REPO_ROOT / ".github" / "workflows" / "tests.yml").read_text())
    names = {job.get("name") for job in tests["jobs"].values()}
    assert set(contexts) <= names


def test_a_timed_out_command_takes_its_children_with_it(tmp_path: Path) -> None:
    import os
    import time

    from ci._util import run

    pidfile = tmp_path / "pid"
    result = run(["sh", "-c", f"sleep 60 & echo $! > {pidfile}; wait"], timeout=1, kill_group=True)
    assert result.code == 124
    child = int(pidfile.read_text())
    for _ in range(50):
        try:
            os.kill(child, 0)
        except ProcessLookupError:
            return
        time.sleep(0.1)
    raise AssertionError("the grandchild outlived the timeout")


def _patch_apis():
    spec = importlib.util.spec_from_file_location("patch_apis", REPO_ROOT / "scripts" / "check-patch-apis.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize(
    "line",
    ['  return IsASCIIAlphanumeric(c);', '  s.Substring(0, 3);', '  if (s.StartsWith("gl_M")) {'],
)
def test_blink_string_spellings_that_no_longer_compile_are_flagged(monkeypatch: pytest.MonkeyPatch, line: str) -> None:
    apis = _patch_apis()
    monkeypatch.setattr(apis, "sources_to_scan", lambda: [("x.patch", f"+{line}\n")])
    assert apis.check_banned()


@pytest.mark.parametrize("line", ["  __uint128_t p = (__uint128_t)a * b;", "  unsigned __int128 p = 0;"])
def test_a_native_128_bit_integer_is_flagged(monkeypatch: pytest.MonkeyPatch, line: str) -> None:
    apis = _patch_apis()
    monkeypatch.setattr(apis, "sources_to_scan", lambda: [("browser/additions/x.h", f"{line}\n")])
    assert apis.check_banned()


@pytest.mark.parametrize(
    ("hunk", "flagged"),
    [
        (' #include "base/feature_list.h"\n+#include "base/file_descriptor_store.h"\n', True),
        ('+#if BUILDFLAG(IS_WIN)\n+#include <unistd.h>\n+#endif\n', True),
        ('+#if BUILDFLAG(IS_LINUX)\n+#include "base/file_descriptor_store.h"\n+#endif\n', False),
        (' #if BUILDFLAG(IS_MAC)\n+#include <unistd.h>\n #endif\n', False),
    ],
)
def test_a_posix_only_include_needs_a_platform_guard(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, hunk: str, flagged: bool
) -> None:
    apis = _patch_apis()
    (tmp_path / "x.patch").write_text(f"diff --git a/x.cc b/x.cc\n--- a/x.cc\n+++ b/x.cc\n@@ -1,2 +1,3 @@\n{hunk}")
    monkeypatch.setattr(apis, "PATCHES", tmp_path)
    monkeypatch.setattr(apis, "ADDITIONS", tmp_path / "none")
    assert bool(apis.check_platform_includes()) is flagged


@pytest.mark.parametrize("code", [429, 503])
def test_a_throttled_include_lookup_is_never_read_as_missing(monkeypatch: pytest.MonkeyPatch, code: int) -> None:
    import urllib.error

    apis = _patch_apis()

    def throttled(url, timeout):
        raise urllib.error.HTTPError(url, code, "busy", {}, None)

    monkeypatch.setattr(apis.urllib.request, "urlopen", throttled)
    monkeypatch.setattr(apis.time, "sleep", lambda _: None)
    cache: dict = {}
    with pytest.raises(apis.Unverifiable):
        apis.exists_upstream("base/values.h", "1.0", cache, offline=False)
    assert "base/values.h" not in cache


def test_a_timed_out_include_lookup_is_retried(monkeypatch: pytest.MonkeyPatch) -> None:
    """A read timeout surfaces as a bare TimeoutError, not a URLError, and failed a guard run."""
    import base64
    import io

    apis = _patch_apis()
    replies = [TimeoutError("The read operation timed out"), base64.b64encode(b"int x;\n")]

    def slow_then_served(url, timeout):
        reply = replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return io.BytesIO(reply)

    monkeypatch.setattr(apis.urllib.request, "urlopen", slow_then_served)
    monkeypatch.setattr(apis.time, "sleep", lambda _: None)
    assert apis.googlesource("base/values.h", "1.0") == "int x;\n"


def test_only_a_404_means_an_include_is_missing(monkeypatch: pytest.MonkeyPatch) -> None:
    import urllib.error

    apis = _patch_apis()

    def missing(url, timeout):
        raise urllib.error.HTTPError(url, 404, "not found", {}, None)

    monkeypatch.setattr(apis.urllib.request, "urlopen", missing)
    assert apis.exists_upstream("base/nope.h", "1.0", {}, offline=False) is False


def test_a_generated_mojom_header_is_checked_by_its_mojom(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """`foo.mojom.h` exists in no checkout; the build makes it from `foo.mojom`."""
    apis = _patch_apis()
    patches = tmp_path / "patches"
    patches.mkdir()
    (patches / "0001-x.patch").write_text(
        "+++ b/a.cc\n@@ -1,0 +1,2 @@\n"
        '+#include "services/network/public/mojom/network_context.mojom.h"\n'
        '+#include "services/network/public/mojom/nope.mojom.h"\n'
    )
    src = tmp_path / "src"
    (src / "services/network/public/mojom").mkdir(parents=True)
    (src / "services/network/public/mojom/network_context.mojom").write_text("")
    monkeypatch.setattr(apis, "PATCHES", patches)
    monkeypatch.setattr(apis, "CACHE", tmp_path / "cache.json")
    problems, checked, _ = apis.check_includes("1.0", offline=True, src=src)
    assert checked == 1
    assert problems == ['0001-x.patch: #include "services/network/public/mojom/nope.mojom.h" not found in ' + str(src)]


# ---------------------------------------------------------------- fetch-sources


def test_fetch_sources_retries_a_throttled_file_and_reads_only_404_as_missing(tmp_path: Path) -> None:
    """A 429 from googlesource is the shared runner being throttled, not a moved file."""
    import base64
    import http.server
    import subprocess
    import threading

    throttled = {"once": True}

    class Gitiles(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if self.path.startswith("/busy.cc") and throttled.pop("once", False):
                self.send_response(429)
                self.send_header("Retry-After", "0")
                self.end_headers()
                return
            if self.path.startswith("/gone.cc"):
                self.send_error(404)
                return
            self.send_response(200)
            self.end_headers()
            self.wfile.write(base64.b64encode(b"int x;\n"))

        def log_message(self, *args: object) -> None:
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Gitiles)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        def fetch(*paths: str) -> subprocess.CompletedProcess:
            files = tmp_path / "files.txt"
            files.write_text("\n".join(paths) + "\n")
            env = {"PATH": "/usr/bin:/bin", "DCODEBROWSER_FILELIST": str(files),
                   "DCODEBROWSER_SOURCE_BASE": f"http://127.0.0.1:{server.server_port}"}
            return subprocess.run(["bash", str(REPO_ROOT / "browser" / "scripts" / "fetch-sources.sh"), str(tmp_path / "m")],
                                  env=env, capture_output=True, text=True, timeout=120)

        ok = fetch("busy.cc")
        assert ok.returncode == 0, ok.stderr
        assert (tmp_path / "m" / "busy.cc").read_text() == "int x;\n"
        gone = fetch("gone.cc")
        assert gone.returncode == 1 and "MISSING gone.cc" in gone.stderr, gone.stderr
        assert not (tmp_path / "m" / "gone.cc").exists()
    finally:
        server.shutdown()


def test_dead_patch_check_applies_the_series_in_order(tmp_path: Path) -> None:
    # Two patches that each apply to pristine can still collide when the build
    # applies them one after the other.
    spec = importlib.util.spec_from_file_location("dead", REPO_ROOT / "scripts" / "check-dead-patches.py")
    assert spec is not None and spec.loader is not None
    dead = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(dead)
    src, patches = tmp_path / "src", tmp_path / "patches"
    src.mkdir()
    patches.mkdir()
    lines = [f"line {i}\n" for i in range(20)]
    (src / "f.cc").write_text("".join(lines))
    for cmd in (["init", "-q"], ["add", "-A"], ["-c", "user.email=k@k", "-c", "user.name=k", "commit", "-qm", "base"]):
        subprocess.run(["git", *cmd], cwd=src, check=True)

    def patch(name: str, at: int, text: str) -> str:
        new = [*lines[:at], text, *lines[at:]]
        diff = "".join(difflib.unified_diff(lines, new, "a/f.cc", "b/f.cc"))
        (patches / name).write_text(f"diff --git a/f.cc b/f.cc\n{diff}")
        return name

    names = [patch("1.patch", 3, "one\n"), patch("2.patch", 4, "two\n"), patch("3.patch", 15, "three\n")]
    assert [v for _, v, _ in dead.check_series(src, names, patches)] == ["OK", "DEAD", "OK"]
