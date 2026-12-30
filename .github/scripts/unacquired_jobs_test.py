"""Offline regression cases, including the annotation from run 42054738038."""

import importlib.util
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "recovery", Path(__file__).with_name("unacquired-jobs.py")
)
recovery = importlib.util.module_from_spec(spec)
spec.loader.exec_module(recovery)


class RecoveryTests(unittest.TestCase):
    def test_only_confirmed_capacity_failure_is_retried(self):
        jobs = [
            {
                "id": 1,
                "name": "macOS",
                "conclusion": "cancelled",
                "steps": [],
                "runner_name": "",
            },
            {
                "id": 2,
                "name": "superseded",
                "conclusion": "cancelled",
                "steps": [],
                "runner_name": "",
            },
            {
                "id": 3,
                "name": "test failure",
                "conclusion": "failure",
                "steps": [{}],
                "runner_name": "hosted",
            },
        ]
        message = "The job was not acquired by Runner of type hosted even after multiple attempts"
        self.assertEqual(
            recovery.unacquired(jobs, {1: [message], 3: [message]}), ["macOS"]
        )

    def test_annotations_are_paginated_and_later_pages_are_checked(self):
        job = {
            "id": 1,
            "name": "macOS",
            "conclusion": "cancelled",
            "steps": [],
            "runner_name": "",
        }
        with patch.object(
            recovery,
            "gh_json",
            side_effect=[
                [{"jobs": [job], "total_count": 1}],
                [[{"message": "queued"}], [{"message": recovery.NOT_ACQUIRED}]],
            ],
        ) as api:
            self.assertEqual(recovery.fetch_unacquired("owner/repo", 10, 1), ["macOS"])
        for call in api.call_args_list:
            self.assertIn("--paginate", call.args)
            self.assertIn("--slurp", call.args)

    def test_mixed_code_and_capacity_failure_is_not_retried(self):
        jobs = [
            {
                "id": 1,
                "name": "macOS",
                "conclusion": "cancelled",
                "steps": [],
                "runner_name": "",
            },
            {
                "id": 2,
                "name": "Tests",
                "conclusion": "failure",
                "steps": [{}],
                "runner_name": "hosted",
            },
        ]
        with patch.object(
            recovery, "gh_json", return_value=[{"jobs": jobs, "total_count": 2}]
        ) as api:
            self.assertEqual(recovery.fetch_unacquired("owner/repo", 10, 1), [])
        self.assertEqual(api.call_count, 1)

    def test_reporting_keeps_capacity_evidence_while_the_gate_is_running(self):
        jobs = [
            {
                "id": 1,
                "name": "macOS",
                "conclusion": "cancelled",
                "runner_name": "",
                "steps": [],
            },
            {"id": 2, "name": "Pipeline Status (test)", "conclusion": None},
        ]
        with patch.object(
            recovery,
            "gh_json",
            side_effect=[
                [{"total_count": 2, "jobs": jobs}],
                [[{"message": recovery.NOT_ACQUIRED}]],
            ],
        ):
            self.assertEqual(
                recovery.fetch_unacquired("owner/repo", 10, 1, report_only=True),
                ["macOS"],
            )

    def test_refuse_incomplete_jobs_and_unexplained_cancellations(self):
        missing = {
            "id": 1,
            "name": "macOS",
            "conclusion": "cancelled",
            "runner_name": "",
            "steps": [],
        }
        annotation = [[{"message": recovery.NOT_ACQUIRED}]]
        with patch.object(
            recovery,
            "gh_json",
            side_effect=[[{"total_count": 2, "jobs": [missing]}], annotation],
        ):
            with self.assertRaisesRegex(ValueError, "Incomplete"):
                recovery.fetch_unacquired("owner/repo", 10, 1)
        for reason in ["cancelled", "failure", "action_required", "startup_failure"]:
            other = dict(missing, id=2, name="Other", conclusion=reason)
            with patch.object(
                recovery,
                "gh_json",
                side_effect=[
                    [{"total_count": 2, "jobs": [missing, other]}],
                    annotation,
                    [[]],
                ],
            ):
                self.assertEqual(recovery.fetch_unacquired("owner/repo", 10, 1), [])

    def test_only_a_confirmed_aggregate_gate_can_accompany_capacity_failure(self):
        missing = {
            "id": 1,
            "name": "macOS",
            "conclusion": "cancelled",
            "steps": [],
            "runner_name": "",
        }
        gate = {
            "id": 2,
            "name": "Pipeline Status (js-server)",
            "conclusion": "failure",
            "runner_name": "hosted",
        }
        for step, message, expected in [
            (
                "Check every prerequisite",
                "Pipeline jobs did not succeed: portability (cancelled)",
                ["macOS"],
            ),
            ("Check every prerequisite", "Script crashed", []),
            ("Checkout", "Pipeline jobs did not succeed: portability (cancelled)", []),
        ]:
            gate["steps"] = [{"name": step, "conclusion": "failure"}]
            with patch.object(
                recovery,
                "gh_json",
                side_effect=[
                    [{"total_count": 2, "jobs": [missing, gate]}],
                    [[{"message": recovery.NOT_ACQUIRED}]],
                    [[{"message": message}]],
                ],
            ):
                self.assertEqual(
                    recovery.fetch_unacquired("owner/repo", 10, 1), expected
                )

    def test_a_manual_restart_invalidates_the_completed_event(self):
        for status, attempt in [("completed", 2), ("in_progress", 1)]:
            run = {
                "workflow_id": 5,
                "head_branch": "main",
                "event": "push",
                "status": status,
                "run_attempt": attempt,
                "conclusion": "failure",
            }
            with patch.object(recovery, "gh_json", return_value=run):
                self.assertFalse(recovery.is_newest_run("owner/repo", 10, 1))

    def test_bounded_retries_never_retry_superseded_or_code_failures(self):
        self.assertEqual(recovery.decide([], 1, True), "nothing")
        self.assertEqual(recovery.decide(["macOS"], 1, False), "superseded")
        self.assertEqual(recovery.decide(["macOS"], 2, True), "rerun")
        self.assertEqual(recovery.decide(["macOS"], 3, True), "give-up")

    def test_newest_run_matches_branch_and_event(self):
        with patch.object(
            recovery,
            "gh_json",
            side_effect=[
                {
                    "workflow_id": 5,
                    "head_branch": "main",
                    "event": "push",
                    "run_attempt": 1,
                    "status": "completed",
                    "conclusion": "failure",
                },
                {"workflow_runs": [{"id": 11}]},
            ],
        ) as api:
            self.assertFalse(recovery.is_newest_run("owner/repo", 10, 1))
        self.assertIn("branch=main", api.call_args.args)
        self.assertIn("event=push", api.call_args.args)


if __name__ == "__main__":
    unittest.main()
