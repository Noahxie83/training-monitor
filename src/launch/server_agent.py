#!/usr/bin/python3
"""Remote-only persistent waiter for multi-GPU idle monitoring and host-level auto-start."""

import base64
import csv
import copy
import datetime
import errno
import hashlib
import io
import json
import math
import os
import random
import re
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import time
import types
import uuid


VERSION = 1
FRAME_MAGIC = b"TMF1"
MAX_REQUEST_BYTES = 2 * 1024 * 1024
MAX_BATCH_CANCEL_ITEMS = 128
MAX_SOURCE_BYTES = 4 * 1024 * 1024
MAX_GPU_CSV_BYTES = 16 * 1024
MAX_JOB_FILES = 256
GC_TTL_SECONDS = 7 * 24 * 60 * 60
GC_KEEP_WORKERS = 3
MAX_DIAG_LOG_BYTES = 64 * 1024
DEFAULT_MAX_RETRIES = 3
DEFAULT_RETRY_BACKOFF_SECONDS = 10
MAX_RETRY_BACKOFF_SECONDS = 86400
IDLE_GAP_SECONDS = 15
POLL_SECONDS = 5
MANAGER_BUDGET_SECONDS = 11
WATCHER_START_GRACE_SECONDS = 25
MAX_WATCHER_REPAIRS = 3
EXIT_RECEIPT_GRACE_SECONDS = 20
WATCHER_GENERATION_ENV = "TRAINING_MONITOR_WATCHER_GENERATION"
STATE_DIRECTORY = ".training-monitor-autostart"
REQUEST_B64 = "__MONITOR_REQUEST_B64__"
LAUNCHER_SOURCE_B64 = "__LAUNCHER_SOURCE_B64__"
AGENT_SOURCE_B64 = "__SERVER_AGENT_SOURCE_B64__"

_HEX64 = re.compile(r"[a-f0-9]{64}\Z")
_GPU_UUID = re.compile(r"(?:GPU|MIG)-[A-Za-z0-9._:/-]+\Z")
_MISSING_GPU_VALUE = re.compile(r"^(?:\[?\s*(?:N/A|NA|Not Supported|Unknown)\s*\]?|-)$", re.IGNORECASE)
_ERROR_CODE = re.compile(r"[A-Z0-9_]{1,128}\Z")
_DEVICE_ID = re.compile(r"GPU (?:0|[1-9][0-9]{0,3})\Z")
_ACTIVE_STATES = {"waiting", "countdown", "blocked", "starting"}
_TERMINAL_STATES = {"started", "failed", "cancelled"}
_ALL_STATES = _ACTIVE_STATES | _TERMINAL_STATES | {"missing"}
_WATCHER_REPAIR_CODES = {"SERVER_WAITER_LOST", "SERVER_WAITER_START_FAILED", "SERVER_WAITER_REPAIR_PENDING"}
_WATCHER_FAILURE_CODES = _WATCHER_REPAIR_CODES | {"SERVER_WAITER_REPAIR_EXHAUSTED", "RUNTIME_DIRECTORY_INVALID", "TMUX_UNAVAILABLE"}
_WATCHER_WAIT_REASONS = {None, "GPU_SHARING_WAITING", "GPU_FREE_MEMORY_LOW", "GPU_UNAVAILABLE",
                        "TASK_ALREADY_RUNNING", "DISK_SPACE_LOW", "STATE_DISK_SPACE_LOW"}
_UNFENCED = object()


def _python_executable():
    return sys.executable or shutil.which("python3") or shutil.which("python") or "/usr/bin/python3"


class _AgentError(Exception):
    def __init__(self, error_code, message=None, error_params=None, *, unconfirmed=False, permanent=False):
        super().__init__(error_code)
        self.error_code = error_code
        self.message = message
        self.error_params = error_params
        self.unconfirmed = unconfirmed
        self.permanent = permanent


def _monotonic():
    return time.monotonic()


def _wall_now():
    return datetime.datetime.now(datetime.timezone.utc)


def _iso_now():
    return _wall_now().isoformat(timespec="seconds").replace("+00:00", "Z")


def _sleep(seconds):
    time.sleep(seconds)


def _valid_iso(value):
    if not isinstance(value, str):
        return False
    try:
        datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return False
    return True


def _mode_matches(info, expected):
    return os.name == "nt" or stat.S_IMODE(info.st_mode) == expected


def _job_key(task_id, arm_id):
    return hashlib.sha256((task_id + "\0" + arm_id).encode("utf-8")).hexdigest()


def _session_name(job_key):
    return "tm-wait-" + job_key[:40]


def _task_digest(task_id):
    return hashlib.sha256(task_id.encode("utf-8")).hexdigest()


def _job_path(state_root, job_key):
    return os.path.join(state_root, ".server-wait-" + job_key + ".json")


def _control_lock_path(state_root, task_id):
    return os.path.join(state_root, ".server-control-" + _task_digest(task_id) + ".lock")


def _lifetime_lock_path(state_root, job_key):
    return os.path.join(state_root, ".server-lifetime-" + job_key + ".lock")


def _waiter_pid_path(state_root, job_key):
    return os.path.join(state_root, ".server-pid-" + job_key + ".json")


def _diag_log_path(state_root):
    return os.path.join(state_root, ".waiter-diag.log")


def _worker_source_name(source):
    digest = hashlib.sha256(source).hexdigest()
    return ".server-worker-v1-" + digest + ".py"


def _runtime_path(uid):
    if os.name == "nt":
        return os.path.join(tempfile.gettempdir(), f"training-monitor-{uid}")
    return f"/tmp/training-monitor-{uid}"


def _legacy_runtime_roots(uid):
    roots = [f"/run/user/{uid}"]
    xdg = os.environ.get("XDG_RUNTIME_DIR")
    if xdg and os.path.isabs(xdg):
        xdg = os.path.normpath(xdg)
        if xdg not in roots:
            roots.append(xdg)
    return roots


def _open_runtime_directory(path, uid, *, create=False, private=True):
    """Walk trusted ancestors without following symlinks, including during mkdir."""
    if not os.path.isabs(path) or os.path.normpath(path) != path or path.startswith("//"):
        raise _AgentError("RUNTIME_DIRECTORY_INVALID")
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0)
    fd = os.open("/", flags)
    parts = path.split("/")[1:]
    try:
        for index, part in enumerate(parts):
            last = index == len(parts) - 1
            if last and create:
                try:
                    os.mkdir(part, 0o700, dir_fd=fd)
                except FileExistsError:
                    pass
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
            info = os.fstat(fd)
            if last and private:
                valid = info.st_uid == uid and _mode_matches(info, 0o700)
            else:
                valid = info.st_uid in {0, uid} and (
                    not info.st_mode & 0o022 or (info.st_uid == 0 and info.st_mode & stat.S_ISVTX))
            if not valid:
                raise _AgentError("RUNTIME_DIRECTORY_INVALID")
        result, fd = fd, None
        return result
    finally:
        if fd is not None:
            os.close(fd)


def _runtime_socket_dir(uid):
    directory = _runtime_path(uid)
    if os.name == "nt":
        try:
            os.makedirs(directory, mode=0o700, exist_ok=True)
            info = os.lstat(directory)
            if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode) or info.st_uid != uid:
                raise _AgentError("RUNTIME_DIRECTORY_INVALID")
        except OSError as exc:
            raise _AgentError("RUNTIME_DIRECTORY_INVALID") from exc
        return directory
    if len(os.fsencode(os.path.join(directory, "tmux.sock"))) >= 108:
        raise _AgentError("RUNTIME_DIRECTORY_INVALID")
    try:
        os.close(_open_runtime_directory(directory, uid, create=True))
    except OSError as exc:
        raise _AgentError("RUNTIME_DIRECTORY_INVALID") from exc
    return directory


def _tmux_socket_candidates(uid, saved_socket):
    canonical = _runtime_path(uid)
    if os.name == "nt":
        if saved_socket is not None:
            if (not isinstance(saved_socket, str) or os.path.basename(saved_socket) != "tmux.sock"
                    or os.path.normpath(os.path.dirname(saved_socket)) != os.path.normpath(canonical)):
                raise _AgentError("RUNTIME_DIRECTORY_INVALID")
        try:
            info = os.lstat(canonical)
            if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode) or info.st_uid != uid:
                if saved_socket is not None:
                    raise _AgentError("RUNTIME_DIRECTORY_INVALID")
                return [], True
        except FileNotFoundError:
            return [], saved_socket is not None
        except OSError as exc:
            if saved_socket is not None:
                raise _AgentError("RUNTIME_DIRECTORY_INVALID") from exc
            return [], True
        sock = os.path.join(canonical, "tmux.sock")
        try:
            sock_info = os.lstat(sock)
            if stat.S_ISSOCK(sock_info.st_mode) and sock_info.st_uid == uid:
                return [sock], False
            if saved_socket is not None:
                raise _AgentError("RUNTIME_DIRECTORY_INVALID")
            return [], True
        except FileNotFoundError:
            return [], False
        except OSError:
            return [], True
    legacy_roots = _legacy_runtime_roots(uid)
    allowed = {canonical, *(os.path.join(root, "training-monitor") for root in legacy_roots)}
    if saved_socket is not None:
        if (not isinstance(saved_socket, str) or os.path.basename(saved_socket) != "tmux.sock"
                or os.path.dirname(saved_socket) not in allowed):
            raise _AgentError("RUNTIME_DIRECTORY_INVALID")
        directories = [os.path.dirname(saved_socket)]
    else:
        directories = list(dict.fromkeys([canonical, *(os.path.join(root, "training-monitor") for root in legacy_roots)]))
    sockets = []
    unknown = False
    for directory in directories:
        path = os.path.join(directory, "tmux.sock")
        if len(os.fsencode(path)) >= 108:
            unknown = True
            continue
        try:
            if directory != canonical:
                os.close(_open_runtime_directory(os.path.dirname(directory), uid))
            fd = _open_runtime_directory(directory, uid)
        except FileNotFoundError:
            unknown |= saved_socket is not None
            continue
        except _AgentError:
            if saved_socket is not None:
                raise
            unknown = True
            continue
        except OSError as exc:
            if saved_socket is not None and exc.errno in {errno.ELOOP, errno.ENOTDIR}:
                raise _AgentError("RUNTIME_DIRECTORY_INVALID") from exc
            unknown = True
            continue
        try:
            info = os.stat("tmux.sock", dir_fd=fd, follow_symlinks=False)
            if stat.S_ISSOCK(info.st_mode) and info.st_uid == uid:
                sockets.append(path)
            elif saved_socket is not None:
                raise _AgentError("RUNTIME_DIRECTORY_INVALID")
            else:
                unknown = True
        except FileNotFoundError:
            pass
        except OSError:
            unknown = True
        finally:
            os.close(fd)
    return sockets, unknown


_STDERR_REASONS = {
    "can't find session": "session missing",
    "no server running": "no server running",
    "no such file or directory": "no such file or directory",
    "connection refused": "connection refused",
    "permission denied": "permission denied",
    "operation not permitted": "operation not permitted",
    "duplicate session": "duplicate session",
    "failed to connect to bus": "failed to connect to bus",
    "could not be found": "unit not found",
    "not loaded": "unit not loaded",
    "already exists": "unit already exists",
}


