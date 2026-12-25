"""Load the plugin's modules as a package without WanGP: the folder name is not importable."""
import importlib.util
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("canvas_pro", ROOT / "__init__.py", submodule_search_locations=[str(ROOT)])
package = importlib.util.module_from_spec(spec)
sys.modules["canvas_pro"] = package
spec.loader.exec_module(package)
