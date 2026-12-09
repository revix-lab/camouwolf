# Contributing to DCodeBrowser

This is a hard fork for local use on an Apple Silicon Mac. Branch off `main`.

The engineering rules in [`AGENTS.md`](AGENTS.md) apply to every change,
whether a person or an agent wrote it: keep one logical change per commit, say
what changed and why, and run the checks that cover it
([`AGENTS.md`](AGENTS.md#testing)).

[`.github/workflows/tests.yml`](.github/workflows/tests.yml) runs the static
checks and the launcher's unit tests. The browser is built and tested locally.