def _diagnostic(state_root, backend, op, target, duration, code, stderr=b"", directory=None):
    """Log only recognized stderr fragments, with a rate limit shared across invocations."""
    if not state_root:
        return
    try:
        import fcntl
        error = (stderr or b"")[:1024].lower().decode("utf-8", "replace")
        reason = next((safe for phrase, safe in _STDERR_REASONS.items() if phrase in error),
                      "unrecognized stderr (redacted)" if error else "")
        safe_target = target if re.fullmatch(r"tm-wait-[a-f0-9]{40}", target or "") else None
        entry = {
            "backend": backend, "directory": hashlib.sha256(os.fsencode(directory or state_root)).hexdigest()[:12],
            "op": op, "target": safe_target, "durationMs": round(duration * 1000),
            "code": code, "stderr": reason,
        }
        flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
        fd = os.open(_diag_log_path(state_root), flags, 0o600)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or not _mode_matches(info, 0o600) or info.st_uid != os.geteuid():
                return
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            now = time.time()
            data = os.read(fd, MAX_DIAG_LOG_BYTES)
            key = ("backend", "directory", "op", "target", "code", "stderr")
            for line in reversed(data.splitlines()[-64:]):
                try:
                    previous = json.loads(line)
                    if (now - previous["epoch"] < 60
                            and all(previous.get(field) == entry[field] for field in key)):
                        return
                except (ValueError, TypeError, AttributeError, KeyError):
                    continue
            body = json.dumps({**entry, "epoch": now}, separators=(",", ":")).encode("ascii") + b"\n"
            if len(data) + len(body) > MAX_DIAG_LOG_BYTES:
                lines = data[len(data) // 2:].splitlines(keepends=True)[1:]
                os.lseek(fd, 0, os.SEEK_SET)
                os.ftruncate(fd, 0)
                _write_all(fd, b"".join(lines) + body)
            else:
                _write_all(fd, body)
        finally:
            os.close(fd)
    except (ImportError, OSError):
        pass


def _strict_string(value, *, nonempty=True, maximum=8192):
    if not isinstance(value, str) or "\0" in value or len(value) > maximum:
        raise _AgentError("INVALID_REQUEST")
    if nonempty and not value:
        raise _AgentError("INVALID_REQUEST")
    return value


def _strict_string_list(value, *, nonempty=False, maximum_items=256):
    if not isinstance(value, list) or len(value) > maximum_items or (nonempty and not value):
        raise _AgentError("INVALID_REQUEST")
    return [_strict_string(item) for item in value]


def _arm_id(value):
    try:
        return str(uuid.UUID(_strict_string(value, maximum=128)))
    except (ValueError, AttributeError) as exc:
        raise _AgentError("INVALID_REQUEST") from exc


def _config_hash(value):
    digest = _strict_string(value, maximum=64).lower()
    if not _HEX64.fullmatch(digest):
        raise _AgentError("INVALID_REQUEST")
    return digest


def _normalize_common(request):
    if not isinstance(request, dict):
        raise _AgentError("INVALID_REQUEST")
    if type(request.get("version")) is not int or request["version"] != VERSION:
        raise _AgentError("INVALID_REQUEST")
    _strict_string(request.get("requestId"))
    if request.get("sourceId") is not None:
        raise _AgentError("INVALID_REQUEST")
    arm_id = _arm_id(request.get("armId"))
    task_id = _strict_string(request.get("taskId"), maximum=1024)
    # IDs are hashed as UTF-8, never interpreted as paths. Older clients could
    # register dot components or controls; permit identity-checked lookup only.
    if re.search(r"[\ud800-\udfff]", task_id):
        raise _AgentError("INVALID_REQUEST")
    legacy_task_id = (not task_id.strip()
                      or re.search(r"[\x00-\x1f\x7f-\x9f]", task_id) is not None
                      or any(part in {".", ".."} for part in re.split(r"[/\\]", task_id)))
    config_hash = _config_hash(request.get("configHash"))
    host_roots = _strict_string_list(request.get("hostAllowedRoots"), nonempty=True)
    task_directories = _strict_string_list(request.get("taskAllowedDirectories"), nonempty=True)
    if any(not os.path.isabs(path) or ".." in path.split("/") for path in host_roots + task_directories):
        raise _AgentError("INVALID_REQUEST")
    state_dir = request.get("stateDir")
    if state_dir is not None:
        state_dir = _strict_string(state_dir)
        if not os.path.isabs(state_dir) or ".." in state_dir.split("/"):
            raise _AgentError("INVALID_REQUEST")
    result = {
        "armId": arm_id,
        "taskId": task_id,
        "configHash": config_hash,
        "hostAllowedRoots": host_roots,
        "taskAllowedDirectories": task_directories,
    }
    if state_dir is not None:
        result["stateDir"] = state_dir
    if legacy_task_id:
        result["legacyTaskId"] = True
    return result


def _validate_manager_request(request):
    common = _normalize_common(request)
    operation = request.get("op")
    if operation in {"refresh_server_wait_guard", "resolve_server_wait_guard"}:
        common["previousArmId"] = _arm_id(request.get("previousArmId"))
        common["previousConfigHash"] = _config_hash(request.get("previousConfigHash"))
        if common["previousArmId"] == common["armId"]:
            raise _AgentError("INVALID_REQUEST")
        if operation == "resolve_server_wait_guard":
            if type(request.get("commit")) is not bool:
                raise _AgentError("INVALID_REQUEST")
            common["commit"] = request["commit"]
        else:
            for field in ("allowIdleReplacement", "rearmFinished"):
                value = request.get(field, False)
                if type(value) is not bool:
                    raise _AgentError("INVALID_REQUEST")
                common[field] = value

    if operation == "cancel_server_wait":
        if request.get("cancelToken") is not None:
            common["cancelToken"] = _arm_id(request["cancelToken"])
        require_idle = request.get("requireIdle", False)
        if type(require_idle) is not bool:
            raise _AgentError("INVALID_REQUEST")
        common["requireIdle"] = require_idle
        preserve_attempt = request.get("preserveAttempt", False)
        if type(preserve_attempt) is not bool or (preserve_attempt and not require_idle):
            raise _AgentError("INVALID_REQUEST")
        common["preserveAttempt"] = preserve_attempt
    if operation in {"ensure_server_wait", "refresh_server_wait_guard"} or common.get("requireIdle"):
        idle_seconds = request.get("idleSeconds")
        if type(idle_seconds) is not int or not 1 <= idle_seconds <= 86400:
            raise _AgentError("INVALID_REQUEST")
        launch_request = request.get("launchRequest")
        if not isinstance(launch_request, dict):
            raise _AgentError("INVALID_REQUEST")
        common["idleSeconds"] = idle_seconds
        common["launchRequest"] = launch_request
        retry_on_exit = request.get("retryOnExit", False)
        if type(retry_on_exit) is not bool:
            raise _AgentError("INVALID_REQUEST")
        common["retryOnExit"] = retry_on_exit
        max_retries = request.get("maxRetries", DEFAULT_MAX_RETRIES)
        if type(max_retries) is not int or not 0 <= max_retries <= 100:
            raise _AgentError("INVALID_REQUEST")
        common["maxRetries"] = max_retries
        retry_backoff = request.get("retryBackoffSeconds", DEFAULT_RETRY_BACKOFF_SECONDS)
        if type(retry_backoff) is not int or not 0 <= retry_backoff <= MAX_RETRY_BACKOFF_SECONDS:
            raise _AgentError("INVALID_REQUEST")
        common["retryBackoffSeconds"] = retry_backoff
        req_gpus = request.get("requiredGpuCount", launch_request.get("requiredGpuCount", 1))
        if type(req_gpus) is not int or not 1 <= req_gpus <= 64:
            raise _AgentError("INVALID_REQUEST")
        common["requiredGpuCount"] = req_gpus
        for list_field in ("gpuDeviceIds", "gpuExcludeIds"):
            raw_list = request.get(list_field, launch_request.get(list_field))
            if raw_list is not None:
                if not isinstance(raw_list, list) or len(raw_list) > 64 or any(
                    not isinstance(item, str) or not _DEVICE_ID.fullmatch(item) for item in raw_list
                ):
                    raise _AgentError("INVALID_REQUEST")
                common[list_field] = list(raw_list)
        worker_sha256 = request.get("workerSha256")
        if worker_sha256 is not None:
            normalized_sha = _strict_string(worker_sha256, maximum=64).lower()
            if not _HEX64.fullmatch(normalized_sha):
                raise _AgentError("INVALID_REQUEST")
            common["workerSha256"] = normalized_sha
    elif operation in {"get_server_wait", "cancel_server_wait", "restore_server_wait", "resolve_server_wait_guard"}:
        if "launchRequest" in request or "idleSeconds" in request:
            raise _AgentError("INVALID_REQUEST")
        if operation == "restore_server_wait":
            common["cancelToken"] = _arm_id(request.get("cancelToken"))
    else:
        raise _AgentError("REQUEST_OP_UNSUPPORTED")
    common["op"] = operation
    common["requestId"] = request["requestId"]
    return common


def _load_launcher(source_b64):
    if source_b64 == "__LAUNCHER_SOURCE_B64__":
        raise _AgentError("LAUNCHER_SOURCE_MISSING")
    try:
        source = base64.b64decode(source_b64, validate=True)
        if not source or len(source) > MAX_SOURCE_BYTES:
            raise ValueError("launcher source size")
        namespace = {
            "__name__": "training_monitor_server_launcher",
            "__file__": "<server-launcher>",
        }
        exec(compile(source, "<server-launcher>", "exec"), namespace)
        required = (
            "_LaunchError",
            "_already_running",
            "_attempt_paths",
            "_canonical_scope",
            "_current_uid",
            "_fsync_directory",
            "_inspect_existing_attempt",
            "_require_fcntl",
            "_scan_for_registered_process",
            "_state_directory",
            "_validate_request",
            "launch_task",
        )
        if any(name not in namespace for name in required):
            raise ValueError("launcher interface")
        return types.SimpleNamespace(**namespace)
    except _AgentError:
        raise
    except Exception as exc:
        raise _AgentError("LAUNCHER_SOURCE_INVALID") from exc


def _load_worker_source(source_b64):
    if source_b64 == "__SERVER_AGENT_SOURCE_B64__":
        raise _AgentError("SERVER_AGENT_SOURCE_MISSING")
    try:
        source = base64.b64decode(source_b64, validate=True)
        if not source or len(source) > MAX_SOURCE_BYTES:
            raise ValueError("worker source size")
        return source
    except (ValueError, TypeError) as exc:
        raise _AgentError("SERVER_AGENT_SOURCE_INVALID") from exc


def _canonical_roots(launcher, host_roots, task_directories):
    try:
        probe = launcher._probe()
        hosts, tasks = probe._canonical_task_roots(host_roots, task_directories)
    except launcher._LaunchError as exc:
        raise _AgentError(exc.error_code) from exc
    except _AgentError:
        raise
    except Exception as exc:
        raise _AgentError("PROBE_SOURCE_INVALID") from exc
    if not hosts or not tasks:
        raise _AgentError("PATH_OUTSIDE_ALLOWED_ROOT")
    return hosts, tasks


def _validate_launch_request(launcher, common, *, require_launchable=True):
    launch_request = common["launchRequest"]
    if launch_request.get("version") != VERSION or launch_request.get("sourceId") is not None:
        raise _AgentError("INVALID_REQUEST")
    if launch_request.get("op") != "launch_task":
        raise _AgentError("INVALID_REQUEST")
    if launch_request.get("gpuDevices") != []:
        raise _AgentError("INVALID_REQUEST")
    for field in (
        "armId",
        "taskId",
        "configHash",
        "hostAllowedRoots",
        "taskAllowedDirectories",
    ):
        expected = common[field]
        actual = launch_request.get(field)
        if field == "configHash" and isinstance(actual, str):
            actual = actual.lower()
        if actual != expected:
            raise _AgentError("INVALID_REQUEST")

    candidate = copy.deepcopy(launch_request)
    candidate["gpuDevices"] = [{"deviceId": "GPU 0", "uuid": "GPU-server-waiter"}]
    try:
        normalized = launcher._validate_request(candidate)
        if require_launchable:
            launcher._canonical_scope(normalized, launcher._probe())
    except launcher._LaunchError as exc:
        raise _AgentError(exc.error_code) from exc
    except _AgentError:
        raise
    except Exception as exc:
        raise _AgentError("LAUNCH_REQUEST_INVALID") from exc
    normalized_request = copy.deepcopy(launch_request)
    normalized_request["launch"]["mode"] = normalized["launch"]["mode"]
    normalized_request.update({
        "armId": common["armId"],
        "taskId": common["taskId"],
        "configHash": common["configHash"],
        "hostAllowedRoots": common["hostAllowedRoots"],
        "taskAllowedDirectories": common["taskAllowedDirectories"],
        "requiredGpuCount": common.get("requiredGpuCount", 1),
    })
    if common.get("stateDir"):
        normalized_request["stateDir"] = common["stateDir"]
    if "gpuDeviceIds" in common:
        normalized_request["gpuDeviceIds"] = list(common["gpuDeviceIds"])
    if "gpuExcludeIds" in common:
        normalized_request["gpuExcludeIds"] = list(common["gpuExcludeIds"])
    return normalized_request


def _remaining(deadline, limit):
    if deadline is None:
        return limit
    remaining = min(limit, deadline - _monotonic())
    if remaining <= 0:
        raise _AgentError("SERVER_WAIT_UNCONFIRMED", unconfirmed=True)
    return remaining


def _run_backend(command, deadline, limit=4):
    return subprocess.run(
        command, shell=False, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        env={**os.environ, "LC_ALL": "C", "LANG": "C", "LANGUAGE": "C"},
        timeout=_remaining(deadline, limit), check=False,
    )


def _report_backend_error(state_root, backend, op, target, started, result=None, error=None, directory=None):
    code = result.returncode if result is not None else (
        error.errno if isinstance(error, OSError) else "timeout")
    stderr = getattr(result if result is not None else error, "stderr", None)
    _diagnostic(state_root, backend, op, target, _monotonic() - started, code, stderr, directory)


def _check_tmux(*, deadline=None, state_root=None):
    executable = shutil.which("tmux") or "/usr/bin/tmux"
    started = _monotonic()
    try:
        result = _run_backend([executable, "-V"], deadline)
    except (OSError, subprocess.TimeoutExpired) as exc:
        _report_backend_error(state_root, "tmux", "version", None, started, error=exc)
        if isinstance(exc, OSError) and exc.errno in {errno.ENOENT, errno.EACCES, errno.ENOEXEC}:
            raise _AgentError("TMUX_UNAVAILABLE", "The tmux executable is missing or cannot run.") from exc
        raise _AgentError("SERVER_WAIT_UNCONFIRMED", unconfirmed=True) from exc
    output = result.stdout.decode("utf-8", "replace").strip()
    # Accept git builds and versions that support a multi-argument new-session command.
    match = re.fullmatch(r"tmux\s+([0-9]+)\.([0-9]+)(?:\.[0-9]+)?[A-Za-z0-9._-]*", output)
    supported = re.match(r"^tmux\s+next-", output) or (match and tuple(map(int, match.groups())) >= (2, 1))
    if result.returncode == 0 and supported:
        return executable
    _report_backend_error(state_root, "tmux", "version", None, started, result=result)
    if result.returncode < 0:
        raise _AgentError("SERVER_WAIT_UNCONFIRMED", unconfirmed=True)
    raise _AgentError("TMUX_UNAVAILABLE", "The waiter requires a working tmux version 2.1 or newer.")


def _check_systemd_run(*, deadline=None, state_root=None):
    executable = shutil.which("systemd-run")
    systemctl = shutil.which("systemctl")
    if not executable or not systemctl:
        return None
    started = _monotonic()
    try:
        result = _run_backend([systemctl, "--user", "show", "-p", "Version", "--value"], deadline, 2)
        if result.returncode == 0:
            return executable
        _report_backend_error(state_root, "systemd_run", "manager", None, started, result=result)
    except (OSError, subprocess.TimeoutExpired) as exc:
        _report_backend_error(state_root, "systemd_run", "manager", None, started, error=exc)
    return None


def _select_backend(tmux_executable=None, *, deadline=None, state_root=None):
    """Negotiate a backend for a new record with no existing owner."""
    if tmux_executable:
        return "tmux", tmux_executable
    for attempt in range(2):
        try:
            check_deadline = min(deadline, _monotonic() + 1.5) if deadline else None
            return "tmux", _check_tmux(deadline=check_deadline, state_root=state_root)
        except _AgentError as exc:
            if exc.error_code == "TMUX_UNAVAILABLE":
                break
            if attempt == 0:
                _sleep(min(0.15, _remaining(deadline, 0.15)))
    systemd_bin = _check_systemd_run(deadline=deadline, state_root=state_root)
    if systemd_bin:
        return "systemd_run", systemd_bin
    return "setsid", None


def _tmux_base(executable, socket_path):
    return [executable, "-S", socket_path, "-f", "/dev/null"]


def _tmux_probe(executable, socket_path, session_name, state_root, deadline):
    started = _monotonic()
    try:
        result = _run_backend(_tmux_base(executable, socket_path) + ["has-session", "-t", "=" + session_name],
                              deadline)
    except (OSError, subprocess.TimeoutExpired, _AgentError) as exc:
        _report_backend_error(state_root, "tmux", "has-session", session_name, started, error=exc,
                              directory=os.path.dirname(socket_path))
        return "unknown"
    if result.returncode == 0:
        return "alive"
    stderr = (getattr(result, "stderr", b"") or b"")[:1024].lower()
    if result.returncode == 1 and (
            stderr.startswith(b"can't find session:") or stderr.startswith(b"no server running on ")
            or (stderr.startswith(b"error connecting to ") and
                stderr.rstrip().endswith((b"(no such file or directory)", b"(connection refused)")))):
        return "missing"
    _report_backend_error(state_root, "tmux", "has-session", session_name, started, result=result,
                          directory=os.path.dirname(socket_path))
    return "unknown"


def _systemd_probe(session_name, state_root, deadline):
    systemctl = shutil.which("systemctl")
    started = _monotonic()
    try:
        if not systemctl:
            raise FileNotFoundError(errno.ENOENT, "systemctl")
        result = _run_backend([systemctl, "--user", "show", "-p", "ActiveState,LoadState",
                               "--value", session_name + ".service"], deadline)
    except (OSError, subprocess.TimeoutExpired, _AgentError) as exc:
        _report_backend_error(state_root, "systemd_run", "show", session_name, started, error=exc)
        return "unknown"
    states = set(result.stdout.decode("ascii", "replace").split())
    if result.returncode == 0 and states & {"active", "activating", "deactivating", "reloading"}:
        return "alive"
    normal_missing = result.returncode == 0 and states & {"inactive", "failed", "not-found"}
    stderr = (getattr(result, "stderr", b"") or b"")[:1024].lower().strip()
    missing_unit = result.returncode in {1, 4} and (
        "not-found" in states or stderr == f"unit {session_name}.service could not be found.".encode("ascii"))
    if normal_missing or missing_unit:
        return "missing"
    _report_backend_error(state_root, "systemd_run", "show", session_name, started, result=result)
    return "unknown"


def _probe_session_state(executable, uid, session_name, state_root=None, backend="tmux", job_key=None,
                         *, socket_path=None, launcher=None, deadline=None):
    if backend == "systemd_run":
        return _systemd_probe(session_name, state_root, deadline)
    if backend == "setsid":
        if not state_root or not job_key:
            return "unknown"
        try:
            identity = _read_json(_waiter_pid_path(state_root, job_key), launcher or _lightweight_launcher())
        except (_AgentError, OSError):
            return "unknown"
        if identity is None:
            return "missing"
        return _probe_process_identity(identity)
    if backend != "tmux":
        return "unknown"
    sockets, unknown = _tmux_socket_candidates(uid, socket_path)
    if not sockets:
        return "unknown" if unknown else "missing"
    executable = executable or _check_tmux(deadline=deadline, state_root=state_root)
    for candidate in sockets:
        state = _tmux_probe(executable, candidate, session_name, state_root, deadline)
        if state == "alive":
            return state
        unknown |= state == "unknown"
    return "unknown" if unknown else "missing"


def _session_exists(*args, **kwargs):
    # Existing callers and test doubles use this name. Real observations are three-state.
    return _probe_session_state(*args, **kwargs)


def _backend_state(record, state_root, launcher, deadline, tmux_executable=None):
    backend = record.get("backend") or "tmux"
    try:
        executable = (tmux_executable or _check_tmux(deadline=deadline, state_root=state_root)) if backend == "tmux" else None
        state = _session_exists(executable, launcher._current_uid(),
                                record["sessionName"], state_root, backend=backend, job_key=record["jobKey"],
                                socket_path=record.get("tmuxSocketPath"), launcher=launcher, deadline=deadline)
    except _AgentError as exc:
        return "unknown", exc.error_code
    if state is True:
        state = "alive"
    elif state is False:
        state = "missing"
    return state, None


def _lightweight_launcher():
    """Minimal built-in launcher shim for read-only/cancel ops without embedding full launcher."""
    try:
        import fcntl as _lw_fcntl
    except ImportError:
        _lw_fcntl = None

    class _LwLaunchError(Exception):
        def __init__(self, error_code):
            super().__init__(error_code)
            self.error_code = error_code

    def _lw_within(root, candidate):
        try:
            r = os.path.normcase(os.path.abspath(root))
            c = os.path.normcase(os.path.abspath(candidate))
            return os.path.commonpath((r, c)) == r
        except (OSError, ValueError):
            return False

    def _lw_canonical_task_roots(host_roots, task_directories):
        if not isinstance(host_roots, list) or not host_roots or not isinstance(task_directories, list) or not task_directories:
            return None, None
        hosts = [os.path.realpath(r) for r in host_roots]
        tasks = []
        for r in task_directories:
            cand = os.path.realpath(r)
            if cand not in tasks:
                tasks.append(cand)
        if not hosts or not tasks or any(not any(_lw_within(h, t) for h in hosts) for t in tasks):
            return None, None
        return hosts, tasks

    def _lw_current_uid():
        getter = getattr(os, "geteuid", None) or getattr(os, "getuid", None)
        if callable(getter):
            return getter()
        # Windows has no POSIX uid getters; os.stat().st_uid is 0 for every path.
        if os.name == "nt":
            return 0
        raise _LwLaunchError("UNSUPPORTED_PLATFORM")

    def _lw_require_fcntl():
        if _lw_fcntl is None:
            raise _LwLaunchError("UNSUPPORTED_PLATFORM")
        return _lw_fcntl

    def _lw_fsync_directory(directory):
        flags = os.O_RDONLY | getattr(os, "O_CLOEXEC", 0)
        if hasattr(os, "O_DIRECTORY"):
            flags |= os.O_DIRECTORY
        fd = os.open(directory, flags)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)

    def _lw_attempt_paths(state_dir, task_id, arm_id):
        key = hashlib.sha256((task_id + "\0" + arm_id).encode("utf-8")).hexdigest()
        return (os.path.join(state_dir, ".claim-" + key), os.path.join(state_dir, ".receipt-" + key))

    def _lw_inspect_existing_attempt(state_dir, task_id, arm_id, config_hash):
        claim_path, receipt_path = _lw_attempt_paths(state_dir, task_id, arm_id)
        for p, is_receipt in ((receipt_path, True), (claim_path, False)):
            try:
                raw = _read_secure_bytes(p, shim, 4096)
            except _AgentError as exc:
                raise _LwLaunchError("UNKNOWN_LAUNCH_RESULT") from exc
            if raw is None:
                continue
            try:
                value = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, ValueError) as exc:
                raise _LwLaunchError("UNKNOWN_LAUNCH_RESULT") from exc
            if not isinstance(value, dict) or value.get("version") != VERSION or not isinstance(value.get("configHash"), str):
                raise _LwLaunchError("UNKNOWN_LAUNCH_RESULT")
            if value["configHash"] != config_hash:
                raise _LwLaunchError("CONFIG_CHANGED")
            if is_receipt:
                res = value.get("result")
                if not isinstance(res, dict) or res.get("status") not in {"started", "failed"}:
                    raise _LwLaunchError("UNKNOWN_LAUNCH_RESULT")
                return res
            raise _LwLaunchError("UNKNOWN_LAUNCH_RESULT")
        return None

    probe_ns = types.SimpleNamespace(_canonical_task_roots=_lw_canonical_task_roots)
    shim = types.SimpleNamespace(
        _lightweight=True,
        _LaunchError=_LwLaunchError,
        _probe=lambda: probe_ns,
        _current_uid=_lw_current_uid,
        _require_fcntl=_lw_require_fcntl,
        _fsync_directory=_lw_fsync_directory,
        _attempt_paths=_lw_attempt_paths,
        _inspect_existing_attempt=_lw_inspect_existing_attempt,
    )
    return shim


def _existing_worker_script_for_sha(state_root, worker_sha256, launcher):
    path = os.path.join(state_root, ".server-worker-v1-" + worker_sha256 + ".py")
    if _secure_regular(path, launcher, exact_mode=0o600) is None:
        return None, None
    data = _read_secure_bytes(path, launcher, MAX_SOURCE_BYTES)
    if data is None or hashlib.sha256(data).hexdigest() != worker_sha256:
        return None, None
    return path, data


def _extract_launcher_from_worker(worker_bytes):
    match = re.search(rb'LAUNCHER_SOURCE_B64\s*=\s*"([^"\r\n]+)"', worker_bytes)
    if not match:
        return None
    b64_text = match.group(1).decode("ascii", "strict")
    return _load_launcher(b64_text)


def _new_session(executable, uid, session_name, worker_script, job_key, state_root, backend="tmux",
                 *, generation=None, socket_path=None, deadline=None):
    worker_argv = [
        _python_executable(), "-I", "-S", "-B", worker_script, "--worker", job_key, state_root,
    ]
    if generation:
        # tmux 2.1 supports a direct multi-argument command. The env prefix preserves --worker argv.
        worker_argv[:0] = ["/usr/bin/env", WATCHER_GENERATION_ENV + "=" + generation]
    started = _monotonic()
    directory = None
    try:
        if backend == "setsid":
            _remaining(deadline, 8)
            subprocess.Popen(
                worker_argv, shell=False, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, start_new_session=True, close_fds=True,
            )
            return

        if backend == "systemd_run":
            command = [executable, "--user", "--unit=" + session_name, "--collect",
                       "--property=KillMode=process", "--"] + worker_argv
        else:
            socket_path = socket_path or os.path.join(_runtime_socket_dir(uid), "tmux.sock")
            _sockets, unknown = _tmux_socket_candidates(uid, socket_path)
            if unknown:
                raise _AgentError("RUNTIME_DIRECTORY_INVALID")
            directory = os.path.dirname(socket_path)
            command = _tmux_base(executable, socket_path) + [
                "new-session", "-d", "-s", session_name, "--",
            ] + worker_argv
        result = _run_backend(command, deadline, 8)
    except (OSError, subprocess.TimeoutExpired) as exc:
        _report_backend_error(state_root, backend, "spawn", session_name, started, error=exc, directory=directory)
        permanent = isinstance(exc, OSError) and exc.errno in {errno.ENOENT, errno.EACCES, errno.ENOEXEC}
        raise _AgentError("SERVER_WAITER_START_FAILED", unconfirmed=isinstance(exc, subprocess.TimeoutExpired),
                          permanent=permanent) from exc
    if result.returncode != 0:
        _report_backend_error(state_root, backend, "spawn", session_name, started, result=result, directory=directory)
        raise _AgentError("SERVER_WAITER_START_FAILED", unconfirmed=result.returncode < 0)


