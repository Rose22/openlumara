import os
import gc
import regex as re
import ast
import core
import inspect
import sys
import shutil
import subprocess
import asyncio
import importlib
import importlib.util
import tomllib

# get the correct importlib stuff
try:
    from importlib.metadata import version, distributions, PackageNotFoundError
except ImportError:
    from importlib_metadata import version, distributions, PackageNotFoundError

# modules that should have their prompts inserted even when tools are off
nonagentic = ("characters", "writing_style", "time")

reported_missing = []
reported_broken = []

# buffer the warnings and errors so that we can propagate them to manager.log()
def log(category, message):
    if core.manager.global_instance:
        core.manager.global_instance.log(category, message)
    else:
        print(f"[{category.upper()}] {message}")

# --------------------------------------
# dependency auto-installer/uninstaller
# --------------------------------------
def _extract_deps_from_file(file_path):
    """extract dependencies list from module file without importing it"""
    try:
        with open(file_path, 'r', encoding="utf-8") as f:
            tree = ast.parse(f.read())

        # there has GOT to be a cleaner way..
        # this is awful syntax lol
        for node in ast.walk(tree):
            if isinstance(node, ast.ClassDef):
                for item in node.body:
                    if isinstance(item, ast.Assign):
                        for target in item.targets:
                            if isinstance(target, ast.Name) and target.id == 'dependencies':
                                if isinstance(item.value, ast.List):
                                    return [
                                        elt.value for elt in item.value.elts
                                        if isinstance(elt, ast.Constant)
                                    ]
    except Exception as e:
        log("core", f"could not parse dependencies from {file_path}: {e}")
    return []

def _pip_prefix():
    """use uv's pip interface when available, plain pip otherwise"""
    uv = shutil.which("uv")
    if uv:
        return [uv, "pip"], True
    return [sys.executable, "-m", "pip"], False

