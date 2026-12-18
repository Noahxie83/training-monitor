import base64
import errno
import json
import os
from pathlib import Path
import tempfile
import unittest
import uuid
from unittest import mock

from tests.launch import test_server_agent


agent = test_server_agent.agent


@unittest.skipUnless(os.name == "posix", "The SSH waiter uses POSIX file locks")
class ServerAgentBatchCancelTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.launcher = agent._lightweight_launcher()
        self.state = agent._state_directory(str(self.root), self.launcher, create=True, state_dir=str(self.root / "state"))

    def item(self, task_id):
        return {
            "op": "cancel_server_wait",
            "version": 1,
            "requestId": "cancel-item",
            "sourceId": None,
            "taskId": task_id,
            "armId": str(uuid.uuid4()),
            "configHash": "a" * 64,
            "hostAllowedRoots": [str(self.root)],
            "taskAllowedDirectories": [str(self.root)],
            "stateDir": self.state,
        }

    def seed(self, item, state):
        record = agent._base_record({**item, "idleSeconds": 30}, {})
        record["state"] = state
        path = agent._job_path(self.state, record["jobKey"])
        agent._write_json(path, self.state, record, self.launcher)
        return Path(path)

    def dispatch(self, items):
        return agent._dispatch({
            "op": "cancel_server_waits", "version": 1, "requestId": "batch", "sourceId": None, "items": items,
        }, self.launcher)

    def test_cancels_waiting_records_despite_per_item_errors(self):
        first, second, done, different, invalid = (self.item(name) for name in ("first", "second", "done", "different", "invalid"))
        paths = [self.seed(first, "waiting"), self.seed(second, "countdown")]
        already_cancelled = self.seed(done, "cancelled")
        mismatch = self.seed({**different, "configHash": "b" * 64}, "waiting")
        invalid["taskAllowedDirectories"] = []
        reply = self.dispatch([first, invalid, done, different, second])

        self.assertTrue(reply["ok"])
        results = reply["results"]
        self.assertEqual([row["taskId"] for row in results], ["first", "invalid", "done", "different", "second"])
        self.assertEqual([row["state"] for row in results], ["cancelled", "failed", "cancelled", "failed", "cancelled"])
        self.assertEqual([results[1]["errorCode"], results[3]["errorCode"]], ["INVALID_REQUEST", "CONFIG_CHANGED"])
        self.assertTrue(results[1]["unconfirmed"] and results[3]["unconfirmed"])
        for path in [*paths, already_cancelled]:
            self.assertEqual(json.loads(path.read_text())["state"], "cancelled")
        self.assertEqual(json.loads(mismatch.read_text())["state"], "waiting")

    def test_requires_a_batch_of_one_to_128_items(self):
        for items in (None, {}, [], [None] * 129):
            with self.subTest(items=type(items)), self.assertRaisesRegex(agent._AgentError, "INVALID_REQUEST"):
                self.dispatch(items)
        results = self.dispatch([None] * 128)["results"]
        self.assertEqual(len(results), 128)
        self.assertTrue(all(row["errorCode"] == "INVALID_REQUEST" for row in results))

    def test_restore_resumes_only_the_wait_cancelled_by_its_own_operation(self):
        pending, missing = self.item("pending"), self.item("missing")
        path = self.seed(pending, "countdown")
        cancelled, fence = self.dispatch([pending, missing])["results"]
        self.assertTrue(cancelled["cancelledWait"])
        self.assertNotIn("cancelledWait", fence)
        duplicate = self.dispatch([pending])["results"][0]
        self.assertNotIn("cancelToken", duplicate)
        restore = {**pending, "op": "restore_server_wait", "cancelToken": str(uuid.uuid4())}
        self.assertNotIn("restoreAcknowledged", agent._dispatch(restore, self.launcher))
        restore["cancelToken"] = cancelled["cancelToken"]
        self.assertTrue(agent._dispatch(restore, self.launcher)["restoreAcknowledged"])
        self.assertEqual(json.loads(path.read_text())["state"], "countdown")
        with mock.patch.object(agent, "_observe_waiter", return_value=("alive", None, None)):
            self.assertEqual(agent._dispatch({**pending, "op": "get_server_wait"}, self.launcher)["state"], "countdown")
        restored = agent._dispatch({**missing, "op": "restore_server_wait", "cancelToken": fence["cancelToken"]}, self.launcher)
        self.assertEqual(restored["state"], "missing")
        self.assertTrue(restored["restoreAcknowledged"])

    def test_caller_token_replays_a_lost_cancel_reply_and_fences_delayed_requests_after_restore(self):
        item = {**self.item("pending"), "cancelToken": str(uuid.uuid4())}
        path = self.seed(item, "waiting")
        self.assertEqual(self.dispatch([item])["results"][0]["cancelToken"], item["cancelToken"])
        self.assertEqual(json.loads(path.read_text())["cancelToken"], item["cancelToken"])
        repeated = self.dispatch([item])["results"][0]
        self.assertEqual(repeated["state"], "cancelled")
        self.assertEqual(repeated["cancelToken"], item["cancelToken"])

        wrong = {**item, "op": "restore_server_wait", "cancelToken": str(uuid.uuid4())}
        self.assertNotIn("restoreAcknowledged", agent._dispatch(wrong, self.launcher))
        restore = {**item, "op": "restore_server_wait"}
        self.assertTrue(agent._dispatch(restore, self.launcher)["restoreAcknowledged"])
        self.assertTrue(agent._dispatch(restore, self.launcher)["restoreAcknowledged"])
        delayed = agent._dispatch(item, self.launcher)
        self.assertEqual(delayed["errorCode"], "SERVER_WAIT_CANCEL_ABORTED")
        self.assertEqual(json.loads(path.read_text())["state"], "waiting")

        later = {**item, "cancelToken": str(uuid.uuid4())}
        self.assertEqual(agent._dispatch(later, self.launcher)["cancelToken"], later["cancelToken"])
        self.assertNotIn("restoreAcknowledged", agent._dispatch(restore, self.launcher))
        self.assertEqual(json.loads(path.read_text())["cancelToken"], later["cancelToken"])

    def test_restore_fences_an_operation_even_if_cancel_has_not_arrived_or_reserved_an_arm(self):
        for cancelled in (False, True):
            with self.subTest(cancelled=cancelled):
                item = {**self.item("unowned"), "cancelToken": str(uuid.uuid4())}
                path = Path(agent._job_path(self.state, agent._job_key(item["taskId"], item["armId"])))
                if cancelled:
                    self.assertEqual(agent._dispatch(item, self.launcher)["cancelToken"], item["cancelToken"])
                    self.assertTrue(path.exists())
                restore = agent._dispatch({**item, "op": "restore_server_wait"}, self.launcher)
                self.assertTrue(restore["restoreAcknowledged"])
                self.assertEqual(restore["state"], "missing")
                self.assertFalse(path.exists())
                self.assertEqual(self.dispatch([item])["results"][0]["errorCode"], "SERVER_WAIT_CANCEL_ABORTED")
                self.assertFalse(path.exists())

    def test_restore_write_enospc_returns_exit_two_without_acknowledgment(self):
        item = self.item("pending")
        path = self.seed(item, "waiting")
        cancel = self.dispatch([item])["results"][0]
        restore = {**item, "op": "restore_server_wait", "cancelToken": cancel["cancelToken"]}
        encoded = base64.b64encode(json.dumps(restore).encode()).decode("ascii")
        with mock.patch.object(agent, "REQUEST_B64", encoded), \
             mock.patch.object(agent, "_write_json", side_effect=OSError(errno.ENOSPC, "no space")):
            code, frame = agent._manager_main()
        self.assertEqual(code, 2)
        payload = frame["payload"]
        self.assertEqual((payload["armId"], payload["configHash"]), (item["armId"], item["configHash"]))
        self.assertEqual((payload["state"], payload["errorCode"]), ("failed", "STATE_DISK_SPACE_LOW"))
        self.assertNotIn("restoreAcknowledged", payload)
        self.assertEqual(json.loads(path.read_text())["state"], "cancelled")
        self.assertTrue(agent._dispatch(restore, self.launcher)["restoreAcknowledged"])
        self.assertEqual(json.loads(path.read_text())["state"], "waiting")

    def test_explicitly_acknowledges_restore_of_an_already_failed_record(self):
        item = self.item("previously-failed")
        path = self.seed(item, "failed")
        cancel = self.dispatch([item])["results"][0]
        restore = {**item, "op": "restore_server_wait", "cancelToken": cancel["cancelToken"]}
        result = agent._dispatch(restore, self.launcher)
        self.assertEqual(result["state"], "blocked")
        self.assertTrue(result["restoreAcknowledged"])
        self.assertIsNone(result["errorCode"])
        self.assertEqual(json.loads(path.read_text())["state"], "failed")

    def test_batch_rejects_invalid_identity_and_out_of_scope_paths_without_mutating_waits(self):
        item = self.item("pending")
        path = self.seed(item, "waiting")
        with tempfile.TemporaryDirectory() as outside:
            link = self.root / "outside"
            link.symlink_to(outside, target_is_directory=True)
            for change, code in (({"taskId": "\0invalid"}, "INVALID_REQUEST"),
                                 ({"taskAllowedDirectories": [str(link)]}, "PATH_OUTSIDE_ALLOWED_ROOT"),
                                 ({"stateDir": str(link / "state")}, "STATE_DIRECTORY_INVALID")):
                with self.subTest(change=change):
                    reply = self.dispatch([{**item, **change}])["results"][0]
                    self.assertEqual(reply["errorCode"], code)
                    self.assertTrue(reply["unconfirmed"])
                    self.assertEqual(json.loads(path.read_text())["state"], "waiting")

    def test_opaque_task_ids_match_the_shared_contract_and_legacy_lookup_requires_identity(self):
        fixture = json.loads((test_server_agent.ROOT / "tests" / "fixtures" / "wait-task-ids.json").read_text(encoding="utf-8"))
        valid = list(fixture["canonical"])
        invalid = list(fixture["invalid"])
        for case in fixture["lengthCases"]:
            (valid if case["valid"] else invalid).append(case["unit"] * case["count"])
        for task_id in valid:
            with self.subTest(task_id=task_id):
                self.assertNotIn("legacyTaskId", agent._validate_manager_request(self.item(task_id)))
                self.assertEqual(self.dispatch([self.item(task_id)])["results"][0]["state"], "cancelled")
        for task_id in invalid:
            with self.subTest(task_id=task_id), self.assertRaisesRegex(agent._AgentError, "INVALID_REQUEST"):
                agent._validate_manager_request(self.item(task_id))

        other = self.root / "other"
        other.mkdir()
        for task_id in fixture["legacy"]:
            with self.subTest(task_id=task_id):
                item = self.item(task_id)
                self.assertTrue(agent._validate_manager_request(item)["legacyTaskId"])
                missing = self.dispatch([item])["results"][0]
                self.assertEqual(missing["state"], "missing")
                self.assertNotIn("cancelToken", missing)
                path = self.seed(item, "failed")
                self.assertEqual(path.parent, Path(self.state))
                self.assertEqual(agent._dispatch({**item, "op": "get_server_wait"}, self.launcher)["state"], "failed")
                wrong_scope = {**item, "taskAllowedDirectories": [str(other)]}
                self.assertEqual(self.dispatch([wrong_scope])["results"][0]["errorCode"], "CONFIG_CHANGED")
                wrong_hash = {**item, "configHash": "b" * 64}
                self.assertEqual(self.dispatch([wrong_hash])["results"][0]["errorCode"], "CONFIG_CHANGED")
                self.assertEqual(json.loads(path.read_text())["state"], "failed")
                cancelled = self.dispatch([item])["results"][0]
                self.assertEqual(cancelled["state"], "cancelled")
                self.assertEqual(cancelled["taskId"], task_id)
                result = agent._dispatch({**item, "op": "restore_server_wait", "cancelToken": cancelled["cancelToken"]}, self.launcher)
                self.assertTrue(result["restoreAcknowledged"])
