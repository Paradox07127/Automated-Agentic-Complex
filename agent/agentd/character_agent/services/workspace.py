"""The UI creates scopes, model tools only take their ids."""
from contextlib import suppress
import hashlib
import json
import logging
import os
from pathlib import Path, PurePath, PurePosixPath
import re
import secrets
import threading
import time
import unicodedata
from infra import paths
from infra.mcp_stdio import schema
from infra.platform import name_alias
from infra.store import open_private_db
from infra.canonical_json import dump

LOG = logging.getLogger(__name__)

TEXT_SUFFIXES = {
    '.md', '.txt', '.csv', '.tsv', '.json', '.jsonl',
    '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf',
    '.xml', '.html', '.htm', '.css', '.scss',
    '.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
    '.swift', '.m', '.mm', '.c', '.h', '.cc', '.cpp', '.hpp',
    '.cs', '.rs', '.go', '.java', '.kt', '.rb', '.php', '.lua',
    '.sh', '.zsh', '.bash', '.ps1', '.sql', '.r', '.tex', '.rst', '.log',
    '.diff', '.patch',
}
NON_TEXT_READ_SUFFIXES = {'.pdf', '.docx', '.xlsx', '.pptx', '.png', '.jpg', '.jpeg', '.gif', '.webp'}
BINARY_SUFFIXES = NON_TEXT_READ_SUFFIXES | {
    '.doc', '.xls', '.ppt', '.odt', '.ods', '.odp', '.bmp', '.ico', '.tiff', '.tif',
    '.exe', '.dll', '.so', '.dylib', '.bin', '.o', '.a', '.lib', '.pyc', '.pyo', '.class', '.wasm',
    '.zip', '.tar', '.gz', '.bz2', '.xz', '.7z', '.rar', '.dmg', '.iso', '.pkg', '.deb', '.rpm',
    '.mp3', '.mp4', '.mov', '.avi', '.mkv', '.wav', '.flac', '.ogg', '.m4a', '.webm',
    '.ttf', '.otf', '.woff', '.woff2', '.eot', '.sqlite', '.sqlite3', '.db',
}
READ_SUFFIXES = TEXT_SUFFIXES | NON_TEXT_READ_SUFFIXES
WORKSPACE_SCHEMA = '''
    CREATE TABLE IF NOT EXISTS scopes(id TEXT PRIMARY KEY, data TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS artifacts(id TEXT PRIMARY KEY, run_id TEXT, scope_id TEXT, path TEXT, version INTEGER,
      UNIQUE(run_id,path));
    DROP TABLE IF EXISTS expectations;
    DROP TABLE IF EXISTS cancelled_runs;
    DROP TABLE IF EXISTS effects;
'''
MAX_BYTES = 1024 * 1024  # of a text file read or written
MAX_TEXT = 32000
RUN_ARTIFACTS = 100  # files of a run listed


class WorkspaceError(ValueError):
    def __init__(self, code, message=None):
        self.code = code
        super().__init__(message or code)


def home_folder():
    """The user's whole home folder, as a path that names it is kept: a yes to it is for one piece of work and never lasts."""
    return str(Path.home().resolve())


def _is_env_file(path):
    """Also true for an NTFS stream or attribute, which may be the file itself: .env::$DATA."""
    alias = name_alias(str(path))
    if alias is None:
        return True
    path = PurePath(alias)
    name = path.name.lower()
    return name == '.env' or name.startswith('.env.') or path.suffix.lower() == '.env'


def _is_text_file(path):
    try:
        if not path.is_file():
            return False
        with open(path, 'rb') as stream:
            data = stream.read(MAX_BYTES + 1)
    except OSError:
        return False
    if len(data) > MAX_BYTES or b'\x00' in data:
        return False
    try:
        data.decode('utf-8-sig')
    except UnicodeDecodeError:
        return False
    return True


def _relative(value):
    if not isinstance(value, str) or not value or len(value) > 512 or '\\' in value or '\x00' in value:
        raise WorkspaceError('invalid_path')
    path = PurePosixPath(value)
    if path.is_absolute() or any(p in ('', '.', '..') or p.lower() == VERSIONS for p in value.split('/')):
        raise WorkspaceError('invalid_path')
    if _is_env_file(path): raise _unsupported()
    return path.as_posix()


