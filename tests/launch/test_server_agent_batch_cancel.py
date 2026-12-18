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
            "requestId": task_id,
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
        self.assertEqual(agent._dispatch(restore, self.launcher)["state"], "cancelled")
        restore["cancelToken"] = cancelled["cancelToken"]
        self.assertEqual(agent._dispatch(restore, self.launcher)["state"], "countdown")
        self.assertEqual(json.loads(path.read_text())["state"], "countdown")
        with mock.patch.object(agent, "_observe_waiter", return_value=("alive", None, None)):
            self.assertEqual(agent._dispatch({**pending, "op": "get_server_wait"}, self.launcher)["state"], "countdown")
        self.assertEqual(agent._dispatch({**missing, "op": "restore_server_wait", "cancelToken": fence["cancelToken"]},
                                         self.launcher)["state"], "missing")

    def test_batch_rejects_invalid_identity_and_out_of_scope_paths_without_mutating_waits(self):
        item = self.item("pending")
        path = self.seed(item, "waiting")
        with tempfile.TemporaryDirectory() as outside:
            link = self.root / "outside"
            link.symlink_to(outside, target_is_directory=True)
            for change, code in (({"taskId": "../invalid"}, "INVALID_REQUEST"),
                                 ({"taskAllowedDirectories": [str(link)]}, "PATH_OUTSIDE_ALLOWED_ROOT"),
                                 ({"stateDir": str(link / "state")}, "STATE_DIRECTORY_INVALID")):
                with self.subTest(change=change):
                    reply = self.dispatch([{**item, **change}])["results"][0]
                    self.assertEqual(reply["errorCode"], code)
                    self.assertTrue(reply["unconfirmed"])
                    self.assertEqual(json.loads(path.read_text())["state"], "waiting")