def _secure_regular(path, launcher, *, exact_mode=None):
    try:
        info = os.stat(path, follow_symlinks=False)
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise _AgentError("STATE_FILE_INVALID") from exc
    if (stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode)
            or info.st_uid != launcher._current_uid()):
        raise _AgentError("STATE_FILE_INVALID")
    if exact_mode is not None and not _mode_matches(info, exact_mode):
        raise _AgentError("STATE_FILE_INVALID")
    return info


def _read_secure_bytes(path, launcher, maximum):
    if _secure_regular(path, launcher, exact_mode=0o600) is None:
        return None
    flags = os.O_RDONLY | getattr(os, "O_CLOEXEC", 0)
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    try:
        fd = os.open(path, flags)
    except OSError as exc:
        raise _AgentError("STATE_FILE_INVALID") from exc
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode)
                or info.st_uid != launcher._current_uid()
                or not _mode_matches(info, 0o600)):
            raise _AgentError("STATE_FILE_INVALID")
        data = os.read(fd, maximum + 1)
        if len(data) > maximum or os.read(fd, 1):
            raise _AgentError("STATE_FILE_INVALID")
        return data
    except OSError as exc:
        raise _AgentError("STATE_FILE_INVALID") from exc
    finally:
        os.close(fd)


def _read_json(path, launcher):
    raw = _read_secure_bytes(path, launcher, MAX_REQUEST_BYTES)
    if raw is None:
        return None
    try:
        value = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError) as exc:
        raise _AgentError("STATE_FILE_INVALID") from exc
    if not isinstance(value, dict):
        raise _AgentError("STATE_FILE_INVALID")
    return value


def _write_all(fd, data):
    offset = 0
    while offset < len(data):
        count = os.write(fd, data[offset:])
        if count <= 0:
            raise OSError("short write")
        offset += count


def _atomic_write(path, state_root, data, launcher, *, exclusive=False):
    mode = os.O_WRONLY | os.O_CREAT | getattr(os, "O_CLOEXEC", 0)
    name = os.path.basename(path)
    temporary = os.path.join(
        state_root,
        name + ".tmp-" + str(os.getpid()) + "-" + str(time.time_ns()),
    )
    temporary_fd = None
    try:
        if not exclusive and _secure_regular(path, launcher, exact_mode=0o600) is None:
            exclusive = True
        temporary_fd = os.open(temporary, mode | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
        info = os.fstat(temporary_fd)
        if (not stat.S_ISREG(info.st_mode)
                or info.st_uid != launcher._current_uid()
                or not _mode_matches(info, 0o600)):
            raise _AgentError("STATE_WRITE_FAILED")
        _write_all(temporary_fd, data)
        os.fsync(temporary_fd)
        os.close(temporary_fd)
        temporary_fd = None
        if exclusive:
            try:
                os.link(temporary, path)
            except FileExistsError:
                raise
            except OSError:
                os.replace(temporary, path)
            else:
                os.unlink(temporary)
        else:
            os.replace(temporary, path)
        launcher._fsync_directory(state_root)
        return True
    except FileExistsError:
        return False
    except _AgentError:
        raise
    except OSError as exc:
        raise _AgentError("STATE_WRITE_FAILED") from exc
    finally:
        if temporary_fd is not None:
            try:
                os.close(temporary_fd)
            except OSError:
                pass
        try:
            os.unlink(temporary)
        except OSError:
            pass


def _write_json(path, state_root, value, launcher, *, exclusive=False):
    try:
        data = json.dumps(
            value,
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=True,
            allow_nan=False,
        ).encode("utf-8")
    except (TypeError, ValueError) as exc:
        raise _AgentError("STATE_WRITE_FAILED") from exc
    return _atomic_write(path, state_root, data, launcher, exclusive=exclusive)


def _write_worker_script(source, state_root, launcher):
    path = os.path.join(state_root, _worker_source_name(source))
    existing = _secure_regular(path, launcher, exact_mode=0o600)
    if existing is not None:
        current = _read_secure_bytes(path, launcher, MAX_SOURCE_BYTES)
        if current != source:
            raise _AgentError("SERVER_AGENT_SOURCE_INVALID")
        return path
    if not _atomic_write(path, state_root, source, launcher, exclusive=True):
        current = _read_secure_bytes(path, launcher, MAX_SOURCE_BYTES)
        if current != source:
            raise _AgentError("SERVER_AGENT_SOURCE_INVALID")
    return path


def _acquire_file_lock(path, launcher, *, nonblocking=False, deadline=None):
    _remaining(deadline, 1)
    lock_module = launcher._require_fcntl()
    flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_CLOEXEC", 0)
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    try:
        fd = os.open(path, flags, 0o600)
    except OSError as exc:
        raise _AgentError("CONTROL_LOCK_FAILED") from exc
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode)
                or info.st_uid != launcher._current_uid()
                or not _mode_matches(info, 0o600)):
            raise _AgentError("CONTROL_LOCK_FAILED")
        operation = lock_module.LOCK_EX
        if nonblocking or deadline is not None:
            operation |= lock_module.LOCK_NB
        while True:
            try:
                lock_module.flock(fd, operation)
                return fd
            except OSError as exc:
                if exc.errno not in {errno.EAGAIN, errno.EACCES, errno.EWOULDBLOCK}:
                    raise
                if nonblocking:
                    os.close(fd)
                    return None
                if deadline is None:
                    raise
                _sleep(_remaining(deadline, 0.05))
    except Exception:
        try:
            os.close(fd)
        except OSError:
            pass
        raise


def _release_file_lock(fd):
    if fd is not None:
        try:
            os.close(fd)
        except OSError:
            pass


def _probe_lifetime_lock(state_root, job_key, launcher):
    path = _lifetime_lock_path(state_root, job_key)
    try:
        fd = os.open(path, os.O_RDWR | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0))
    except FileNotFoundError:
        return "missing"
    except OSError:
        return "unknown"
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != launcher._current_uid() or not _mode_matches(info, 0o600):
            return "unknown"
        locks = launcher._require_fcntl()
        try:
            locks.flock(fd, locks.LOCK_EX | locks.LOCK_NB)
        except OSError as exc:
            return "alive" if exc.errno in {errno.EAGAIN, errno.EACCES, errno.EWOULDBLOCK} else "unknown"
        return "missing"
    except (OSError, launcher._LaunchError):
        return "unknown"
    finally:
        os.close(fd)


def _gc_state_directory(state_root, launcher, *, now_epoch=None, active_worker_path=None, deadline=None):
    """Keep durable arm results and inode identities. Serialize script GC with publication."""
    if not state_root or not os.path.isdir(state_root):
        return 0
    try:
        gc_lock = _acquire_file_lock(_queue_lock_path(state_root), launcher, nonblocking=True, deadline=deadline)
    except (_AgentError, OSError):
        return 0
    if gc_lock is None:
        return 0
    try:
        return _gc_under_queue_lock(state_root, launcher, now_epoch, active_worker_path, deadline)
    except (_AgentError, OSError):
        return 0
    finally:
        _release_file_lock(gc_lock)


def _gc_under_queue_lock(state_root, launcher, now_epoch, active_worker_path, deadline):
    now = time.time() if now_epoch is None else float(now_epoch)
    names = os.listdir(state_root)
    records = _queue_records(state_root, launcher, deadline)
    pinned_scripts = {os.path.basename(active_worker_path)} if active_worker_path else set()
    pinned_attempts = set()
    legacy_active = False
    legacy_unresolved = False
    for record in records:
        for arm in {record["armId"], record.get("attemptArmId"), record.get("previousAttemptArmId")}:
            if isinstance(arm, str):
                pinned_attempts.add(_job_key(record["taskId"], arm))
        if _needs_waiter(record) or _watcher_repairable(record) or record.get("watcherPendingUntilEpoch"):
            if record.get("workerScript"):
                pinned_scripts.add(record["workerScript"])
            else:
                legacy_active = True
        if record.get("errorCode") in {"WAITER_RECONCILIATION_REQUIRED", "LAUNCH_OUTCOME_AMBIGUOUS"} or (
                record.get("errorCode") == "SERVER_WAITER_START_FAILED" and not record.get("watcherGeneration")):
            legacy_unresolved = True

    worker_scripts = []
    expired = []
    for name in names:
        _remaining(deadline, 1)
        full = os.path.join(state_root, name)
        try:
            info = os.lstat(full)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != launcher._current_uid():
                continue
        except OSError:
            continue
        if re.fullmatch(r"\.server-worker-v1-[a-f0-9]{64}\.py", name):
            worker_scripts.append((info.st_mtime, name))
            continue
        if now - info.st_mtime < GC_TTL_SECONDS:
            continue
        if re.search(r"\.tmp-[0-9]+(?:-[0-9]+)?$", name) and name.startswith(
                (".server-", ".claim-", ".receipt-", ".exit-", ".tm-supervisor-", ".sup-meta-")):
            expired.append(name)
        pid_file = re.fullmatch(r"\.server-pid-([a-f0-9]{64})\.json", name)
        if pid_file and pid_file[1] not in pinned_attempts:
            try:
                identity = _read_json(full, launcher)
                if _probe_process_identity(identity) == "missing":
                    expired.append(name)
            except _AgentError:
                pass
        # Claims without receipts may outlive the writer. Keep those and evidence for any
        # retained arm. Only prune unreferenced exit evidence from known failed launches.
        exit_file = re.fullmatch(r"\.exit-([a-f0-9]{64})\.json", name)
        if exit_file and exit_file[1] not in pinned_attempts and not legacy_unresolved:
            try:
                receipt = _read_json(os.path.join(state_root, ".receipt-" + exit_file[1]), launcher)
                if receipt and receipt.get("result", {}).get("status") == "failed":
                    expired.append(name)
            except (_AgentError, AttributeError):
                pass

    if not legacy_active:
        worker_scripts.sort(reverse=True)
        expired.extend(name for _mtime, name in worker_scripts[GC_KEEP_WORKERS:] if name not in pinned_scripts)
    removed = 0
    for name in expired:
        if deadline is not None and _monotonic() >= deadline:
            break
        try:
            os.unlink(os.path.join(state_root, name))
            removed += 1
        except OSError:
            pass
    return removed


def _status(
    *,
    state,
    arm_id,
    config_hash,
    idle_elapsed=0,
    required_idle=1,
    last_checked=None,
    started_at=None,
    pid=None,
    error_code=None,
    error_params=None,
    message=None,
    session_name=None,
    selected_device_id=None,
    selected_device_ids=None,
    retry_count=None,
    max_retries=None,
    exit_code=None,
    backend=None,
    unconfirmed=False,
):
    if state not in _ALL_STATES:
        state = "failed"
        error_code = "STATE_INVALID"
    idle_elapsed = min(86400, max(0, idle_elapsed)) if type(idle_elapsed) is int else 0
    required_idle = min(86400, max(1, required_idle)) if type(required_idle) is int else 1
    message_safe = (
        message
        if isinstance(message, str)
        and len(message) <= 240
        and not any(ord(character) < 32 or ord(character) == 127 for character in message)
        else None
    )
    session_safe = (
        session_name
        if isinstance(session_name, str)
        and re.fullmatch(r"tm-wait-[a-f0-9]{40}", session_name)
        else None
    )
    payload = {
        "state": state,
        "armId": arm_id,
        "configHash": config_hash,
        "idleElapsedSeconds": idle_elapsed,
        "requiredIdleSeconds": required_idle,
        "lastCheckedAt": last_checked if _valid_iso(last_checked) else None,
        "startedAt": started_at if _valid_iso(started_at) else None,
        "pid": pid if type(pid) is int and pid > 0 else None,
        "errorCode": error_code if isinstance(error_code, str) and _ERROR_CODE.fullmatch(error_code) else None,
        "message": message_safe,
        "sessionName": session_safe,
        "selectedDeviceId": (
            selected_device_id
            if isinstance(selected_device_id, str) and _DEVICE_ID.fullmatch(selected_device_id)
            else None
        ),
    }
    if isinstance(error_params, dict) and error_params:
        payload["errorParams"] = error_params
    if isinstance(selected_device_ids, list) and selected_device_ids:
        safe_ids = [d for d in selected_device_ids if isinstance(d, str) and _DEVICE_ID.fullmatch(d)]
        if safe_ids:
            payload["selectedDeviceIds"] = safe_ids
    if type(retry_count) is int and retry_count > 0:
        payload["retryCount"] = retry_count
    if type(max_retries) is int and max_retries >= 0 and retry_count:
        payload["maxRetries"] = max_retries
    if type(exit_code) is int:
        payload["exitCode"] = exit_code
    if backend in ("tmux", "systemd_run", "setsid") and backend != "tmux":
        payload["backend"] = backend
    if unconfirmed:
        payload["unconfirmed"] = True
    return payload


def _missing_status(arm_id, config_hash, required_idle=1):
    return _status(
        state="missing",
        arm_id=arm_id,
        config_hash=config_hash,
        required_idle=required_idle,
        message="No server waiter exists for this arm.",
    )


def _record_status(record, *, unconfirmed=False, error_code=None):
    payload = _status(
        state=record.get("state"),
        arm_id=record.get("armId"),
        config_hash=record.get("configHash"),
        idle_elapsed=record.get("idleElapsedSeconds"),
        required_idle=record.get("requiredIdleSeconds"),
        last_checked=record.get("lastCheckedAt"),
        started_at=record.get("startedAt"),
        pid=record.get("pid"),
        error_code=error_code or record.get("errorCode") or ("SERVER_WAIT_UNCONFIRMED" if unconfirmed else None),
        error_params=record.get("errorParams"),
        message=record.get("message"),
        session_name=record.get("sessionName"),
        selected_device_id=record.get("selectedDeviceId"),
        selected_device_ids=record.get("selectedDeviceIds"),
        retry_count=record.get("retryCount"),
        max_retries=record.get("maxRetries"),
        exit_code=record.get("exitCode"),
        backend=record.get("backend"),
        unconfirmed=unconfirmed,
    )
    key = record.get("processKey")
    if _valid_process_identity(key) and key["pid"] == payload["pid"]:
        payload["processKey"] = key
    previous_key = record.get("previousProcessKey")
    if (type(record.get("previousExitCode")) is int and _valid_process_identity(previous_key)
            and _valid_iso(record.get("previousStartedAt"))):
        payload["previousExit"] = {"processKey": previous_key, "startedAt": record["previousStartedAt"],
                                   "exitCode": record["previousExitCode"]}
    if record.get("restorePending"):
        payload["restorePending"] = True
    return payload


def _queue_lock_path(state_root):
    return os.path.join(state_root, ".server-queue.lock")


def _queue_records(state_root, launcher, deadline=None):
    records = []
    for name in os.listdir(state_root):
        _remaining(deadline, 1)
        if not re.fullmatch(r"\.server-wait-[a-f0-9]{64}\.json", name):
            continue
        try:
            record = _read_json(os.path.join(state_root, name), launcher)
            if record is not None:
                _validate_record(record, job_key=name[len(".server-wait-"):-len(".json")])
                records.append(record)
        except _AgentError:
            continue
    return records


def _queue_order(record):
    order = record.get("queueOrder")
    return (order if type(order) is int and order > 0 else 0, record["jobKey"])


def _base_record(common, launch_request, backend="tmux"):
    job_key = _job_key(common["taskId"], common["armId"])
    return {
        "version": VERSION,
        "jobKey": job_key,
        "taskId": common["taskId"],
        "armId": common["armId"],
        "configHash": common["configHash"],
        "hostAllowedRoots": common["hostAllowedRoots"],
        "taskAllowedDirectories": common["taskAllowedDirectories"],
        "idleSeconds": common["idleSeconds"],
        "requiredIdleSeconds": common["idleSeconds"],
        "requiredGpuCount": common.get("requiredGpuCount", 1),
        "launchRequest": launch_request,
        "retryOnExit": common.get("retryOnExit", False),
        "maxRetries": common.get("maxRetries", DEFAULT_MAX_RETRIES),
        "retryBackoffSeconds": common.get("retryBackoffSeconds", DEFAULT_RETRY_BACKOFF_SECONDS),
        "retryCount": 0,
        "nextRetryAtEpoch": 0,
        "attemptArmId": common["armId"],
        "processKey": None,
        "retryFinished": False,
        "exitCode": None,
        "watcherRepairCount": 0,
        "nextWatcherRepairAtEpoch": 0,
        "backend": backend,
        "state": "waiting",
        "idleElapsedSeconds": 0,
        "lastCheckedAt": None,
        "startedAt": None,
        "pid": None,
        "errorCode": None,
        "errorParams": None,
        "message": None,
        "sessionName": _session_name(job_key),
        "selectedDeviceId": None,
        "selectedDeviceIds": [],
    }


def _validate_record(record, *, job_key=None):
    if not isinstance(record, dict) or record.get("version") != VERSION:
        raise _AgentError("STATE_FILE_INVALID")
    if record.get("state") not in _ALL_STATES - {"missing"}:
        raise _AgentError("STATE_FILE_INVALID")
    if (not isinstance(record.get("taskId"), str) or not isinstance(record.get("armId"), str)
            or record.get("jobKey") != _job_key(record["taskId"], record["armId"])):
        raise _AgentError("STATE_FILE_INVALID")
    if job_key is not None and record.get("jobKey") != job_key:
        raise _AgentError("STATE_FILE_INVALID")
    if record.get("sessionName") != _session_name(record["jobKey"]):
        raise _AgentError("STATE_FILE_INVALID")
    if not _HEX64.fullmatch(str(record.get("configHash", ""))):
        raise _AgentError("STATE_FILE_INVALID")
    if type(record.get("requiredIdleSeconds")) is not int or not 1 <= record["requiredIdleSeconds"] <= 86400:
        raise _AgentError("STATE_FILE_INVALID")
    if not isinstance(record.get("launchRequest"), dict):
        raise _AgentError("STATE_FILE_INVALID")
    if record.get("backend") not in (None, "tmux", "systemd_run", "setsid"):
        raise _AgentError("STATE_FILE_INVALID")
    attempt = record.get("attemptArmId")
    if attempt is not None and (not isinstance(attempt, str) or not 1 <= len(attempt) <= 128):
        raise _AgentError("STATE_FILE_INVALID")
    return record


def _set_terminal(record, state, *, error_code, message, error_params=None):
    record["state"] = state
    record["errorCode"] = error_code
    record["errorParams"] = error_params
    record["message"] = message
    record["idleElapsedSeconds"] = 0
    if not _has_started(record):
        record["selectedDeviceId"] = None
        record["selectedDeviceIds"] = []


def _needs_waiter(record):
    return not record.get("guardRefreshPending") and (record.get("state") in _ACTIVE_STATES or _watching_process(record))


def _watcher_repairable(record):
    return (not record.get("guardRefreshPending") and (record.get("retryOnExit") is True or record.get("restorePending") is True) and not record.get("retryFinished")
            and not record.get("watcherRepairDisabled")
            and record.get("errorCode") in _WATCHER_REPAIR_CODES)


def _guard_needs_watcher(record):
    return (_needs_waiter(record) or _watcher_repairable(record) or bool(record.get("watcherPendingUntilEpoch"))
            or (not record.get("retryFinished")
                and record.get("state") != "cancelled" and record.get("errorCode") in _WATCHER_FAILURE_CODES))


def _ensure_watcher_acknowledgment(record, status, *, observed_alive=False):
    # A successful state write is not evidence that a replacement worker started.
    # The manager has either observed its owner or proved a terminal outcome.
    if status.get("unconfirmed"):
        return status
    if _guard_needs_watcher(record):
        if observed_alive and status.get("errorCode") in _WATCHER_WAIT_REASONS and status["state"] in _ACTIVE_STATES | {"started"}:
            return {**status, "watcherAcknowledged": True}
    elif status["state"] in {"started", "failed"} and status.get("errorCode") in {None, "MAX_RETRIES_EXCEEDED"}:
        return {**status, "watcherNotNeeded": True}
    return status


