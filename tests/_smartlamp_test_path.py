from pathlib import Path
import sys


ROOT = Path(__file__).resolve().parents[1]
for import_path in (ROOT / ".deps", ROOT):
    if import_path.is_dir() and str(import_path) not in sys.path:
        sys.path.insert(0, str(import_path))
