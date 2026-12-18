import base64
import errno
import hashlib
import json
import multiprocessing
import os
from pathlib import Path
import runpy
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import types
import unittest
import uuid
from unittest import mock

from .test_server_agent import AGENT_PATH, LAUNCHER_PATH, PROBE_PATH, load_module


agent = load_module("resilience_agent", AGENT_PATH)
launcher = load_module("resilience_launcher", LAUNCHER_PATH)
launcher.PROBE_SOURCE_B64 = base64.b64encode(PROBE_PATH.read_bytes()).decode("ascii")
TMUX = shutil.which("tmux")


@unittest.skipUnless(sys.platform.startswith("linux"), "requires Linux /proc and flock")
class WaiterResilienceTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="tm-test-", dir=os.path.realpath("/tmp"))
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.state = self.root / "state"
        self.state.mkdir(mode=0o700)
        self.runtime = self.root / "runtime"
        self.legacy = self.root / "legacy"
        self.legacy.mkdir(mode=0o700)
        self.train = self.root / "train.py"
        self.train.write_text("print('one training launch')\n")
        self.log = self.root / "train.log"
        self.arm = str(uuid.uuid4())
        self.hash = "b" * 64
        self.job_key = agent._job_key("task", self.arm)
        self.target = agent._session_name(self.job_key)
        self.job = Path(agent._job_path(str(self.state), self.job_key))
        self.ctx = multiprocessing.get_context("fork")
        canonical = mock.patch.object(agent, "_runtime_path", return_value=str(self.runtime))
        legacy = mock.patch.object(agent, "_legacy_runtime_roots", side_effect=self.legacy_roots)
        canonical.start()
        legacy.start()
        self.addCleanup(legacy.stop)
        self.addCleanup(canonical.stop)

    def legacy_roots(self, _uid):
        xdg = os.environ.get("XDG_RUNTIME_DIR")
        return [str(self.legacy)] + ([xdg] if xdg else [])

    def request(self, op="ensure_server_wait", **options):
        request = {
            "version": 1, "requestId": "test-request", "sourceId": None, "op": op, "armId": self.arm,
            "taskId": "task", "configHash": self.hash, "stateDir": str(self.state),
            "hostAllowedRoots": [str(self.root)], "taskAllowedDirectories": [str(self.root)],
        }
        if op == "ensure_server_wait":
            request.update(idleSeconds=1, retryOnExit=True, launchRequest={
                **request, "op": "launch_task", "entryPaths": [str(self.train)], "gpuDevices": [],
                "useSupervisor": True, "useLocalLocks": True, "maxUtilizationPercent": 5, "maxMemoryMiB": 1024,
                "launch": {"pythonPath": sys.executable, "entryPath": str(self.train), "cwd": str(self.root),
                           "arguments": "", "logSourceId": "log"},
                "sources": [{"sourceId": "log", "kind": "log", "path": str(self.log)}],
            })
        return {**request, **options}

    def write_record(self, backend="tmux", **fields):
        common = agent._validate_manager_request(self.request())
        request = agent._validate_launch_request(launcher, common)
        record = {**agent._base_record(common, request, backend), **fields}
        agent._write_json(str(self.job), str(self.state), record, launcher)
        return record

    def record(self):
        return agent._read_json(str(self.job), launcher)

    def worker_bundle(self, poll_seconds=0.1, gpu_utilization_percent=None):
        worker = AGENT_PATH.read_text().replace("POLL_SECONDS = 5", f"POLL_SECONDS = {poll_seconds}", 1)
        worker = worker.replace('return f"/tmp/training-monitor-{uid}"', f"return {str(self.runtime)!r}", 1)
        query = {"status": "unavailable"}
        if gpu_utilization_percent is not None:
            query = {"status": "ok", "csv": f"0, GPU-isolated, {gpu_utilization_percent}, 0, 8192"}
        probe = PROBE_PATH.read_bytes() + f"\ndef _query_linux_gpu(*args, **kwargs):\n    return {query!r}\n".encode()
        launcher_source = LAUNCHER_PATH.read_text().replace(
            "__READONLY_PROBE_SOURCE_B64__", base64.b64encode(probe).decode("ascii"), 1)
        launcher_source += "\ndef _gpu_lock_directories(state_directory, **kwargs):\n    return (state_directory,)\n"
        return worker.replace(
            "__LAUNCHER_SOURCE_B64__", base64.b64encode(launcher_source.encode()).decode("ascii"), 1).encode()

    def wait_for(self, predicate, seconds=4):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            value = predicate()
            if value:
                return value
            time.sleep(0.02)
        self.fail("timed out waiting for the local process")

    def stop_process(self, process):
        if process.is_alive():
            process.terminate()
        process.join(3)

    def tmux(self, path, *args, check=True):
        return subprocess.run([TMUX, "-S", str(path), "-f", "/dev/null", *args],
                              capture_output=True, timeout=3, check=check)

    def tmux_fixture(self, directory, session):
        directory.mkdir(mode=0o700, exist_ok=True)
        path = directory / "tmux.sock"
        self.addCleanup(self.tmux, path, "kill-server", check=False)
        self.tmux(path, "new-session", "-d", "-s", session, "--", "/usr/bin/sleep", "15")
        return path

    @unittest.skipUnless(TMUX, "tmux is unavailable")
    def test_discovery_checks_both_sockets_and_does_not_create_the_canonical_directory(self):
        legacy = self.tmux_fixture(self.legacy / "training-monitor", self.target)
        with mock.patch.dict(os.environ, {"XDG_RUNTIME_DIR": str(self.root / "other")}):
            self.assertEqual(agent._probe_session_state(TMUX, os.getuid(), self.target, str(self.state)), "alive")
        self.assertFalse(self.runtime.exists())
        modern = self.tmux_fixture(self.runtime, "different-session")
        self.assertEqual(agent._probe_session_state(TMUX, os.getuid(), self.target, str(self.state)), "alive")
        self.assertEqual(agent._probe_session_state(TMUX, os.getuid(), self.target, str(self.state),
                                                    socket_path=str(modern)), "missing")
        self.assertEqual(agent._probe_session_state(TMUX, os.getuid(), self.target, str(self.state),
                                                    socket_path=str(legacy)), "alive")

    @unittest.skipUnless(TMUX, "tmux is unavailable")
    def test_create_timeout_after_spawn_and_xdg_changes_keep_a_single_acknowledged_owner(self):
        self.addCleanup(self.tmux, self.runtime / "tmux.sock", "kill-server", check=False)
        real_spawn = agent._new_session

        def submit_then_timeout(*args, **options):
            real_spawn(*args, **options)
            raise agent._AgentError("SERVER_WAITER_START_FAILED", unconfirmed=True)

        bundle = self.worker_bundle()
        with mock.patch.dict(os.environ, {"XDG_RUNTIME_DIR": str(self.legacy)}), \
             mock.patch.object(agent, "_new_session", side_effect=submit_then_timeout) as spawn:
            initial = agent.ensure_server_wait(self.request(), launcher, tmux_executable=TMUX, worker_source=bundle)
            self.assertEqual(initial["state"], "waiting")
        owner = self.wait_for(lambda: self.record().get("watcherOwner"))
        self.assertEqual(agent._probe_lifetime_lock(str(self.state), self.job_key, launcher), "alive")
        self.assertEqual(self.record()["tmuxSocketPath"], str(self.runtime / "tmux.sock"))
        with mock.patch.dict(os.environ, {"XDG_RUNTIME_DIR": str(self.root / "other")}), \
             mock.patch.object(agent, "_new_session") as replacement:
            state = agent.get_server_wait(self.request("get_server_wait"), agent._lightweight_launcher())
            self.assertNotIn("unconfirmed", state)
            self.assertEqual(state["state"], "waiting")
            # Remove the attach endpoint temporarily. Lifetime ownership is still definitive.
            path = self.runtime / "tmux.sock"
            hidden = self.runtime / "hidden.sock"
            path.rename(hidden)
            try:
                state = agent.ensure_server_wait(self.request(), launcher, worker_source=bundle)
                self.assertEqual(state["state"], "waiting")
                self.assertNotIn("unconfirmed", state)
            finally:
                hidden.rename(path)
            replacement.assert_not_called()
        self.assertEqual(self.record()["watcherOwner"], owner)
        spawn.assert_called_once()
        agent.cancel_server_wait(self.request("cancel_server_wait"), agent._lightweight_launcher())
        self.wait_for(lambda: agent._probe_lifetime_lock(str(self.state), self.job_key, launcher) == "missing")

    @unittest.skipUnless(TMUX, "tmux is unavailable")
    def test_adopts_legacy_worker_on_its_original_socket(self):
        directory = self.legacy / "training-monitor"
        directory.mkdir(mode=0o700)
        path = directory / "tmux.sock"
        self.addCleanup(self.tmux, path, "kill-server", check=False)
        self.write_record()
        worker = agent._write_worker_script(self.worker_bundle(poll_seconds=5), str(self.state), launcher)
        agent._new_session(TMUX, os.getuid(), self.target, worker, self.job_key, str(self.state), socket_path=str(path))
        self.wait_for(lambda: self.record().get("errorCode") == "GPU_UNAVAILABLE")
        # Model a loss reported by the previous manager while the legacy worker holds its lock.
        control = agent._acquire_file_lock(agent._control_lock_path(str(self.state), "task"), launcher)
        try:
            record = self.record()
            record.pop("watcherOwner")
            record.pop("watcherHost")
            record.update(state="failed", errorCode="SERVER_WAITER_LOST")
            agent._write_json(str(self.job), str(self.state), record, launcher)
        finally:
            agent._release_file_lock(control)
        with mock.patch.object(agent, "_new_session") as spawn:
            result = agent.ensure_server_wait(self.request(), launcher, tmux_executable=TMUX,
                                              worker_source=self.worker_bundle())
        self.assertEqual(result["state"], "waiting")
        self.assertIsNotNone(self.record().get("watcherOwner"))
        self.assertEqual(self.record()["attemptArmId"], self.arm)
        spawn.assert_not_called()
        agent.cancel_server_wait(self.request("cancel_server_wait"), agent._lightweight_launcher())

    def test_concurrent_ensure_cancel_and_fenced_worker_use_real_locks(self):
        reserved = self.ctx.Event()
        cancelled = self.ctx.Event()
        output = self.ctx.Queue()
        bundle = self.worker_bundle()

        def manager():
            def delayed_spawn(*_args, **options):
                reserved.set()
                if not cancelled.wait(5):
                    raise AssertionError("cancel was blocked by waiter spawn")
                os.environ[agent.WATCHER_GENERATION_ENV] = options["generation"]
                output.put(("worker", agent._run_worker(self.job_key, str(self.state), launcher, max_iterations=1)))

            with mock.patch.object(agent, "_select_backend", return_value=("setsid", None)), \
                 mock.patch.object(agent, "_new_session", side_effect=delayed_spawn):
                output.put(("ensure", agent.ensure_server_wait(self.request(), launcher, worker_source=bundle)))

        process = self.ctx.Process(target=manager)
        process.start()
        self.addCleanup(self.stop_process, process)
        self.assertTrue(reserved.wait(4))
        generation = self.record()["watcherGeneration"]
        with mock.patch.object(agent, "_new_session") as second_spawn:
            pending = agent.ensure_server_wait(self.request(), launcher, worker_source=bundle)
        self.assertTrue(pending["unconfirmed"])
        second_spawn.assert_not_called()
        result = agent.cancel_server_wait(self.request("cancel_server_wait"), agent._lightweight_launcher())
        self.assertEqual(result["state"], "cancelled")
        cancelled.set()
        self.assertEqual(output.get(timeout=5), ("worker", 0))
        name, result = output.get(timeout=5)
        self.assertEqual((name, result["state"]), ("ensure", "cancelled"))
        process.join(5)
        self.assertEqual(process.exitcode, 0)
        self.assertFalse(self.log.exists())
        self.assertIsNone(self.record()["watcherOwner"])
        self.assertEqual(self.record()["watcherGeneration"], generation)

    def test_obsolete_generation_cannot_claim_the_new_reservation(self):
        obsolete = str(uuid.uuid4())
        latest = self.write_record(backend="setsid", watcherGeneration=str(uuid.uuid4()),
                                   watcherPendingUntilEpoch=time.time() + 10)
        with mock.patch.dict(os.environ, {agent.WATCHER_GENERATION_ENV: obsolete}), \
             mock.patch.object(agent, "_worker_iteration") as iterate:
            self.assertEqual(agent._run_worker(self.job_key, str(self.state), launcher, max_iterations=1), 0)
        iterate.assert_not_called()
        self.assertEqual(self.record(), latest)

    def test_lifetime_probe_contention_does_not_make_worker_exit_three(self):
        self.write_record(backend="setsid")
        path = agent._lifetime_lock_path(str(self.state), self.job_key)
        fd = agent._acquire_file_lock(path, launcher)
        ready = self.ctx.Event()
        output = self.ctx.Queue()

        def worker():
            os.close(fd)  # Do not inherit the parent's flock.
            real_sleep = agent._sleep

            def observed_sleep(seconds):
                ready.set()
                real_sleep(seconds)

            with mock.patch.object(agent, "_sleep", side_effect=observed_sleep), \
                 mock.patch.object(agent, "_worker_iteration", return_value=False):
                output.put(agent._run_worker(self.job_key, str(self.state), launcher, max_iterations=1))

        process = self.ctx.Process(target=worker)
        process.start()
        self.addCleanup(self.stop_process, process)
        try:
            self.assertTrue(ready.wait(3))
            self.assertEqual(agent._probe_lifetime_lock(str(self.state), self.job_key, launcher), "alive")
        finally:
            os.close(fd)
        self.assertEqual(output.get(timeout=3), 0)
        process.join(3)
        identity = agent._read_json(agent._waiter_pid_path(str(self.state), self.job_key), launcher)
        self.assertEqual(set(identity), {"pid", "hostBootId", "startTicks"})
        self.assertEqual(agent._probe_process_identity(identity), "missing")

    def test_manager_timeout_uses_deadline_and_leaves_the_legacy_record_untouched(self):
        self.runtime.mkdir(mode=0o700)
        path = self.runtime / "tmux.sock"
        listener = socket.socket(socket.AF_UNIX)
        self.addCleanup(listener.close)
        listener.bind(str(path))
        self.write_record(tmuxSocketPath=str(path))
        original = self.job.read_bytes()

        def timeout(command, **options):
            self.assertLessEqual(options["timeout"], 4)
            self.assertEqual(options["env"]["LC_ALL"], "C")
            raise subprocess.TimeoutExpired(command, options["timeout"], stderr=b"private-argument=secret")

        with mock.patch.object(agent.subprocess, "run", side_effect=timeout) as run:
            for _ in range(2):
                status = agent.get_server_wait(self.request("get_server_wait"), launcher,
                                               tmux_executable=TMUX or "/usr/bin/tmux")
                self.assertTrue(status["unconfirmed"])
                self.assertEqual(status["state"], "waiting")
        self.assertEqual(run.call_count, 2)
        self.assertEqual(self.job.read_bytes(), original)
        lines = (self.state / ".waiter-diag.log").read_text().splitlines()
        self.assertEqual(len(lines), 1)
        self.assertNotIn("secret", lines[0])

    def test_probes_share_one_deadline_and_do_not_treat_permission_errors_as_absence(self):
        canonical = self.runtime
        legacy = self.legacy / "training-monitor"
        for directory in (canonical, legacy):
            directory.mkdir(mode=0o700)
            server = socket.socket(socket.AF_UNIX)
            self.addCleanup(server.close)
            server.bind(str(directory / "tmux.sock"))
        now = [100.0]

        def timeout(command, **options):
            now[0] += options["timeout"]
            raise subprocess.TimeoutExpired(command, options["timeout"])

        executable = TMUX or "/usr/bin/tmux"
        with mock.patch.object(agent, "_monotonic", side_effect=lambda: now[0]), \
             mock.patch.object(subprocess, "run", side_effect=timeout) as run:
            result = agent._probe_session_state(executable, os.getuid(), self.target, deadline=102.0)
        self.assertEqual(result, "unknown")
        run.assert_called_once()
        self.assertEqual(run.call_args.kwargs["timeout"], 2.0)

        with mock.patch.object(subprocess, "run", return_value=types.SimpleNamespace(
                returncode=1, stdout=b"", stderr=b"error connecting to socket (Permission denied)")):
            result = agent._probe_session_state(executable, os.getuid(), self.target)
        self.assertEqual(result, "unknown")

    def test_compact_repair_uses_cached_worker_for_existing_backend(self):
        self.write_record(backend="setsid", state="failed", errorCode="SERVER_WAITER_LOST", preLossState="waiting")
        bundle = self.worker_bundle()
        sha = hashlib.sha256(bundle).hexdigest()
        worker = agent._write_worker_script(bundle, str(self.state), launcher)
        with mock.patch.object(agent, "_select_backend", side_effect=AssertionError("repair changed backend")), \
             mock.patch.object(agent, "_new_session") as spawn:
            reply = agent.ensure_server_wait(self.request(workerSha256=sha), agent._lightweight_launcher())
        self.assertTrue(reply["unconfirmed"])
        self.assertEqual(reply["backend"], "setsid")
        self.assertEqual(spawn.call_args.args[3], worker)
        self.assertEqual(self.record()["attemptArmId"], self.arm)

    def test_cancel_before_directory_creation_fences_a_late_ensure(self):
        self.state.rmdir()
        cancelled = agent.cancel_server_wait(self.request("cancel_server_wait"), agent._lightweight_launcher())
        self.assertEqual(cancelled["state"], "cancelled")
        with mock.patch.object(agent, "_new_session") as spawn:
            reply = agent.ensure_server_wait(self.request(), launcher, worker_source=self.worker_bundle())
        self.assertEqual(reply["state"], "cancelled")
        spawn.assert_not_called()

    def cancelled_pending_wait(self, *, delay_wrapper_exit=False):
        ensure = self.request(retryOnExit=False)
        # A busy GPU keeps both wrappers waiting without adding a probe error to the saved state.
        bundle = self.worker_bundle(gpu_utilization_percent=100)
        exit_gate = self.root / "wrapper-may-exit"
        if delay_wrapper_exit:
            marker = b"        _release_file_lock(lifetime_fd)\n\n\ndef _storage_exhausted"
            self.assertIn(marker, bundle)
            pause = ("        _release_file_lock(lifetime_fd)\n"
                     "        exit_deadline = time.monotonic() + 10\n"
                     f"        while not os.path.exists({str(exit_gate)!r}) and time.monotonic() < exit_deadline:\n"
                     "            time.sleep(0.02)\n\n\ndef _storage_exhausted")
            bundle = bundle.replace(marker, pause.encode(), 1)
        manager = agent._lightweight_launcher()
        cancel = self.request("cancel_server_wait")
        workers = []
        popen = subprocess.Popen

        def track_worker(*args, **kwargs):
            worker = popen(*args, **kwargs)
            workers.append(worker)
            return worker

        def reap_workers():
            for worker in workers:
                try:
                    worker.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    worker.terminate()
                    worker.wait(timeout=4)
                    raise

        self.addCleanup(reap_workers)
        self.addCleanup(agent.cancel_server_wait, cancel, manager)
        if delay_wrapper_exit:
            self.addCleanup(exit_gate.touch, exist_ok=True)
        tracker = mock.patch.object(agent.subprocess, "Popen", side_effect=track_worker)
        tracker.start()
        self.addCleanup(tracker.stop)
        with mock.patch.object(agent, "_select_backend", return_value=("setsid", None)):
            agent.ensure_server_wait(ensure, launcher, worker_source=bundle)
        first_owner = self.wait_for(lambda: self.record().get("watcherOwner"))
        cancelled = agent.cancel_server_wait(cancel, manager)
        self.assertTrue(cancelled["cancelledWait"])
        return ensure, bundle, manager, workers, first_owner, cancelled

    def test_restores_a_cancelled_pending_wait_after_its_wrapper_exits(self):
        ensure, bundle, manager, workers, first_owner, cancelled = self.cancelled_pending_wait()
        workers[0].wait(timeout=4)
        self.assertEqual(agent._probe_lifetime_lock(str(self.state), self.job_key, launcher), "missing")
        restored = agent.restore_server_wait(self.request("restore_server_wait", cancelToken=cancelled["cancelToken"]), manager)
        self.assertTrue(restored["restoreAcknowledged"])
        self.assertTrue(restored["restorePending"])
        ensured = agent.ensure_server_wait(ensure, launcher, worker_source=bundle)
        self.assertEqual(ensured["state"], "waiting")
        self.assertIn(ensured["errorCode"], (None, "SERVER_WAIT_UNCONFIRMED"))
        self.assertEqual(len(workers), 2)
        # A freshly spawned wrapper can acknowledge after the manager's short polling budget.
        self.wait_for(lambda: self.record().get("watcherOwner") not in (None, first_owner))
        confirmed = agent.get_server_wait(self.request("get_server_wait"), manager)
        self.assertEqual(confirmed["state"], "waiting")
        self.assertNotIn("unconfirmed", confirmed)
        self.assertIsNone(self.record().get("pid"))

    def test_restoring_while_old_wrapper_is_exiting_recovers_on_get_and_second_ensure(self):
        ensure, bundle, manager, workers, first_owner, cancelled = self.cancelled_pending_wait(delay_wrapper_exit=True)
        self.wait_for(lambda: agent._probe_lifetime_lock(str(self.state), self.job_key, launcher) == "missing")
        self.assertIsNone(workers[0].poll())
        restored = agent.restore_server_wait(self.request("restore_server_wait", cancelToken=cancelled["cancelToken"]), manager)
        self.assertTrue(restored["restoreAcknowledged"])
        self.assertTrue(restored["restorePending"])
        overlapping = agent.ensure_server_wait(ensure, launcher, worker_source=bundle)
        self.assertEqual((overlapping["state"], overlapping["errorCode"]), ("waiting", "SERVER_WAIT_UNCONFIRMED"))
        self.assertTrue(overlapping["unconfirmed"])
        self.assertEqual(len(workers), 1)
        (self.root / "wrapper-may-exit").touch()
        workers[0].wait(timeout=4)
        lost = agent.get_server_wait(self.request("get_server_wait"), manager)
        self.assertEqual(lost["errorCode"], "SERVER_WAITER_LOST")
        self.assertTrue(lost["restorePending"])
        second = agent.ensure_server_wait(ensure, launcher, worker_source=bundle)
        self.assertEqual(second["state"], "waiting")
        self.assertIn(second["errorCode"], (None, "SERVER_WAIT_UNCONFIRMED"))
        self.wait_for(lambda: self.record().get("watcherOwner") not in (None, first_owner))
        self.assertEqual(len(workers), 2)
        self.assertNotIn("unconfirmed", agent.get_server_wait(self.request("get_server_wait"), manager))
        self.assertIsNone(self.record().get("pid"))

    def test_lifetime_probe_does_not_create_or_treat_io_failure_as_absence(self):
        path = agent._lifetime_lock_path(str(self.state), self.job_key)
        self.assertEqual(agent._probe_lifetime_lock(str(self.state), self.job_key, launcher), "missing")
        self.assertFalse(Path(path).exists())
        for failure in (errno.ESTALE, errno.EIO, errno.EACCES):
            with self.subTest(failure=failure), mock.patch.object(agent.os, "open", side_effect=OSError(failure, "lock")):
                self.assertEqual(agent._probe_lifetime_lock(str(self.state), self.job_key, launcher), "unknown")

    def test_systemd_manager_probe_and_transition_states(self):
        executable = "/usr/bin/systemctl"
        with mock.patch.object(agent.shutil, "which", return_value=executable), \
             mock.patch.object(agent, "_run_backend") as run:
            run.return_value = types.SimpleNamespace(returncode=1, stdout=b"", stderr=b"Failed to connect to bus")
            self.assertIsNone(agent._check_systemd_run())
            self.assertEqual(run.call_args.args[0], [executable, "--user", "show", "-p", "Version", "--value"])
            for state in ("active", "activating", "deactivating", "reloading", "inactive", "failed"):
                run.return_value = types.SimpleNamespace(returncode=0, stdout=f"loaded\n{state}\n".encode(), stderr=b"")
                self.assertEqual(agent._systemd_probe(self.target, None, None),
                                 "alive" if state not in {"inactive", "failed"} else "missing")
            run.return_value = types.SimpleNamespace(returncode=1, stdout=b"", stderr=b"Failed to connect to bus")
            self.assertEqual(agent._systemd_probe(self.target, None, None), "unknown")
            run.return_value = types.SimpleNamespace(returncode=0, stdout=b"", stderr=b"")
            agent._new_session("/usr/bin/systemd-run", os.getuid(), self.target, "worker.py",
                               self.job_key, str(self.state), backend="systemd_run")
            self.assertIn("--property=KillMode=process", run.call_args.args[0])

    def test_systemd_waiter_cancel_leaves_the_supervised_child_running(self):
        executable = agent._check_systemd_run(deadline=time.monotonic() + 3)
        if not executable:
            self.skipTest("systemd user manager is unavailable")
        self.train.write_text("import time\nprint('child started', flush=True)\ntime.sleep(2)\nprint('child exited', flush=True)\n")
        cancel = self.request("cancel_server_wait")
        self.addCleanup(agent.cancel_server_wait, cancel, agent._lightweight_launcher())
        bundle = self.worker_bundle(gpu_utilization_percent=0)
        with mock.patch.object(agent, "_select_backend", return_value=("systemd_run", executable)):
            server = agent.ensure_server_wait(self.request(), launcher, worker_source=bundle)
        self.assertEqual(server["backend"], "systemd_run")
        self.assertNotEqual(server["errorCode"], "SERVER_WAITER_START_FAILED")
        self.wait_for(lambda: self.record().get("pid"), seconds=8)
        child = self.record()["processKey"]
        self.assertEqual(agent._probe_process_identity(child), "alive")
        result = agent.cancel_server_wait(cancel, agent._lightweight_launcher())
        self.assertEqual(result["state"], "cancelled")
        self.wait_for(lambda: agent._probe_lifetime_lock(str(self.state), self.job_key, launcher) == "missing")
        self.assertEqual(agent._probe_process_identity(child), "alive")
        receipt = Path(launcher._exit_receipt_path(str(self.state), "task", self.arm))
        self.wait_for(receipt.exists)
        self.assertEqual(json.loads(receipt.read_bytes())["exitCode"], 0)
        self.assertEqual(self.log.read_text().splitlines(), ["child started", "child exited"])

    def test_active_receipts_worker_bundle_and_lifetime_inode_survive_gc(self):
        record = self.write_record(backend="setsid")
        attempt = str(uuid.uuid4())
        claim, receipt = launcher._attempt_paths(str(self.state), "task", attempt)
        exit_path = launcher._exit_receipt_path(str(self.state), "task", attempt)
        id_path = agent._waiter_pid_path(str(self.state), self.job_key)
        worker_path = agent._write_worker_script(b"original bundle", str(self.state), launcher)
        self.write_record(backend="setsid", attemptArmId=attempt, workerScript=os.path.basename(worker_path))
        lock_path = agent._lifetime_lock_path(str(self.state), record["jobKey"])
        lock = agent._acquire_file_lock(lock_path, launcher)
        self.addCleanup(os.close, lock)
        inode = os.stat(lock_path).st_ino
        for path in (claim, receipt, exit_path, id_path):
            agent._write_json(path, str(self.state), {"fixture": True}, launcher)
        for path in (claim, receipt, exit_path, id_path, worker_path, lock_path):
            os.utime(path, (1, 1))
        extra = [agent._write_worker_script(f"bundle {i}".encode(), str(self.state), launcher) for i in range(5)]
        agent._gc_state_directory(str(self.state), launcher)
        self.assertEqual(os.stat(lock_path).st_ino, inode)
        self.assertEqual(agent._probe_lifetime_lock(str(self.state), record["jobKey"], launcher), "alive")
        self.assertTrue(all(Path(path).exists() for path in (claim, receipt, exit_path, id_path, worker_path)))
        self.assertEqual(sum(Path(path).exists() for path in extra), 3)

    def test_claim_quota_failure_leaves_no_partial_claim(self):
        for fault in (errno.ENOSPC, errno.EDQUOT):
            with self.subTest(fault=fault), mock.patch.object(launcher, "_write_all", side_effect=OSError(fault, "quota")):
                claim, _ = launcher._attempt_paths(str(self.state), "task", self.arm)
                with self.assertRaises(launcher._LaunchError) as raised:
                    launcher._create_claim(claim, str(self.state), self.hash)
                self.assertEqual(raised.exception.error_code, "STATE_DISK_SPACE_LOW")
                self.assertFalse(list(self.state.glob(".claim-*")))

    def test_worker_checks_state_inodes_before_admitting_a_launch(self):
        self.write_record(backend="setsid")
        size = types.SimpleNamespace(f_bavail=256_000, f_frsize=4096, f_bsize=4096, f_files=1000, f_favail=0)
        with mock.patch.object(launcher.os, "statvfs", return_value=size), \
             mock.patch.object(launcher, "launch_task") as launch:
            self.assertTrue(agent._worker_iteration(self.job_key, str(self.state), launcher, agent._new_idle_state()))
        launch.assert_not_called()
        self.assertEqual(self.record()["errorCode"], "STATE_DISK_SPACE_LOW")

    def test_post_spawn_receipt_enospc_blocks_retry_and_supervisor_finishes(self):
        record = self.write_record(backend="setsid")
        original = launcher._atomic_write_json
        supervisors = []
        popen = subprocess.Popen

        def track_supervisor(*args, **options):
            child = popen(*args, **options)
            supervisors.append(child)
            return child

        def fail_receipt(path, *args, **options):
            if os.path.basename(path).startswith(".receipt-"):
                with mock.patch.object(launcher, "_write_all", side_effect=OSError(errno.ENOSPC, "full")):
                    return original(path, *args, **options)
            return original(path, *args, **options)

        candidate = {"deviceId": "GPU 0", "uuid": "GPU-isolated", "elapsedSeconds": 2}
        with mock.patch.object(launcher, "_atomic_write_json", side_effect=fail_receipt), \
             mock.patch.object(launcher, "_gpu_lock_directories", return_value=(str(self.state),)), \
             mock.patch.object(launcher, "_gpus_idle", return_value=True), \
             mock.patch.object(launcher, "_scan_for_registered_process", return_value=None), \
             mock.patch.object(launcher.subprocess, "Popen", side_effect=track_supervisor):
            terminal = agent._launch_candidate(record, str(self.job), str(self.state), launcher, candidate)
            self.assertTrue(terminal)
            self.assertEqual(self.record()["errorCode"], "LAUNCH_OUTCOME_AMBIGUOUS")
            self.assertEqual(self.record()["retryCount"], 0)
            self.assertEqual(self.record()["attemptArmId"], self.arm)
            exit_path = Path(launcher._exit_receipt_path(str(self.state), "task", self.arm))
            self.wait_for(exit_path.exists)
            self.assertEqual([child.wait(timeout=3) for child in supervisors], [0])
            self.assertEqual(json.loads(exit_path.read_bytes())["exitCode"], 0)
            result = launcher.launch_task(agent._chosen_launch_request(record, candidate))
            self.assertEqual(result["errorCode"], "UNKNOWN_LAUNCH_RESULT")
        self.assertEqual(self.log.read_text().splitlines(), ["one training launch"])

    def test_supervisor_retries_partial_exit_writes_and_cleans_temporary_files(self):
        script = launcher._write_supervisor_script(str(self.state))
        publish = runpy.run_path(script)["publish_exit"]
        target = self.state / ".exit-test.json"
        original = os.write
        calls = []

        def partial_then_full(fd, body):
            calls.append(len(body))
            if len(calls) == 1:
                return original(fd, body[:2])
            if len(calls) in {2, 3}:
                raise OSError(errno.ENOSPC if len(calls) == 2 else errno.EDQUOT, "storage full")
            return original(fd, body)

        with mock.patch.object(os, "write", side_effect=partial_then_full), mock.patch.object(time, "sleep"):
            self.assertTrue(publish(str(target), {"exitCode": 7, "pid": 9}))
        self.assertEqual(json.loads(target.read_bytes()), {"exitCode": 7, "pid": 9})
        self.assertEqual(len(calls), 4)
        self.assertFalse(list(self.state.glob("*.tmp-*")))

    def test_runtime_and_explicit_state_directories_fail_closed(self):
        self.runtime.symlink_to(self.legacy, target_is_directory=True)
        with self.assertRaises(agent._AgentError) as err:
            agent._runtime_socket_dir(os.getuid())
        self.assertEqual(err.exception.error_code, "RUNTIME_DIRECTORY_INVALID")
        self.state.chmod(0o755)
        with self.assertRaises(agent._AgentError) as err:
            agent._state_directory(str(self.root), launcher, create=True, state_dir=str(self.state))
        self.assertEqual(err.exception.error_code, "STATE_DIRECTORY_INVALID")
        self.assertEqual(os.stat(self.state).st_mode & 0o777, 0o755)

    def test_gpu_lock_domains_rollback_and_share_one_logical_slot(self):
        legacy = self.legacy / "training-monitor"
        legacy.mkdir(mode=0o700)
        self.runtime.mkdir(mode=0o700)
        directories = tuple(sorted(map(str, (legacy, self.runtime, self.state))))
        fds = launcher._acquire_gpu_locks(str(legacy), ["GPU-b"])
        try:
            with self.assertRaises(launcher._GpuLockBusy):
                launcher._acquire_gpu_locks(directories, ["GPU-a", "GPU-b"], state_directory=str(self.state))
            self.assertFalse(any(launcher._is_gpu_locked(directory, "GPU-a") for directory in directories))
        finally:
            launcher._close_gpu_locks(fds)
        sharing = {"groupId": "migration", "maxDevices": 1, "maxWorkersPerDevice": 2, "readyAfterSeconds": 0}
        request = {"gpuSharing": sharing, "_gpuUuids": ["GPU-a"]}
        handles = launcher._acquire_shared_gpu_locks(directories, request, state_directory=str(self.state))
        try:
            for name in request["_sharingSlotPaths"]:
                launcher._update_sharing_slot_pid(name, os.getpid())
            self.assertTrue(launcher._sharing_candidate_allowed(directories, request, "GPU-a"))
            self.assertFalse(launcher._sharing_candidate_allowed(directories, request, "GPU-b"))
            self.assertTrue(all(launcher._is_gpu_locked(directory, "GPU-a") for directory in directories))
        finally:
            launcher._close_gpu_locks(handles)
