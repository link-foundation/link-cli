#!/usr/bin/env python3
"""Find and rerun jobs that GitHub never handed to a hosted runner (issue #165).

When hosted capacity runs out (macOS arm64 is the usual case) GitHub gives up
on a queued job with the check-run annotation "The job was not acquired by
Runner of type hosted even after multiple attempts". The job ends `cancelled`
(sometimes `failure`) with no steps and an empty `runner_name`: no code ran.

A job counts as unacquired only when all three hold:
  * its conclusion is `cancelled` or `failure`;
  * it has no steps and no runner;
  * one of its check-run annotations carries the "not acquired" message.
The annotation is required so that a queued job cancelled by a supersede, which
also has no runner and no steps, is never mistaken for a capacity failure.

Subcommands:
  list   print the unacquired jobs of one run attempt, even while other
         jobs are running (best effort; never fails the caller)
  rerun  rerun the failed jobs of a completed run when, and only when, its
         failure is fully explained by unacquired jobs, the run is the newest of
         its workflow for that branch and event, and fewer than --max-attempts
         attempts were made (used by rerun-infrastructure-failures.yml)

Set UNACQUIRED_JOBS_VERBOSE=1 for a trace on stderr. GH_BIN overrides the gh
executable (the offline tests use a fake).
"""

import argparse
import json
import os
import subprocess
import sys
from typing import Any

NOT_ACQUIRED = "was not acquired by Runner of type hosted"
MAX_ATTEMPTS = 3


def trace(message: str) -> None:
    if os.environ.get("UNACQUIRED_JOBS_VERBOSE") == "1":
        print(f"[unacquired-jobs] {message}", file=sys.stderr)


def gh(*args: str) -> str:
    command = [os.environ.get("GH_BIN", "gh"), *args]
    trace("run: " + " ".join(command))
    result = subprocess.run(command, capture_output=True, text=True, check=False)
    if result.returncode:
        raise RuntimeError(f"gh {' '.join(args[:2])} failed: {result.stderr.strip()}")
    return result.stdout


def gh_json(*args: str) -> Any:
    return json.loads(gh(*args) or "null")


def never_started(job: dict[str, Any]) -> bool:
    """Structural signal: a finished job with no runner and no steps."""
    return (
        job.get("conclusion") in ("cancelled", "failure")
        and job["runner_name"] in (None, "")
        and job["steps"] == []
    )


def unacquired(
    jobs: list[dict[str, Any]], annotations: dict[int, list[str]]
) -> list[str]:
    """Names of jobs that never started and carry the "not acquired" annotation.

    `annotations` maps a job id to the messages of its check-run annotations.
    """
    return [
        job["name"]
        for job in jobs
        if never_started(job)
        and any(NOT_ACQUIRED in message for message in annotations.get(job["id"], []))
    ]


def decide(
    names: list[str], attempt: int, newest: bool, max_attempts: int = MAX_ATTEMPTS
) -> str:
    """Return 'nothing', 'superseded', 'give-up' or 'rerun'."""
    if not names:
        return "nothing"
    if not newest:
        return "superseded"
    return "rerun" if attempt < max_attempts else "give-up"


def fetch_unacquired(
    repository: str, run_id: int, attempt: int, *, report_only: bool = False
) -> list[str]:
    pages = gh_json(
        "api",
        "--paginate",
        "--slurp",
        f"repos/{repository}/actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=100",
    )
    jobs = [job for page in pages for job in page["jobs"]]
    if (
        not jobs
        or len({job["id"] for job in jobs}) != len(jobs)
        or any(page["total_count"] != len(jobs) for page in pages)
    ):
        raise ValueError("Incomplete job pages")

    # --failed replays every failed job. Only let through a status gate
    # that actually ran the aggregation step and reported its prerequisites.
    candidates = []
    for job in [] if report_only else jobs:
        if job["conclusion"] in ("success", "skipped", "neutral") or never_started(job):
            continue
        failed = [
            step.get("name")
            for step in job.get("steps", [])
            if step.get("conclusion") not in ("success", "skipped")
        ]
        if (
            job["conclusion"] != "failure"
            or not job["name"].startswith("Pipeline Status (")
            or failed != ["Check every prerequisite"]
        ):
            trace(f"unrelated failure in {job['name']}; no automatic retry")
            return []
        candidates.append(job)

    missing = [job for job in jobs if never_started(job)]
    if not missing:
        return []
    annotations = {}
    for job in missing + candidates:
        pages = gh_json(
            "api",
            "--paginate",
            "--slurp",
            f"repos/{repository}/check-runs/{job['id']}/annotations?per_page=100",
        )
        messages = [item["message"] for page in pages for item in page]
        trace(f"{job['name']}: {messages}")
        if never_started(job):
            annotations[job["id"]] = messages
        elif not any(
            message.startswith("Pipeline jobs did not succeed: ")
            for message in messages
        ):
            return []
    names = unacquired(missing, annotations)
    return names if report_only or len(names) == len(missing) else []


