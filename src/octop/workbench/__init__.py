"""The bundled Workbench and its operator commands."""

from pathlib import Path

# Wheel builds place the canonical extension under this package. For an editable
# checkout, resolve that same source without importing an old standalone install.
_package = Path(__file__).resolve().parent
if not (_package / "octop_project_workbench").is_dir():
    _checkout = _package.parents[2]
    _source = _checkout / "extensions" / "project-workbench"
    if (_source / "octop_project_workbench" / "extension.py").is_file():
        __path__.append(str(_source))
