# The static checks

What can be proved without a built browser. The browser suites are under
[`tests/`](../tests/README.md) and run locally.

| Stage | Result file | What it proves |
|---|---|---|
| `python -m ci.run_native --subset rules` | `native_rules` | The settled decisions in [`tribal-rules.yml`](tribal-rules.yml) are still in force |
| `python -m ci.run_patch_guards` | `patch_guards` | The patch series against the pinned Chromium tag: the series file is complete, every config key the browser reads is in the schema and named by the launcher (`scripts/check-config-keys.py`), branding is regenerated, every hunk applies (`scripts/check-dead-patches.py`), every API a patch calls exists (`scripts/check-patch-apis.py`). `--only <guard>`, `--offline` |
| `python -m ci.summarize` | | Folds the result files into one verdict; a required stage with no result file fails |

```bash
pip install -r ci/requirements.txt
# branding needs libcairo; with Homebrew's (brew install cairo):
export DYLD_FALLBACK_LIBRARY_PATH=/opt/homebrew/lib
python -m pytest ci/tests -q              # the pipeline's own tests
python -m ci.run_native --subset rules
python -m ci.run_patch_guards
```

Result files go to `.ci-work/results/`.

The checks read this repository's `launcher/` (`ci/launcher_data.py`), and
`scripts/gen-chrome-languages.py` writes into it.

## In GitHub Actions

[`tests.yml`](../.github/workflows/tests.yml) runs the stages above on Linux and
the launcher's typecheck and unit tests on an arm64 macOS runner, since
`launcher/package.json` installs nowhere else. Every job runs on a GitHub-hosted
runner (`hosted-runners-only`). The one required check is **`All tests passed`**
([`branch-protection.json`](branch-protection.json)).
