import importlib.util
import os
from pathlib import Path
import tempfile
import types
import unittest
from unittest import mock


MODULE_PATH = Path(__file__).parents[2] / "src" / "probe" / "readonly_probe.py"
SPEC = importlib.util.spec_from_file_location("readonly_probe_process_gpu", MODULE_PATH)
probe = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(probe)


def candidate(pid, start_ticks="100", *, evidence=True, role_evidence="exact_script_entry", script_entry="/registered/train.py"):
    return {
        "processKey": {"hostBootId": "boot-a", "pid": pid, "startTicks": start_ticks},
        "roleEvidence": role_evidence,
        "scriptEntry": script_entry,
        "evidenceComplete": evidence,
    }


class ProcessGpuProbeTests(unittest.TestCase):
    def sample(self, rows, csv=b"", query_error=None, *, owners=None, identities=None, utilization=None):
        owners = owners or {}
        identities = identities or {}
        owner_counts = {}
        identity_counts = {}

        def fake_stat(path, follow_symlinks=False):
            pid = int(os.path.basename(path))
            values = owners.get(pid, [1000])
            index = owner_counts.get(pid, 0)
            owner_counts[pid] = index + 1
            uid = values[min(index, len(values) - 1)]
            return types.SimpleNamespace(st_uid=uid)

        def fake_identity(_root, pid, boot_id):
            values = identities.get(pid, ["100"])
            index = identity_counts.get(pid, 0)
            identity_counts[pid] = index + 1
            return {"bootId": boot_id, "pid": pid, "startTicks": values[min(index, len(values) - 1)]}

        with mock.patch.object(probe.os, "getuid", return_value=1000, create=True), \
             mock.patch.object(probe.os, "stat", side_effect=fake_stat), \
             mock.patch.object(probe, "_proc_identity", side_effect=fake_identity), \
             mock.patch.object(probe, "_query_process_gpu_csv", return_value=(csv, query_error)) as query, \
             mock.patch.object(probe, "_process_gpu_utilization", return_value=utilization or {}), \
             mock.patch.object(probe.time, "time_ns", return_value=1_765_000_000_000_000_000):
            result = probe._sample_process_gpu("/fake-proc", "boot-a", rows, [
                {"uuid": "GPU-aaa", "index": 6},
                {"uuid": "GPU-bbb", "index": 0},
            ])
        return result, query

    def test_nvml_use_is_covered_by_a_final_pid_identity_check(self):
        result, _ = self.sample([candidate(101)], b"101, GPU-aaa, 8\n", utilization={(101, "GPU 6"): 74}, identities={101: ["100", "100", "200"]})
        self.assertEqual(result["samples"], [])
        self.assertEqual(result["processKeys"], [])

    def test_recent_nvml_samples_are_filtered_by_pid_lifetime_gpu_and_age(self):
        now_us = 1_000_000_000
        samples = [(101, "GPU 6", now_us - 100_000, 74), (101, "GPU 6", now_us - 200_000, 64),
                   (101, "GPU 6", now_us - 700_000, 99), (101, "GPU 6", now_us - 6_000_000, 99),
                   (999, "GPU 6", now_us - 100_000, 99), (101, "GPU 0", now_us - 100_000, 99)]
        with mock.patch.object(probe.time, "time_ns", return_value=now_us * 1000), \
             mock.patch.object(probe.time, "CLOCK_BOOTTIME", 7, create=True), \
             mock.patch.object(probe.time, "clock_gettime_ns", return_value=900_000_000_000, create=True), \
             mock.patch.object(probe.os, "sysconf", return_value=100, create=True), \
             mock.patch.object(probe, "_nvml_process_samples", return_value=samples):
            result = probe._process_gpu_utilization({101: candidate(101, "89950")["processKey"]}, {"GPU-aaa": "GPU 6"}, {(101, "GPU 6"): 1})
        self.assertEqual(result, {(101, "GPU 6"): 74})

    def test_nvml_unavailability_keeps_unknown_as_unknown(self):
        with mock.patch.object(probe.time, "CLOCK_BOOTTIME", 7, create=True), \
             mock.patch.object(probe.time, "clock_gettime_ns", return_value=900_000_000_000, create=True), \
             mock.patch.object(probe.os, "sysconf", return_value=100, create=True), \
             mock.patch.object(probe, "_nvml_process_samples", side_effect=OSError("unsupported")):
            self.assertEqual(probe._process_gpu_utilization({101: candidate(101)["processKey"]}, {"GPU-aaa": "GPU 6"}, {(101, "GPU 6"): 1}), {})

    def test_multiple_processes_and_gpus_filter_foreign_pid_and_deduplicate(self):
        rows = [candidate(101), candidate(102), candidate(103)]
        csv = (
            b"999, GPU-aaa, 777\n"  # unrelated PID is dropped
            b"101, GPU-aaa, 0\n"
            b"101, GPU-aaa, 0\n"  # duplicate does not increase memory
            b"101, GPU-bbb, 4\n"
            b"102, GPU-bbb, N/A\n"
        )
        result, query = self.sample(rows, csv)

        self.assertEqual(query.call_count, 1)
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["observedAt"], 1_765_000_000_000)
        self.assertEqual(result["errorCode"], None)
        self.assertEqual([key["pid"] for key in result["processKeys"]], [101, 102, 103])
        self.assertEqual(
            [(sample["processKey"]["pid"], sample["deviceId"], sample["memoryBytes"], sample["utilizationPercent"])
             for sample in result["samples"]],
            [(101, "GPU 0", 4 * 1024 * 1024, None),
             (101, "GPU 6", 0, None),
             (102, "GPU 0", None, None)],
        )
        for sample in result["samples"]:
            self.assertEqual(sample["processKey"], sample["keyBeforeSample"])
            self.assertEqual(sample["processKey"], sample["keyAfterSample"])
        self.assertNotIn(999, [key["pid"] for key in result["processKeys"]])

    def test_no_verified_targets_skips_nvidia_and_does_not_claim_process_keys(self):
        result, query = self.sample([
            candidate(101, evidence=False),
            candidate(102, role_evidence="none"),
            candidate(103, script_entry=None),
        ])
        self.assertEqual(result["status"], "unavailable")
        self.assertEqual(result["errorCode"], "NO_VERIFIED_PROCESS_CANDIDATES")
        self.assertEqual(result["samples"], [])
        self.assertEqual(result["processKeys"], [])
        query.assert_not_called()

    def test_empty_process_rows_is_ok_without_nvidia_call(self):
        result, query = self.sample([])
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["samples"], [])
        self.assertEqual(result["processKeys"], [])
        query.assert_not_called()

    def test_pid_reuse_between_sample_checks_discards_sample_and_process_key(self):
        result, query = self.sample([candidate(101)], b"101, GPU-aaa, 8\n", identities={101: ["100", "101"]})
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["samples"], [])
        self.assertEqual(result["processKeys"], [])
        query.assert_called_once()

    def test_owner_change_between_sample_checks_discards_sample_and_process_key(self):
        result, query = self.sample([candidate(101)], b"101, GPU-aaa, 8\n", owners={101: [1000, 2000]})
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["samples"], [])
        self.assertEqual(result["processKeys"], [])
        query.assert_called_once()

    def test_timeout_keeps_only_stable_checked_keys_and_returns_no_samples(self):
        result, _query = self.sample([candidate(101)], query_error="NVIDIA_SMI_TIMEOUT")
        self.assertEqual(result["status"], "unavailable")
        self.assertEqual(result["errorCode"], "NVIDIA_SMI_TIMEOUT")
        self.assertEqual(result["samples"], [])
        self.assertEqual(result["processKeys"], [candidate(101)["processKey"]])

    def test_unmapped_uuid_is_unavailable_without_returning_raw_row(self):
        result, _query = self.sample([candidate(101)], b"101, GPU-secret-unmapped, 9\n")
        self.assertEqual(result["status"], "unavailable")
        self.assertEqual(result["errorCode"], "GPU_DEVICE_UNMAPPED")
        self.assertEqual(result["samples"], [])
        self.assertNotIn("GPU-secret-unmapped", repr(result))
        self.assertNotIn("csv", result)

    def test_unsupported_query_is_isolated_and_has_no_stderr_or_csv_in_payload(self):
        result, _query = self.sample([candidate(101)], query_error="NVIDIA_SMI_UNAVAILABLE")
        self.assertEqual(result["status"], "unavailable")
        self.assertEqual(result["errorCode"], "NVIDIA_SMI_UNAVAILABLE")
        self.assertNotIn("stderr", repr(result).lower())

    def test_device_mapping_requires_unique_uuid_and_index_and_skips_command(self):
        rows = [candidate(101)]
        with mock.patch.object(probe.os, "getuid", return_value=1000, create=True), \
             mock.patch.object(probe, "_query_process_gpu_csv") as query:
            result = probe._sample_process_gpu("/fake-proc", "boot-a", rows, [
                {"uuid": "GPU-aaa", "index": 6}, {"uuid": "GPU-bbb", "index": 6},
            ])
        self.assertEqual(result["status"], "unavailable")
        self.assertEqual(result["errorCode"], "GPU_DEVICE_LIST_INVALID")
        query.assert_not_called()

    def test_query_uses_fixed_compute_apps_command_and_timeout(self):
        with mock.patch.object(probe, "_find_nvidia_smi", return_value="/usr/bin/nvidia-smi"), \
             mock.patch.object(probe, "_run_bounded_process_command", return_value=(b"", None)) as run:
            self.assertEqual(probe._query_process_gpu_csv(), (b"", None))
        self.assertEqual(run.call_args.args[0], "/usr/bin/nvidia-smi")
        self.assertEqual(run.call_args.args[1], ["--query-compute-apps=pid,gpu_uuid,used_gpu_memory", "--format=csv,noheader,nounits"])
        self.assertEqual(run.call_args.kwargs["timeout_seconds"], 2.5)

    def test_dispatch_opt_in_payload_failure_does_not_change_scan_or_logs(self):
        with tempfile.TemporaryDirectory() as directory:
            proc_root = Path(directory) / "proc"
            boot_file = proc_root / "sys" / "kernel" / "random" / "boot_id"
            boot_file.parent.mkdir(parents=True)
            boot_file.write_text("boot-a\n", encoding="ascii")
            scan = {
                "scanComplete": True,
                "errorCode": None,
                "candidates": [],
            }
            scan["candidates"] = [{
                "processKey": candidate(101)["processKey"],
                "role": "unknown", "writerSources": [], "writerSourceEvidence": {},
                "cwd": "/registered", "scriptEntry": "/registered/train.py",
                "interpreterFlags": [], "evidenceComplete": True,
                "writerEvidenceComplete": True,
            }]
            with mock.patch.object(probe, "scan_registered_processes", return_value=scan), \
                 mock.patch.object(probe.os, "getuid", return_value=1000, create=True), \
                 mock.patch.object(probe.os, "stat", return_value=types.SimpleNamespace(st_uid=1000)), \
                 mock.patch.object(probe, "_proc_identity", return_value={"bootId": "boot-a", "pid": 101, "startTicks": "100"}), \
                 mock.patch.object(probe, "_find_nvidia_smi", return_value="/mock/nvidia-smi"), \
                 mock.patch.object(probe, "_query_process_gpu_csv", return_value=(None, "NVIDIA_SMI_TIMEOUT")):
                payload = probe._dispatch({
                    "op": "probe_task", "proc": {"root": str(proc_root)}, "task": {"sources": []},
                    "includeProcessGpu": True, "gpuDevices": [{"uuid": "GPU-aaa", "index": 0}],
                })
            self.assertTrue(payload["scanComplete"])
            self.assertIsNone(payload["errorCode"])
            self.assertEqual(payload["processGpu"]["errorCode"], "NVIDIA_SMI_TIMEOUT")
            self.assertEqual(payload["processes"][0]["processKey"]["pid"], 101)
            self.assertEqual(payload["sources"], [])

    def test_dispatch_default_does_not_add_process_gpu_or_query_nvidia(self):
        with tempfile.TemporaryDirectory() as directory:
            proc_root = Path(directory) / "proc"
            boot_file = proc_root / "sys" / "kernel" / "random" / "boot_id"
            boot_file.parent.mkdir(parents=True)
            boot_file.write_text("boot-a\n", encoding="ascii")
            with mock.patch.object(probe, "scan_registered_processes", return_value={"scanComplete": True, "errorCode": None, "candidates": []}), \
                 mock.patch.object(probe, "_query_process_gpu_csv") as query:
                payload = probe._dispatch({"op": "probe_task", "proc": {"root": str(proc_root)}, "task": {"sources": []}})
            self.assertNotIn("processGpu", payload)
            query.assert_not_called()