def _file_name(path):
    return unicodedata.normalize('NFC', PurePath(path).name).casefold()


def _changed(file, since):
    try: stat = file.stat()
    except OSError: return False
    # A copy can keep the time of its original as st_mtime. exFAT keeps times to 2 s.
    return max(stat.st_mtime, stat.st_ctime) > since - 2


def _unsupported():
    return WorkspaceError('unsupported_format', 'Supported formats: UTF-8 ' + ', '.join(sorted(s[1:].upper() for s in TEXT_SUFFIXES)))


def _text_path(value):
    path = _relative(value)
    if PurePosixPath(path).suffix.lower() in BINARY_SUFFIXES: raise _unsupported()
    return path


def _resolve(root, relative):
    base = Path(root).resolve()
    path = base.joinpath(*PurePosixPath(relative).parts).resolve()
    if not path.is_relative_to(base):
        raise WorkspaceError('path_not_allowed', 'The path resolves outside the selected directory')
    return path


def _put(target, data, ready=lambda: None):
    """Whole or not at all. ready runs just before each try."""
    temp = target.parent / ('.agentic-complex-' + secrets.token_hex(12))
    try:
        with open(temp, 'xb', opener=lambda name, flags: os.open(name, flags, 0o600)) as stream:
            stream.write(data); stream.flush(); os.fsync(stream.fileno())
        # Windows refuses to replace a file another process holds open; such holds are usually brief.
        for attempt in range(10):
            ready()
            try: return os.replace(temp, target)
            except PermissionError:
                if attempt == 9: raise
                time.sleep(0.05)
    finally:
        temp.unlink(missing_ok=True)


def _decode(data):
    try:
        text = data.decode('utf-8-sig')
    except UnicodeDecodeError as e:
        raise WorkspaceError('unsupported_encoding') from e
    if '\x00' in text:
        raise WorkspaceError('unsupported_encoding')
    return text


def _read(root, relative):
    path = _resolve(root, relative)
    try:
        # Only regular files are opened: opening a FIFO would block.
        if not path.is_file():
            raise WorkspaceError('unsupported_file' if path.exists() else 'file_missing')
        with open(path, 'rb') as stream:
            data = stream.read(MAX_BYTES + 1)
    except OSError as e:
        raise WorkspaceError('path_not_allowed') from e
    if len(data) > MAX_BYTES:
        raise WorkspaceError('file_too_large')
    return _decode(data)


VERSIONS = '.versions'


def _version(target, version):
    """Where target's content of that version is kept once it is replaced."""
    store = target.parent / VERSIONS
    if store.is_symlink() or store.is_junction(): raise WorkspaceError('path_not_allowed', 'The version store is a link')
    return store / f'{target.name}.v{version}'


def _scope(row):
    value = json.loads(row['data'])
    value['revoked'] = bool(row['revoked'])
    return value


def valid_scopes(workspace, scope_ids):
    for scope_id in filter(None, scope_ids):
        with suppress(WorkspaceError):
            yield workspace.validate_scope(scope_id)