def _install_deps(module_name, packages, manager):
    """install packages using uv (or pip as fallback)"""
    if not packages:
        return

    prefix, using_uv = _pip_prefix()
    manager.log("core", f"installing dependencies for {module_name} with {'uv' if using_uv else 'pip'}: {', '.join(packages)}")

    cmd = [*prefix, "install", "--quiet"]
    if using_uv:
        cmd += ["--python", sys.executable]
    cmd += packages

    try:
        subprocess.check_call(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except subprocess.CalledProcessError as e:
        manager.log(module_name, f"dependency install failed: {core.detail_error(e)}")

def _uninstall_deps(module_name, packages, manager):
    """uninstall packages using uv (or pip as fallback)"""
    if not packages:
        return

    prefix, using_uv = _pip_prefix()
    manager.log("core", f"uninstalling dependencies for {module_name} with {'uv' if using_uv else 'pip'}: {', '.join(packages)}")

    cmd = [*prefix, "uninstall", "--quiet"]
    if using_uv:
        cmd += ["--python", sys.executable]
    else:
        cmd += ["-y"]
    cmd += packages

    try:
        subprocess.check_call(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except subprocess.CalledProcessError as e:
        manager.log(module_name, f"dependency uninstall failed: {core.detail_error(e)}")

ENTRY_FILENAMES = ("module.py", "channel.py")
reported_init = []

def _get_module_file_path(package, module_name):
    """get the entry-file path for a module folder without importing it"""
    if not hasattr(package, '__path__'):
        return None

    for sub_path in package.__path__:
        mod_dir = os.path.join(sub_path, module_name)
        if not os.path.isdir(mod_dir):
            continue

        # __init__.py is not allowed in module/channel folders (it would shadow our custom loader)
        if os.path.exists(os.path.join(mod_dir, "__init__.py")):
            warn_key = f"{package.__name__}.{module_name}"
            if warn_key not in reported_init:
                reported_init.append(warn_key)
                log("core", f"skipping {warn_key}: __init__.py is not allowed in module/channel folders, please remove it")
            continue

        for entry in ENTRY_FILENAMES:
            candidate = os.path.join(mod_dir, entry)
            if os.path.isfile(candidate):
                return candidate
    return None

def discover_module_names(package):
    """list module/channel names from the filesystem without importing them"""
    names = []
    if not hasattr(package, '__path__'):
        return names

    for sub_path in package.__path__:
        if not os.path.isdir(sub_path):
            continue

        try:
            entries = sorted(os.listdir(sub_path))
        except OSError:
            continue

        for entry_name in entries:
            if entry_name.startswith(('_', '.')):
                continue
            if _get_module_file_path(package, entry_name) is None:
                continue
            if entry_name not in names:
                names.append(entry_name)

    return sorted(names)

def import_entry(package, module_name, reload=False):
    """import a module/channel folder as a real package using its entry file, so relative imports work inside it"""
    module_file = _get_module_file_path(package, module_name)
    if not module_file:
        raise ImportError(f"no entry file ({' or '.join(ENTRY_FILENAMES)}) found for {package.__name__}.{module_name}")

    full_name = f"{package.__name__}.{module_name}"
    mod_dir = os.path.dirname(module_file)

    existing = sys.modules.get(full_name)
    if existing is not None:
        if getattr(existing, "__file__", None):
            # already a loaded module, so reload it instead
            if reload:
                importlib.reload(existing)
            return existing

        # namespace package (e.g. someone did `import channels.webui.api` first): promote it in-place
        existing.__path__ = [mod_dir]
        spec = importlib.util.spec_from_file_location(
            full_name, module_file, submodule_search_locations=[mod_dir]
        )
        existing.__spec__ = spec
        existing.__file__ = module_file

        try:
            spec.loader.exec_module(existing)
        except Exception:
            # don't leave a half-initialized module behind, or later calls would treat it as fully loaded
            del sys.modules[full_name]
            raise

        setattr(package, module_name, existing)
        return existing

    spec = importlib.util.spec_from_file_location(
        full_name, module_file, submodule_search_locations=[mod_dir]
    )
    module = importlib.util.module_from_spec(spec)
    sys.modules[full_name] = module

    try:
        spec.loader.exec_module(module)
    except Exception:
        del sys.modules[full_name]
        raise

    setattr(package, module_name, module)
    return module

PURGE_ROOTS = ("core", "modules", "user_modules", "channels", "user_channels")
REIMPORT_ROOTS = ("core",)

def purge_loaded_modules(roots = PURGE_ROOTS, reimport_roots = REIMPORT_ROOTS):
    """
    drops every module/channel - and all of their submodules - out of sys.modules, then
    clears the process-global registries that a soft restart would otherwise inherit from
    the session that just shut down. returns how many modules were purged.

    only call this outside the main event loop! (in main.py)
    """
    prefixes = tuple(f"{root}." for root in roots)
    purged = 0

    core.module._command_registry.clear()
    core.search._word_count_cache.clear()
    core.tool_loader._TOOL_DICT_CACHE.clear()
    reported_missing.clear()
    reported_broken.clear()
    reported_init.clear()

    for name in list(sys.modules.keys()):
        if not name.startswith(prefixes):
            continue

        stale_module = sys.modules.pop(name)
        purged += 1

        parent_name, _, child_name = name.rpartition(".")
        parent_package = sys.modules.get(parent_name)
        if parent_package is not None and getattr(parent_package, child_name, None) is stale_module:
            try:
                delattr(parent_package, child_name)
            except AttributeError:
                pass

    for name in reimport_roots:
        if sys.modules.pop(name, None) is not None:
            purged += 1

    for finder in list(sys.meta_path):
        if getattr(type(finder), "__module__", "").split(".")[0] in reimport_roots:
            sys.meta_path.remove(finder)

    gc.collect()

    return purged


class _EntryFileFinder:
    """meta path finder that resolves `import modules.<name>` / `import channels.<name>` etc to folder entry files (module.py/channel.py),
    since those folders intentionally have no __init__.py and are invisible to python's default finders"""
    _ROOTS = ("modules", "user_modules", "channels", "user_channels")

    def find_spec(self, fullname, path=None, target=None):
        parts = fullname.split(".")
        if len(parts) != 2 or parts[0] not in self._ROOTS:
            return None

        try:
            package = __import__(parts[0])
        except ImportError:
            return None

        module_file = _get_module_file_path(package, parts[1])
        if not module_file:
            return None

        # if dependencies are missing, don't throw an error, simply don't execute the main module.py.
        # but let things still import from other files in the module's folder
        # used for webui/api.py, among other things
        deps = _extract_deps_from_file(module_file)
        if deps and _check_missing_deps(deps):
            return None

        return importlib.util.spec_from_file_location(
            fullname, module_file, submodule_search_locations=[os.path.dirname(module_file)]
        )

if not any(isinstance(f, _EntryFileFinder) for f in sys.meta_path):
    sys.meta_path.insert(len(sys.path_hooks), _EntryFileFinder())

def _get_base_dependencies():
    """dependencies openlumara's core always needs, from pyproject.toml"""
    try:
        with open(core.get_path("pyproject.toml"), "rb") as f:
            return tomllib.load(f).get("project", {}).get("dependencies", [])
    except Exception:
        return []

def _dep_name(dep):
    """package name from a requirement string, e.g. 'python-telegram-bot>=1.0[e2e]' -> 'python-telegram-bot'"""
    return re.split(r"[<>=!~;\[\s]", dep, maxsplit=1)[0].strip().lower().replace("_", "-")

def _check_missing_deps(deps):
    """return list of dependencies that are not installed (using pip package names)"""
    missing = []
    for dep in deps:
        try:
            version(_dep_name(dep))
        except PackageNotFoundError:
            missing.append(dep)
    return missing

def _installed_requirements():
    """map of installed package name -> the names it requires (extras and markers included)"""
    requires = {}
    for dist in distributions():
        name = dist.metadata["Name"]
        if name:
            requires[_dep_name(name)] = [_dep_name(req) for req in (dist.requires or [])]
    return requires

def _requirement_closure(roots, requires):
    """every installed package reachable from roots through their requirements"""
    reached = set()
    stack = [root for root in roots if root in requires]
    while stack:
        name = stack.pop()
        if name in reached:
            continue
        reached.add(name)
        stack.extend(dep for dep in requires.get(name, ()) if dep in requires)
    return reached

async def install_module_deps(package, module_name, manager):
    """install dependencies for a module if missing"""
    file_path = _get_module_file_path(package, module_name)
    if not file_path:
        return False

    deps = _extract_deps_from_file(file_path)
    if not deps:
        return False

    missing = _check_missing_deps(deps)
    if missing:
        # run pip in a thread so that it doesn't block the rest of the harness
        await asyncio.to_thread(_install_deps, module_name, missing, manager)
        return True

    return False

def deps_of_names(package_name, names):
    """gather declared dependencies from the given module/channel names within a package"""
    try:
        package = importlib.import_module(package_name)
    except Exception:
        # a missing or broken package only costs us this section's protections
        return []

    deps = []
    for mod_name in names:
        file_path = _get_module_file_path(package, mod_name)
        if file_path:
            deps.extend(_extract_deps_from_file(file_path))
    return deps


def _deps_of_enabled(section, package_name):
    """gather declared dependencies from every enabled module/channel in a config section"""
    try:
        enabled = core.config.get(section, "enabled", [])
    except Exception:
        return []

    return deps_of_names(package_name, enabled)

async def uninstall_module_deps(package, module_name, manager, exclude=None):
    """uninstall dependencies for a module together with the packages they pulled in,
    but only those that no enabled module and no base dependency still needs"""
    # figure out which dependencies are still required by other enabled modules
    if exclude is None:
        exclude = set()
    else:
        exclude = set(exclude)

    exclude.update(_deps_of_enabled("modules", "modules"))
    exclude.update(_deps_of_enabled("user_modules", "user_modules"))
    exclude.update(_deps_of_enabled("channels", "channels"))
    exclude.update(_deps_of_enabled("user_channels", "user_channels"))

    file_path = _get_module_file_path(package, module_name)
    if not file_path:
        return False

    deps = _extract_deps_from_file(file_path)
    if not deps:
        return False

    # recursively walk to uninstall any transient dependencies (dependencies of dependencies)
    # for dependencies that are marked for uninstall
    installed = _installed_requirements()
    keep = _requirement_closure(
        {_dep_name(dep) for dep in exclude} | {_dep_name(dep) for dep in _get_base_dependencies()},
        installed,
    )
    removable = _requirement_closure({_dep_name(dep) for dep in deps}, installed) - keep

    if removable:
        uninstall_class = None
        uninstall_is_channel = False

        try:
            # import via the folder loader so we can find the uninstall hook
            mod = import_entry(package, module_name)
        except Exception:
            # If the module can't be imported (e.g., missing dependencies), skip the uninstall hook
            mod = None

        if mod:
            # find the module/channel class defined in this folder
            module_class = None
            for attr in dir(mod):
                obj = getattr(mod, attr)
                if not inspect.isclass(obj):
                    continue

                if issubclass(obj, core.module.Module):
                    is_channel = False
                elif issubclass(obj, core.channel.Channel):
                    is_channel = True
                else:
                    continue

                # only classes defined within this module folder count
                origin = getattr(obj, "__module__", "")
                if origin != mod.__name__ and not origin.startswith(f"{mod.__name__}."):
                    continue

                module_class = obj
                break

            if module_class:
                base_hook = core.channel.Channel.on_uninstall if is_channel else core.module.Module.on_uninstall
                if getattr(module_class, "on_uninstall", None) is not base_hook:
                    uninstall_class = module_class
                    uninstall_is_channel = is_channel

        await asyncio.to_thread(_uninstall_deps, module_name, sorted(removable), manager)

        if uninstall_class:
            if uninstall_is_channel:
                instance = uninstall_class(manager)
            else:
                is_user = package.__name__ == 'user_modules'
                instance = uninstall_class(manager, is_user_module=is_user)
            await instance.on_uninstall()

        return True


# --------------------------
# module loading
# --------------------------
def _module_has_folder(package, module_name, folder_name):
    """checks whether a module folder contains a subfolder with the given name"""
    if not folder_name:
        return False

    module_file = _get_module_file_path(package, module_name)
    if module_file:
        return os.path.isdir(os.path.join(os.path.dirname(module_file), folder_name))

    for sub_path in getattr(package, "__path__", []):
        if os.path.isdir(os.path.join(sub_path, module_name, folder_name)):
            return True
    return False


def _insert_setting(target_class, setting_name, setting_value, position="append"):
    """inserts a setting into a module class's settings dict if it is missing.

    position can be "append" or "top". Returns True when the setting was newly
    inserted, otherwise False.
    """
    if not setting_name:
        return False

    settings = getattr(target_class, "settings", None)
    if not isinstance(settings, dict):
        settings = {}
    else:
        settings = dict(settings)

    if setting_name in settings:
        return False

    if position == "top":
        new_settings = {setting_name: setting_value}
        new_settings.update(settings)
    else:
        settings[setting_name] = setting_value
        new_settings = settings

    target_class.settings = new_settings
    return True


def _ensure_webui_extension_setting(package, module_name, target_class):
    """auto-adds the enable_webui_extension setting if a module ships webui assets"""
    if package.__name__.split(".")[-1] not in ("modules", "user_modules"):
        return
    if not _module_has_folder(package, module_name, "webui"):
        return

    _insert_setting(
        target_class,
        "enable_webui_extension",
        {
            "default": True,
            "description": "Whether to load this module's WebUI Extensions, which extend the WebUI with module-specific features, sidebars, panels, etc"
        },
        position="top"
    )


def load(package, base_class = None, filter: list = None, reload: bool = False, loading_config=False):
    """
    loops through the specified package imported with `import whatever`, then checks inside those packages for any classes that derive from base_class, and return a tuple of those classes so we can use them as modules, channels etc

    this is what powers dynamic module/channel importing. we use it like so:
    import my_folder_with_classes as dynamic_folder
    self.load_modules(dynamic_folder, core.module.Module)
    """
    discovered = []

    if not hasattr(package, '__path__'):
        return ()

    for modname in discover_module_names(package):
        if filter is not None and modname not in filter:
            # dont even import unloaded modules
            continue

        # check if dependencies are installed before trying to import
        module_file_path = _get_module_file_path(package, modname)
        if module_file_path:
            deps = _extract_deps_from_file(module_file_path)
            if deps:
                missing = _check_missing_deps(deps)
                if missing:
                    if modname not in reported_missing and not loading_config:
                        log(modname, "Warning: loading skipped because of missing dependencies")
                        reported_missing.append(modname)

                    continue

        try:
            # Import the module folder via its entry file (real package -> relative imports work)
            module = import_entry(package, modname, reload=reload)

            for attr_name in dir(module):
                target_class = getattr(module, attr_name)

                # Ensure it is a class
                if not isinstance(target_class, type):
                    continue

                # Filter by base class if provided
                if base_class:
                    if target_class is base_class:
                        continue
                    if not issubclass(target_class, base_class):
                        continue

                # only discover classes defined in this module folder itself (not imported ones, e.g. modules.http.Http)
                origin = getattr(target_class, "__module__", "")
                if origin != module.__name__ and not origin.startswith(f"{module.__name__}."):
                    continue

                _ensure_webui_extension_setting(package, modname, target_class)

                discovered.append(target_class)
        except core.exceptions.DependencyMissing as e:
            # silence these warnings for now
            # need a better way to deal with missing dependencies
            continue
        except Exception as e:
            # Catching Exception prevents the program from crashing on faulty modules.
            # We simply log the warning and continue to the next module.
            if modname in reported_broken:
                continue

            log("core", f"failed to load module {modname}: {core.detail_error(e)}")
            reported_broken.append(modname)
            continue

    return tuple(discovered)

def get_name(obj):
    """returns the canonical module/channel name, derived from the folder the class lives in
    (e.g. modules.calendar.module -> 'calendar'). The class name no longer matters.
    Classes defined outside a module/channel folder are not supported."""
    module_name = getattr(obj, "__module__", "")
    parts = module_name.split(".")
    if len(parts) >= 2 and parts[0] in ("modules", "user_modules", "channels", "user_channels"):
        return parts[1]  # works for submodules too (channels.webui.api -> 'webui')

    raise ValueError(f"{obj!r} is not defined inside a module/channel folder")
