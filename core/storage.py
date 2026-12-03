import core
import os
import json
import asyncio
import yaml
import msgpack
import regex as re

TEMPORARY = False

def _storage_open(path: str = None, mode: str = "r", base: str = None, rel: str = None, file_mode: int = None):
    """open() replacement that fixes TOCTOU using core.sandbox_open"""
    # -- AI GENERATED CODE (Qwen3.8 Flash Next) :: (2026-10-22) harness:openlumara status:reviewed

    if base is None or rel is None:
        base = os.path.dirname(path)
        rel = os.path.basename(path)

    if "w" in mode or "x" in mode:
        flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
    else:
        flags = os.O_RDONLY

    fd = core.sandbox_open(base, rel, flags)
    # os.fchmod does not exist on Windows - skip the chmod there
    if file_mode is not None and ("w" in mode or "x" in mode) and hasattr(os, "fchmod"):
        try:
            # chmod it to the filemode specified
            os.fchmod(fd, file_mode)
        except OSError:
            pass
    fdopen_mode = mode.replace("x", "w")
    if "b" in mode:
        return os.fdopen(fd, fdopen_mode)
    return os.fdopen(fd, fdopen_mode, encoding="utf-8")

class StorageList(list):
    """subclassed list that handles storage of data. supports a variety of storage formats."""
    def __init__(self, name: str, type: str, manager=None, path=None, autoload=True, temporary=False, *args):
        super().__init__(*args)

        # default to openlumara data folder if no path specified
        if not path:
            path = core.get_data_path()

        self.path = core.sandbox_path(path, name)
        self.name = name
        self.binary = False

        # global temporary flag overrides the instance one
        self.temporary = temporary
        if TEMPORARY:
            self.temporary = True

        # create path if it doesnt exist
        os.makedirs(os.path.dirname(self.path), exist_ok=True)

        # -- AI GENERATED CODE (Qwen3.8-Flash-Next-Gufo) :: (2026-11-24) harness:openlumara
        # when False, json is dumped compact (no indent): smaller files and
        # much faster serialization. set on large stores like chat histories.
        self.pretty = True

        # cache for change detection
        self._last_modified = 0.0

        # lets not overwrite a builtin
        file_type = type
        if not type:
            # default to json
            file_type = "json"

        file_ext = None
        match file_type:
            case "text":
                file_ext = "txt"
            case "json":
                file_ext = "json"
            case "yaml":
                file_ext = "yml"
            case "msgpack":
                file_ext = "mp"
                self.binary = True

        self.type = file_type
        self.ext = file_ext

        self.path += f".{self.ext}"

        if manager:
            self.manager = manager

        if os.path.exists(self.path):
            if autoload and not self.temporary:
                self.load()
        else:
            self.save()

    def _write(self, content):
        try:
            write_mode = "wb" if self.binary else "w"

            with _storage_open(self.path, write_mode) as f:
                f.write(content)
        except Exception as e:
            core.log("error", f"error writing {self.name}: {e}")
            return False

        return True
    def _read(self):
        try:
            result = None
            read_mode = "rb" if self.binary else "r"
            with _storage_open(self.path, read_mode) as f:
                result = f.read()
            return result
        except Exception as e:
            core.log("error", f"error reading {self.name}: {e}")
            return False

    def _file_changed(self):
        """check if the file on disk has changed"""
        try:
            current_mtime = os.path.getmtime(self.path)
            return current_mtime != self._last_modified
        except OSError:
            return True

    def _update_mtime(self):
        """update the cached modification time"""
        try:
            self._last_modified = os.path.getmtime(self.path)
        except OSError:
            pass

    def save(self):
        """save content to file"""
        if self.temporary:
            return True

        match self.type:
            case "json":
                # -- AI GENERATED CODE (Qwen3.8-Flash-Next-Gufo) :: (2026-11-24) harness:openlumara
                self._write(json.dumps(self, indent=2 if self.pretty else None))
            case "yaml":
                self._write(yaml.safe_dump(self, default_flow_style=False, sort_keys=False, allow_unicode=True))
            case "msgpack":
                self._write(msgpack.packb(self))
            case "text":
                if len(self) > 0:
                    self._write("\n".join(self))

        # update mtime after saving so we know our cache is fresh
        self._update_mtime()

    # -- AI GENERATED CODE (Qwen3.8-Flash-Next-Gufo) :: (2026-11-24) harness:openlumara
    async def save_async(self):
        """serialize + write on a worker thread so the event loop never stalls
        on large stores. returns save()'s result"""
        return await asyncio.to_thread(self.save)

    def load(self, data=None):
        """load content from file or data argument"""
        if data is not None:
            self.clear()
            self.extend(data)
            return self

        # skip reload if file hasn't changed on disk
        if not self._file_changed():
            self._update_mtime()
            return self

        self.clear()

        data = self._read()
        if not data:
            return None

        match self.type:
            case "json":
                self.extend(json.loads(data))
            case "yaml":
                self.extend(yaml.safe_load(data))
            case "msgpack":
                self.extend(msgpack.unpackb(data))
            case "text":
                self.extend(data.split("\n"))

        # update mtime after loading
        self._update_mtime()

    def get(self, *args, **kwargs):
        if not self.temporary:
            self.load()

        return super().__getitem__(args[0])

    async def search(self, query, field_weights=None, top_n=10):
        """ranked text search over this list's contents. returns ranked results (or an error string) from core.search"""
        return await core.search.search(self, query, field_weights=field_weights, top_n=top_n)

