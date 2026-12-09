"""Where the in-repository launcher (launcher/) keeps its source and data."""

from pathlib import Path

LAUNCHER_ROOT = Path(__file__).resolve().parent.parent / "launcher"
LAUNCHER = LAUNCHER_ROOT / "dcodebrowser"
CORE = LAUNCHER_ROOT / "core"
