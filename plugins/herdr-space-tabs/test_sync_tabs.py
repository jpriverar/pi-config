import copy
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

from sync_tabs import workspace_tokens

SCRIPT = Path(__file__).with_name("sync_tabs.py")


def snapshot():
    return {
        "panes": [],
        "workspaces": [
            {"workspace_id": "w1", "active_tab_id": "w1:t2", "tokens": dict()},
            {"workspace_id": "w2", "active_tab_id": "w2:t1", "tokens": dict()},
        ],
        "tabs": [
            {"tab_id": "w1:t1", "workspace_id": "w1", "label": "shell"},
            {"tab_id": "w1:t2", "workspace_id": "w1", "label": "review"},
            {"tab_id": "w2:t1", "workspace_id": "w2", "label": "research"},
        ],
    }


class TokenTests(unittest.TestCase):
    def test_counts_all_tabs_and_uses_each_spaces_active_id(self):
        self.assertEqual(workspace_tokens(snapshot()), {
            "w1": {"active_tab": "tab: review", "tab_count": "2 tabs", "active_tasks": "0 owned"},
            "w2": {"active_tab": "tab: research", "tab_count": "1 tab", "active_tasks": "0 owned"},
        })

    def test_missing_foreign_and_zero_tab_states_never_guess(self):
        for active in [None, "missing", "w2:t1"]:
            value = snapshot()
            value["workspaces"][0]["active_tab_id"] = active
            self.assertEqual(workspace_tokens(value)["w1"]["active_tab"], "")
        value = snapshot()
        value["tabs"] = []
        self.assertEqual(workspace_tokens(value)["w1"], {"active_tab": "", "tab_count": "0 tabs", "active_tasks": "0 owned"})

    def test_sanitizes_control_sequences_and_caps_the_complete_label(self):
        value = snapshot()
        value["tabs"][1]["label"] = "\x1b]0;secret\x07review\n auth\x1b[31m"
        self.assertEqual(workspace_tokens(value)["w1"]["active_tab"], "tab: review auth")
        value["tabs"][1]["label"] = "😀" * 100
        self.assertEqual(workspace_tokens(value)["w1"]["active_tab"], "tab: " + "😀" * 75)

    def test_rejects_malformed_snapshots_instead_of_clearing_good_metadata(self):
        for value in [{}, {"workspaces": [], "tabs": None}, {"workspaces": [None], "tabs": []}, {"workspaces": [{"workspace_id": "w1"}], "tabs": [{}]}]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                workspace_tokens(value)
        value = snapshot()
        value["tabs"].append(copy.deepcopy(value["tabs"][0]))
        with self.assertRaises(ValueError):
            workspace_tokens(value)



def pi_pane(pane_id="w1:p1", task_id="jp-one", state="assigned", expires="2000000", workspace="w1"):
    data = {"pi_task_state": state, "pi_task_id": task_id, "pi_task_expires_at": expires}
    return {"pane_id": pane_id, "workspace_id": workspace, "tab_id": workspace + ":t1", "agent": "pi", "agent_status": "idle",
            "tokens": data}