class StorageDict(dict):
    """subclassed dict that handles storage of data. supports a variety of storage formats."""
    def __init__(self, name: str, type: str, manager=None, path=None, autoload=True, temporary=False, file_mode: int = None, *args):
        super().__init__(*args)
        self.file_mode = file_mode

        # default to openlumara data folder if no path specified
        if not path:
            path = core.get_data_path()

        self.path = core.sandbox_path(path, name)

        # global temporary flag overrides the instance one
        self.temporary = temporary
        if TEMPORARY:
            self.temporary = True

        self.name = name
        self.binary = False

        # create path if it doesnt exist
        os.makedirs(os.path.dirname(self.path), exist_ok=True)

        # allow force-disabling temporary mode even when the global flag is on
        # this is mainly for the config, so that we can still make changes in temporary mode
        # but who knows what it might be needed for in the future
        if TEMPORARY and temporary is False:
            self.temporary = False

        # -- AI GENERATED CODE (Qwen3.8-Flash-Next-Gufo) :: (2026-11-24) harness:openlumara
        # when False, json is dumped compact (no indent). see StorageList.
        self.pretty = True

        # cache for change detection
        self._last_modified = 0.0

        # lets not overwrite a builtin
        file_type = type
        if not type:
            # default to json
            file_type = "json"

        file_ext = None
        match file_type:
            case "text":
                file_ext = "txt"
            case "json":
                file_ext = "json"
            case "yaml":
                file_ext = "yml"
            case "markdown":
                file_ext = "md"
            case "msgpack":
                file_ext = "mp"
                self.binary = True
            case "json_folder":
                # json_folder stores each dict key as its own bare-json file inside a folder.
                file_ext = "json"

        self.type = file_type
        self.ext = file_ext

        if file_type not in ["markdown", "json_folder"]:
            self.path += f".{self.ext}"

        if manager:
            self.manager = manager

        if os.path.exists(self.path):
            if autoload and not self.temporary:
                self.load()
        else:
            self.save()

    def _write(self, content):
        try:
            write_mode = "wb" if self.binary else "w"
            with _storage_open(self.path, write_mode, file_mode=self.file_mode) as f:
                f.write(content)
        except Exception as e:
            core.log("error", f"error writing {self.name}: {e}")
            return False

        return True

    def _read(self):
        try:
            result = None
            read_mode = "rb" if self.binary else "r"
            with _storage_open(self.path, read_mode) as f:
                result = f.read()
            return result
        except Exception as e:
            core.log("error", f"error reading {self.name}: {e}")
            return False

    def _folder_filename(self, key):
        # turns a dict key into a safe filename
        safe = re.sub(r"[^\w. -]", "_", str(key))[:80]
        return safe + ".json"

    def _disk_mtime(self):
        # newest modifiedtime across the folder's files files.
        if self.type == "json_folder":
            latest = 0.0
            try:
                for filename in os.listdir(self.path):
                    if filename.endswith(".json"):
                        latest = max(latest, os.path.getmtime(os.path.join(self.path, filename)))
            except OSError:
                return None
            return latest
        try:
            return os.path.getmtime(self.path)
        except OSError:
            return None

    def _file_changed(self):
        """check if the file on disk has changed"""
        current_mtime = self._disk_mtime()
        if current_mtime is None:
            return True
        return current_mtime != self._last_modified

    def _update_mtime(self):
        """update the cached modification time"""
        current_mtime = self._disk_mtime()
        if current_mtime is not None:
            self._last_modified = current_mtime

    def _parse_nested_keys(self, flat_dict):
        """Convert flat keys like 'ideas/openlumara/topic' into nested dict structure."""
        result = {}
        for key, value in flat_dict.items():
            # normalize separators to / to handle Windows-style paths
            parts = key.replace("\\", "/").split("/")
            current = result
            for part in parts[:-1]:
                if part not in current:
                    current[part] = {}
                current = current[part]
            current[parts[-1]] = value
        return result

    def _flatten_nested_keys(self, nested_dict, prefix=""):
        """Convert nested dict into flat keys like 'ideas/openlumara/topic'."""
        result = {}
        for key, value in nested_dict.items():
            full_key = f"{prefix}/{key}" if prefix else key
            if isinstance(value, dict):
                result.update(self._flatten_nested_keys(value, full_key))
            else:
                result[full_key] = value

        return result

    def _delete_nested_key(self, flat_key):
        """Delete a key from the nested dict structure."""
        # normalize the key to ensure consistent splitting
        parts = flat_key.replace("\\", "/").split("/")

        current = self
        # traverse down to the parent dictionary of the target key
        for part in parts[:-1]:
            if isinstance(current, dict) and part in current:
                current = current[part]
            else:
                # the path doesn't exist, nothing to delete
                return

        # delete the target key from the parent dictionary
        if isinstance(current, dict) and parts[-1] in current:
            del current[parts[-1]]

    def save(self):
        """save content to file"""
        if self.temporary:
            return True

        match self.type:
            case "json":
                # -- AI GENERATED CODE (Qwen3.8-Flash-Next-Gufo) :: (2026-11-24) harness:openlumara
                self._write(json.dumps(dict(self), indent=2 if self.pretty else None))
            case "yaml":
                self._write(yaml.safe_dump(dict(self), default_flow_style=False, sort_keys=False, allow_unicode=True))
            case "markdown":
                # NOTE to readers: i suck at recursive programming, so this is where i heavily use AI assistance. ~Rose22

                # recursive file structure
                # keys like "ideas/openlumara/topic" become nested directories
                if not os.path.exists(self.path):
                    os.makedirs(self.path, exist_ok=True)

                # flatten nested dict to path keys
                flat_items = self._flatten_nested_keys(dict(self))
                failed_keys = []

                for key, content in list(flat_items.items()):
                    try:
                        name = core.sandbox_path(self.path, f"{key}.md")
                    except ValueError as e:
                        # if validation fails, delete the key from the in-memory dicts to keep them clean.
                        self._delete_nested_key(key)
                        del flat_items[key]
                        failed_keys.append((key, str(e)))

                        continue  # Skip saving this file

                    file_dir = os.path.dirname(name)

                    if not os.path.exists(file_dir):
                        os.makedirs(file_dir, exist_ok=True)

                    with _storage_open(base=self.path, rel=f"{key}.md", mode="w") as f:
                        f.write(content)

                # Raise an error if any keys were skipped due to validation failure
                if failed_keys:
                    error_msg = "Failed to save the following keys due to validation errors:\n" + "\n".join([f"- {k}: {e}" for k, e in failed_keys])
                    raise ValueError(error_msg)

                # remove files that were deleted
                for root, dirs, files in os.walk(self.path, topdown=False):
                    for filename in files:
                        if filename.endswith(".md"):
                            full_path = os.path.join(root, filename)
                            rel_path = os.path.relpath(full_path, self.path)

                            # remove the .md extension
                            path_no_ext = rel_path[:-3]

                            # normalize path to make it cross-platform
                            normalized = os.path.normpath(path_no_ext)
                            logical_key = "/".join(normalized.split(os.sep))

                            if logical_key not in flat_items:
                                os.remove(full_path)

                    # remove empty directories
                    if root != self.path and not os.listdir(root):
                        os.rmdir(root)
            case "msgpack":
                self._write(msgpack.packb(dict(self)))
            case "text":
                if len(self) > 0:
                    self._write("\n".join(dict(self)))
            # each key becomes a json file
            case "json_folder":
                if not os.path.exists(self.path):
                    os.makedirs(self.path, exist_ok=True)

                written = set()
                for key, value in dict(self).items():
                    filename = self._folder_filename(key)
                    written.add(filename)
                    with _storage_open(base=self.path, rel=filename, mode="w") as f:
                        json.dump(value, f, indent=2)

                # remove files whose keys no longer exist
                for filename in os.listdir(self.path):
                    if filename.endswith(".json") and filename not in written:
                        os.remove(os.path.join(self.path, filename))

        # update mtime after saving so we know our cache is fresh
        self._update_mtime()

    # -- AI GENERATED CODE (Qwen3.8-Flash-Next-Gufo) :: (2026-11-24) harness:openlumara
    async def save_async(self):
        """serialize + write on a worker thread. see StorageList.save_async"""
        return await asyncio.to_thread(self.save)

    def load(self, data=None):
        """load content from file or data argument"""
        if data is not None:
            self.clear()
            self.update(data)
            return True

        # skip reload if file hasn't changed on disk
        if self.type not in ["markdown", "json_folder"] and not self._file_changed():
            self._update_mtime()
            return True

        self.clear()

        if self.type == "json_folder":
            # load every json file in the folder.
            # key is filename minus extension.
            loaded = {}
            try:
                for filename in sorted(os.listdir(self.path)):
                    if not filename.endswith(".json"):
                        continue
                    try:
                            with _storage_open(base=self.path, rel=filename, mode="r") as f:
                                value = json.load(f)
                    except Exception as e:
                        core.log("error", f"error reading {self.name}/{filename}: {e}")
                        continue
                    loaded[filename[:-5]] = value
            except OSError:
                pass
            self.update(loaded)
            self._update_mtime()
            return True

        if self.type not in ["markdown"]:
            data = self._read()
            if not data:
                return None

        match self.type:
            case "json":
                self.update(json.loads(data))
            case "yaml":
                self.update(yaml.safe_load(data))
            case "markdown":
                # recursive file structure
                flat_dict = {}
                for root, dirs, files in os.walk(self.path):
                    for filename in files:
                        if filename.endswith(".md"):
                            full_path = os.path.join(root, filename)
                            rel_path = os.path.relpath(os.path.join(root, filename), self.path)

                            # remove .md extension
                            path_without_ext = rel_path[:-3]

                            # normalize path to make it cross-platform
                            normalized_path = os.path.normpath(path_without_ext)
                            key = "/".join(normalized_path.split(os.sep))

                            with _storage_open(base=self.path, rel=rel_path, mode="r") as f:
                                flat_dict[key] = str(f.read())

                # convert flat path keys to nested dict structure
                nested_dict = self._parse_nested_keys(flat_dict)
                self.update(nested_dict)
            case "msgpack":
                self.update(msgpack.unpackb(data))
            case "text":
                self.update(data.split("\n"))

        # update mtime after loading
        self._update_mtime()
        return True

    def get(self, *args, **kwargs):
        if not self.temporary:
            self.load()

        return super().get(*args)

    async def search(self, query, top_n=10):
        """ranked text search over this dict's keys and (recursively flattened) values. returns ranked (key, score) tuples, or an error string"""
        entries = [{"key": k, "value": _flatten_text(v)} for k, v in self.items()]
        results = await core.search.search(entries, query, field_weights={"key": 1.0, "value": 1.0}, top_n=top_n)
        return [(r["entry"]["key"], r["score"]) for r in results]