def _other_active_arm(common, excluded_keys, state_root, launcher, deadline):
    return any(record["taskId"] == common["taskId"] and record["jobKey"] not in excluded_keys and
               (record.get("guardRefreshPending") or _needs_waiter(record) or _watcher_repairable(record)
                or record.get("watcherPendingUntilEpoch"))
               for record in _queue_records(state_root, launcher, deadline))


def _same_waiter_revision(left, right):
    fields = ("armId", "configHash", "state", "attemptArmId", "watcherGeneration",
              "watcherPendingUntilEpoch", "watcherOwner", "backend", "tmuxSocketPath",
              "errorCode", "retryFinished", "cancelToken", "restoredToken")
    return left is not None and right is not None and all(left.get(key) == right.get(key) for key in fields)


def _host_identity():
    try:
        with open("/etc/machine-id", "rb") as stream:
            machine_id = stream.read(128)
    except OSError:
        machine_id = b""
    return hashlib.sha256(machine_id + b"\0" + os.fsencode(socket.gethostname())).hexdigest()


def _backend_worker_identity(record, state_root, launcher, deadline, tmux_executable):
    """Identify a legacy backend process by its exact saved worker invocation."""
    backend = record.get("backend") or "tmux"
    target = record["sessionName"]
    if backend == "setsid":
        try:
            value = _read_json(_waiter_pid_path(state_root, record["jobKey"]), launcher)
        except _AgentError:
            return None
        pids = [(value or {}).get("pid")]
    else:
        if backend == "systemd_run":
            executable = shutil.which("systemctl")
            commands = [[executable, "--user", "show", "-p", "MainPID", "--value", target + ".service"]] if executable else []
        else:
            sockets, _unknown = _tmux_socket_candidates(launcher._current_uid(), record.get("tmuxSocketPath"))
            executable = tmux_executable or _check_tmux(deadline=deadline, state_root=state_root)
            commands = [_tmux_base(executable, path) + ["list-panes", "-s", "-t", "=" + target, "-F", "#{pane_pid}"]
                        for path in sockets]
        pids = []
        for command in commands:
            try:
                result = _run_backend(command, deadline, 2)
                if result.returncode == 0:
                    pids.extend(int(pid) for pid in result.stdout.split() if pid.isdigit())
            except (OSError, subprocess.TimeoutExpired, _AgentError):
                continue
    identities = {}
    for pid in set(pids):
        if type(pid) is not int or pid <= 0:
            continue
        try:
            if os.stat(f"/proc/{pid}").st_uid != launcher._current_uid():
                continue
            with open(f"/proc/{pid}/cmdline", "rb") as stream:
                argv = stream.read(8192).rstrip(b"\0").split(b"\0")
            if argv[-3:] != [b"--worker", record["jobKey"].encode("ascii"), os.fsencode(state_root)]:
                continue
            worker = os.fsdecode(argv[-4])
            if os.path.dirname(worker) != state_root or not re.fullmatch(
                    r"\.server-worker-v1-[a-f0-9]{64}\.py", os.path.basename(worker)):
                continue
            key = _current_process_identity(pid)
            if key is not None:
                identities[pid] = key
        except (OSError, IndexError, ValueError):
            continue
    return next(iter(identities.values())) if len(identities) == 1 else None


def _observe_waiter(record, state_root, launcher, deadline, tmux_executable=None):
    if record.get("watcherHost") and record["watcherHost"] != _host_identity():
        return "unknown", None, "WAITER_RECONCILIATION_REQUIRED"
    lifetime = _probe_lifetime_lock(state_root, record["jobKey"], launcher)
    owner = record.get("watcherOwner")
    if lifetime == "alive" and _probe_process_identity(owner) == "alive":
        return "alive", owner, None
    if lifetime == "unknown":
        return "unknown", None, None
    backend_state, error = _backend_state(record, state_root, launcher, deadline, tmux_executable)
    if lifetime == "alive" and not record.get("watcherGeneration"):
        if backend_state == "alive" or record.get("backend") == "setsid":
            try:
                legacy_owner = _backend_worker_identity(record, state_root, launcher, deadline, tmux_executable)
            except _AgentError:
                legacy_owner = None
            if legacy_owner is not None:
                return "alive", legacy_owner, None
        if backend_state == "alive" and not _watcher_repairable(record):
            return "alive", None, None
    if lifetime == "missing" and backend_state == "missing":
        return "missing", None, None
    if lifetime == "missing" and backend_state == "alive" and not record.get("watcherGeneration") and not _watcher_repairable(record):
        # The recorded backend exists. Only a claimed lifetime lock authorizes adoption.
        return "alive", None, None
    return "unknown", None, error


def _watcher_problem(record, code, message):
    if not record.get("preLossState") and record["state"] != "failed":
        record["preLossState"] = record["state"]
    if _has_started(record):
        record["state"] = "started"
    else:
        record["state"] = "failed"
    record.update(errorCode=code, errorParams=None, message=message)


def _watcher_start_failed(record, failure_code, *, permanent=False):
    count = record.get("watcherRepairCount", 0)
    record["watcherPendingUntilEpoch"] = None
    record["watcherFailureCode"] = failure_code
    if permanent or failure_code in {"RUNTIME_DIRECTORY_INVALID", "TMUX_UNAVAILABLE"}:
        record["watcherRepairDisabled"] = True
        _watcher_problem(record, failure_code, "The server waiter backend is unavailable.")
    elif (record.get("retryOnExit") or record.get("restorePending")) and count >= MAX_WATCHER_REPAIRS:
        _watcher_problem(record, "SERVER_WAITER_REPAIR_EXHAUSTED", "Automatic server waiter repair is exhausted.")
    else:
        record["nextWatcherRepairAtEpoch"] = time.time() + min(60, 3 * 2 ** count) * random.uniform(0.8, 1.2)
        _watcher_problem(record, "SERVER_WAITER_START_FAILED", "The dedicated server waiter could not be started.")
    if record.get("restorePending") and (record.get("watcherRepairDisabled") or count >= MAX_WATCHER_REPAIRS):
        # A durable guard decision permits further repair after a backend outage,
        # while keeping the usual repair budget for ordinary waiters.
        record["nextWatcherRepairAtEpoch"] = time.time() + 60
    record["lastCheckedAt"] = _iso_now()


def _legacy_start_failure_without_provenance(record, state_root, launcher):
    return (record.get("errorCode") == "SERVER_WAITER_START_FAILED" and not record.get("watcherGeneration")
            and not _has_started(record) and _reconcile_saved_attempt(record.copy(), state_root, launcher) != "started")


def _waiter_status(record):
    if record.get("errorCode") == "SERVER_WAITER_START_FAILED" and _watcher_repairable(record):
        if time.time() >= record.get("nextWatcherRepairAtEpoch", 0):
            return _record_status({
                **record, "errorCode": "SERVER_WAITER_REPAIR_PENDING",
                "errorParams": {"attempt": record.get("watcherRepairCount", 0) + 1, "maxAttempts": MAX_WATCHER_REPAIRS},
                "message": "The server waiter is scheduled for repair.",
            })
    return _record_status(record)


def _refresh_lost_session(record, path, state_root, launcher, observation):
    state, _owner, code = observation
    pending_until = record.get("watcherPendingUntilEpoch")
    if state == "unknown" or (pending_until and time.time() < pending_until):
        return _record_status(record, unconfirmed=True, error_code=record.get("errorCode") or code)
    if state == "missing":
        if pending_until:
            _watcher_start_failed(record, "SERVER_WAITER_START_FAILED")
            _write_json(path, state_root, record, launcher)
        elif _needs_waiter(record) and record.get("errorCode") not in _WATCHER_FAILURE_CODES:
            _watcher_problem(record, "SERVER_WAITER_LOST", "The dedicated server waiter is missing.")
            _write_json(path, state_root, record, launcher)
    return _waiter_status(record)


def _configured_status(common, record):
    return _status(
        state="failed", arm_id=common["armId"], config_hash=common["configHash"],
        required_idle=record["requiredIdleSeconds"], error_code="CONFIG_CHANGED",
        message="The arm is registered with a different configuration.",
    )


def _read_wait_record(path, job_key, launcher):
    record = _read_json(path, launcher)
    return _validate_record(record, job_key=job_key) if record is not None else None


def _wait_scope_matches(record, common):
    return all(record.get(field) == common[field] for field in ("hostAllowedRoots", "taskAllowedDirectories"))


def _existing_server_wait_status(common, state_root, launcher, deadline, tmux_executable=None):
    job_key = _job_key(common["taskId"], common["armId"])
    path = _job_path(state_root, job_key)
    lock_path = _control_lock_path(state_root, common["taskId"])
    control = _acquire_file_lock(lock_path, launcher, deadline=deadline)
    try:
        record = _read_wait_record(path, job_key, launcher)
        if record and common.get("legacyTaskId") and not _wait_scope_matches(record, common):
            return record, _configured_status(common, record), None
        if record and record["configHash"] == common["configHash"] and record["state"] == "started":
            try:
                exit_code = _read_exit_code(record, state_root, launcher)
            except _AgentError:
                exit_code = None
            if exit_code is not None:
                # The supervisor writes the receipt independently of the wait wrapper.
                record["exitCode"] = exit_code
    finally:
        _release_file_lock(control)
    if record is None:
        return None, None, None
    if record["configHash"] != common["configHash"]:
        return record, _configured_status(common, record), None
    if record.get("guardRefreshPending"):
        return record, _record_status(record, unconfirmed=True, error_code="GUARD_TRANSFER_PENDING"), None
    if _legacy_start_failure_without_provenance(record, state_root, launcher):
        return record, _record_status({
            **record, "errorCode": "WAITER_RECONCILIATION_REQUIRED",
            "message": "The previous training attempt could not be identified. Verify it before re-arming.",
        }), None
    if not (_needs_waiter(record) or _watcher_repairable(record) or record.get("watcherPendingUntilEpoch")):
        return record, _waiter_status(record), None

    observation = _observe_waiter(record, state_root, launcher, deadline, tmux_executable)
    try:
        control = _acquire_file_lock(lock_path, launcher, deadline=deadline)
    except _AgentError as exc:
        if exc.unconfirmed:
            return record, _record_status(record, unconfirmed=True), None
        raise
    try:
        current = _read_wait_record(path, job_key, launcher)
        if not _same_waiter_revision(record, current):
            # A worker or another manager published a later transition while we were probing.
            if current is None:
                return record, _record_status(record, unconfirmed=True), None
            status = (_configured_status(common, current) if current["configHash"] != common["configHash"]
                      else _record_status(current, unconfirmed=bool(current.get("watcherPendingUntilEpoch"))))
            return current, status, None
        if type(record.get("exitCode")) is int:
            current["exitCode"] = record["exitCode"]
        try:
            status = _refresh_lost_session(current, path, state_root, launcher, observation)
        except _AgentError as exc:
            if _storage_exhausted(exc):
                return record, _record_status(record, unconfirmed=True, error_code="STATE_DISK_SPACE_LOW"), None
            raise
        return current, status, observation
    finally:
        _release_file_lock(control)


def _default_persistent_state_dir():
    xdg_state = os.environ.get("XDG_STATE_HOME")
    if xdg_state and os.path.isabs(xdg_state):
        return os.path.join(xdg_state, "training-monitor")
    home = os.path.expanduser("~")
    if home and home != "~" and os.path.isabs(home):
        return os.path.join(home, ".local", "state", "training-monitor")
    return None


def _state_directory(host_root, launcher, *, create, state_dir=None):
    if state_dir and os.path.realpath(state_dir) != os.path.normpath(state_dir):
        raise _AgentError("STATE_DIRECTORY_INVALID")
    if create and not getattr(launcher, "_lightweight", False):
        try:
            return launcher._state_directory(host_root, state_dir) if state_dir else launcher._state_directory(host_root)
        except launcher._LaunchError as exc:
            raise _AgentError(exc.error_code) from exc
    legacy = os.path.join(host_root, STATE_DIRECTORY)
    if create:
        existing = _state_directory(host_root, launcher, create=False, state_dir=state_dir)
        if existing is not None:
            return existing
    candidates = (state_dir,) if state_dir else (legacy, _default_persistent_state_dir())
    if create and not state_dir:
        candidates = tuple(reversed(candidates))
    for candidate in candidates:
        if not candidate:
            continue
        candidate = os.path.normpath(candidate)
        if os.name == "nt":
            try:
                if create:
                    os.makedirs(candidate, mode=0o700, exist_ok=True)
                info = os.lstat(candidate)
                bound = os.lstat(candidate)
            except FileNotFoundError:
                continue
            except OSError as exc:
                raise _AgentError("STATE_DIRECTORY_INVALID") from exc
            if (stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode)
                    or info.st_uid != launcher._current_uid()
                    or (info.st_dev, info.st_ino) != (bound.st_dev, bound.st_ino)):
                raise _AgentError("STATE_DIRECTORY_INVALID")
            if candidate == legacy and os.path.dirname(os.path.realpath(candidate)) != os.path.realpath(host_root):
                raise _AgentError("STATE_DIRECTORY_INVALID")
            return candidate
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0)
        try:
            if create:
                os.makedirs(candidate, mode=0o700, exist_ok=True)
            fd = os.open(candidate, flags)
        except FileNotFoundError:
            continue
        except OSError as exc:
            raise _AgentError("STATE_DIRECTORY_INVALID") from exc
        try:
            info = os.fstat(fd)
            bound = os.lstat(candidate)
            if (info.st_uid != launcher._current_uid() or not _mode_matches(info, 0o700)
                    or (info.st_dev, info.st_ino) != (bound.st_dev, bound.st_ino)):
                raise _AgentError("STATE_DIRECTORY_INVALID")
            if candidate == legacy and os.path.dirname(os.path.realpath(candidate)) != os.path.realpath(host_root):
                raise _AgentError("STATE_DIRECTORY_INVALID")
            return candidate
        finally:
            os.close(fd)
    return None


def _load_waiter_bundle(common, state_root, launcher, worker_source):
    if worker_source is None and AGENT_SOURCE_B64 == "__SERVER_AGENT_SOURCE_B64__":
        sha = common.get("workerSha256")
        if not state_root or not sha:
            raise _AgentError("WORKER_SOURCE_REQUIRED")
        _path, worker_source = _existing_worker_script_for_sha(state_root, sha, launcher)
        if worker_source is None:
            raise _AgentError("WORKER_SOURCE_REQUIRED")
        if getattr(launcher, "_lightweight", False):
            launcher = _extract_launcher_from_worker(worker_source)
            if launcher is None:
                raise _AgentError("WORKER_SOURCE_REQUIRED")
    elif getattr(launcher, "_lightweight", False):
        raise _AgentError("WORKER_SOURCE_REQUIRED")
    return launcher, worker_source if worker_source is not None else _load_worker_source(AGENT_SOURCE_B64)


def _ensure_waiter_backend(record, state_root, launcher, deadline, executable):
    backend = record.get("backend") or "tmux"
    socket_path = record.get("tmuxSocketPath")
    if backend == "tmux":
        executable = executable or _check_tmux(deadline=deadline, state_root=state_root)
        if socket_path is None:
            socket_path = os.path.join(_runtime_socket_dir(launcher._current_uid()), "tmux.sock")
        _sockets, unknown = _tmux_socket_candidates(launcher._current_uid(), socket_path)
        if unknown:
            raise _AgentError("RUNTIME_DIRECTORY_INVALID")
    elif backend == "systemd_run":
        executable = executable or shutil.which("systemd-run")
        if not executable:
            raise _AgentError("SERVER_WAITER_START_FAILED", permanent=True)
    return executable, socket_path


def _waiting_message(record):
    count = record.get("requiredGpuCount", 1)
    return (f"Waiting for {count} GPUs to remain continuously idle." if count > 1
            else "Waiting for one GPU to remain continuously idle.")


def _publish_spawn_result(record, state_root, launcher, deadline, failure, tmux_executable):
    path = _job_path(state_root, record["jobKey"])
    lock_path = _control_lock_path(state_root, record["taskId"])
    generation = record["watcherGeneration"]
    # Detect duplicate names, a late startup, or a still-owned unit before recording a failed spawn.
    observed = None
    if failure is not None and not failure.unconfirmed:
        observed = _observe_waiter(record, state_root, launcher, deadline, tmux_executable)
    acknowledge_until = min(deadline, _monotonic() + 0.6)
    while True:
        control = _acquire_file_lock(lock_path, launcher, deadline=deadline)
        try:
            current = _read_wait_record(path, record["jobKey"], launcher)
            if current is None:
                return _record_status(record, unconfirmed=True)
            if (current.get("watcherGeneration") != generation or current["configHash"] != record["configHash"]
                    or current["state"] == "cancelled" or not current.get("watcherPendingUntilEpoch")):
                claimed = (current.get("watcherGeneration") == generation and current["configHash"] == record["configHash"]
                           and not current.get("watcherPendingUntilEpoch")
                           and _valid_process_identity(current.get("watcherOwner"))
                           and _probe_lifetime_lock(state_root, current["jobKey"], launcher) == "alive"
                           and _probe_process_identity(current.get("watcherOwner")) == "alive")
                return _ensure_watcher_acknowledgment(current, _waiter_status(current), observed_alive=claimed)
            if observed and observed[0] == "missing":
                _watcher_start_failed(current, failure.error_code, permanent=failure.permanent)
                _write_json(path, state_root, current, launcher)
                return _record_status(current)
            if _monotonic() >= acknowledge_until:
                return _record_status(current, unconfirmed=True)
        finally:
            _release_file_lock(control)
        _sleep(min(0.05, max(0, acknowledge_until - _monotonic())))