class ClaimCountTests(unittest.TestCase):
    def test_counts_distinct_claims_including_idle_but_not_unassigned_or_other_agents(self):
        value = snapshot()
        value["panes"] = [pi_pane(), pi_pane("w1:p2"), pi_pane("w1:p3", "jp-two"),
                          pi_pane("w1:p4", state="unassigned"),
                          {**pi_pane("w1:p5", "jp-three"), "agent": "claude"}]
        self.assertEqual(workspace_tokens(value)["w1"].get("active_tasks"), "2 owned")
        self.assertEqual(workspace_tokens(value)["w2"].get("active_tasks"), "0 owned")

    def test_counts_opted_in_claude_panes_and_deduplicates_across_agents(self):
        value = snapshot()
        claude = {**pi_pane("w1:c1", "jp-two"), "agent": "claude"}
        claude["tokens"]["task_lifecycle_source"] = "jp:claude-tasks"
        duplicate = copy.deepcopy(claude)
        duplicate["pane_id"] = "w1:c2"
        duplicate["tokens"]["pi_task_id"] = "jp-one"
        value["panes"] = [pi_pane(), claude, duplicate]
        self.assertEqual(workspace_tokens(value)["w1"]["active_tasks"], "2 owned")
        claude["tokens"]["pi_task_state"] = "unavailable"
        self.assertEqual(workspace_tokens(value)["w1"]["active_tasks"], "tasks unavailable")

    def test_owned_count_deduplicates_across_phases_without_claiming_runtime_activity(self):
        value = snapshot()
        value["panes"] = [pi_pane("w1:p" + str(i), "jp-one" if i < 3 else "jp-two") for i in range(5)]
        for pane, phase in zip(value["panes"], ["active", "actionable", "waiting", "deferred", "done"]):
            pane["tokens"]["pi_task_phase"] = phase
        self.assertEqual(workspace_tokens(value)["w1"]["active_tasks"], "2 owned")
        self.assertTrue(all(pane["agent_status"] == "idle" for pane in value["panes"]))

    def test_claims_follow_pane_membership_not_workstream_or_task_title(self):
        value = snapshot()
        pane = pi_pane()
        pane["tokens"]["pi_task"] = "Unassigned"
        value["panes"] = [pane]
        self.assertEqual(workspace_tokens(value)["w1"].get("active_tasks"), "1 owned")
        pane.update(workspace_id="w2", tab_id="w2:t1")
        result = workspace_tokens(value)
        self.assertEqual(result["w1"].get("active_tasks"), "0 owned")
        self.assertEqual(result["w2"].get("active_tasks"), "1 owned")
        value["panes"] = []
        self.assertEqual(workspace_tokens(value)["w2"].get("active_tasks"), "0 owned")

    def test_durable_claims_ignore_legacy_deadlines(self):
        for expires in ["1000000", "999999", None, "not-a-date"]:
            with self.subTest(expires=expires):
                value = snapshot()
                pane = pi_pane(expires=expires)
                if expires is None:
                    del pane["tokens"]["pi_task_expires_at"]
                value["panes"] = [pane]
                self.assertEqual(workspace_tokens(value)["w1"]["active_tasks"], "1 owned")

    def test_legacy_expired_report_is_unknown_not_unassigned(self):
        value = snapshot()
        value["panes"] = [pi_pane(state="expired")]
        self.assertEqual(workspace_tokens(value)["w1"]["active_tasks"], "tasks unavailable")

    def test_missing_or_malformed_claim_data_is_not_a_false_zero(self):
        for data in [{}, {"pi_task": "Unassigned"}, {"pi_task_state": "unavailable"},
                     {"pi_task_state": "assigned", "pi_task_id": " jp-one"},
                     {"pi_task_state": "assigned", "pi_task_id": "", "pi_task_expires_at": "2000000"},
                     {"pi_task_state": "mystery"}]:
            with self.subTest(data=data):
                value = snapshot()
                unknown = pi_pane("w1:p2")
                unknown["tokens"] = data
                value["panes"] = [pi_pane(), unknown]
                result = workspace_tokens(value)
                self.assertEqual(result["w1"].get("active_tasks"), "tasks unavailable")
                self.assertEqual(result["w2"].get("active_tasks"), "0 owned")

    def test_invalid_pane_membership_or_absent_panes_cannot_silently_zero_counts(self):
        for value in [{k: v for k, v in snapshot().items() if k != "panes"},
                      {**snapshot(), "panes": [{**pi_pane(), "tab_id": "w2:t1"}]}]:
            with self.assertRaises(ValueError):
                workspace_tokens(value)


FAKE = r'''
import json, os, sys, time
from pathlib import Path
path = Path(os.environ["FIXTURE"])
log = Path(os.environ["CALLS"])
args = sys.argv[1:]
if args == ["api", "snapshot"]:
    if os.environ.get("HANG"):
        time.sleep(20)
    if os.environ.get("MALFORMED"):
        print("not json")
        sys.exit(0)
    value = json.loads(path.read_text())
    with log.open("a") as f: f.write(json.dumps(["snapshot", value["tabs"][1]["label"]]) + "\n")
    print(json.dumps({"result": {"snapshot": value}}))
elif args[:2] == ["workspace", "report-metadata"]:
    if os.environ.get("DISAPPEAR") == args[2]:
        print(json.dumps({"error": {"code": "not_found"}}), file=sys.stderr)
        sys.exit(1)
    if os.environ.get("PUBLISH_STARTED"):
        Path(os.environ["PUBLISH_STARTED"]).touch()
    if os.environ.get("PUBLISH_DELAY"):
        time.sleep(float(os.environ["PUBLISH_DELAY"]))
    if os.environ.get("BLOCK"):
        Path(os.environ["BLOCK"]).touch()
        while not Path(os.environ["RELEASE"]).exists(): time.sleep(0.01)
    value = json.loads(path.read_text())
    row = next(w for w in value["workspaces"] if w["workspace_id"] == args[2])
    for i, item in enumerate(args):
        if item == "--token":
            key, text = args[i + 1].split("=", 1)
            row["tokens"][key] = text
        elif item == "--clear-token": row["tokens"].pop(args[i + 1], None)
    path.write_text(json.dumps(value))
    with log.open("a") as f: f.write(json.dumps(args) + "\n")
    # Herdr 0.8 report-metadata succeeds silently.
else:
    raise RuntimeError(args)
'''


class ProcessTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="herdr-tabs-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.fixture = self.root / "snapshot.json"
        self.fixture.write_text(json.dumps(snapshot()))
        self.log = self.root / "calls.jsonl"
        self.binary = self.root / "fake-herdr"
        self.binary.write_text("#!" + sys.executable + "\n" + FAKE)
        self.binary.chmod(0o700)
        self.state = self.root / "state"
        self.state.mkdir()
        self.env = {**os.environ, "HERDR_ENV": "1", "HERDR_SOCKET_PATH": str(self.root / "test.sock"), "HERDR_BIN_PATH": str(self.binary), "HERDR_PLUGIN_STATE_DIR": str(self.state), "FIXTURE": str(self.fixture), "CALLS": str(self.log)}

    def run_refresh(self, **extra):
        return subprocess.run([sys.executable, "-B", str(SCRIPT)], env={**self.env, **extra}, capture_output=True, text=True, timeout=25)

    def calls(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()] if self.log.exists() else []

    def test_publishes_changed_values_only_and_clears_missing_active_tab(self):
        first = self.run_refresh()
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(len(self.calls()), 3)
        self.assertEqual(self.run_refresh().returncode, 0)
        self.assertEqual(len(self.calls()), 4)
        value = json.loads(self.fixture.read_text())
        value["workspaces"][0]["active_tab_id"] = "missing"
        self.fixture.write_text(json.dumps(value))
        self.assertEqual(self.run_refresh().returncode, 0)
        self.assertIn("--clear-token", self.calls()[-1])
        self.assertNotIn("active_tab", json.loads(self.fixture.read_text())["workspaces"][0]["tokens"])

    def test_malformed_response_and_timeout_make_no_metadata_writes(self):
        malformed = self.run_refresh(MALFORMED="1")
        self.assertNotEqual(malformed.returncode, 0)
        started = time.monotonic()
        hung = self.run_refresh(HANG="1")
        self.assertNotEqual(hung.returncode, 0)
        self.assertLess(time.monotonic() - started, 6)
        self.assertEqual(self.calls(), [])

    def test_closed_space_does_not_prevent_other_spaces_refreshing(self):
        result = self.run_refresh(DISAPPEAR="w1")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(self.fixture.read_text())["workspaces"][1]["tokens"]["active_tab"], "tab: research")

    def test_lock_contention_is_bounded_and_does_not_query_before_lock(self):
        with (self.state / "sync.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            started = time.monotonic()
            result = self.run_refresh()
            self.assertNotEqual(result.returncode, 0)
            self.assertLess(time.monotonic() - started, 15)
            self.assertEqual(self.calls(), [])

    def test_concurrent_events_take_their_snapshot_after_serialization(self):
        block, release = self.root / "blocked", self.root / "release"
        first = subprocess.Popen([sys.executable, "-B", str(SCRIPT)], env={**self.env, "BLOCK": str(block), "RELEASE": str(release)}, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.addCleanup(lambda: first.kill() if first.poll() is None else None)
        deadline = time.monotonic() + 4
        while not block.exists() and time.monotonic() < deadline: time.sleep(0.01)
        self.assertTrue(block.exists())
        second = subprocess.Popen([sys.executable, "-B", str(SCRIPT)], env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.addCleanup(lambda: second.kill() if second.poll() is None else None)
        value = json.loads(self.fixture.read_text())
        value["tabs"][1]["label"] = "new review"
        self.fixture.write_text(json.dumps(value))
        release.touch()
        first.communicate(timeout=8); second.communicate(timeout=8)
        self.assertEqual(first.returncode, 0)
        self.assertEqual(second.returncode, 0)
        self.assertEqual(json.loads(self.fixture.read_text())["workspaces"][0]["tokens"]["active_tab"], "tab: new review")
        self.assertEqual([call for call in self.calls() if call[0] == "snapshot"], [["snapshot", "review"], ["snapshot", "new review"]])

    def test_slow_successful_holder_does_not_drop_the_last_tab_event(self):
        marker = self.root / "publish-started"
        first = subprocess.Popen([sys.executable, "-B", str(SCRIPT)], env={**self.env, "PUBLISH_STARTED": str(marker), "PUBLISH_DELAY": "1.4"}, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.addCleanup(lambda: first.kill() if first.poll() is None else None)
        deadline = time.monotonic() + 4
        while not marker.exists() and time.monotonic() < deadline: time.sleep(0.01)
        self.assertTrue(marker.exists())
        value = json.loads(self.fixture.read_text())
        value["tabs"][1]["label"] = "latest selected tab"
        self.fixture.write_text(json.dumps(value))
        second = self.run_refresh()
        first.communicate(timeout=8)
        self.assertEqual(first.returncode, 0)
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(json.loads(self.fixture.read_text())["workspaces"][0]["tokens"]["active_tab"], "tab: latest selected tab")

    def test_refuses_missing_plugin_context_instead_of_targeting_live_default(self):
        result = self.run_refresh(HERDR_ENV="0")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.calls(), [])


if __name__ == "__main__":
    unittest.main()
