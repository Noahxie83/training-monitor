import importlib.util
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock


MODULE_PATH = Path(__file__).parents[2] / "src" / "probe" / "readonly_probe.py"
SPEC = importlib.util.spec_from_file_location("readonly_probe_phase2", MODULE_PATH)
probe = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(probe)


def _write_fake_proc(
    proc_root: Path,
    pid: int,
    *,
    ppid: int,
    pgid: int,
    uid: int,
    cwd: Path,
    argv: list[str],
    fds: dict[int, Path],
    start_ticks: str = "12345",
    comm: str = "python3",
    rss_pages: int = 256,
    utime: int = 100,
    stime: int = 20,
    nspid: int | None = None,
):
    pdir = proc_root / str(pid)
    (pdir / "fd").mkdir(parents=True)
    (pdir / "fdinfo").mkdir(parents=True)
    # /proc/<pid>/stat: pid (comm) state ppid pgrp session tty_nr tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime priority nice num_threads itrealvalue starttime vsize rss ...
    fields = ["0"] * 24
    fields[0] = "R"          # state (index 0 after comm)
    fields[1] = str(ppid)    # ppid
    fields[2] = str(pgid)    # pgrp
    fields[11] = str(utime)  # utime
    fields[12] = str(stime)  # stime
    fields[19] = start_ticks # starttime
    fields[21] = str(rss_pages)
    (pdir / "stat").write_text(f"{pid} ({comm}) " + " ".join(fields) + "\n", encoding="ascii")
    status_lines = [f"Uid:\t{uid}\t{uid}\t{uid}\t{uid}", f"VmRSS:\t{rss_pages * 4} kB"]
    if nspid is not None:
        status_lines.append(f"NSpid:\t{pid}\t{nspid}")
    (pdir / "status").write_text("\n".join(status_lines) + "\n", encoding="ascii")
    (pdir / "cmdline").write_bytes(b"\x00".join(a.encode("utf-8") for a in argv) + b"\x00")
    os.symlink(str(cwd), pdir / "cwd")
    os.symlink("/usr/bin/python3", pdir / "exe")
    for fd_num, target in fds.items():
        os.symlink(str(target), pdir / "fd" / str(fd_num))
        # Write-capable fdinfo flags (O_WRONLY | O_APPEND = 0102001)
        (pdir / "fdinfo" / str(fd_num)).write_text("pos:\t0\nflags:\t0102001\n", encoding="ascii")
    return pdir


def _init_fake_proc_root(proc_root: Path, boot_id: str = "boot-phase2"):
    (proc_root / "sys" / "kernel" / "random").mkdir(parents=True)
    (proc_root / "sys" / "kernel" / "random" / "boot_id").write_text(boot_id + "\n", encoding="ascii")
    (proc_root / "uptime").write_text("1000.00 500.00\n", encoding="ascii")
    (proc_root / "stat").write_text("cpu  1000 0 200 8800 0 0 0 0 0 0\n", encoding="ascii")
    (proc_root / "meminfo").write_text(
        "MemTotal:       65536000 kB\nMemAvailable:   32768000 kB\n", encoding="ascii"
    )


def _proc_entry_with_uid(name, uid):
    return SimpleNamespace(name=name, stat=lambda *, follow_symlinks: SimpleNamespace(st_uid=uid))