def ensure_server_wait(request, launcher, *, tmux_executable=None, worker_source=None):
    deadline = _monotonic() + MANAGER_BUDGET_SECONDS
    common = _validate_manager_request(request)
    hosts, _tasks = _canonical_roots(
        launcher, common["hostAllowedRoots"], common["taskAllowedDirectories"])
    state_root = _state_directory(hosts[0], launcher, create=False, state_dir=common.get("stateDir"))
    prior, status, observation = None, None, None
    if state_root is not None:
        prior, status, observation = _existing_server_wait_status(common, state_root, launcher, deadline, tmux_executable)
        repair = (status and not status.get("unconfirmed") and prior and _watcher_repairable(prior)
                  and status.get("errorCode") in {"SERVER_WAITER_LOST", "SERVER_WAITER_REPAIR_PENDING"})
        if status is not None and not repair:
            owned = observation and observation[0] == "alive" and _valid_process_identity(observation[1])
            return _ensure_watcher_acknowledgment(prior, status, observed_alive=bool(owned))

    if prior is None and common.get("legacyTaskId"):
        raise _AgentError("INVALID_REQUEST")
    try:
        launcher, source = _load_waiter_bundle(common, state_root, launcher, worker_source)
    except _AgentError as exc:
        if prior is not None and exc.error_code == "WORKER_SOURCE_REQUIRED":
            return _record_status(prior, error_code=exc.error_code)
        raise

    job_key = _job_key(common["taskId"], common["armId"])
    if prior is None:
        launch_request = _validate_launch_request(launcher, common)
        state_root = _state_directory(hosts[0], launcher, create=True, state_dir=common.get("stateDir"))
        backend, executable = _select_backend(tmux_executable, deadline=deadline, state_root=state_root)
        record = _base_record(common, launch_request, backend=backend)
        executable, socket_path = _ensure_waiter_backend(record, state_root, launcher, deadline, executable)
        backend_failure = None
    else:
        record = prior.copy()
        executable, socket_path, backend_failure = None, None, None
        if not observation or observation[0] not in {"alive", "missing"}:
            return _record_status(record, unconfirmed=True)
        if observation[0] == "missing":
            try:
                executable, socket_path = _ensure_waiter_backend(record, state_root, launcher, deadline, tmux_executable)
            except _AgentError as exc:
                backend_failure = exc

    path = _job_path(state_root, job_key)
    _gc_state_directory(state_root, launcher, deadline=min(deadline, _monotonic() + 0.5))
    control = _acquire_file_lock(_control_lock_path(state_root, common["taskId"]), launcher, deadline=deadline)
    try:
        latest = _read_wait_record(path, job_key, launcher)
        if latest is not None and not _same_waiter_revision(latest, prior):
            if latest["configHash"] != common["configHash"]:
                return _configured_status(common, latest)
            return _record_status(latest, unconfirmed=bool(latest.get("watcherPendingUntilEpoch")))
        if latest is None and prior is not None:
            return _record_status(prior, unconfirmed=True)
        if _other_active_arm(common, {job_key}, state_root, launcher, deadline):
            return _status(
                state="blocked", arm_id=common["armId"], config_hash=common["configHash"],
                required_idle=common["idleSeconds"], error_code="ACTIVE_SERVER_WAIT_EXISTS",
                message="Another server waiter arm is active for this task.",
            )

        if latest is not None:
            record = latest
            count = record.get("watcherRepairCount", 0)
            should_watch = _recover_attempt(record, state_root, launcher)
            if not should_watch:
                _write_json(path, state_root, record, launcher)
                return _ensure_watcher_acknowledgment(record, _record_status(record))
            if observation[0] == "alive":
                if observation[1] is None:
                    return _record_status(prior, unconfirmed=True)
                record["watcherOwner"] = observation[1]
                record["watcherHost"] = _host_identity()
                record["watcherPendingUntilEpoch"] = None
                _write_json(path, state_root, record, launcher)
                return _ensure_watcher_acknowledgment(record, _record_status(record), observed_alive=True)
            if backend_failure and backend_failure.unconfirmed:
                return _record_status(prior, unconfirmed=True)
            if count >= MAX_WATCHER_REPAIRS:
                _watcher_start_failed(record, "SERVER_WAITER_START_FAILED")
                _write_json(path, state_root, record, launcher)
                return _record_status(record)
            record["watcherRepairCount"] = count + 1
            if backend_failure:
                _watcher_start_failed(record, backend_failure.error_code, permanent=backend_failure.permanent)
                _write_json(path, state_root, record, launcher)
                return _record_status(record)

        queue = _acquire_file_lock(_queue_lock_path(state_root), launcher, deadline=deadline)
        try:
            queue_records = _queue_records(state_root, launcher, deadline)
            if latest is None:
                if sum(_needs_waiter(item) for item in queue_records) >= MAX_JOB_FILES:
                    raise _AgentError("STATE_FILE_LIMIT")
                last_order = max((_queue_order(item)[0] for item in queue_records), default=0)
                record["createdAt"] = _iso_now()
                record["queueOrder"] = max(time.time_ns(), last_order + 1)
                record["message"] = _waiting_message(record)
            worker_script = _write_worker_script(source, state_root, launcher)
            record["workerScript"] = os.path.basename(worker_script)
            record["watcherGeneration"] = str(uuid.uuid4())
            record["watcherOwner"] = None
            record["watcherHost"] = _host_identity()
            record["watcherPendingUntilEpoch"] = time.time() + WATCHER_START_GRACE_SECONDS
            record["lastCheckedAt"] = _iso_now()
            if socket_path is not None:
                record["tmuxSocketPath"] = socket_path
            # The original arm and its future receipts remain in this state directory.
            record["launchRequest"]["stateDir"] = state_root
            if not _write_json(path, state_root, record, launcher, exclusive=latest is None):
                raise _AgentError("STATE_FILE_EXISTS")
        finally:
            _release_file_lock(queue)
    finally:
        _release_file_lock(control)

    failure = None
    try:
        _new_session(
            executable, launcher._current_uid(), record["sessionName"], worker_script,
            job_key, state_root, backend=record.get("backend") or "tmux",
            generation=record["watcherGeneration"], socket_path=record.get("tmuxSocketPath"), deadline=deadline,
        )
    except _AgentError as exc:
        failure = exc
    try:
        return _publish_spawn_result(record, state_root, launcher, deadline, failure, tmux_executable)
    except _AgentError as exc:
        if exc.unconfirmed or _storage_exhausted(exc):
            return _record_status(record, unconfirmed=True)
        raise


def get_server_wait(request, launcher, *, tmux_executable=None):
    deadline = _monotonic() + MANAGER_BUDGET_SECONDS
    common = _validate_manager_request(request)
    hosts, _tasks = _canonical_roots(
        launcher, common["hostAllowedRoots"], common["taskAllowedDirectories"])
    state_root = _state_directory(hosts[0], launcher, create=False, state_dir=common.get("stateDir"))
    if state_root is not None:
        _record, status, _observation = _existing_server_wait_status(common, state_root, launcher, deadline, tmux_executable)
        if status is not None:
            return status
    if common.get("legacyTaskId"):
        raise _AgentError("INVALID_REQUEST")
    return _missing_status(common["armId"], common["configHash"])


def _reconcile_starting(record, state_root, launcher):
    """Classify saved launch evidence without authorizing a new attempt."""
    attempt = record.get("attemptArmId") or record["armId"]
    attempt_hash = record.get("attemptConfigHash", record["configHash"])
    try:
        receipt = launcher._inspect_existing_attempt(state_root, record["taskId"], attempt, attempt_hash)
    except launcher._LaunchError as exc:
        if exc.error_code == "CONFIG_CHANGED":
            return "config_mismatch"
        # A supervisor can publish an attributable exit after the launcher lost its reply.
        try:
            claim_path, _receipt = launcher._attempt_paths(state_root, record["taskId"], attempt)
            claim = _read_json(claim_path, launcher)
            exit_receipt = _exit_receipt(record, state_root, launcher)
            if (claim and claim.get("version") == VERSION and claim.get("configHash") == attempt_hash
                    and exit_receipt and exit_receipt.get("configHash") == attempt_hash
                    and _valid_iso(exit_receipt.get("startedAt"))):
                record.update(state="started", pid=exit_receipt["pid"], processKey=None,
                              startedAt=exit_receipt["startedAt"], exitCode=exit_receipt["exitCode"])
                return "started"
        except _AgentError:
            pass
        return "ambiguous"
    if receipt is None:
        return "absent"
    if receipt.get("status") == "started" and _has_started(receipt):
        key = receipt.get("processKey")
        if key is not None and (not _valid_process_identity(key) or key["pid"] != receipt["pid"]):
            return "ambiguous"
        record.update(state="started", pid=receipt["pid"], startedAt=receipt["startedAt"], processKey=key)
        return "started"
    if receipt.get("status") == "failed":
        code = receipt.get("errorCode")
        if not code or code in {"UNKNOWN_LAUNCH_RESULT", "LAUNCH_OUTCOME_AMBIGUOUS"}:
            return "ambiguous"
        record.update(state="failed", errorCode=code, errorParams=None, message="The registered task launch failed.")
        return "failed"
    return "ambiguous"


def _reconcile_saved_attempt(record, state_root, launcher):
    outcome = _reconcile_starting(record, state_root, launcher)
    if (outcome != "absent" or record.get("watcherGeneration") or record.get("retryCount", 0) != 0
            or record.get("errorCode") != "SERVER_WAITER_START_FAILED"
            or record.get("attemptArmId") in {None, record["armId"]}):
        return outcome
    # The old restore could replace the first attempt ID before the watcher started.
    # A later retry's UUID is not recoverable from its digest.
    first = {**record, "attemptArmId": record["armId"]}
    if _reconcile_starting(first, state_root, launcher) != "started":
        return outcome
    try:
        if _read_exit_code(first, state_root, launcher) is None and not _process_is_running(first.get("processKey")):
            return outcome
    except _AgentError:
        return outcome
    record.update(first)
    return "started"


def _mark_cancelled(record, *, missing=False, cancel_token=None):
    fields = ("state", "errorCode", "errorParams", "message", "idleElapsedSeconds", "selectedDeviceId",
              "selectedDeviceIds", "watcherPendingUntilEpoch")
    if record["state"] == "cancelled":
        # A guard abort must preserve any earlier cancellation's recovery data.
        fields += ("cancelToken", "cancelRestore")
    previous = {field: record.get(field) for field in fields} if not missing else None
    record.pop("restoredToken", None)
    record.update(cancelToken=cancel_token or str(uuid.uuid4()), cancelRestore=previous)
    _set_terminal(record, "cancelled", error_code=None,
                  message="Automatic server waiting was cancelled.")
    record["watcherPendingUntilEpoch"] = None
    record["lastCheckedAt"] = _iso_now()


def _guard_pair(common, state_root, launcher):
    old_key = _job_key(common["taskId"], common["previousArmId"])
    new_key = _job_key(common["taskId"], common["armId"])
    old_path, new_path = _job_path(state_root, old_key), _job_path(state_root, new_key)
    old = _read_wait_record(old_path, old_key, launcher)
    new = _read_wait_record(new_path, new_key, launcher)
    for record, expected_hash in ((old, common["previousConfigHash"]), (new, common["configHash"])):
        if record is not None and (record["configHash"] != expected_hash or not _wait_scope_matches(record, common)):
            raise _AgentError("GUARD_TRANSFER_CONFLICT", unconfirmed=True)
    if new is not None and (new.get("guardRefreshFrom") != common["previousArmId"]
                            or new.get("guardRefreshPreviousConfigHash") != common["previousConfigHash"]):
        raise _AgentError("GUARD_TRANSFER_CONFLICT", unconfirmed=True)
    if old and old.get("guardRefreshTo") and old["guardRefreshTo"] != common["armId"]:
        raise _AgentError("GUARD_TRANSFER_CONFLICT", unconfirmed=True)
    return old_path, new_path, old, new


def _guard_prepare_status(record):
    phase = record.get("guardRefreshPhase", record["state"])
    return {**_record_status({**record, "state": phase}),
            ("guardAdopted" if phase == "started" else "guardReplaced"): True,
            "cancelToken": record["guardRefreshToken"]}


def _guard_abort_record(common, new, state_root, path, launcher):
    if new is None:
        new = _base_record({**common, "idleSeconds": 1}, {})
    new.update(state="cancelled", retryFinished=True, guardRefreshAborted=True,
               guardRefreshFrom=common["previousArmId"], guardRefreshPreviousConfigHash=common["previousConfigHash"])
    new.pop("guardRefreshPending", None)
    _write_json(path, state_root, new, launcher)
    return new


def _guard_attempt(old, state_root, launcher):
    """Validate the supervisor receipt and current process identity under the task lock."""
    key = old.get("processKey")
    attempt = old.get("attemptArmId")
    attempt_hash = old.get("attemptConfigHash", old["configHash"])
    if (not attempt or not _valid_process_identity(key) or key["pid"] != old.get("pid")
            or old["launchRequest"].get("useSupervisor") is not True):
        return None
    try:
        launch = launcher._inspect_existing_attempt(state_root, old["taskId"], attempt, attempt_hash)
        if (not launch or launch.get("status") != "started" or launch.get("processKey") != key
                or launch.get("pid") != old["pid"] or launch.get("startedAt") != old["startedAt"]):
            return None
        identity = _probe_process_identity(key)
        exit_code = _read_exit_code(old, state_root, launcher)
        if identity == "alive" and exit_code is None:
            return ("live", None)
        if identity == "missing" and type(exit_code) is int:
            return ("exited", exit_code)
    except (launcher._LaunchError, _AgentError):
        pass
    return None


def _guard_idle(launcher, launch_request, hosts, tasks):
    try:
        candidate = {**launch_request, "gpuDevices": [{"deviceId": "GPU 0", "uuid": "GPU-server-waiter"}]}
        request = launcher._validate_request(candidate)
        return launcher._scan_for_registered_process(launcher._probe(), request, hosts, tasks) is None
    except (launcher._LaunchError, _AgentError):
        return False


def refresh_server_wait_guard(request, launcher):
    """Reserve a replacement arm and fence the old worker until the registry decision is known."""
    deadline = _monotonic() + MANAGER_BUDGET_SECONDS
    common = _validate_manager_request(request)
    hosts, tasks = _canonical_roots(launcher, common["hostAllowedRoots"], common["taskAllowedDirectories"])
    unavailable = _status(state="blocked", arm_id=common["armId"], config_hash=common["configHash"],
                          required_idle=common["idleSeconds"], error_code="GUARD_REFRESH_UNAVAILABLE")
    state_root = _state_directory(hosts[0], launcher, create=common["allowIdleReplacement"], state_dir=common.get("stateDir"))
    if state_root is None:
        return unavailable

    control = _acquire_file_lock(_control_lock_path(state_root, common["taskId"]), launcher, deadline=deadline)
    try:
        old_path, new_path, old, new = _guard_pair(common, state_root, launcher)
        if new and new.get("guardRefreshAborted"):
            if old and old.get("guardRefreshTo") == common["armId"]:
                raise _AgentError("GUARD_TRANSFER_CONFLICT", unconfirmed=True)
            return unavailable
        if old and old.get("guardRefreshTo") == common["armId"]:
            if not new or not new.get("guardRefreshToken") or new["guardRefreshToken"] != old.get("cancelToken"):
                raise _AgentError("GUARD_TRANSFER_CONFLICT", unconfirmed=True)
            # A replay is authenticated by the persisted pair. The entry script and
            # other launch prerequisites may have changed since the first prepare.
            return _guard_prepare_status(new)
        if new and not new.get("guardRefreshPending"):
            raise _AgentError("GUARD_TRANSFER_CONFLICT", unconfirmed=True)

        def refuse():
            # A partially written reservation is inert. Fence delayed retries as well.
            if new is not None:
                _guard_abort_record(common, new, state_root, new_path, launcher)
            return unavailable

        # Only a new reservation requires volatile launch validation.
        if getattr(launcher, "_lightweight", False):
            return refuse()
        try:
            launch_request = _validate_launch_request(launcher, common)
        except _AgentError:
            return refuse()
        if launch_request.get("useSupervisor") is not True:
            return refuse()
        launch_request["stateDir"] = state_root

        excluded_keys = {_job_key(common["taskId"], arm) for arm in (common["previousArmId"], common["armId"])}
        if _other_active_arm(common, excluded_keys, state_root, launcher, deadline):
            return refuse()
        missing = old is None
        if missing:
            if not common["allowIdleReplacement"] or common.get("legacyTaskId"):
                return refuse()
            old = _base_record({**common, "armId": common["previousArmId"],
                                "configHash": common["previousConfigHash"]}, {})
        elif old.get("guardRefreshPending"):
            return refuse()
        elif old["state"] not in {"started", "cancelled"} and old["launchRequest"]:
            # Starting may have published a receipt before its worker could record PID.
            outcome = _reconcile_saved_attempt(old, state_root, launcher)
            if outcome in {"ambiguous", "config_mismatch"} or (old["state"] == "starting" and outcome == "absent"):
                return refuse()

        attempt = _guard_attempt(old, state_root, launcher) if old["state"] == "started" else None
        adopt = attempt is not None and (attempt[0] == "live" or not common["rearmFinished"])
        if adopt and attempt[0] != "live" and not common["allowIdleReplacement"]:
            return refuse()
        if not adopt:
            if not common["allowIdleReplacement"] or (old["state"] == "started" and not attempt):
                return refuse()
            if not _guard_idle(launcher, launch_request, hosts, tasks):
                return refuse()
        count = old.get("retryCount", 0)
        if type(count) is not int or not 0 <= count <= 100:
            return refuse()
        if not adopt and not common["rearmFinished"] and count and (
                not common["retryOnExit"] or count > common["maxRetries"]):
            # A queued retry has already consumed part of the budget under the previous policy.
            return refuse()

        # An existing owner keeps its backend. A never-reserved arm has no owner
        # and must negotiate the backend just like the first ENSURE.
        backend, executable = (_select_backend(deadline=deadline, state_root=state_root) if missing
                               else (old.get("backend") or "tmux", None))
        replacement = _base_record(common, launch_request, backend)
        if not adopt or (common["retryOnExit"] and (attempt[0] == "live" or
                (attempt[1] != 0 and count < common["maxRetries"]))):
            # Do not retire an existing guard when we already know its replacement
            # cannot start. Spawn can still fail later, so resolution also needs an ACK.
            try:
                if backend == "systemd_run" and not executable:
                    executable = _check_systemd_run(deadline=deadline, state_root=state_root)
                    if not executable:
                        return refuse()
                _ensure_waiter_backend(replacement, state_root, launcher, deadline, executable)
            except _AgentError:
                return refuse()
        replacement.update(guardRefreshFrom=old["armId"], guardRefreshPreviousConfigHash=old["configHash"],
                           guardRefreshPending=True, guardRefreshToken=str(uuid.uuid4()),
                           lastCheckedAt=_iso_now(), queueOrder=old.get("queueOrder", time.time_ns()))
        if adopt:
            replacement.update(state="started", processKey=old["processKey"], pid=old["pid"], startedAt=old["startedAt"],
                               attemptArmId=old["attemptArmId"], attemptConfigHash=old.get("attemptConfigHash", old["configHash"]),
                               exitCode=attempt[1], retryCount=count, guardRefreshPhase="started", retryFinished=True,
                               selectedDeviceId=old.get("selectedDeviceId"), selectedDeviceIds=old.get("selectedDeviceIds", []),
                               message="The server is tracking the existing training attempt.")
        else:
            # While the registry decision is outstanding, neither the old nor new waiting arm may launch.
            replacement.update(state="cancelled", guardRefreshPhase="waiting", retryFinished=True)
            if not common["rearmFinished"]:
                for field in ("retryCount", "nextRetryAtEpoch", "previousPid", "previousProcessKey",
                              "previousStartedAt", "previousAttemptArmId", "previousExitCode"):
                    if field in old:
                        replacement[field] = old[field]
        _write_json(new_path, state_root, replacement, launcher)
        if old["state"] == "started":
            old["cancelRestore"] = {"retryFinished": old.get("retryFinished", False)}
            old["retryFinished"] = True
        else:
            _mark_cancelled(old, missing=missing)
        old.update(guardRefreshTo=replacement["armId"], cancelToken=replacement["guardRefreshToken"])
        _write_json(old_path, state_root, old, launcher)
        return _guard_prepare_status(replacement)
    finally:
        _release_file_lock(control)


def _restore_record(record, path, state_root, launcher):
    previous = record.pop("cancelRestore")
    if previous is None:
        os.unlink(path)
        launcher._fsync_directory(state_root)
        return None
    token = record.pop("cancelToken")
    record.update(previous)
    record["restoredToken"] = token
    record.pop("guardRefreshTo", None)
    if _needs_waiter(record) or _watcher_repairable(record):
        record["restorePending"] = True
    _write_json(path, state_root, record, launcher)
    return record


def _restore_acknowledgment(common, record):
    # This is an operation acknowledgment; a restored record may itself be failed.
    if record is None:
        status = _missing_status(common["armId"], common["configHash"])
    else:
        status = _record_status(record)
        if status["state"] == "failed":
            status["state"] = "blocked"
        status.update(errorCode=None)
        status.pop("errorParams", None)
    return {**status, "restoreAcknowledged": True}