def is_newest_run(repository: str, run_id: int, attempt: int) -> bool:
    """Check both the live attempt and its branch before requesting a rerun."""
    run = gh_json("api", f"repos/{repository}/actions/runs/{run_id}")
    if (
        run["status"] != "completed"
        or run["conclusion"] != "failure"
        or run["run_attempt"] != attempt
    ):
        trace("the triggering attempt is no longer current")
        return False
    latest = gh_json(
        "api",
        "-X",
        "GET",
        f"repos/{repository}/actions/workflows/{run['workflow_id']}/runs",
        "-f",
        f"branch={run['head_branch']}",
        "-f",
        f"event={run['event']}",
        "-f",
        "per_page=1",
    )
    runs = (latest or {}).get("workflow_runs") or []
    trace(
        f"newest run for {run['head_branch']}/{run['event']}: {runs[0]['id'] if runs else None}"
    )
    return bool(runs) and int(runs[0]["id"]) == int(run_id)


def command_list(options: argparse.Namespace) -> int:
    try:
        names = fetch_unacquired(
            options.repository, options.run_id, options.attempt, report_only=True
        )
    except (RuntimeError, ValueError, KeyError, TypeError) as error:
        # Reporting is best effort: the gate already fails on the job result.
        print(
            f"Could not inspect jobs for runner acquisition: {error}", file=sys.stderr
        )
        return 0
    for name in names:
        print(name)
    return 0


def command_rerun(options: argparse.Namespace) -> int:
    names = fetch_unacquired(options.repository, options.run_id, options.attempt)
    newest = bool(names) and is_newest_run(
        options.repository, options.run_id, options.attempt
    )
    verdict = decide(names, options.attempt, newest, options.max_attempts)
    listed = ", ".join(names)
    manual = f"gh run rerun {options.run_id} --failed --repo {options.repository}"
    if verdict == "nothing":
        print(
            f"Attempt {options.attempt}: no isolated hosted-runner acquisition failure; "
            "leaving the run as it is."
        )
    elif verdict == "superseded":
        print(
            f"::notice title=Hosted runner not acquired::{listed} (attempt {options.attempt}); "
            "the run or attempt is no longer current, so it is not rerun."
        )
    elif verdict == "give-up":
        print(
            f"::error title=Hosted runner not acquired::{listed} found no hosted runner in "
            f"{options.attempt} attempts. GitHub runner capacity is outside this repository; "
            f"rerun it later with `{manual}`."
        )
        return 1
    else:
        print(
            f"::warning title=Hosted runner not acquired::{listed} (attempt {options.attempt}); "
            "rerunning the failed jobs and the jobs that depend on them."
        )
        if options.dry_run:
            print(f"Dry run: would execute `{manual}`.")
        else:
            gh(
                "run",
                "rerun",
                str(options.run_id),
                "--failed",
                "--repo",
                options.repository,
            )
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("command", choices=["list", "rerun"])
    parser.add_argument("--repository", required=True)
    parser.add_argument("--run-id", required=True, type=int)
    parser.add_argument("--attempt", required=True, type=int)
    parser.add_argument("--max-attempts", type=int, default=MAX_ATTEMPTS)
    parser.add_argument("--dry-run", action="store_true")
    options = parser.parse_args(argv)
    return (
        command_list(options) if options.command == "list" else command_rerun(options)
    )


if __name__ == "__main__":
    sys.exit(main())