def _flatten_text(value):
    # recursively joins all strings inside nested dicts/lists so nested storages (like notes) stay searchable.
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        return " \n ".join(_flatten_text(v) for v in value.values())
    if isinstance(value, list):
        return " ".join(_flatten_text(i) for i in value)
    return ""

class StorageText:
    """simple class that saves its content to a text file"""
    def __init__(self, name: str, manager=None, path=None, autoload=True, temporary=False, *args):
        super().__init__(*args)

        # default to openlumara data folder if no path specified
        if not path:
            path = core.get_data_path()

        self.path = core.sandbox_path(path, name)

        # global temporary flag overrides the instance one
        self.temporary = temporary
        if TEMPORARY:
            self.temporary = True

        # create path if it doesnt exist
        os.makedirs(os.path.dirname(self.path), exist_ok=True)

        self._data = ""

        # cache for change detection
        self._last_modified = 0.0

        if os.path.exists(self.path):
            if autoload and not self.temporary:
                self.load()
        else:
            self.save()

    def __str__(self, *args, **kwargs):
        return self.get()

    def set(self, new_data: str):
        self._data = str(new_data)
        self.save()
    def get(self):
        if not self.temporary:
            self.load()
        return str(self._data)

    def load(self):
        # skip reload if file hasn't changed on disk
        if not self._file_changed():
            self._update_mtime()
            return self

        try:
            with _storage_open(self.path, "r") as f:
                self._data = f.read()
        except Exception as e:
            core.log("error", f"error while loading text storage: {e}")

        # update mtime after loading
        self._update_mtime()
        return self

    def save(self):
        if self.temporary:
            return self

        with _storage_open(self.path, "w") as f:
            f.write(self._data)

        # update mtime after saving so we know our cache is fresh
        self._update_mtime()
        return self

    def search(self, query, radius=50):
        """searches the text for your query and returns a snippet if found"""
        text = self.get()
        if not text:
            return None
        snippets = core.search.make_snippets(text, query, radius=radius, max_snippets=1)
        return snippets[0] if snippets else None

    def _file_changed(self):
        """check if the file on disk has changed"""
        try:
            current_mtime = os.path.getmtime(self.path)
            return current_mtime != self._last_modified
        except OSError:
            return True

    def _update_mtime(self):
        """update the cached modification time"""
        try:
            self._last_modified = os.path.getmtime(self.path)
        except OSError:
            pass