def _cancel_fence(common, state_root, launcher, *, create=False):
    """An aborted cancellation token can never cancel this arm again, even if
    its request arrives after restoration or before the arm has been reserved."""
    token = common.get("cancelToken")
    if token is None:
        return False
    key = hashlib.sha256((_job_key(common["taskId"], common["armId"]) + "\0" + token).encode("ascii")).hexdigest()
    path = os.path.join(state_root, ".server-cancel-aborted-" + key + ".json")
    identity = {field: common[field] for field in ("taskId", "armId", "configHash", "cancelToken",
                                                    "hostAllowedRoots", "taskAllowedDirectories")}
    saved = _read_json(path, launcher)
    if saved is not None:
        if saved != identity:
            raise _AgentError("STATE_FILE_INVALID", unconfirmed=True)
        return True
    if create:
        _write_json(path, state_root, identity, launcher)
        return True
    return False


def _guard_resolution_watcher(record, path, state_root, launcher):
    if record is not None and _watching_process(record):
        # A terminal supervisor receipt settles the guard even if the backend
        # has disappeared since prepare. No retry worker is needed for this exit.
        try:
            exit_code = _read_exit_code(record, state_root, launcher)
        except _AgentError:
            exit_code = None
        if (type(exit_code) is int and (exit_code == 0 or not _can_retry_again(record))
                and _probe_process_identity(record.get("processKey")) == "missing"):
            if not _settle_started(record, state_root, launcher):
                record["watcherPendingUntilEpoch"] = None
                _write_json(path, state_root, record, launcher)
    if record is None or not _guard_needs_watcher(record):
        if record is not None and record.get("errorCode") in {"LAUNCH_OUTCOME_AMBIGUOUS", "WAITER_RECONCILIATION_REQUIRED"}:
            return {"unconfirmed": True}
        return {"watcherNotNeeded": True}
    changed = not record.get("restorePending")
    record["restorePending"] = True
    if (record.get("errorCode") in _WATCHER_FAILURE_CODES
            and (record.get("watcherRepairDisabled") or record.get("watcherRepairCount", 0) >= MAX_WATCHER_REPAIRS)
            and time.time() >= record.get("nextWatcherRepairAtEpoch", 0)):
        record.update(watcherRepairDisabled=False, watcherRepairCount=0, nextWatcherRepairAtEpoch=0)
        _watcher_problem(record, "SERVER_WAITER_LOST", "The guard's server waiter requires repair.")
        changed = True
    if changed:
        _write_json(path, state_root, record, launcher)
    return {"restorePending": True}


def resolve_server_wait_guard(request, launcher):
    """Idempotently finalize or abort a reserved transfer using the committed registry decision."""
    deadline = _monotonic() + MANAGER_BUDGET_SECONDS
    common = _validate_manager_request(request)
    hosts, _tasks = _canonical_roots(launcher, common["hostAllowedRoots"], common["taskAllowedDirectories"])
    state_root = _state_directory(hosts[0], launcher, create=not common["commit"], state_dir=common.get("stateDir"))
    if state_root is None:
        raise _AgentError("GUARD_TRANSFER_CONFLICT", unconfirmed=True)
    control = _acquire_file_lock(_control_lock_path(state_root, common["taskId"]), launcher, deadline=deadline)
    try:
        old_path, new_path, old, new = _guard_pair(common, state_root, launcher)
        if common["commit"]:
            if (old is None or new is None or new.get("guardRefreshAborted")
                    or old.get("guardRefreshTo") != new["armId"] or old.get("cancelToken") != new.get("guardRefreshToken")):
                raise _AgentError("GUARD_TRANSFER_CONFLICT", unconfirmed=True)
            if new.pop("guardRefreshPending", None):
                new["state"] = new["guardRefreshPhase"]
                new["retryFinished"] = False
                if _needs_waiter(new):
                    # ENSURE repairs this reserved arm using the updated worker bundle.
                    new["restorePending"] = True
                    _watcher_problem(new, "SERVER_WAITER_LOST", "The replacement server waiter is ready to start.")
                _write_json(new_path, state_root, new, launcher)
            watcher = _guard_resolution_watcher(new, new_path, state_root, launcher)
            status = _record_status(new)
            status.pop("restorePending", None)
            return {**status, "guardResolved": True, **watcher}
        if new is not None and not (new.get("guardRefreshPending") or new.get("guardRefreshAborted")):
            raise _AgentError("GUARD_TRANSFER_CONFLICT", unconfirmed=True)
        # Install a tombstone before reviving the original. A delayed transfer cannot win after abort.
        new = _guard_abort_record(common, new, state_root, new_path, launcher)
        if old and old.get("guardRefreshTo") == common["armId"]:
            if old.get("cancelToken") != new.get("guardRefreshToken"):
                raise _AgentError("GUARD_TRANSFER_CONFLICT", unconfirmed=True)
            old = _restore_record(old, old_path, state_root, launcher)
        return {**_record_status(new), "guardResolved": True,
                **_guard_resolution_watcher(old, old_path, state_root, launcher)}
    finally:
        _release_file_lock(control)


def restore_server_wait(request, launcher):
    deadline = _monotonic() + MANAGER_BUDGET_SECONDS
    common = _validate_manager_request(request)
    hosts, _tasks = _canonical_roots(launcher, common["hostAllowedRoots"], common["taskAllowedDirectories"])
    state_root = _state_directory(hosts[0], launcher, create=True, state_dir=common.get("stateDir"))
    control = _acquire_file_lock(_control_lock_path(state_root, common["taskId"]), launcher, deadline=deadline)
    try:
        job_key = _job_key(common["taskId"], common["armId"])
        path = _job_path(state_root, job_key)
        record = _read_wait_record(path, job_key, launcher)
        if record is not None and (record["configHash"] != common["configHash"] or not _wait_scope_matches(record, common)):
            return _configured_status(common, record)
        # Fence the caller's operation before acknowledging either a restoration
        # or a request that has not reached this host yet. A delayed CANCEL must
        # not undo an aborted registry save.
        _cancel_fence(common, state_root, launcher, create=True)
        if record is None:
            return _restore_acknowledgment(common, None)
        if record.get("restoredToken") == common["cancelToken"] and record["state"] != "cancelled":
            return _restore_acknowledgment(common, record)
        if record.get("guardRefreshPending") or record.get("guardRefreshTo"):
            return _record_status(record)
        if record["state"] != "cancelled":
            # This cancellation had no effect on the existing wait. Its token is
            # now fenced, so the original wait can safely continue.
            return _restore_acknowledgment(common, record)
        if record.get("cancelToken") != common["cancelToken"]:
            return _record_status(record)
        record = _restore_record(record, path, state_root, launcher)
        return _restore_acknowledgment(common, record)
    finally:
        _release_file_lock(control)


def _idle_scope_migration_allowed(common, record, missing, state_root, launcher, hosts, tasks, deadline):
    if getattr(launcher, "_lightweight", False):
        return False
    try:
        # The old registration supplies the process identities to scan. Its
        # entry script can already be missing when the user edits that scope.
        launch_request = _validate_launch_request(launcher, common, require_launchable=False)
        if _other_active_arm(common, {record["jobKey"]}, state_root, launcher, deadline):
            return False
        if not missing and record["state"] != "cancelled" and record["launchRequest"]:
            if record.get("errorCode") in {"LAUNCH_OUTCOME_AMBIGUOUS", "WAITER_RECONCILIATION_REQUIRED"}:
                return False
            outcome = _reconcile_saved_attempt(record, state_root, launcher)
            if outcome in {"ambiguous", "config_mismatch"} or (record["state"] == "starting" and outcome == "absent"):
                return False
            if common.get("preserveAttempt") and (outcome != "absent" or record.get("retryCount", 0)
                                                   or record.get("previousStartedAt")):
                return False
        if _has_started(record):
            if common.get("preserveAttempt"):
                return False
            attempt = _guard_attempt(record, state_root, launcher)
            if attempt is None or attempt[0] != "exited":
                return False
        return _guard_idle(launcher, launch_request, hosts, tasks)
    except _AgentError:
        return False


def _cancel_server_wait(common, launcher, deadline):
    _remaining(deadline, 1)
    hosts, tasks = _canonical_roots(
        launcher, common["hostAllowedRoots"], common["taskAllowedDirectories"])
    legacy_task_id = common.get("legacyTaskId")
    state_root = _state_directory(hosts[0], launcher, create=not legacy_task_id, state_dir=common.get("stateDir"))
    if state_root is None:
        if common.get("requireIdle"):
            return _status(state="blocked", arm_id=common["armId"], config_hash=common["configHash"],
                           error_code="GUARD_REFRESH_UNAVAILABLE")
        return _missing_status(common["armId"], common["configHash"])
    control_fd = _acquire_file_lock(_control_lock_path(state_root, common["taskId"]), launcher, deadline=deadline)
    try:
        job_key = _job_key(common["taskId"], common["armId"])
        path = _job_path(state_root, job_key)
        record = _read_wait_record(path, job_key, launcher)
        missing = record is None
        if missing:
            if legacy_task_id:
                # Legacy IDs can address existing records, but cannot reserve a new waiter.
                if common.get("requireIdle"):
                    return _status(state="blocked", arm_id=common["armId"], config_hash=common["configHash"],
                                   error_code="GUARD_REFRESH_UNAVAILABLE")
                return _missing_status(common["armId"], common["configHash"])
            # Fence an ensure that has resolved this directory but has yet to reserve its worker.
            record = _base_record({**common, "idleSeconds": 1}, {})
        if record["configHash"] != common["configHash"] or ((legacy_task_id or common.get("cancelToken")) and not _wait_scope_matches(record, common)):
            return _configured_status(common, record)
        if _cancel_fence(common, state_root, launcher):
            return _record_status(record, unconfirmed=True, error_code="SERVER_WAIT_CANCEL_ABORTED")
        if record.get("guardRefreshPending") or record.get("guardRefreshTo"):
            return _record_status(record, unconfirmed=True, error_code="GUARD_TRANSFER_PENDING")
        if record["state"] == "cancelled":
            if common.get("cancelToken") and record.get("cancelToken") == common["cancelToken"]:
                return {**_record_status(record), "cancelToken": common["cancelToken"]}
            if common.get("requireIdle"):
                # Another cancellation may be awaiting compensation. It cannot
                # establish ownership of an idle scope migration for this token.
                return _record_status(record, unconfirmed=True, error_code="SERVER_WAIT_CANCEL_CONFLICT")
            return _record_status(record)
        if common.get("requireIdle") and not _idle_scope_migration_allowed(common, record, missing, state_root,
                                                                           launcher, hosts, tasks, deadline):
            return _status(state="blocked", arm_id=common["armId"], config_hash=common["configHash"],
                           error_code="GUARD_REFRESH_UNAVAILABLE")
        starting = record["state"] == "starting"
        if starting:
            _reconcile_starting(record, state_root, launcher)
        if record["state"] == "started" and not _watching_process(record):
            if starting:
                _write_json(path, state_root, record, launcher)
            return _record_status(record)
        active = not missing and (_needs_waiter(record) or _watcher_repairable(record)
                                  or bool(record.get("watcherPendingUntilEpoch")))
        _mark_cancelled(record, missing=missing, cancel_token=common.get("cancelToken"))
        _write_json(path, state_root, record, launcher)
        return {**_record_status(record), "cancelToken": record["cancelToken"],
                **({"cancelledWait": True} if active else {})}
    finally:
        _release_file_lock(control_fd)


def cancel_server_wait(request, launcher):
    common = _validate_manager_request(request)
    return _cancel_server_wait(common, launcher, _monotonic() + MANAGER_BUDGET_SECONDS)


def cancel_server_waits(request, launcher):
    if (not isinstance(request, dict) or type(request.get("version")) is not int or request["version"] != VERSION
            or request.get("sourceId") is not None):
        raise _AgentError("INVALID_REQUEST")
    _strict_string(request.get("requestId"))
    items = request.get("items")
    if not isinstance(items, list) or not 1 <= len(items) <= MAX_BATCH_CANCEL_ITEMS:
        raise _AgentError("INVALID_REQUEST")
    task_ids = [item.get("taskId") for item in items if isinstance(item, dict) and isinstance(item.get("taskId"), str)]
    if len(task_ids) != len(set(task_ids)):
        raise _AgentError("INVALID_REQUEST")

    batch_deadline = _monotonic() + min(25, MANAGER_BUDGET_SECONDS + len(items) * 0.2)
    results = []
    for item in items:
        item = item if isinstance(item, dict) else {}
        task_id = item.get("taskId")
        task_id = task_id if isinstance(task_id, str) and len(task_id) <= 1024 else ""
        arm_id = item.get("armId")
        arm_id = arm_id if isinstance(arm_id, str) and len(arm_id) <= 128 else ""
        identity = {"armId": arm_id.encode("utf-8", "replace").decode("utf-8"), "configHash": item.get("configHash")}
        try:
            if item.get("op", "cancel_server_wait") != "cancel_server_wait":
                raise _AgentError("INVALID_REQUEST")
            common = _validate_manager_request({**item, "op": "cancel_server_wait"})
            identity = common
            # Give each item's control lock a bounded wait within the shared budget.
            deadline = min(batch_deadline, _monotonic() + MANAGER_BUDGET_SECONDS)
            result = _cancel_server_wait(common, launcher, deadline)
        except _AgentError as exc:
            result = _failure_payload(identity, exc)
        except Exception as exc:
            code = "STATE_DISK_SPACE_LOW" if _storage_exhausted(exc) else "AGENT_INTERNAL_ERROR"
            result = _failure_payload(identity, _AgentError(code))
        if result["state"] == "failed":
            result["unconfirmed"] = True
        results.append({"taskId": task_id.encode("utf-8", "replace").decode("utf-8"), **result})
    return {"ok": True, "results": results}


def _gpu_number(text):
    if not isinstance(text, str) or not text.isdecimal():
        return None
    value = int(text)
    return value if 0 <= value <= 4095 else None


def _gpu_metric(text):
    if not isinstance(text, str):
        return None
    normalized = text.strip()
    if not normalized or _MISSING_GPU_VALUE.fullmatch(normalized):
        return None
    try:
        value = float(normalized)
    except ValueError:
        return None
    if not math.isfinite(value) or value < 0:
        return None
    return value


def _parse_gpu_csv(csv_text, max_utilization, max_memory_mib, min_free_memory_mib=None):
    if not isinstance(csv_text, str) or len(csv_text) > MAX_GPU_CSV_BYTES:
        return None
    devices = {}
    seen_indexes = set()
    try:
        rows = csv.reader(io.StringIO(csv_text, newline=""))
        for row in rows:
            if not row or all(not value.strip() for value in row):
                continue
            if len(row) not in (5, 6) or (min_free_memory_mib and len(row) != 6):
                return None
            index = _gpu_number(row[0].strip())
            gpu_uuid = row[1].strip()
            utilization = _gpu_metric(row[2])
            used = _gpu_metric(row[3])
            total = _gpu_metric(row[4])
            free = _gpu_metric(row[5]) if min_free_memory_mib else None
            if (index is None or not _GPU_UUID.fullmatch(gpu_uuid)
                    or gpu_uuid in devices or index in seen_indexes):
                return None
            seen_indexes.add(index)
            unavailable = (
                utilization is None
                or used is None
                or total is None
                or utilization > 100
                or total <= 0
                or used > total
                or (min_free_memory_mib is not None and free is None)
            )
            devices[gpu_uuid] = {
                "uuid": gpu_uuid,
                "index": index,
                "deviceId": "GPU " + str(index),
                "unavailable": unavailable,
                "idle": (
                    not unavailable
                    and utilization <= max_utilization
                    and (free >= min_free_memory_mib if min_free_memory_mib else used <= max_memory_mib)
                ),
            }
    except (csv.Error, UnicodeError, ValueError):
        return None
    return devices if devices else None


def _new_idle_state():
    return {"idleSince": {}, "indexes": {}, "lastSample": None, "lastCheckedAt": None}


def _reset_idle_state(idle_state, now):
    idle_state["idleSince"] = {}
    idle_state["indexes"] = {}
    idle_state["lastSample"] = now


def _update_idle_timers(csv_text, max_utilization, max_memory_mib, now, idle_state, min_free_memory_mib=None):
    devices = _parse_gpu_csv(csv_text, max_utilization, max_memory_mib, min_free_memory_mib)
    prior_sample = idle_state.get("lastSample")
    if devices is None or (
        prior_sample is not None
        and (now - prior_sample <= 0 or now - prior_sample > IDLE_GAP_SECONDS)
    ):
        _reset_idle_state(idle_state, now if devices is not None else None)
        if devices is None:
            idle_state["lastCheckedAt"] = _iso_now()
            return []

    current_uuids = set(devices)
    idle_state["idleSince"] = {
        gpu_uuid: since
        for gpu_uuid, since in idle_state.get("idleSince", {}).items()
        if gpu_uuid in current_uuids
    }
    idle_state["indexes"] = {
        gpu_uuid: index
        for gpu_uuid, index in idle_state.get("indexes", {}).items()
        if gpu_uuid in current_uuids
    }
    candidates = []
    for gpu_uuid, device in devices.items():
        previous_index = idle_state["indexes"].get(gpu_uuid)
        if previous_index is not None and previous_index != device["index"]:
            idle_state["idleSince"].pop(gpu_uuid, None)
        idle_state["indexes"][gpu_uuid] = device["index"]
        if device["unavailable"] or not device["idle"]:
            idle_state["idleSince"].pop(gpu_uuid, None)
            continue
        since = idle_state["idleSince"].setdefault(gpu_uuid, now)
        elapsed = max(0, int(now - since))
        candidates.append({
            "uuid": gpu_uuid,
            "index": device["index"],
            "deviceId": device["deviceId"],
            "elapsedSeconds": elapsed,
        })
    idle_state["lastSample"] = now
    idle_state["lastCheckedAt"] = _iso_now()
    return sorted(candidates, key=lambda item: (-item["elapsedSeconds"], item["index"]))


def _best_candidate(candidates):
    return candidates[0] if candidates else None


def _select_candidates(candidates, required_count):
    """Select top N deterministic idle candidates; returns (selected_list, effective_elapsed_seconds)."""
    count = max(1, int(required_count or 1))
    if len(candidates) < count:
        return [], 0
    chosen = candidates[:count]
    # All N GPUs must be simultaneously idle for requiredIdleSeconds -> bottleneck is the min elapsed among top N.
    effective_elapsed = min(item["elapsedSeconds"] for item in chosen)
    return chosen, effective_elapsed


def _reset_candidate_idle_state(idle_state, candidate_or_list):
    items = candidate_or_list if isinstance(candidate_or_list, list) else [candidate_or_list]
    for candidate in items:
        gpu_uuid = candidate["uuid"]
        idle_state.get("idleSince", {}).pop(gpu_uuid, None)
        idle_state.get("indexes", {}).pop(gpu_uuid, None)


def _set_progress(record, selected, state=None, message=None, error_code=None, error_params=None, elapsed_override=None):
    record["lastCheckedAt"] = _iso_now()
    items = selected if isinstance(selected, list) else ([selected] if selected else [])
    if not items:
        record["idleElapsedSeconds"] = 0
        record["selectedDeviceId"] = None
        record["selectedDeviceIds"] = []
        record["state"] = state or "waiting"
        record["errorCode"] = error_code
        record["errorParams"] = error_params
        record["message"] = message or "No eligible GPU is currently idle."
    else:
        elapsed = elapsed_override if elapsed_override is not None else min(c["elapsedSeconds"] for c in items)
        record["idleElapsedSeconds"] = elapsed
        record["selectedDeviceId"] = items[0]["deviceId"]
        record["selectedDeviceIds"] = [c["deviceId"] for c in items]
        record["state"] = state or ("countdown" if elapsed > 0 else "waiting")
        record["errorCode"] = error_code
        record["errorParams"] = error_params
        record["message"] = message or "Timing continuous GPU idle state."