class BatchGpuProbeTests(unittest.TestCase):
    def setUp(self):
        self.rows = {"a": [candidate(101)], "b": [candidate(102)]}
        self.devices = b"0, GPU-aaa, 12, 64, 8192\n1, GPU-bbb, 20, 80, 8192\n"
        self.apps = b"101, GPU-aaa, 8, python\n102, GPU-bbb, 9, python\n"
        self.owners = {}
        self.ticks = {}
        self.stat_calls = {}
        self.identity_calls = {}
        self.now_us = 1_000_000_000
        self.elapsed = 0
        self.clock = 100.0

        def scan(_root, _boot_id, task, *, proc_snapshot):
            self.assertIs(proc_snapshot, snapshot.return_value)
            return {"scanComplete": True, "errorCode": None, "candidates": self.rows[task["taskId"]]}

        def command(_exe, args, **kwargs):
            if args[0].startswith("--query-gpu="):
                return self.devices, None
            self.clock += self.elapsed
            return self.apps, None

        def sample(_devices, pids, _since, **kwargs):
            return [(pid, device, self.now_us, 74) for pid in pids for device in _devices.values()]

        self.enterContext(mock.patch.object(probe, "_read_host_boot_id", return_value="boot-a"))
        self.find = self.enterContext(mock.patch.object(probe, "_find_nvidia_smi", return_value="/usr/bin/nvidia-smi"))
        snapshot = self.enterContext(mock.patch.object(probe, "_collect_proc_cmdline_snapshot"))
        self.enterContext(mock.patch.object(probe, "scan_registered_processes", side_effect=scan))
        self.enterContext(mock.patch.object(probe, "_pwd", None))
        self.enterContext(mock.patch.object(probe.time, "time_ns", return_value=self.now_us * 1000))
        self.enterContext(mock.patch.object(probe.time, "monotonic", side_effect=lambda: self.clock))
        self.enterContext(mock.patch.object(probe.time, "CLOCK_BOOTTIME", 7, create=True))
        self.enterContext(mock.patch.object(probe.time, "clock_gettime_ns", return_value=900_000_000_000, create=True))
        self.enterContext(mock.patch.object(probe.os, "sysconf", return_value=100, create=True))
        self.uid = self.enterContext(mock.patch.object(probe.os, "getuid", return_value=1000, create=True))
        self.run_command = self.enterContext(mock.patch.object(probe, "_run_bounded_command", side_effect=command))
        self.nvml = self.enterContext(mock.patch.object(probe, "_nvml_process_samples", side_effect=sample))

    def dispatch(self, cross_uid=(), **options):
        def stat(path, *, follow_symlinks):
            pid = int(os.path.basename(path))
            index = self.stat_calls.get(pid, 0)
            self.stat_calls[pid] = index + 1
            values = self.owners.get(pid, [1000])
            return types.SimpleNamespace(st_uid=values[min(index, len(values) - 1)])

        def identity(_root, pid, boot_id):
            index = self.identity_calls.get(pid, 0)
            self.identity_calls[pid] = index + 1
            values = self.ticks.get(pid, ["100"])
            return {"bootId": boot_id, "pid": pid, "startTicks": values[min(index, len(values) - 1)]}

        request = {
            "op": "probe_host_and_tasks", "includeProcessGpu": True, "includeSystemHealth": False,
            "tasks": [{"taskId": tid, "allowCrossUidScan": tid in cross_uid} for tid in self.rows],
            **options,
        }
        with mock.patch.object(probe.os, "stat", side_effect=stat), \
             mock.patch.object(probe, "_proc_identity", side_effect=identity):
            result = probe._dispatch(request)
        self.host_gpu = result["host"]["gpu"]
        return {tid: payload["processGpu"] for tid, payload in result["tasks"].items()}

    def test_six_tasks_share_both_queries_and_one_nvml_pass(self):
        self.rows = {str(pid): [candidate(pid)] for pid in range(101, 107)}
        self.apps = "".join(f"{pid}, GPU-aaa, {pid}, python3, --arg=1\n" for pid in range(101, 107)).encode()
        tasks = self.dispatch(timeoutBudgetMs=15_000)
        self.assertEqual(len(tasks), 6)
        self.assertEqual(self.run_command.call_count, 2)
        devices, apps = self.run_command.call_args_list
        self.assertTrue(devices.args[1][0].startswith("--query-gpu="))
        self.assertEqual(devices.kwargs["timeout_seconds"], 3.5)
        self.assertEqual(apps.args[1], ["--query-compute-apps=pid,gpu_uuid,used_gpu_memory,process_name",
                                        "--format=csv,noheader,nounits"])
        self.assertEqual(apps.kwargs["timeout_seconds"], 2.5)
        self.nvml.assert_called_once_with({"GPU-aaa": "GPU 0"}, set(range(101, 107)), self.now_us - 5_000_000,
                                         deadline=115.0)
        active = self.host_gpu["devices"][0]["activeProcesses"]
        self.assertEqual(len(active), 6)
        self.assertEqual(self.host_gpu["devices"][1]["activeProcesses"], [])
        for pid, app in enumerate(active, 101):
            self.assertEqual(app, {"pid": pid, "command": "python3, --arg=1", "user": "1000",
                                   "memoryMiB": pid, "smUtilPct": None})
            key = candidate(pid)["processKey"]
            task = tasks[str(pid)]
            self.assertEqual(task["status"], "ok")
            self.assertEqual(task["processKeys"], [key])
            self.assertEqual(task["samples"], [{
                "processKey": key, "keyBeforeSample": key, "keyAfterSample": key,
                "deviceId": "GPU 0", "memoryBytes": pid * 1024 * 1024, "utilizationPercent": 74,
            }])
        self.assertEqual(self.identity_calls, {pid: 3 for pid in range(101, 107)})
        self.assertEqual(self.stat_calls, self.identity_calls)

    def test_shared_pids_use_each_tasks_uid_policy_at_every_pass(self):
        self.rows = {tid: [candidate(pid) for pid in range(101, 105)] for tid in ("a", "b")}
        self.owners = {101: [2000], 102: [1000, 2000], 103: [1000, 1000, 2000]}
        self.apps = "".join(f"{pid}, GPU-aaa, 8, train\n" for pid in range(101, 105)).encode()
        tasks = self.dispatch(cross_uid={"b"})
        for tid, expected in (("a", [104]), ("b", [101, 102, 103, 104])):
            self.assertEqual([key["pid"] for key in tasks[tid]["processKeys"]], expected)
            self.assertEqual([s["processKey"]["pid"] for s in tasks[tid]["samples"]], expected)
        self.assertEqual(self.identity_calls, {pid: 3 for pid in range(101, 105)})
        self.assertEqual(self.stat_calls, self.identity_calls)

    def test_reuse_during_either_query_drops_only_recycled_pids(self):
        self.rows["c"] = [candidate(103)]
        self.ticks = {101: ["100", "101"], 102: ["100", "100", "102"]}
        self.apps += b"103, GPU-aaa, 42, train\n"
        tasks = self.dispatch()
        for tid in ("a", "b"):
            self.assertEqual(tasks[tid]["status"], "ok")
            self.assertEqual(tasks[tid]["processKeys"], [])
            self.assertEqual(tasks[tid]["samples"], [])
        self.assertEqual(tasks["c"]["samples"][0]["processKey"]["pid"], 103)
        self.assertEqual(self.nvml.call_args.args[1], {102, 103})
        self.assertEqual(self.identity_calls, {101: 2, 102: 3, 103: 3})

    def test_container_namespace_ids_are_mapped_per_task(self):
        self.rows["a"][0]["nsPid"] = 7
        self.rows["b"][0]["nsPid"] = 8
        self.rows["c"] = [dict(candidate(103), nsPid=7)]
        self.apps = b"7, GPU-aaa, 4\n8, GPU-bbb, 10\n"
        tasks = self.dispatch(includeGpuDetails=False)
        self.assertEqual(self.run_command.call_count, 2)
        self.assertEqual(self.run_command.call_args.args[1][0], "--query-compute-apps=pid,gpu_uuid,used_gpu_memory")
        for tid, pid, device in [("a", 101, "GPU 0"), ("b", 102, "GPU 1"), ("c", 103, "GPU 0")]:
            self.assertEqual([(s["processKey"]["pid"], s["deviceId"]) for s in tasks[tid]["samples"]], [(pid, device)])

    def test_bad_rows_do_not_poison_siblings_or_host_details(self):
        self.rows.update({"c": [candidate(103)], "d": [candidate(104)]})
        self.apps = (b"101, GPU-secret, 1, cmd\n102, GPU-aaa, 1.5, cmd\n"
                     b"103, GPU-aaa, 8589934592, cmd\n104, GPU-aaa, N/A, cmd\n")
        tasks = self.dispatch()
        self.assertEqual(tasks["a"]["errorCode"], "GPU_DEVICE_UNMAPPED")
        for tid in ("b", "c"):
            self.assertEqual(tasks[tid]["errorCode"], "NVIDIA_SMI_RESPONSE_INVALID")
        self.assertIsNone(tasks["d"]["samples"][0]["memoryBytes"])
        self.assertEqual(self.nvml.call_args.args[1], {104})
        self.assertEqual([app["pid"] for app in self.host_gpu["devices"][0]["activeProcesses"]], [104])

    def test_response_limits_and_query_errors_preserve_stable_keys(self):
        for output, error, expected in [
            (b"x" * (probe.MAX_PROCESS_GPU_OUTPUT_BYTES + 1), None, "NVIDIA_SMI_RESPONSE_LIMIT"),
            (b"\n" * (probe.MAX_PROCESS_GPU_ROWS + 1), None, "NVIDIA_SMI_RESPONSE_LIMIT"),
            (b"\xff", None, "NVIDIA_SMI_RESPONSE_INVALID"),
            (None, "NVIDIA_SMI_TIMEOUT", "NVIDIA_SMI_TIMEOUT"),
        ]:
            with self.subTest(expected=expected), \
                 mock.patch.object(probe, "_query_process_gpu_csv", return_value=(output, error)):
                tasks = self.dispatch()
                self.assertEqual(tasks["a"]["errorCode"], expected)
                self.assertEqual(tasks["b"]["processKeys"], [candidate(102)["processKey"]])
                self.assertEqual(self.host_gpu["devices"][0]["activeProcesses"], [])
        self.nvml.assert_not_called()

    def test_without_stable_candidates_only_deferred_host_details_need_a_query(self):
        self.rows = {"a": [], "b": [candidate(102, evidence=False)], "c": [candidate(103)], "d": [candidate(104)] * 65}
        self.owners = {103: [2000]}
        tasks = self.dispatch()
        self.assertEqual(tasks["a"]["status"], "ok")
        self.assertEqual(tasks["b"]["errorCode"], "NO_VERIFIED_PROCESS_CANDIDATES")
        self.assertEqual(tasks["c"]["errorCode"], "NO_STABLE_PROCESS_CANDIDATES")
        self.assertEqual(tasks["d"]["errorCode"], "PROCESS_GPU_CANDIDATES_INVALID")
        self.assertEqual(self.run_command.call_count, 2)
        self.assertEqual(self.host_gpu["devices"][0]["activeProcesses"][0]["pid"], 101)
        self.run_command.reset_mock()
        self.dispatch(includeGpuDetails=False)
        self.run_command.assert_called_once()
        self.nvml.assert_not_called()

    def test_gpu_unavailable_or_missing_skips_compute_apps(self):
        self.rows["b"] = []
        self.run_command.side_effect = None
        self.run_command.return_value = (None, "NVIDIA_SMI_TIMEOUT")
        for executable in ("/usr/bin/nvidia-smi", None):
            self.find.return_value = executable
            tasks = self.dispatch()
            self.assertEqual(tasks["a"]["errorCode"], "GPU_DEVICE_LIST_EMPTY")
            self.assertEqual(tasks["b"]["status"], "ok")
        self.run_command.assert_called_once()
        self.nvml.assert_not_called()

    def test_missing_uid_preserves_host_details(self):
        self.uid.return_value = None
        tasks = self.dispatch()
        self.assertEqual(tasks["a"]["errorCode"], "PROCESS_GPU_UID_UNAVAILABLE")
        self.assertEqual(self.host_gpu["devices"][0]["activeProcesses"][0]["pid"], 101)
        self.nvml.assert_not_called()

    def test_soft_budget_skips_only_optional_utilization(self):
        for elapsed, budget in [(6.6, 10_000), (2.6, 5_000.0)]:
            self.elapsed = elapsed
            task = self.dispatch(timeoutBudgetMs=budget)["a"]
            self.assertEqual(task["status"], "ok")
            self.assertEqual(task["processKeys"], [candidate(101)["processKey"]])
            self.assertEqual(task["samples"][0]["memoryBytes"], 8 * 1024 * 1024)
            self.assertIsNone(task["samples"][0]["utilizationPercent"])
        self.nvml.assert_not_called()
        self.elapsed = 6.5
        self.assertEqual(self.dispatch(timeoutBudgetMs=10_000)["a"]["samples"][0]["utilizationPercent"], 74)
        self.nvml.assert_called_once()

    def test_invalid_optional_budgets_do_not_disable_sampling(self):
        for budget in (None, True, "5000", 0, -1):
            self.assertEqual(self.dispatch(timeoutBudgetMs=budget)["a"]["samples"][0]["utilizationPercent"], 74)
            self.assertEqual(self.nvml.call_args.kwargs, {})


if __name__ == "__main__":
    unittest.main()