class HostAndTasksProbeTests(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(directory)
        self.proc = self.root / "proc"
        _init_fake_proc_root(self.proc)
        self.request = {
            "op": "probe_host_and_tasks", "proc": {"root": str(self.proc)},
            "includeGpu": False, "includeSystemHealth": False,
        }
        self.enterContext(mock.patch.object(probe.os, "getuid", return_value=1000, create=True))

    @unittest.skipUnless(os.name == "posix", "requires POSIX filesystem semantics")
    def test_one_pass_matches_standalone_ownership_for_four_mixed_uid_tasks(self):
        tasks = []
        expected_pids = {}
        foreign_pids = set()
        for index in range(4):
            task_id = f"run{index}"
            task_dir = self.root / task_id
            task_dir.mkdir()
            entry = f"train{index}.py"
            (task_dir / entry).touch()
            log_file = task_dir / "train.log"
            log_file.write_bytes(b"step=10\n")
            cross_uid = index % 2 == 1
            tasks.append({
                "taskId": task_id, "hostAllowedRoots": [str(self.root)],
                "allowedDirectories": [str(task_dir)], "entryPaths": [entry],
                "allowCrossUidScan": cross_uid,
                "sources": [{"sourceId": task_id, "kind": "log", "path": str(log_file)}],
            })
            pid = 100 + index * 4
            foreign_pids.update((pid + 1, pid + 2))
            expected_pids[task_id] = {pid, pid + 3} | ({pid + 1, pid + 2} if cross_uid else set())
            for offset in range(4):
                child = offset >= 2
                _write_fake_proc(
                    self.proc, pid + offset, ppid=pid if child else 1, pgid=pid,
                    uid=2000 if offset in (1, 2) else 1000, cwd=task_dir,
                    argv=["python3", "-c", "pass"] if child else ["python3", entry],
                    fds={1: log_file},
                )
        for pid in range(200, 256):
            # Four basename matches outside the registered cwd exercise exact entry matching.
            entry = f"train{pid - 200}.py" if pid < 204 else "unrelated.py"
            _write_fake_proc(self.proc, pid, ppid=1, pgid=pid, uid=1000, cwd=self.root,
                             argv=["python3", entry], fds={})

        real_scandir = os.scandir

        def proc_entries_with_uids():
            with real_scandir(self.proc) as entries:
                for entry in entries:
                    uid = 2000 if entry.name.isdecimal() and int(entry.name) in foreign_pids else 1000
                    yield _proc_entry_with_uid(entry.name, uid)

        def scandir_with_uids(path):
            if path == str(self.proc):
                return proc_entries_with_uids()
            return real_scandir(path)

        with mock.patch.object(probe.os, "scandir", side_effect=scandir_with_uids) as scandir, \
             mock.patch.object(probe, "_read_script_argv_prefix", wraps=probe._read_script_argv_prefix) as read_cmdline, \
             mock.patch.object(probe.time, "time_ns", return_value=1_000_000), \
             mock.patch.object(probe.time, "monotonic", return_value=1.0), \
             mock.patch.object(probe, "_PREV_PROC_CPU", {}):
            batched = probe._dispatch(dict(self.request, tasks=tasks))["tasks"]
            self.assertEqual(scandir.call_args_list.count(mock.call(str(self.proc))), 1)
            self.assertCountEqual(read_cmdline.call_args_list, [
                mock.call(str(self.proc / str(pid) / "cmdline"))
                for pid in (*range(100, 116), *range(200, 256))
            ])
            standalone = {
                task["taskId"]: probe._dispatch(dict(self.request, op="probe_task", task=task))
                for task in tasks
            }
            self.assertEqual(batched, standalone)
            for task_id, pids in expected_pids.items():
                payload = batched[task_id]
                self.assertTrue(payload["scanComplete"], payload)
                self.assertEqual({row["processKey"]["pid"] for row in payload["processes"]}, pids)
                for row in payload["processes"]:
                    self.assertEqual(row["writerSourceIds"], [task_id])
                    self.assertTrue(row["writerEvidenceComplete"])
                    expected_evidence = "inferred_tree" if row["processKey"]["pid"] % 4 >= 2 else "exact_entry_and_direct_writer_fd"
                    self.assertEqual(row["roleEvidence"], expected_evidence)

            scandir.reset_mock()
            read_cmdline.reset_mock()
            (self.proc / "100" / "cmdline").write_bytes(b"python3\0unrelated.py\0")
            refreshed = probe._dispatch(dict(self.request, tasks=tasks[:1]))["tasks"]["run0"]
            self.assertTrue(refreshed["scanComplete"], refreshed)
            self.assertEqual(refreshed["processes"], [])
            self.assertEqual(scandir.call_args_list.count(mock.call(str(self.proc))), 1)
            self.assertCountEqual(read_cmdline.call_args_list, [
                mock.call(str(self.proc / str(pid) / "cmdline"))
                for pid in (*range(100, 116), *range(200, 256)) if pid not in foreign_pids
            ])

    def test_no_enumeration_without_tasks_or_host_identity(self):
        with mock.patch.object(probe.os, "scandir") as scandir:
            empty = probe._dispatch(dict(self.request, tasks=[]))
            self.assertTrue(empty["host"]["scanComplete"])
            self.assertEqual(empty["tasks"], {})
            (self.proc / "sys/kernel/random/boot_id").unlink()
            failed = probe._dispatch(dict(self.request, tasks=[{"taskId": "run"}]))
            self.assertEqual(failed["host"]["errorCode"], "HOST_IDENTITY_UNAVAILABLE")
            self.assertEqual(failed["tasks"], {})
        scandir.assert_not_called()

    def test_snapshot_oserror_is_reported_once_to_each_task(self):
        tasks = [{"taskId": "a"}, {"taskId": "b"}]

        def failing_iteration():
            raise OSError("cannot read process directory")
            yield

        for kwargs in ({"side_effect": OSError}, {"return_value": failing_iteration()}):
            with self.subTest(kwargs=kwargs), mock.patch.object(probe.os, "scandir", **kwargs) as scandir:
                payload = probe._dispatch(dict(self.request, tasks=tasks))
                self.assertTrue(payload["host"]["scanComplete"])
                for task in tasks:
                    result = payload["tasks"][task["taskId"]]
                    self.assertFalse(result["scanComplete"])
                    self.assertEqual(result["errorCode"], "PROC_UNAVAILABLE")
                    self.assertEqual(result["processes"], [])
                scandir.assert_called_once_with(str(self.proc))

    def test_shared_snapshot_cap_and_budget_propagate_incomplete(self):
        for pid in (10, 11, 12):
            (self.proc / str(pid)).mkdir()
            (self.proc / str(pid) / "cmdline").touch()
        tasks = [{"taskId": task_id, "allowCrossUidScan": True} for task_id in ("a", "b")]
        request = dict(self.request, tasks=tasks)
        real_read = probe._read_script_argv_prefix
        max_processes = probe.MAX_PROCESSES
        now = 0.0

        def read_cmdline_then_expire_snapshot(path):
            nonlocal now
            now += probe.SCAN_BUDGET_SECONDS + 1
            return real_read(path)

        for limit, read in (("cap", real_read), ("budget", read_cmdline_then_expire_snapshot)):
            with self.subTest(limit=limit), \
                 mock.patch.object(probe, "MAX_PROCESSES", 1 if limit == "cap" else max_processes), \
                 mock.patch.object(probe.time, "monotonic", side_effect=lambda: now), \
                 mock.patch.object(probe, "_read_script_argv_prefix", side_effect=read) as read_cmdline:
                payload = probe._dispatch(request)
                self.assertTrue(payload["host"]["scanComplete"])
                for result in payload["tasks"].values():
                    self.assertFalse(result["scanComplete"])
                    self.assertEqual(result["errorCode"], "PROC_SCAN_INCOMPLETE")
                self.assertEqual(read_cmdline.call_count, 1)

    def test_tasks_apply_their_own_cap_and_budget_to_a_complete_snapshot(self):
        entries = (_proc_entry_with_uid(str(pid), uid) for pid, uid in ((10, 2000), (11, 1000), (12, 1000)))
        for pid in (10, 11):
            (self.proc / str(pid)).mkdir()
            (self.proc / str(pid) / "cmdline").touch()
        # PID 12 disappears before its cmdline can be read and still consumes an eligible slot.
        with mock.patch.object(probe.os, "scandir", return_value=entries):
            snapshot = probe._collect_proc_cmdline_snapshot(str(self.proc), include_cross_uid=True)
        self.assertTrue(snapshot["scanComplete"])

        with mock.patch.object(probe.os, "scandir") as scandir:
            local = probe.scan_registered_processes(str(self.proc), "boot-phase2", {},
                                                    max_processes=2, proc_snapshot=snapshot)
            cross = probe.scan_registered_processes(str(self.proc), "boot-phase2", {"allowCrossUidScan": True},
                                                    max_processes=2, proc_snapshot=snapshot)
            clock = iter((0.0,))
            with mock.patch.object(probe.time, "monotonic", side_effect=lambda: next(clock, 1.0)):
                expired = probe.scan_registered_processes(str(self.proc), "boot-phase2", {},
                                                          time_budget=0.5, proc_snapshot=snapshot)
        scandir.assert_not_called()
        self.assertTrue(local["scanComplete"], local)
        for result in (cross, expired):
            self.assertFalse(result["scanComplete"])
            self.assertEqual(result["errorCode"], "PROC_SCAN_INCOMPLETE")

    @unittest.skipUnless(os.name == "posix", "requires POSIX filesystem semantics")
    def test_shared_snapshot_still_rejects_pid_changed_during_exact_inspection(self):
        entry = self.root / "train.py"
        entry.touch()
        _write_fake_proc(self.proc, 42, ppid=1, pgid=42, uid=1000, cwd=self.root,
                         argv=["python3", str(entry)], fds={}, start_ticks="12345")
        task = {"taskId": "run", "hostAllowedRoots": [str(self.root)], "allowedDirectories": [str(self.root)],
                "entryPaths": [str(entry)], "allowCrossUidScan": True}
        with mock.patch.object(probe, "_proc_identity", return_value={"bootId": "boot-phase2", "pid": 42, "startTicks": "12346"}) as reread:
            result = probe._dispatch(dict(self.request, tasks=[task]))["tasks"]["run"]
        reread.assert_called_once_with(str(self.proc), 42, "boot-phase2")
        self.assertFalse(result["scanComplete"])
        self.assertEqual(result["errorCode"], "PROC_SCAN_INCOMPLETE")
        self.assertEqual(result["processes"], [])


class Phase2ProbeTests(unittest.TestCase):
    @unittest.skipUnless(os.name == "posix", "requires Linux /proc fixtures and POSIX filesystem semantics")
    def test_missing_secondary_log_preserves_process_scan(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            log = root / "train.log"
            log.write_bytes(b"step=1")
            script = root / "train.py"
            script.touch()
            proc = root / "proc"
            proc.mkdir()
            boot_file = proc / "sys/kernel/random/boot_id"
            boot_file.parent.mkdir(parents=True)
            boot_file.write_text("boot\n", encoding="ascii")
            payload = probe._probe_task_impl({
                "proc": {"root": str(proc)}, "task": {
                    "hostAllowedRoots": [directory], "allowedDirectories": [directory],
                    "entryPaths": [str(script)], "sources": [
                        {"sourceId": "primary", "kind": "log", "path": str(log)},
                        {"sourceId": "secondary", "kind": "log", "path": str(root / "pending.log")},
                    ],
                },
            })
            self.assertTrue(payload["scanComplete"], payload)
            self.assertIsNone(payload["errorCode"])
            self.assertEqual(payload["sources"][1]["errorCode"], "SOURCE_MISSING")

    @unittest.skipUnless(os.name == "posix", "requires Linux /proc fixtures and POSIX filesystem semantics")
    def test_ddp_multiprocess_tree_aggregation(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            proc = root / "proc"
            _init_fake_proc_root(proc)
            task_dir = root / "workspace" / "exp1"
            task_dir.mkdir(parents=True)
            train_py = task_dir / "train.py"
            train_py.write_text("# train\n", encoding="utf-8")
            log_file = task_dir / "train.log"
            log_file.write_text("step=10 loss=0.5\n", encoding="utf-8")
            uid = os.getuid() if hasattr(os, "getuid") else 1000

            # Parent torchrun + 2 DDP rank workers in same PGID sharing log FD
            _write_fake_proc(
                proc, 100, ppid=1, pgid=100, uid=uid, cwd=task_dir,
                argv=["/usr/bin/python3", "/usr/bin/torchrun", "--nproc_per_node=2", "train.py"],
                fds={1: log_file}, start_ticks="1000",
            )
            _write_fake_proc(
                proc, 101, ppid=100, pgid=100, uid=uid, cwd=task_dir,
                argv=["/usr/bin/python3", "train.py", "--local-rank=0"],
                fds={1: log_file}, start_ticks="1010", rss_pages=1024,
            )
            _write_fake_proc(
                proc, 102, ppid=100, pgid=100, uid=uid, cwd=task_dir,
                argv=["/usr/bin/python3", "train.py", "--local-rank=1"],
                fds={1: log_file}, start_ticks="1020", rss_pages=1024,
            )

            res = probe._dispatch({
                "op": "probe_task",
                "proc": {"root": str(proc)},
                "task": {
                    "hostAllowedRoots": [str(root / "workspace")],
                    "allowedDirectories": [str(task_dir)],
                    "entryPaths": ["train.py"],
                    "sources": [{"sourceId": "log", "kind": "log", "path": str(log_file)}],
                },
            })
            self.assertTrue(res["scanComplete"])
            self.assertIsNone(res["errorCode"])
            pids = {p["processKey"]["pid"] for p in res["processes"]}
            self.assertEqual(pids, {100, 101, 102})
            for p in res["processes"]:
                self.assertEqual(p["pgid"], 100)
                self.assertIn("log", p["writerSourceIds"])

    @unittest.skipUnless(os.name == "posix", "requires Linux /proc fixtures and POSIX filesystem semantics")
    def test_over_200_open_fds_does_not_fail_scan(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            proc = root / "proc"
            _init_fake_proc_root(proc)
            task_dir = root / "workspace"
            task_dir.mkdir(parents=True)
            train_py = task_dir / "train.py"
            train_py.write_text("# train\n", encoding="utf-8")
            log_file = task_dir / "train.log"
            log_file.write_text("Epoch 1/10 loss=0.4\n", encoding="utf-8")
            dummy = task_dir / "shard.bin"
            dummy.write_bytes(b"0")
            uid = os.getuid() if hasattr(os, "getuid") else 1000

            fds = {i: dummy for i in range(3, 240)}
            fds[240] = log_file
            _write_fake_proc(
                proc, 200, ppid=1, pgid=200, uid=uid, cwd=task_dir,
                argv=["/usr/bin/python3", "train.py"],
                fds=fds, start_ticks="2000",
            )
            res = probe._dispatch({
                "op": "probe_task",
                "proc": {"root": str(proc)},
                "task": {
                    "hostAllowedRoots": [str(task_dir)],
                    "allowedDirectories": [str(task_dir)],
                    "entryPaths": ["train.py"],
                    "sources": [{"sourceId": "log", "kind": "log", "path": str(log_file)}],
                },
            })
            self.assertTrue(res["scanComplete"])
            self.assertIsNone(res["errorCode"])
            self.assertEqual(len(res["processes"]), 1)
            self.assertFalse(res["processes"][0].get("fdScanTruncated", False))
            self.assertIn("log", res["processes"][0]["writerSourceIds"])

    @unittest.skipUnless(os.name == "posix", "requires Linux /proc fixtures and POSIX filesystem semantics")
    def test_growing_log_during_scan_does_not_trigger_eof_race(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            proc = root / "proc"
            _init_fake_proc_root(proc)
            task_dir = root / "workspace"
            task_dir.mkdir(parents=True)
            train_py = task_dir / "train.py"
            train_py.write_text("# train\n", encoding="utf-8")
            log_file = task_dir / "train.log"
            log_file.write_text("line 1\n", encoding="utf-8")
            uid = os.getuid() if hasattr(os, "getuid") else 1000

            _write_fake_proc(
                proc, 300, ppid=1, pgid=300, uid=uid, cwd=task_dir,
                argv=["/usr/bin/python3", "train.py"],
                fds={1: log_file}, start_ticks="3000",
            )

            real_stat = os.stat
            calls = {"count": 0}

            def growing_stat(path, *args, **kwargs):
                st = real_stat(path, *args, **kwargs)
                if os.path.realpath(str(path)) == os.path.realpath(str(log_file)):
                    calls["count"] += 1
                    if calls["count"] == 2:
                        # Append bytes between initial source stat and FD inspection!
                        with open(log_file, "a", encoding="utf-8") as fh:
                            fh.write("line 2 appended concurrently during scan\n")
                        return real_stat(path, *args, **kwargs)
                return st

            with mock.patch("os.stat", side_effect=growing_stat):
                res = probe._dispatch({
                    "op": "probe_task",
                    "proc": {"root": str(proc)},
                    "task": {
                        "hostAllowedRoots": [str(task_dir)],
                        "allowedDirectories": [str(task_dir)],
                        "entryPaths": ["train.py"],
                        "sources": [{"sourceId": "log", "kind": "log", "path": str(log_file)}],
                    },
                })
            self.assertTrue(res["scanComplete"])
            self.assertIsNone(res["errorCode"])
            self.assertEqual(len(res["processes"]), 1)
            proc_obs = res["processes"][0]
            self.assertTrue(proc_obs["writerEvidenceComplete"])
            self.assertIn("log", proc_obs["writerSourceIds"])

    @unittest.skipUnless(os.name == "posix", "requires Linux /proc fixtures and POSIX filesystem semantics")
    def test_python_module_torchrun_and_tee_pipeline_matching(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            proc = root / "proc"
            _init_fake_proc_root(proc)
            task_dir = root / "workspace"
            task_dir.mkdir(parents=True)
            log_file = task_dir / "train.log"
            log_file.write_text("step=1 loss=1.0\n", encoding="utf-8")
            uid = os.getuid() if hasattr(os, "getuid") else 1000

            # python -u -m mypkg.train piped to `tee train.log` in same PGID!
            _write_fake_proc(
                proc, 401, ppid=400, pgid=400, uid=uid, cwd=task_dir,
                argv=["/usr/bin/python3", "-u", "-m", "mypkg.train", "--epochs", "5"],
                fds={}, start_ticks="4010",
            )
            _write_fake_proc(
                proc, 402, ppid=400, pgid=400, uid=uid, cwd=task_dir,
                argv=["/usr/bin/tee", "-a", str(log_file)],
                fds={3: log_file}, start_ticks="4020", comm="tee",
            )

            res = probe._dispatch({
                "op": "probe_task",
                "proc": {"root": str(proc)},
                "task": {
                    "hostAllowedRoots": [str(task_dir)],
                    "allowedDirectories": [str(task_dir)],
                    "entryPaths": ["module:mypkg.train"],
                    "sources": [{"sourceId": "log", "kind": "log", "path": str(log_file)}],
                },
            })
            self.assertTrue(res["scanComplete"])
            self.assertGreaterEqual(len(res["processes"]), 1)
            p = next(item for item in res["processes"] if item["processKey"]["pid"] == 401)
            self.assertEqual(p["scriptEntry"], "module:mypkg.train")
            self.assertIn("log", p["writerSourceIds"])
            self.assertEqual(p["roleEvidence"], "exact_entry_and_direct_writer_fd")

    @unittest.skipUnless(os.name == "posix", "requires Linux /proc fixtures and POSIX filesystem semantics")
    def test_symlink_latest_log_inside_root_accepted_and_out_of_root_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            allowed = root / "allowed"
            outside = root / "outside"
            allowed.mkdir()
            outside.mkdir()
            real_log = allowed / "run_001.log"
            real_log.write_text("hello inside\n", encoding="utf-8")
            secret = outside / "secret.log"
            secret.write_text("secret\n", encoding="utf-8")

            in_link = allowed / "latest.log"
            os.symlink(str(real_log), in_link)
            out_link = allowed / "escape.log"
            os.symlink(str(secret), out_link)

            ok = probe.open_readonly(str(in_link), [str(allowed)], [str(allowed)], limit_bytes=1024)
            self.assertEqual(ok["status"], "ok")
            self.assertEqual(ok["data"], b"hello inside\n")

            denied = probe.open_readonly(str(out_link), [str(allowed)], [str(allowed)], limit_bytes=1024)
            self.assertNotEqual(denied["status"], "ok")
            self.assertIn(denied["errorCode"], {"PATH_OUTSIDE_TASK_ROOT", "PATH_OUTSIDE_ALLOWED_ROOT", "PATH_OUTSIDE_ALLOWED_ROOTS", "SYMLINK_OUTSIDE_ROOT", "SOURCE_PERMISSION"})

    def test_directory_and_sharded_checkpoint_scanning(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ckpt_root = root / "outputs"
            ckpt_root.mkdir()
            # HuggingFace checkpoint directory with trainer_state.json + safetensors shards
            hf_dir = ckpt_root / "checkpoint-1500"
            hf_dir.mkdir()
            (hf_dir / "model-00001-of-00002.safetensors").write_bytes(b"a" * 1024)
            (hf_dir / "model-00002-of-00002.safetensors").write_bytes(b"b" * 2048)
            (hf_dir / "trainer_state.json").write_text(
                json.dumps({"global_step": 1500, "epoch": 3.0, "best_metric": 0.42}),
                encoding="utf-8",
            )
            os.utime(hf_dir, (1700000100, 1700000100))

            res = probe.scan_checkpoints([str(ckpt_root)], [str(root)], [str(root)])
            self.assertTrue(res["scanComplete"])
            latest = res["checkpoint"]
            self.assertIsNotNone(latest)
            self.assertEqual(latest["name"], "checkpoint-1500")
            self.assertTrue(latest["isDirectory"])
            self.assertEqual(latest["fileCount"], 3)
            self.assertEqual(latest["fileStepIndex"], 1500)
            self.assertEqual(latest["stepSource"], "metadata")
            self.assertGreaterEqual(int(latest["sizeBytes"]), 3072)

    @unittest.skipUnless(os.name == "posix", "requires Linux /proc fixtures and POSIX filesystem semantics")
    def test_discover_processes_rpc(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            proc = root / "proc"
            _init_fake_proc_root(proc)
            task_dir = root / "proj"
            task_dir.mkdir()
            log_file = task_dir / "train.log"
            log_file.write_text("epoch 1\n", encoding="utf-8")
            uid = os.getuid() if hasattr(os, "getuid") else 1000

            _write_fake_proc(
                proc, 555, ppid=1, pgid=555, uid=uid, cwd=task_dir,
                argv=["/usr/bin/python3", "train_llm.py", "--lr", "1e-4"],
                fds={1: log_file}, start_ticks="5550",
            )
            # Basic GPU CSV order: index,uuid,utilization.gpu,memory.used,memory.total
            gpu_csv = "0, GPU-aaaa, 85, 42000, 81920\n"
            apps_csv = "555, GPU-aaaa, 41500\n"
            with mock.patch.object(probe, "_find_nvidia_smi", return_value="/usr/bin/nvidia-smi"), \
                 mock.patch.object(probe, "_run_bounded_command", side_effect=[
                     (gpu_csv.encode("utf-8"), None),
                     (apps_csv.encode("utf-8"), None),
                 ]):
                res = probe._dispatch({"op": "discover_processes", "proc": {"root": str(proc)}})
            self.assertIsNone(res["errorCode"])
            procs = res["processes"]
            self.assertEqual(len(procs), 1)
            item = procs[0]
            self.assertEqual(item["pid"], 555)
            self.assertEqual(item["pgid"], 555)
            self.assertEqual(item["gpuIndices"], [0])
            self.assertEqual(item["gpuMemoryMiB"], 41500.0)
            self.assertIn(str(log_file), item["openLogPaths"])
            self.assertEqual(item["suggestedEntry"], "train_llm.py")

    @unittest.skipUnless(os.name == "posix", "requires Linux /proc fixtures and POSIX filesystem semantics")
    def test_host_system_health_and_rich_gpu_telemetry(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            proc = root / "proc"
            _init_fake_proc_root(proc)
            # Exact rich GPU CSV order:
            # index,uuid,utilization.gpu,memory.used,memory.total,memory.free,name,temperature.gpu,power.draw,power.limit,fan.speed,pci.bus_id,compute_mode,ecc
            rich_gpu_csv = (
                "0, GPU-1111, 92, 61440, 81920, 20480, NVIDIA H100 80GB HBM3, 68, 512.3, 700.0, 60, 00000000:1B:00.0, Default, 0\n"
            )
            apps_csv = "999, GPU-1111, 60000\n"
            with mock.patch.object(probe, "_find_nvidia_smi", return_value="/usr/bin/nvidia-smi"), \
                 mock.patch.object(probe, "_run_bounded_command", side_effect=[
                     (rich_gpu_csv.encode("utf-8"), None),
                     (apps_csv.encode("utf-8"), None),
                 ]):
                res = probe._dispatch({
                    "op": "probe_host",
                    "proc": {"root": str(proc)},
                    "diskPaths": [str(root)],
                    "richGpu": True,
                })
            self.assertTrue(res["scanComplete"])
            self.assertIn("system", res)
            sys_info = res["system"]
            self.assertGreater(int(sys_info["memoryTotalBytes"]), 0)
            self.assertGreaterEqual(len(sys_info["disks"]), 1)
            gpu = res["gpu"]
            self.assertEqual(gpu["status"], "ok")
            self.assertEqual(len(gpu["devices"]), 1)
            dev = gpu["devices"][0]
            self.assertEqual(dev["name"], "NVIDIA H100 80GB HBM3")
            self.assertEqual(dev["temperatureC"], 68.0)
            self.assertAlmostEqual(dev["powerDrawW"], 512.3)
            self.assertEqual(dev["activeProcesses"][0]["pid"], 999)


if __name__ == "__main__":
    unittest.main()