def _restrict_gpu_candidates(candidates, launch_resources, *, state_root=None, launcher=None):
    filtered = list(candidates)
    allowed = launch_resources.get("gpuDeviceIds")
    if isinstance(allowed, list) and allowed:
        permitted = set(allowed)
        filtered = [c for c in filtered if c["deviceId"] in permitted]
    excluded = launch_resources.get("gpuExcludeIds")
    if isinstance(excluded, list) and excluded:
        denied = set(excluded)
        filtered = [c for c in filtered if c["deviceId"] not in denied]
    # Host-level FIFO coordination: exclude GPUs that already have an exclusive lock held
    # by a launching/warming-up task so multiple waiters never race on the same card.
    if launcher is not None and not launch_resources.get("gpuSharing") and hasattr(launcher, "_is_gpu_locked"):
        lock_dirs = launcher._gpu_lock_directories(state_root)
        filtered = [candidate for candidate in filtered
                    if not any(launcher._is_gpu_locked(directory, candidate["uuid"]) for directory in lock_dirs)]
    return filtered


def _reserve_fifo_candidates(predecessors, csv_text, now, state_root, launcher):
    reserved = set()
    for earlier in predecessors:
        resources = earlier["launchRequest"]
        threshold = resources.get("minFreeMemoryMiB")
        candidates = _update_idle_timers(
            csv_text, resources["maxUtilizationPercent"], resources["maxMemoryMiB"],
            now, _new_idle_state(), threshold,
        )
        eligible = _restrict_gpu_candidates(candidates, resources, state_root=state_root, launcher=launcher)
        if resources.get("gpuSharing"):
            lock_roots = launcher._gpu_lock_directories(state_root)
            eligible = [c for c in eligible if launcher._sharing_candidate_allowed(lock_roots, resources, c["uuid"])]
        eligible = [c for c in eligible if c["uuid"] not in reserved]
        # Keep the older waiter's current selection when it is still eligible.
        selected = earlier.get("selectedDeviceIds") or []
        eligible.sort(key=lambda item: (item["deviceId"] not in selected, item["index"]))
        chosen, _ = _select_candidates(eligible, earlier.get("requiredGpuCount", 1))
        reserved.update(c["uuid"] for c in chosen)
    return reserved


def _chosen_launch_request(record, candidate_or_list):
    items = candidate_or_list if isinstance(candidate_or_list, list) else [candidate_or_list]
    launch_request = copy.deepcopy(record["launchRequest"])
    launch_request["armId"] = record.get("attemptArmId", launch_request["armId"])
    launch_request["gpuDevices"] = [
        {"deviceId": c["deviceId"], "uuid": c["uuid"]}
        for c in items
    ]
    return launch_request


def _launch_candidate(record, path, state_root, launcher, candidate_or_list):
    items = candidate_or_list if isinstance(candidate_or_list, list) else [candidate_or_list]
    elapsed = min(c["elapsedSeconds"] for c in items)
    record["state"] = "starting"
    record["selectedDeviceId"] = items[0]["deviceId"]
    record["selectedDeviceIds"] = [c["deviceId"] for c in items]
    record["idleElapsedSeconds"] = elapsed
    record["lastCheckedAt"] = _iso_now()
    record["errorCode"] = None
    record["errorParams"] = None
    record["message"] = "Selected GPU(s) ready; starting the registered task."
    _write_json(path, state_root, record, launcher)
    try:
        result = launcher.launch_task(_chosen_launch_request(record, items))
    except launcher._LaunchError as exc:
        result = {"status": "failed", "errorCode": exc.error_code}
    except Exception:
        _diagnostic(state_root, record.get("backend"), "launch", record["sessionName"], 0, "unexpected-error")
        result = {"status": "failed", "errorCode": "UNKNOWN_LAUNCH_RESULT"}
    status_value = result.get("status") if isinstance(result, dict) else None
    if status_value == "started":
        pid = result.get("pid")
        started_at = result.get("startedAt")
        if type(pid) is not int or pid <= 0 or not _valid_iso(started_at):
            status_value = "failed"
            result = {"status": "failed", "errorCode": "UNKNOWN_LAUNCH_RESULT"}
        else:
            record["state"] = "started"
            record["pid"] = pid
            record["startedAt"] = started_at
            record["processKey"] = result.get("processKey")
            record["lastCheckedAt"] = _iso_now()
            record["errorCode"] = None
            record["errorParams"] = None
            record["message"] = "The registered task was started."
            _write_json(path, state_root, record, launcher)
            return not record.get("retryOnExit", False)
    if status_value in {"busy", "already_running"}:
        record["state"] = "blocked" if status_value == "already_running" else "waiting"
        record["idleElapsedSeconds"] = 0
        record["selectedDeviceId"] = None
        record["selectedDeviceIds"] = []
        record["errorCode"] = None if status_value == "busy" else "TASK_ALREADY_RUNNING"
        record["errorParams"] = None
        record["message"] = (
            "The launch was busy; idle timers will recount."
            if status_value == "busy"
            else "A registered task process is already running."
        )
        _write_json(path, state_root, record, launcher)
        return False
    code = result.get("errorCode") if isinstance(result, dict) else None
    if code == "STATE_DISK_SPACE_LOW":
        _set_progress(record, None, state="waiting", error_code=code, message="The state directory is low on space.")
        _write_json(path, state_root, record, launcher)
        return False
    if code in {None, "UNKNOWN_LAUNCH_RESULT", "LAUNCH_OUTCOME_AMBIGUOUS", "LAUNCH_INTERNAL_ERROR"}:
        _mark_ambiguous(record)
        _write_json(path, state_root, record, launcher)
        return True
    _set_terminal(
        record,
        "failed",
        error_code=code,
        message="The registered task launch failed.",
    )
    if record.get("retryOnExit") and code not in {"CONFIG_CHANGED", "RUNTIME_DIRECTORY_INVALID"}:
        if _can_retry_again(record):
            _prepare_retry(record, idle_state=None)
            _write_json(path, state_root, record, launcher)
            return False
        _mark_max_retries_exceeded(record)
    _write_json(path, state_root, record, launcher)
    return True


def _has_started(record):
    return type(record.get("pid")) is int and record["pid"] > 0 and _valid_iso(record.get("startedAt"))


def _watching_process(record):
    return record.get("state") == "started" and record.get("retryOnExit") is True and not record.get("retryFinished")


def _valid_process_identity(key):
    return (isinstance(key, dict) and type(key.get("pid")) is int and key["pid"] > 0
            and isinstance(key.get("hostBootId"), str) and re.fullmatch(r"[a-zA-Z0-9-]{1,128}", key["hostBootId"]) is not None
            and isinstance(key.get("startTicks"), str) and re.fullmatch(r"[0-9]{1,32}", key["startTicks"]) is not None)


def _read_boot_id(proc_root="/proc"):
    with open(os.path.join(proc_root, "sys/kernel/random/boot_id"), encoding="ascii") as stream:
        return stream.read(128).strip()


def _process_stat(pid, proc_root):
    with open(os.path.join(proc_root, str(pid), "stat"), encoding="ascii") as stream:
        data = stream.read(4096)
    fields = data[data.rfind(")") + 2:].split()
    return fields[0], fields[19]


def _current_process_identity(pid):
    try:
        state, start_ticks = _process_stat(pid, "/proc")
        key = {"pid": pid, "hostBootId": _read_boot_id(), "startTicks": start_ticks}
        if state not in {"Z", "X", "x"} and _valid_process_identity(key):
            return key
    except (OSError, ValueError, IndexError):
        pass
    return None


def _probe_process_identity(key, proc_root="/proc"):
    if not _valid_process_identity(key):
        return "unknown"
    try:
        boot_id = _read_boot_id(proc_root)
        if not boot_id:
            return "unknown"
    except (OSError, ValueError):
        return "unknown"
    if boot_id != key["hostBootId"]:
        return "missing"
    try:
        state, ticks = _process_stat(key["pid"], proc_root)
        return "alive" if state not in {"Z", "X", "x"} and ticks == key["startTicks"] else "missing"
    except (FileNotFoundError, ProcessLookupError):
        return "missing"
    except (OSError, ValueError, IndexError):
        return "unknown"


def _process_is_running(key, proc_root="/proc"):
    return bool(_valid_process_identity(key)) and _probe_process_identity(key, proc_root) != "missing"


def _exit_receipt(record, state_root, launcher):
    attempt = record.get("attemptArmId") or record["armId"]
    attempt_hash = record.get("attemptConfigHash", record["configHash"])
    path = os.path.join(state_root, ".exit-" + _job_key(record["taskId"], attempt) + ".json")
    data = _read_json(path, launcher)
    if data is None:
        return None
    if record.get("guardRefreshFrom") and (data.get("version") != VERSION or data.get("configHash") != attempt_hash
                                          or data.get("startedAt") != record.get("startedAt")):
        raise _AgentError("LAUNCH_OUTCOME_AMBIGUOUS")
    if (data.get("version", VERSION) != VERSION or data.get("configHash", attempt_hash) != attempt_hash
            or type(data.get("exitCode")) is not int or type(data.get("pid")) is not int or data["pid"] <= 0
            or (record.get("pid") is not None and data["pid"] != record["pid"])
            or (data.get("startedAt") and record.get("startedAt") and data["startedAt"] != record["startedAt"])):
        raise _AgentError("LAUNCH_OUTCOME_AMBIGUOUS")
    return data


def _read_exit_code(record, state_root, launcher):
    if type(record.get("exitCode")) is int:
        return record["exitCode"]
    exit_receipt = _exit_receipt(record, state_root, launcher)
    return exit_receipt["exitCode"] if exit_receipt is not None else None


def _completion_reported(record, state_root, launcher):
    # The supervisor's exit code always takes precedence over task-written status.
    try:
        exit_code = _read_exit_code(record, state_root, launcher)
    except _AgentError:
        return False
    if exit_code is not None:
        record["exitCode"] = exit_code
        return exit_code == 0
    if getattr(launcher, "_lightweight", False):
        return False
    supervised = record["launchRequest"].get("useSupervisor") is True
    attempt = record.get("attemptArmId") or record["armId"]
    for source in record["launchRequest"].get("sources", []):
        if source.get("kind") != "status_json":
            continue
        opened = launcher._probe().open_readonly(
            source["path"], record["hostAllowedRoots"], record["taskAllowedDirectories"], limit_bytes=256 * 1024)
        if opened.get("status") != "ok":
            continue
        try:
            status = json.loads(opened["data"])
        except (ValueError, TypeError, KeyError):
            continue
        if not isinstance(status, dict):
            continue
        claimed_arm = status.get("attemptArmId") or status.get("armId")
        if claimed_arm is not None and claimed_arm != attempt:
            continue
        pid = status.get("pid")
        if pid is not None and pid != record.get("pid"):
            continue
        if supervised and claimed_arm != attempt:
            if pid is None or not _valid_process_identity(record.get("processKey")):
                continue
            try:
                info = os.stat(opened["resolvedPath"], follow_symlinks=False)
                identity = opened["identity"]
                started = datetime.datetime.fromisoformat(record["startedAt"].replace("Z", "+00:00")).timestamp()
                if (identity != {"dev": str(info.st_dev), "inode": str(info.st_ino)}
                        or info.st_mtime < started or record["processKey"]["hostBootId"] != _read_boot_id()):
                    continue
            except (OSError, TypeError, ValueError, KeyError):
                continue
        step = status.get("global_step")
        limit = status.get("max_steps")
        if type(step) in (int, float) and type(limit) in (int, float) and 0 < limit <= step:
            return True
        if status.get("status") in {"completed", "finished", "succeeded", "success"}:
            return True
    return False


def _can_retry_again(record):
    max_retries = record.get("maxRetries", DEFAULT_MAX_RETRIES)
    return record.get("retryCount", 0) < max_retries


def _mark_max_retries_exceeded(record):
    max_retries = record.get("maxRetries", DEFAULT_MAX_RETRIES)
    record["retryFinished"] = True
    _set_terminal(
        record,
        "failed",
        error_code="MAX_RETRIES_EXCEEDED",
        error_params={"retryCount": record.get("retryCount", 0), "maxRetries": max_retries},
        message=f"Maximum retry count ({max_retries}) reached; automatic retry stopped.",
    )


def _prepare_retry(record, idle_state):
    record["previousPid"] = record.get("pid")
    record["previousProcessKey"] = record.get("processKey")
    record["previousStartedAt"] = record.get("startedAt")
    record["previousAttemptArmId"] = record.get("attemptArmId") or record["armId"]
    record["previousExitCode"] = record.get("exitCode")
    record["attemptArmId"] = str(uuid.uuid4())
    record.pop("attemptConfigHash", None)
    next_count = record.get("retryCount", 0) + 1
    record["retryCount"] = next_count
    base_backoff = record.get("retryBackoffSeconds", 0)
    delay = min(MAX_RETRY_BACKOFF_SECONDS, base_backoff * (2 ** max(0, next_count - 1))) if base_backoff > 0 else 0
    record["nextRetryAtEpoch"] = time.time() + delay if delay > 0 else 0
    record.update(pid=None, processKey=None, startedAt=None, exitCode=None, retryFinished=False, state="waiting")
    record.pop("outcomePendingSinceEpoch", None)
    _set_progress(record, None, message="Task exited before completion; waiting for eligible idle GPU(s).")
    if idle_state is not None:
        _reset_idle_state(idle_state, None)


def _mark_ambiguous(record):
    record["retryFinished"] = True
    record.update(state="started" if _has_started(record) else "failed", errorCode="LAUNCH_OUTCOME_AMBIGUOUS",
                  errorParams=None, message="The training attempt outcome could not be verified. Automatic launch is paused.")


def _settle_started(record, state_root, launcher, idle_state=None):
    key = record.get("processKey")
    has_identity = _valid_process_identity(key) and key["pid"] == record.get("pid")
    if has_identity and _process_is_running(key):
        record.pop("outcomePendingSinceEpoch", None)
        return True
    try:
        exit_code = _read_exit_code(record, state_root, launcher)
        exit_unreadable = False
    except _AgentError:
        exit_code, exit_unreadable = None, True
    if exit_code is not None:
        record["exitCode"] = exit_code
    # Legacy, unsupervised launches had no exit receipt and used process identity and status.
    needs_receipt = record["launchRequest"].get("useSupervisor") is True or exit_unreadable or not has_identity
    if exit_code is None and needs_receipt:
        now = time.time()
        pending = record.get("outcomePendingSinceEpoch")
        if not isinstance(pending, (int, float)) or pending > now:
            record["outcomePendingSinceEpoch"] = pending = now
        if now - pending < EXIT_RECEIPT_GRACE_SECONDS:
            return True
        if now - pending < EXIT_RECEIPT_GRACE_SECONDS + 10 and _supervisor_still_writing(record, state_root, launcher):
            return True
    if record.get("guardRefreshFrom") and not has_identity:
        _mark_ambiguous(record)
        return False
    if exit_code == 0 or (exit_code is None and _completion_reported(record, state_root, launcher)):
        record.pop("outcomePendingSinceEpoch", None)
        record.update(state="started", retryFinished=True, errorCode=None, errorParams=None,
                      message="Task completed; automatic retry has finished.")
        return False
    if exit_code is None and needs_receipt:
        _mark_ambiguous(record)
        return False
    if not _can_retry_again(record):
        _mark_max_retries_exceeded(record)
        return False
    _prepare_retry(record, idle_state)
    return True


def _supervisor_still_writing(record, state_root, launcher):
    attempt = record.get("attemptArmId") or record["armId"]
    _claim, path = launcher._attempt_paths(state_root, record["taskId"], attempt)
    try:
        receipt = _read_json(path, launcher)
    except _AgentError:
        return False
    if not receipt or receipt.get("configHash") != record.get("attemptConfigHash", record["configHash"]):
        return False
    result = receipt.get("result")
    key = receipt.get("supervisorKey")
    return (isinstance(result, dict) and result.get("pid") == record.get("pid")
            and _valid_process_identity(key) and _probe_process_identity(key) != "missing")


def _recover_attempt(record, state_root, launcher):
    phase = record.get("preLossState") or record["state"]
    record.pop("preLossState", None)
    record["lastCheckedAt"] = _iso_now()
    if _has_started(record):
        record.update(state="started", errorCode=None, errorParams=None, message="The registered task was started.")
        return _watching_process(record) and _settle_started(record, state_root, launcher)
    outcome = _reconcile_saved_attempt(record, state_root, launcher)
    if outcome == "config_mismatch":
        _set_terminal(record, "failed", error_code="CONFIG_CHANGED", message="The launch receipt belongs to another configuration.")
        return False
    if outcome == "ambiguous" or (phase == "started" and outcome == "absent"):
        _mark_ambiguous(record)
        return False
    if outcome == "started":
        record.update(errorCode=None, errorParams=None, message="The registered task was started.")
        return _watching_process(record) and _settle_started(record, state_root, launcher)
    if outcome == "failed":
        if not record.get("retryOnExit"):
            return False
        if record["errorCode"] == "STATE_DISK_SPACE_LOW":
            _set_progress(record, None, error_code="STATE_DISK_SPACE_LOW", message="The state directory is low on space.")
        elif not _can_retry_again(record):
            _mark_max_retries_exceeded(record)
            return False
        else:
            _prepare_retry(record, None)
        return True
    _set_progress(record, None, state="waiting", message=_waiting_message(record))
    return True


def _worker_record_current(record, generation):
    return record is not None and (generation is _UNFENCED or record.get("watcherGeneration") == generation)


def _retry_iteration(job_key, state_root, launcher, idle_state, generation=_UNFENCED):
    path = _job_path(state_root, job_key)
    initial = _read_wait_record(path, job_key, launcher)
    if initial is None:
        return False
    control = _acquire_file_lock(_control_lock_path(state_root, initial["taskId"]), launcher)
    try:
        record = _read_wait_record(path, job_key, launcher)
        if not _worker_record_current(record, generation) or record["state"] in {"cancelled", "failed"} or record.get("retryFinished"):
            return False
        if record["state"] != "started":
            return None
        keep_waiting = _settle_started(record, state_root, launcher, idle_state)
        record["lastCheckedAt"] = _iso_now()
        _write_json(path, state_root, record, launcher)
        return keep_waiting
    finally:
        _release_file_lock(control)