class WorkspaceService:
    def __init__(self, state_dir, egress=None, clock=time.time, pasted=None):
        """pasted: the folder of the app's own copies of pasted pictures, which go with the last scope that names them."""
        self.directory, self.pasted = Path(state_dir), pasted
        self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.egress, self.clock = egress, clock
        self.lock = threading.RLock()
        self.db = open_private_db(self.directory / paths.WORKSPACE_DB, WORKSPACE_SCHEMA)

    def forget(self):
        """The records and scopes go; the files written stay the user's."""
        with self.lock:
            for table in ("scopes", "artifacts"):
                self.db.execute("DELETE FROM " + table)
            self.db.commit()
            self.db.truncate_wal()

    def forget_runs(self, run_ids, *, own=True, scope_ids=()):
        """The names of the files these runs wrote go. own=False: not of those in a run's folder, by which a job knows what it did.
        scope_ids: what was given to these runs and nothing else; of it the files and folders the user dropped are no longer hers to read."""
        with self.lock:
            dropped = self.db.execute("DELETE FROM scopes WHERE json_extract(data,'$.kind')='drop' AND id IN (SELECT value FROM json_each(?)) RETURNING data",
                                      (json.dumps(list(scope_ids)),)).fetchall()
            rows = self.db.execute('SELECT id,path FROM artifacts WHERE run_id IN (SELECT value FROM json_each(?))', (json.dumps(list(run_ids)),)).fetchall()
            self.db.executemany('DELETE FROM artifacts WHERE id=?', [(ident,) for ident, path in rows if own or Path(path).is_absolute()])
            self.db.commit()
            self.db.truncate_wal()
            if self.pasted is not None:
                self._delete_pasted({file['path'] for data, in dropped for file in json.loads(data)['files']})

    def _delete_pasted(self, files):
        kept = {path for path, in self.db.execute("SELECT json_extract(file.value,'$.path') FROM scopes, json_each(scopes.data,'$.files') file")}
        # Not resolved itself: were it a link, the files behind it would be the user's.
        folder = self.pasted.parent.resolve() / self.pasted.name
        for path in map(Path, files - kept):
            if path.parent.resolve() == folder and path.is_file() and not path.is_symlink():
                try:
                    path.unlink(missing_ok=True)
                except OSError as error:  # open elsewhere on Windows: the shell deletes it after 7 days
                    LOG.warning("a pasted picture was not deleted: %s", type(error).__name__)

    def close(self):
        with self.lock:
            self.db.close()

    def create_scope(self, roots=(), output_root=None, *, files=()):
        if len(roots) > 16 or not roots and not files:
            raise WorkspaceError('invalid_roots')
        if len(files) > 16:
            raise WorkspaceError('invalid_files')
        scope_id = secrets.token_hex(16)
        dropped, unsupported, folders = [], [], []
        for value in files:
            p = Path(value)
            if not p.is_absolute():
                raise WorkspaceError('invalid_file')
            # Judged by the file a link names: that is the file reads open.
            p = p.resolve()
            if p.is_dir():
                folders.append({'path': str(p)}); continue
            suffix = p.suffix.lower()
            if _is_env_file(p) or (suffix not in READ_SUFFIXES and not (suffix == '' and _is_text_file(p))):
                unsupported.append({'path': value, 'reason': 'unsupported_type'}); continue
            if not p.is_file():
                raise WorkspaceError('invalid_file')
            # Reads open only this name in its directory, never a listing.
            dropped.append({'path': str(p), 'directory': str(p.parent)})
        if files and not dropped and not roots and not folders:
            raise WorkspaceError('no_supported_files')
        selected = []
        for value in roots:
            p = Path(value).expanduser()
            if not p.is_absolute() or not p.is_dir():
                raise WorkspaceError('invalid_root')
            selected.append({'path': str(p.resolve())})
        for folder in folders:
            if folder not in selected:
                selected.append(folder)
        if len(selected) > 16:
            raise WorkspaceError('invalid_roots')
        if output_root is None: output_root = self.directory.absolute() / 'drop-outputs' / scope_id
        p = Path(output_root).expanduser()
        if not p.is_absolute():
            raise WorkspaceError('invalid_output_root')
        p.mkdir(parents=True, exist_ok=True, mode=0o700)
        data = self._add_scope(scope_id, 'drop' if files else 'directory', selected, dropped, p.resolve())
        return {**data, 'unsupported': unsupported}

    def _add_scope(self, scope_id, kind, roots, files, output):
        data = {'scope_id': scope_id, 'revision': 1, 'kind': kind, 'roots': roots, 'files': files,
                'output': {'path': str(output)}, 'created_at': self.clock()}
        with self.lock:
            self.db.execute('INSERT INTO scopes(id,data) VALUES (?,?)', (scope_id, dump(data)))
            self.db.commit()
        return data

    def folder_scope(self, folder, *, moded=False):
        """The nearest of the user's folders that holds this one, the last given of the same; None while the user has given none.
        Its mode is what Claude Code and Codex may do there; moded: only a folder the user chose one for."""
        held = [(len(Path(root['path']).parts), scope) for scope in self.list_scopes()
                if scope['kind'] == 'directory' and not scope['revoked'] and (not moded or 'mode' in scope)
                for root in scope['roots'] if Path(folder).is_relative_to(root['path'])]
        return max(held, key=lambda found: found[0], default=(0, None))[1]

    def folders(self):
        return [root['path'] for scope in self.list_scopes() if scope['kind'] == 'directory' and not scope['revoked']
                for root in scope['roots']]

    def allow_folder(self, folder, mode=None):
        """Keep the user's yes to this folder: work there no longer asks until they take it back."""
        with self.lock:
            scope = self.folder_scope(folder)
            if scope is None or scope['roots'] != [{'path': folder}]:
                scope = self.create_scope([folder])
            if mode is not None:
                self.db.execute("UPDATE scopes SET data=json_set(data,'$.mode',?) WHERE id=?", (mode, scope['scope_id']))
                self.db.commit()
            return self.get_scope(scope['scope_id'])

    def create_output_scope(self):
        scope_id = secrets.token_hex(16)
        # Joined, not resolved: validate_scope refuses it once any part under the state directory is a link.
        return self._add_scope(scope_id, 'output', [], [], self.directory.resolve() / 'job-outputs' / scope_id)

    def discard_output_scope(self, scope_id):
        with self.lock:
            self.db.execute("DELETE FROM scopes WHERE id=? AND json_extract(data,'$.kind')='output'", (scope_id,)); self.db.commit()

    def get_scope(self, scope_id):
        with self.lock:
            row = self.db.execute('SELECT data,revoked FROM scopes WHERE id=?', (scope_id,)).fetchone()
            if not row: raise WorkspaceError('unknown_scope')
            return _scope(row)

    def list_scopes(self):
        with self.lock:
            rows = self.db.execute('SELECT data,revoked FROM scopes ORDER BY rowid DESC')
            scopes = [scope for scope in map(_scope, rows) if scope['kind'] != 'output']
        return [scope for scope in scopes if not scope['revoked']] + [scope for scope in scopes if scope['revoked']][:50]

    def revoke_scope(self, scope_id):
        with self.lock:
            self.get_scope(scope_id)
            self.db.execute('UPDATE scopes SET revoked=1 WHERE id=?', (scope_id,)); self.db.commit()

    def validate_scope(self, scope_id):
        scope = self.get_scope(scope_id)
        if scope['revoked']: raise WorkspaceError('scope_revoked')
        output = scope['output']['path']
        directories = [*(root['path'] for root in scope['roots']), *(f['directory'] for f in scope.get('files', []))]
        if scope.get('kind') == 'output':
            if Path(output).resolve() != Path(output):
                raise WorkspaceError('path_not_allowed', 'The path resolves outside the selected directory')
        else: directories.append(output)
        if not all(Path(directory).is_dir() for directory in directories):
            raise WorkspaceError('scope_changed', 'Selected directory is unavailable')
        return scope

    @staticmethod
    def _run_folder(run_id):
        return 'run-' + hashlib.sha256(run_id.encode()).hexdigest()[:24]

    def _run_path(self, run_id, relative):
        return self._run_folder(run_id) + '/' + _relative(relative)

    def output_folder(self, scope_id, run_id):
        return str(Path(self.get_scope(scope_id)['output']['path']) / self._run_folder(run_id))

    def _artifact(self, run_id, path):
        return self.db.execute('SELECT * FROM artifacts WHERE run_id=? AND path=?', (run_id, path)).fetchone()

    def _public(self, row):
        return {'artifact_id': row['id'], 'run_id': row['run_id'], 'scope_id': row['scope_id'], 'path': row['path'],
                'version': row['version'],
                'absolute_path': row['path'] if Path(row['path']).is_absolute() else
                                 str(Path(self.get_scope(row['scope_id'])['output']['path']) / self._run_path(row['run_id'], row['path']))}

    @staticmethod
    def text_file(path, content):
        """(its path, its bytes); raises for what is no text file."""
        path = _text_path(path)
        data = content.encode()
        if len(data) > MAX_BYTES: raise WorkspaceError('invalid_content')
        if '\x00' in content: raise WorkspaceError('unsupported_encoding')
        return path, data

    def write_artifact(self, scope_id, run_id, path, content, *, is_current=lambda: True, previous_run_id=None):
        path, data = self.text_file(path, content)
        return self._write(scope_id, run_id, path, data, is_current=is_current, previous_run_id=previous_run_id)

    def _write(self, scope_id, run_id, path, data, *, is_current=lambda: True, previous_run_id=None):
        """The content replaced is kept as the file's one previous version."""
        with self.lock:
            output = self.validate_scope(scope_id)['output']['path']
            target = _resolve(output, self._run_path(run_id, path))
            old = self._artifact(run_id, path)
            source = target
            if not old:
                if os.path.lexists(target): raise WorkspaceError('output_exists', 'Refusing to overwrite an unowned file')
                old = self._artifact(previous_run_id, path) if previous_run_id else None
                if old: source = _resolve(output, self._run_path(previous_run_id, path))
            try:
                kept = old and source.is_file()
                if kept and source == target and source.read_bytes() == data: return self._public(old)
                target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            except OSError as error: raise WorkspaceError('path_not_allowed', 'The output folder is unavailable') from error
            def ready():
                if not is_current(): raise WorkspaceError('run_cancelled')
                if kept:
                    before = _version(target, old['version'])
                    before.parent.mkdir(mode=0o700, exist_ok=True)
                    _put(before, source.read_bytes())
            _put(target, data, ready)
            if kept: _version(target, old['version'] - 1).unlink(missing_ok=True)
            self.db.execute('INSERT INTO artifacts(id,run_id,scope_id,path,version) VALUES (?,?,?,?,?) '
                            'ON CONFLICT(run_id,path) DO UPDATE SET version=excluded.version',
                            (secrets.token_hex(16), run_id, scope_id, path, old['version'] + 1 if old else 1))
            self.db.commit()
            return self._public(self._artifact(run_id, path))

    def keep_copy(self, scope_id, run_id, file):
        """The path of a copy, in the run's folder, of a file its engine keeps in a place of its own; file itself when it cannot be copied."""
        try: return self._write(scope_id, run_id, _relative(Path(file).name), Path(file).read_bytes())['absolute_path']
        except (OSError, WorkspaceError): return file

    def record_files(self, scope_id, run_id):
        with self.lock:
            output = self.get_scope(scope_id)['output']['path']
            folder = Path(output) / self._run_folder(run_id)
            known = {artifact['path'] for artifact in self.run_artifacts(run_id)}
            recorded, left_out = False, 0
            for directory, folders, names in os.walk(folder):
                # os.walk goes into a junction even with followlinks=False.
                folders[:] = sorted(name for name in folders if not name.startswith('.') and not os.path.isjunction(Path(directory, name)))
                for name in sorted(names):
                    file = Path(directory, name)
                    path = file.relative_to(folder).as_posix()
                    if path in known or name.startswith('.') or file.is_symlink(): continue
                    if len(known) >= RUN_ARTIFACTS:
                        left_out += 1
                        continue
                    try:
                        if not file.stat().st_size: continue
                        _relative(path)
                    except (OSError, WorkspaceError): continue
                    self.db.execute('INSERT INTO artifacts(id,run_id,scope_id,path,version) VALUES (?,?,?,?,1)',
                                    (secrets.token_hex(16), run_id, scope_id, path))
                    self.db.commit()
                    known.add(path); recorded = True
            if left_out: LOG.warning('run_files_left_out count=%d', left_out)
            return recorded

    def note_files(self, scope_id, run_id, files):
        """Whether it noted any of these files, which an engine's own tools wrote wherever the user has them. One outside the
        run's folder, or of a name record_files leaves out, has its absolute path as its path, and no previous version."""
        def noted(file):
            try: return _relative(Path(file).relative_to(folder).as_posix())
            except ValueError: return file
        with self.lock:
            folder = scope_id and self.output_folder(scope_id, run_id)
            found = [noted(file) if folder else file for file in map(os.path.normpath, files) if not _is_env_file(file)]
            self.db.executemany('INSERT INTO artifacts(id,run_id,scope_id,path,version) VALUES (?,?,?,?,1) ON CONFLICT DO NOTHING',
                                [(secrets.token_hex(16), run_id, scope_id, path) for path in found])
            self.db.commit()
            return bool(found)

    def named_in(self, text, scope_id, run_id, folder, began):
        """The files that changed since began in folder or in the scope's folders, and that text names; not those the run already has.
        Of several with one name it is the one nearest that folder."""
        if not re.search(r'\w\.\w', text): return []
        known, found = {_file_name(artifact['path']) for artifact in self.run_artifacts(run_id)}, {}
        for root in (str(folder), *(root['path'] for root in (self.get_scope(scope_id)['roots'] if scope_id else ()))):
            for directory, folders, files in os.walk(root):
                folders[:] = [name for name in folders if not name.startswith('.') and name not in ('node_modules', 'site-packages')
                              and not os.path.isjunction(Path(directory, name))]
                for name in files:
                    if ('.' in name.strip('.') and name in text and _file_name(name) not in known
                            and re.search(rf'(?<![A-Za-z0-9_.-]){re.escape(name)}(?![A-Za-z0-9_-])', text) and _changed(Path(directory, name), began)):
                        found.setdefault(_file_name(name), []).append((len(Path(directory).relative_to(root).parts), str(Path(directory, name))))
        return [min(files)[1] for files in found.values()]

    def missing(self, scope_id, run_id, names, began, earlier=()):
        """Those of the files the user asked for by name that neither this run nor the earlier runs of its task (oldest first) wrote,
        and that did not change in the folders the user gave it since the task began."""
        written = self.written([*earlier, run_id])
        # The user may have moved an earlier run's file away.
        left = {_file_name(name) for name in names} - {_file_name(file['path']) for run, files in written.items() for file in files
                                                       if run != run_id or Path(file['absolute_path']).is_file()}
        for root in self.get_scope(scope_id)['roots']:
            for directory, folders, files in os.walk(root['path']):
                if not left: return []
                folders[:] = [name for name in folders if not os.path.isjunction(Path(directory, name))]
                left -= {_file_name(name) for name in files if _file_name(name) in left and _changed(Path(directory, name), began)}
        return [name for name in names if _file_name(name) in left]

    def _row(self, run_id, path):
        row = self._artifact(run_id, _relative(path))
        if row is None: raise WorkspaceError('unknown_artifact')
        return row, self.validate_scope(row['scope_id'])['output']['path']

    def read_artifact(self, run_id, path):
        with self.lock:
            row, output = self._row(run_id, path)
            text = _read(output, self._run_path(run_id, path))
            return {**self._public(row), 'text': self.egress.observed(text)[:MAX_TEXT], 'truncated': len(text) > MAX_TEXT}

    def revert_artifact(self, run_id, path, *, expected_version):
        with self.lock:
            row, output = self._row(run_id, path)
            if row['version'] != expected_version: raise WorkspaceError('version_conflict')
            before = _version(_resolve(output, self._run_path(run_id, path)), row['version'] - 1)
            if not before.is_file(): raise WorkspaceError('no_previous_version')
            return self._write(row['scope_id'], run_id, row['path'], before.read_bytes())

    def _selected_file(self, scope, value):
        if not value or '\x00' in value:
            raise WorkspaceError('invalid_path')
        path = Path(value)
        if path.is_absolute():
            resolved = path.resolve()
            if any(resolved == Path(dropped['path']) for dropped in scope.get('files', [])):
                return resolved
            for root in scope['roots']:
                if path.is_relative_to(root['path']):
                    return _resolve(root['path'], path.relative_to(root['path']).as_posix())
            raise WorkspaceError('path_not_allowed', 'The path is not in the selected material')
        for root in scope['roots']:
            candidate = _resolve(root['path'], value)
            if candidate.exists():
                return candidate
        raise WorkspaceError('path_not_allowed', 'The path is not in the selected material')

    def read_document(self, scope_id, path, first=None, last=None, offset=0):
        """scope_id None: the caller has settled that this file may be read. first and last: 1-based pages, sheets or slides."""
        from character_agent.services import documents
        target = Path(path) if scope_id is None else self._selected_file(self.validate_scope(scope_id), path)
        pages = None if first is None and last is None else (first or 1, first if last is None else last)
        clean = self.egress.observed
        try:
            value = documents.extract(target, pages=pages, offset=offset, max_chars=MAX_TEXT, clean=clean)
        except documents.DocumentError as error:
            raise WorkspaceError(error.code) from error
        return {**value, 'path': str(target), 'title': value['title'] and clean(value['title']),
                'sections': [{**section, 'name': section['name'] and clean(section['name'])} for section in value['sections']]}

    def run_artifacts(self, run_id):
        """The files in the run's folder."""
        with self.lock:
            return [self._public(row) for row in self.db.execute('SELECT * FROM artifacts WHERE run_id=? ORDER BY path', (run_id,))
                    if not Path(row['path']).is_absolute()]

    def written(self, run_ids):
        """{run id: every file it wrote}, without the runs whose folder the user took back."""
        found = {}
        with self.lock:
            for row in self.db.execute('SELECT artifacts.* FROM artifacts LEFT JOIN scopes ON scopes.id=scope_id WHERE (scope_id IS NULL OR NOT revoked) '
                                       'AND run_id IN (SELECT value FROM json_each(?)) ORDER BY path', (json.dumps(run_ids),)):
                found.setdefault(row['run_id'], []).append(self._public(row))
        return found

    def tool_definitions(self):
        text = {'type': 'string'}
        return [
            {'name': 'artifact_write', 'description': 'Write a UTF-8 text, data, or source-code file for the user. It goes to the app\'s own folder, needs no folder or approval and never '
                'overwrites the user\'s originals. Writing a path again replaces its content; the user can go back to the content before. '
                'Returns absolute_path: tell the user the file\'s name and the folder it is in.',
             'input_schema': schema({'path': {**text, 'description': 'The file\'s name, or a path under that folder, e.g. "summary.md".'},
                                    'content': {'type': 'string', 'maxLength': MAX_BYTES, 'description': 'The complete file content.'}}, ['path', 'content'])},
            {'name': 'artifact_read', 'description': 'Read back an artifact written in this run before you check or revise it. It reads only this run\'s outputs, not the user\'s originals.',
             'input_schema': schema({'path': text}, ['path'])},
            {'name': 'document_read', 'description': 'Read the text of a PDF, Word (.docx), Excel (.xlsx) or PowerPoint (.pptx) file on this computer. '
                'path is the file\'s absolute path, or a path relative to a folder the user gave this chat. What they gave it is read at once; '
                'for another file they may first be asked, as when your own tools read it. '
                'first and last pick a 1-based range of pages, sheets or slides (last defaults to first); omit both for the whole file. '
                'Returns the title, the page, sheet or slide count and the text of each. next_offset null means you have it to the end; else the text '
                'was cut there: call again with the same path, first and last and with that offset to read on. '
                'It only reads; other formats are refused.',
             'input_schema': schema({'path': {'type': 'string', 'maxLength': 4096},
                                    'first': {'type': 'integer', 'minimum': 1}, 'last': {'type': 'integer', 'minimum': 1},
                                    'offset': {'type': 'integer', 'minimum': 0, 'description': 'Characters to skip: the next_offset of the call before.'}}, ['path'])},
        ]

    def call(self, name, args, *, scope_id, run_id, is_current=lambda: True, previous_run_id=None):
        if not is_current(): raise WorkspaceError('run_cancelled')
        if name == 'document_read':
            return self.read_document(scope_id, **args)
        if name == 'artifact_read':
            return self.read_artifact(run_id, **args)
        return self.write_artifact(scope_id, run_id, is_current=is_current, previous_run_id=previous_run_id, **args)
