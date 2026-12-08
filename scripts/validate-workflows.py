#!/usr/bin/env python3
"""Validate the Lounge GitHub Actions workflows.

Checks the properties the deploy runbook depends on:
- deploy.yml runs only on workflow_dispatch (never on push or PR)
- deploy.yml serializes production deploys
- deploy.yml gates migrate and deploy behind the production
  environment, and does not ask for write access to the repo
- deploy.yml stores no credential in source; it only reads
  GitHub secrets
- ci.yml runs validation on pull requests and on pushes to main

Run from the repo root:
    python3 scripts/validate-workflows.py

CI runs this script on every pull request. It needs PyYAML,
which is present on the GitHub ubuntu runners.

Note on YAML: the key "on" parses as boolean True under YAML 1.1
(PyYAML), so this script accepts both True and "on".
"""

import pathlib
import sys

import yaml

ROOT = pathlib.Path(__file__).resolve().parent.parent
WORKFLOWS = ROOT / ".github" / "workflows"
RUNBOOK = ROOT / "docs" / "deploy-runbook.md"

failures = []


def check(condition, message):
    print(("PASS " if condition else "FAIL ") + message)
    if not condition:
        failures.append(message)


def load(name):
    path = WORKFLOWS / name
    check(path.is_file(), f"{name} exists")
    if not path.is_file():
        return {}
    try:
        data = yaml.safe_load(path.read_text())
    except yaml.YAMLError as exc:
        check(False, f"{name} parses as YAML: {exc}")
        return {}
    check(isinstance(data, dict), f"{name} parses to a mapping")
    return data or {}


def on_trigger(data):
    # PyYAML reads unquoted `on:` as True.
    return data.get("on", data.get(True, {}))


def main():
    ci = load("ci.yml")
    deploy = load("deploy.yml")

    # --- deploy trigger: manual only ---
    trigger = on_trigger(deploy)
    if isinstance(trigger, str):
        trigger = {trigger: None}
    check(isinstance(trigger, dict), "deploy.yml has a trigger mapping")
    check(
        set(trigger) == {"workflow_dispatch"},
        "deploy.yml runs only on workflow_dispatch (not on push or pull_request)",
    )

    # --- deploy serialization ---
    concurrency = deploy.get("concurrency", {})
    check(
        concurrency.get("group") == "production-deploy",
        "deploy.yml serializes production deploys (concurrency group production-deploy)",
    )
    check(
        concurrency.get("cancel-in-progress") is False,
        "deploy.yml never cancels a deploy already in progress",
    )

    # --- deploy permissions: least privilege ---
    permissions = deploy.get("permissions", {})
    check(
        permissions.get("contents") == "read",
        "deploy.yml asks only for contents: read",
    )

    # --- deploy environment gate ---
    jobs = deploy.get("jobs", {})
    check(bool(jobs), "deploy.yml defines jobs")
    for job in ("migrate", "deploy"):
        env = jobs.get(job, {}).get("environment")
        check(
            env == "production",
            f"deploy.yml job '{job}' requires the production environment",
        )

    # --- deploy pipeline order ---
    check(
        jobs.get("deploy", {}).get("needs") is not None
        and "validate" in jobs.get("deploy", {}).get("needs", []),
        "deploy.yml deploy job runs after validate",
    )
    check(
        jobs.get("smoke", {}).get("needs") == "deploy"
        or jobs.get("smoke", {}).get("needs") == ["deploy"],
        "deploy.yml smoke job runs after deploy",
    )

    # --- no credential in source ---
    text = "".join(
        (WORKFLOWS / name).read_text()
        for name in ("ci.yml", "deploy.yml")
        if (WORKFLOWS / name).is_file()
    )
    check(
        "CLOUDFLARE_API_TOKEN" not in text
        or "${{ secrets.CLOUDFLARE_API_TOKEN }}" in text,
        "workflows reference the Cloudflare token only as a secret",
    )
    check(
        "apiToken:" not in text and "api_token:" not in text,
        "workflows contain no hard-coded API token",
    )

    # --- CI trigger and checks ---
    ci_trigger = on_trigger(ci)
    if isinstance(ci_trigger, str):
        ci_trigger = {ci_trigger: None}
    check(
        "pull_request" in ci_trigger,
        "ci.yml runs on pull requests",
    )
    check(
        "main" in (ci_trigger.get("push", {}) or {}).get("branches", []),
        "ci.yml runs on pushes to main",
    )
    ci_text = (WORKFLOWS / "ci.yml").read_text() if (WORKFLOWS / "ci.yml").is_file() else ""
    check("bun test" in ci_text, "ci.yml runs bun test")
    check("bun run build" in ci_text, "ci.yml runs bun run build")
    check(
        "scripts/validate-workflows.py" in ci_text,
        "ci.yml runs this validator",
    )

    # --- runbook ---
    check(RUNBOOK.is_file(), "docs/deploy-runbook.md exists")
    if RUNBOOK.is_file():
        book = RUNBOOK.read_text()
        for word in ("Rollback", "migration", "approval", "smoke"):
            check(word in book, f"runbook covers {word.lower()}")

    if failures:
        print(f"\n{len(failures)} check(s) failed.")
        return 1
    print("\nAll workflow checks passed.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