def _worker_iteration(
    job_key,
    state_root,
    launcher,
    idle_state,
    *,
    tmux_executable=None,
    generation=_UNFENCED,
):
    path = _job_path(state_root, job_key)
    record = _read_wait_record(path, job_key, launcher)
    if not _worker_record_current(record, generation) or record.get("guardRefreshPending"):
        return False
    if record.get("retryOnExit"):
        retry_result = _retry_iteration(job_key, state_root, launcher, idle_state, generation)
        if retry_result is not None:
            return retry_result
    if record["state"] in _TERMINAL_STATES:
        return False
    if record["state"] == "starting":
        control_fd = _acquire_file_lock(_control_lock_path(state_root, record["taskId"]), launcher)
        try:
            record = _read_wait_record(path, job_key, launcher)
            if not _worker_record_current(record, generation) or record["state"] in _TERMINAL_STATES:
                return False
            if record["state"] == "starting":
                keep_waiting = _recover_attempt(record, state_root, launcher)
                _reset_idle_state(idle_state, None)
                _write_json(path, state_root, record, launcher)
                return keep_waiting
        finally:
            _release_file_lock(control_fd)

    # Enforce retry backoff window if recovering from a prior exit
    next_retry_at = record.get("nextRetryAtEpoch", 0)
    if isinstance(next_retry_at, (int, float)) and next_retry_at > 0 and time.time() < next_retry_at:
        return True

    launch_resources = record["launchRequest"]
    if not launcher._state_disk_ready(state_root):
        control = _acquire_file_lock(_control_lock_path(state_root, record["taskId"]), launcher)
        try:
            record = _read_wait_record(path, job_key, launcher)
            if not _worker_record_current(record, generation) or record["state"] in _TERMINAL_STATES:
                return False
            _reset_idle_state(idle_state, None)
            _set_progress(record, None, state="waiting", error_code="STATE_DISK_SPACE_LOW",
                          message="The state directory is low on free space or inodes.")
            _write_json(path, state_root, record, launcher)
            return True
        finally:
            _release_file_lock(control)
    disk_floor = launch_resources.get("minFreeDiskMiB", 0)
    if disk_floor:
        log_path = next(s["path"] for s in launch_resources["sources"] if s["sourceId"] == launch_resources["launch"]["logSourceId"])
        if shutil.disk_usage(os.path.dirname(log_path)).free < disk_floor * 1024**2:
            control = _acquire_file_lock(_control_lock_path(state_root, record["taskId"]), launcher)
            try:
                record = _read_wait_record(path, job_key, launcher)
                if not _worker_record_current(record, generation) or record["state"] in _TERMINAL_STATES:
                    return False
                _reset_idle_state(idle_state, _monotonic())
                _set_progress(
                    record,
                    None,
                    error_code="DISK_SPACE_LOW",
                    error_params={"minFreeDiskMiB": disk_floor},
                    message=f"Free output disk space is below {disk_floor} MiB.",
                )
                _write_json(path, state_root, record, launcher)
                return True
            finally:
                _release_file_lock(control)

    earlier_records = [
        earlier for earlier in sorted(_queue_records(state_root, launcher), key=_queue_order)
        if _queue_order(earlier) < _queue_order(record)
        and earlier["state"] in {"waiting", "countdown", "starting"}
        and earlier.get("nextRetryAtEpoch", 0) <= time.time()
    ]
    missing_predecessors = {}
    if earlier_records:
        deadline = _monotonic() + 4
        for earlier in earlier_records:
            if _monotonic() >= deadline:
                break
            if _probe_lifetime_lock(state_root, earlier["jobKey"], launcher) != "missing":
                continue
            if earlier.get("watcherPendingUntilEpoch"):
                continue
            observation, _error = _backend_state(earlier, state_root, launcher, deadline, tmux_executable)
            if observation == "missing":
                missing_predecessors[earlier["jobKey"]] = earlier
    predecessors = [earlier for earlier in earlier_records if earlier["jobKey"] not in missing_predecessors]
    include_free = launch_resources.get("minFreeMemoryMiB") or any(
        earlier["launchRequest"].get("minFreeMemoryMiB") for earlier in predecessors)
    query_started = _monotonic()
    try:
        query = (launcher._probe()._query_linux_gpu(include_free=True) if include_free
                 else launcher._probe()._query_linux_gpu())
    except Exception:
        query = {"status": "unavailable", "errorCode": "NVIDIA_SMI_UNAVAILABLE"}
    query_finished = _monotonic()
    query_error_code = None
    query_message = None
    if (query_finished >= query_started
            and isinstance(query, dict) and query.get("status") == "ok"
            and isinstance(query.get("csv"), str)):
        candidates = _update_idle_timers(
            query["csv"],
            launch_request_value(record, "maxUtilizationPercent"),
            launch_request_value(record, "maxMemoryMiB"),
            query_finished,
            idle_state,
            launch_resources.get("minFreeMemoryMiB"),
        )
    else:
        _update_idle_timers("", 0, 0, query_finished, idle_state)
        candidates = []
        query_error_code = "GPU_UNAVAILABLE"
        query_message = "GPU state is unavailable; idle timers were reset."

    required_gpu_count = max(1, int(record.get("requiredGpuCount", launch_resources.get("requiredGpuCount", 1))))

    control_fd = _acquire_file_lock(_control_lock_path(state_root, record["taskId"]), launcher)
    queue_fd = None
    try:
        queue_fd = _acquire_file_lock(_queue_lock_path(state_root), launcher)
        record = _read_wait_record(path, job_key, launcher)
        if not _worker_record_current(record, generation) or record["state"] in _TERMINAL_STATES:
            return False
        if record["configHash"] != record["launchRequest"].get("configHash"):
            _set_terminal(
                record,
                "failed",
                error_code="CONFIG_CHANGED",
                message="The job configuration changed before launch.",
            )
            _write_json(path, state_root, record, launcher)
            return False

        current_predecessors = [
            earlier for earlier in sorted(_queue_records(state_root, launcher), key=_queue_order)
            if (_queue_order(earlier) < _queue_order(record) and earlier["state"] in {"waiting", "countdown", "starting"}
                and earlier.get("nextRetryAtEpoch", 0) <= time.time()
                and not _same_waiter_revision(earlier, missing_predecessors.get(earlier["jobKey"])))
        ]
        reserved = _reserve_fifo_candidates(current_predecessors, query.get("csv") if isinstance(query, dict) else None,
                                            query_finished, state_root, launcher)
        eligible = _restrict_gpu_candidates(candidates, launch_resources, state_root=state_root, launcher=launcher)
        if launch_resources.get("gpuSharing"):
            lock_roots = launcher._gpu_lock_directories(state_root)
            eligible = [c for c in eligible if launcher._sharing_candidate_allowed(lock_roots, launch_resources, c["uuid"])]
            if not eligible and query_message is None:
                query_error_code = "GPU_SHARING_WAITING"
                query_message = "Waiting for free GPU memory and shared GPU slot."
        elif launch_resources.get("minFreeMemoryMiB") and not candidates and query_message is None:
            query_error_code = "GPU_FREE_MEMORY_LOW"
            query_message = "Waiting for GPU free memory threshold."

        eligible = [c for c in eligible if c["uuid"] not in reserved]
        available_uuids = {candidate["uuid"] for candidate in eligible}
        _reset_candidate_idle_state(idle_state, [c for c in candidates if c["uuid"] not in available_uuids])
        chosen, effective_elapsed = _select_candidates(eligible, required_gpu_count)

        try:
            dummy_devices = chosen if chosen else [{"deviceId": "GPU 0", "uuid": "GPU-server-waiter"}]
            launch_request = launcher._validate_request(_chosen_launch_request(record, dummy_devices))
            hosts, tasks = launcher._probe()._canonical_task_roots(
                record["hostAllowedRoots"], record["taskAllowedDirectories"])
            scan = launcher._scan_for_registered_process(
                launcher._probe(), launch_request, hosts, tasks)
        except launcher._LaunchError as exc:
            scan = exc
        except Exception:
            scan = launcher._LaunchError("PROCESS_SCAN_INCOMPLETE")
        if isinstance(scan, launcher._LaunchError):
            _set_progress(record, None, state="blocked", error_code=scan.error_code, message="Process scan is incomplete.")
            record["lastCheckedAt"] = _iso_now()
            _reset_idle_state(idle_state, _monotonic())
            _write_json(path, state_root, record, launcher)
            return True
        if scan is not None:
            _set_progress(record, None, state="blocked", error_code="TASK_ALREADY_RUNNING", message="A registered task process is running.")
            _reset_idle_state(idle_state, _monotonic())
            _write_json(path, state_root, record, launcher)
            return True

        if chosen and effective_elapsed >= record["requiredIdleSeconds"]:
            terminal = _launch_candidate(record, path, state_root, launcher, chosen)
            if not terminal:
                if record["state"] == "blocked":
                    _reset_idle_state(idle_state, _monotonic())
                else:
                    _reset_candidate_idle_state(idle_state, chosen)
            return not terminal

        _set_progress(
            record,
            chosen,
            message=query_message,
            error_code=query_error_code if not chosen else None,
            elapsed_override=effective_elapsed,
        )
        _write_json(path, state_root, record, launcher)
        return True
    finally:
        _release_file_lock(queue_fd)
        _release_file_lock(control_fd)


def launch_request_value(record, field):
    value = record["launchRequest"].get(field)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise _AgentError("STATE_FILE_INVALID")
    return value


def _worker_progress_line(record):
    state = record.get("state")
    if state not in _ALL_STATES - {"missing"}:
        state = "unknown"
    candidate = record.get("selectedDeviceId")
    if not isinstance(candidate, str) or not _DEVICE_ID.fullmatch(candidate):
        candidate = "none"
    continuous = record.get("idleElapsedSeconds")
    if type(continuous) is not int or not 0 <= continuous <= 86400:
        continuous = 0
    required = record.get("requiredIdleSeconds")
    if type(required) is not int or not 1 <= required <= 86400:
        required = 1
    return (
        _iso_now()
        + " state="
        + state
        + " candidate="
        + candidate
        + " continuous="
        + str(continuous)
        + "s required="
        + str(required)
        + "s"
    )


def _emit_worker_progress(job_key, state_root, launcher):
    try:
        record = _read_json(_job_path(state_root, job_key), launcher)
        if record is None:
            return
        _validate_record(record, job_key=job_key)
        sys.stdout.write(_worker_progress_line(record) + "\n")
        sys.stdout.flush()
    except Exception:
        return


def _claim_worker(job_key, state_root, launcher, supplied_generation):
    path = _job_path(state_root, job_key)
    initial = _read_wait_record(path, job_key, launcher)
    if initial is None:
        return None
    control = _acquire_file_lock(_control_lock_path(state_root, initial["taskId"]), launcher)
    try:
        record = _read_wait_record(path, job_key, launcher)
        if record is None or not _needs_waiter(record):
            return None
        generation = record.get("watcherGeneration")
        if supplied_generation is not None and supplied_generation != generation:
            return None
        identity = _current_process_identity(os.getpid())
        if identity is None:
            raise _AgentError("SERVER_WAIT_UNCONFIRMED", unconfirmed=True)
        if record.get("backend") == "setsid":
            _write_json(_waiter_pid_path(state_root, job_key), state_root, identity, launcher)
        record.update(watcherOwner=identity, watcherHost=_host_identity(),
                      watcherPendingUntilEpoch=None, lastCheckedAt=_iso_now())
        _write_json(path, state_root, record, launcher)
        return record
    finally:
        _release_file_lock(control)


def _lock_worker_runtime(record, launcher):
    if os.name == "nt":
        return None
    socket_path = record.get("tmuxSocketPath")
    if not socket_path:
        return None
    fd = None
    try:
        _sockets, unknown = _tmux_socket_candidates(launcher._current_uid(), socket_path)
        if unknown:
            return None
        fd = _open_runtime_directory(os.path.dirname(socket_path), launcher._current_uid())
        locks = launcher._require_fcntl()
        locks.flock(fd, locks.LOCK_SH | locks.LOCK_NB)
        return fd
    except (OSError, _AgentError, launcher._LaunchError):
        _release_file_lock(fd)
        return None


def _run_worker(job_key, state_root, launcher, *, max_iterations=None):
    if not _HEX64.fullmatch(job_key) or not isinstance(state_root, str) or not os.path.isabs(state_root):
        return 2
    try:
        info = os.lstat(os.path.normpath(state_root))
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid != launcher._current_uid()
                or not _mode_matches(info, 0o700)):
            return 2
    except OSError:
        return 2
    # A manager's nonblocking read probe can briefly own the inode during startup.
    lifetime_path = _lifetime_lock_path(state_root, job_key)
    lifetime_fd = None
    for attempt in range(6):
        lifetime_fd = _acquire_file_lock(lifetime_path, launcher, nonblocking=True)
        if lifetime_fd is not None:
            break
        if attempt < 5:
            _sleep(0.2)
    if lifetime_fd is None:
        return 3
    runtime_fd = None
    generation = os.environ.pop(WATCHER_GENERATION_ENV, None)
    try:
        while True:
            try:
                initial = _claim_worker(job_key, state_root, launcher, generation)
                break
            except (_AgentError, OSError) as exc:
                if not _storage_exhausted(exc):
                    raise
                # The reserved generation still fences this process if cancellation wins.
                if generation is None:
                    raise
                _sleep(POLL_SECONDS)
        if initial is None:
            return 0
        generation = initial.get("watcherGeneration")
        runtime_fd = _lock_worker_runtime(initial, launcher)
        idle_state = _new_idle_state()
        iterations = 0
        while max_iterations is None or iterations < max_iterations:
            iterations += 1
            if iterations % 60 == 1:
                _gc_state_directory(state_root, launcher)
            try:
                keep_waiting = _worker_iteration(job_key, state_root, launcher, idle_state, generation=generation)
            except (launcher._LaunchError, _AgentError, OSError) as exc:
                if not _storage_exhausted(exc):
                    raise
                _reset_idle_state(idle_state, None)
                keep_waiting = True
            _emit_worker_progress(job_key, state_root, launcher)
            if not keep_waiting:
                return 0
            if max_iterations is None or iterations < max_iterations:
                _sleep(POLL_SECONDS)
        return 0
    except (launcher._LaunchError, _AgentError) as exc:
        _diagnostic(state_root, None, "worker", _session_name(job_key), 0, exc.error_code)
        if getattr(exc, "unconfirmed", False):
            return 1
        try:
            path = _job_path(state_root, job_key)
            current = _read_wait_record(path, job_key, launcher)
            if current is None:
                return 1
            control = _acquire_file_lock(_control_lock_path(state_root, current["taskId"]), launcher)
            try:
                current = _read_wait_record(path, job_key, launcher)
                if _worker_record_current(current, generation) and current["state"] not in _TERMINAL_STATES:
                    _set_terminal(current, "failed", error_code=exc.error_code,
                                  error_params=getattr(exc, "error_params", None),
                                  message=getattr(exc, "message", None) or "The server waiter failed.")
                    _write_json(path, state_root, current, launcher)
            finally:
                _release_file_lock(control)
        except Exception:
            pass
        return 1
    except Exception:
        _diagnostic(state_root, None, "worker", _session_name(job_key), 0, "unexpected-error")
        return 1
    finally:
        _release_file_lock(runtime_fd)
        _release_file_lock(lifetime_fd)


def _storage_exhausted(error):
    while error is not None:
        if isinstance(error, OSError) and error.errno in {errno.ENOSPC, errno.EDQUOT}:
            return True
        error = error.__cause__
    return False


def _dispatch(request, launcher):
    operation = request.get("op") if isinstance(request, dict) else None
    if operation == "ensure_server_wait":
        return ensure_server_wait(request, launcher)
    if operation == "get_server_wait":
        return get_server_wait(request, launcher)
    if operation == "cancel_server_wait":
        return cancel_server_wait(request, launcher)
    if operation == "cancel_server_waits":
        return cancel_server_waits(request, launcher)
    if operation == "restore_server_wait":
        return restore_server_wait(request, launcher)
    if operation == "refresh_server_wait_guard":
        return refresh_server_wait_guard(request, launcher)
    if operation == "resolve_server_wait_guard":
        return resolve_server_wait_guard(request, launcher)
    raise _AgentError("REQUEST_OP_UNSUPPORTED")


def _decode_request(source_b64):
    if source_b64 == "__MONITOR_REQUEST_B64__":
        raise _AgentError("REQUEST_MISSING")
    try:
        if len(source_b64) > 4 * ((MAX_REQUEST_BYTES + 2) // 3):
            raise ValueError("request size")
        raw = base64.b64decode(source_b64, validate=True)
        if not raw or len(raw) > MAX_REQUEST_BYTES:
            raise ValueError("request size")
        request = json.loads(raw.decode("utf-8"))
        if not isinstance(request, dict):
            raise ValueError("request schema")
        return request
    except (ValueError, TypeError, UnicodeDecodeError) as exc:
        raise _AgentError("INVALID_REQUEST") from exc


def _failure_payload(request, error):
    arm_id = request.get("armId") if isinstance(request, dict) else ""
    config_hash = request.get("configHash") if isinstance(request, dict) else ""
    if not isinstance(arm_id, str):
        arm_id = ""
    if not isinstance(config_hash, str) or not _HEX64.fullmatch(config_hash.lower()):
        config_hash = ""
    required_idle = request.get("idleSeconds") if isinstance(request, dict) else 1
    if type(required_idle) is not int or not 1 <= required_idle <= 86400:
        required_idle = 1
    error_code = "STATE_DISK_SPACE_LOW" if _storage_exhausted(error) else error.error_code
    return _status(
        state="failed",
        arm_id=arm_id,
        config_hash=config_hash,
        required_idle=required_idle,
        error_code=error_code,
        error_params=getattr(error, "error_params", None),
        message=error.message or "The server waiter request failed.",
        unconfirmed=getattr(error, "unconfirmed", False) or error_code in {
            "AGENT_INTERNAL_ERROR", "STATE_FILE_INVALID", "STATE_WRITE_FAILED", "CONTROL_LOCK_FAILED",
        },
    )


def _emit_frame(envelope):
    payload = json.dumps(envelope, separators=(",", ":"), ensure_ascii=False).encode("utf-8", "backslashreplace")
    sys.stdout.buffer.write(FRAME_MAGIC)
    sys.stdout.buffer.write(len(payload).to_bytes(4, "big"))
    sys.stdout.buffer.write(payload)
    sys.stdout.buffer.flush()


def _manager_main():
    request = None
    try:
        request = _decode_request(REQUEST_B64)
        op = request.get("op")
        if LAUNCHER_SOURCE_B64 == "__LAUNCHER_SOURCE_B64__" and op in {
            "get_server_wait", "cancel_server_wait", "cancel_server_waits", "ensure_server_wait",
            "restore_server_wait", "refresh_server_wait_guard", "resolve_server_wait_guard",
        }:
            launcher = _lightweight_launcher()
        else:
            launcher = _load_launcher(LAUNCHER_SOURCE_B64)
        payload = _dispatch(request, launcher)
        return 0, {
            "version": VERSION,
            "requestId": request.get("requestId") if isinstance(request.get("requestId"), str) else None,
            "sourceId": None,
            "payload": payload,
        }
    except _AgentError as exc:
        return 2, {
            "version": VERSION,
            "requestId": request.get("requestId") if isinstance(request, dict) and isinstance(request.get("requestId"), str) else None,
            "sourceId": None,
            "payload": _failure_payload(request, exc),
        }
    except Exception as internal:
        exc = _AgentError("STATE_DISK_SPACE_LOW" if _storage_exhausted(internal) else "AGENT_INTERNAL_ERROR")
        return 2, {
            "version": VERSION,
            "requestId": request.get("requestId") if isinstance(request, dict) and isinstance(request.get("requestId"), str) else None,
            "sourceId": None,
            "payload": _failure_payload(request, exc),
        }


def main():
    code, frame = _manager_main()
    _emit_frame(frame)
    return code


def _worker_main():
    if len(sys.argv) != 4 or sys.argv[1] != "--worker":
        return 2
    try:
        launcher = _load_launcher(LAUNCHER_SOURCE_B64)
        return _run_worker(sys.argv[2], sys.argv[3], launcher)
    except Exception:
        return 2


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--worker":
        raise SystemExit(_worker_main())
    raise SystemExit(main())
