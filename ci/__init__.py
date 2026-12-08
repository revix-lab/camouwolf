"""Camouwolf's static checks. A workflow only ever calls `python -m ci.<stage>`.

  tribal-rules.yml     settled decisions, checked by run_native.py
  run_patch_guards.py  the patch series against the pinned Chromium tag
  launcher_data.py     where the checks find the launcher
  results.py           one result file per stage
  summarize.py         fold the result files into a verdict and a readable table
"""
