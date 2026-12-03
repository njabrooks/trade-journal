#!/usr/bin/env python3
"""Report all owned Capability evidence without treating expiry as conformance.

Exit 0: current evidence, or expiry-only findings tracked separately as review work.
Exit 1: any other invalid evidence, unavailable validator, or malformed report.
This command never renews evidence or authorizes a governed operation.
"""

from __future__ import annotations

import argparse
from datetime import date, datetime, timezone
import json
from pathlib import Path
import subprocess
import sys
import tempfile


ROOT = Path(__file__).resolve().parents[1]


def classify(result: subprocess.CompletedProcess[str]) -> dict:
    try:
        report = json.loads(result.stdout)
        diagnostics = report["diagnostics"]
        adapters = report["adapters"]
        if (
            report["kind"] != "CapabilityConformance"
            or report["outcome"] not in ("valid", "invalid")
            or not isinstance(diagnostics, list)
            or not isinstance(adapters, list)
            or not adapters
            or result.returncode not in (0, 1)
            or (result.returncode == 0) != (report["outcome"] == "valid")
        ):
            raise ValueError("Unexpected validator result")
        current = (
            result.returncode == 0 and not diagnostics
            and all(a["state"] == "current" for a in adapters)
        )
        expired = (
            result.returncode == 1 and bool(diagnostics)
            and all(a["state"] in ("current", "stale") for a in adapters)
            and all(
                d["requirement"] == "WS-AC-004"
                and (
                    d["message"].startswith("Evidence expired after the Capability cadence on ")
                    or d["message"].startswith("Human evidence expired on ")
                )
                for d in diagnostics
            )
        )
        return {
            "status": "current" if current else "review-needed" if expired else "invalid",
            "adapters": [{"id": a["adapter_id"], "state": a["state"]} for a in adapters],
            "diagnostics": diagnostics,
        }
    except (KeyError, TypeError, ValueError):
        # Do not copy arbitrary process output: it may contain environment data.
        return {"status": "invalid", "adapters": [], "diagnostics": [
            {"requirement": "monitor", "path": "/", "message": "Validator unavailable or returned an unexpected report."}
        ]}


def collect(root: Path, evidence_time: str) -> dict:
    manifest = json.loads((root / "workspace-manifest.json").read_text())
    owned = manifest["owned_capabilities"]
    if not isinstance(owned, list) or not owned:
        raise ValueError("Expected a non-empty owned_capabilities list")
    capabilities = []
    for entry in owned:
        package = (root / entry["path"]).resolve()
        package.relative_to(root.resolve())
        if package.name == "capability-package.json":
            package = package.parent
        try:
            result = subprocess.run(
                [str(root / "workspace"), "validate", "capability", str(package),
                 "--evidence-time", evidence_time, "--format", "json"],
                cwd=root, capture_output=True, text=True, timeout=90, check=False,
            )
            item = classify(result)
        except (OSError, subprocess.TimeoutExpired):
            item = classify(subprocess.CompletedProcess([], 127, "", ""))
        capabilities.append({"id": entry["id"], "path": entry["path"], **item})
    # Check immutable published dependencies too. Renewing a working-tree record
    # alone must not imply that a pinned release has become eligible.
    with tempfile.TemporaryDirectory() as temporary:
        try:
            result = subprocess.run(
                [str(root / "workspace"), "resolve", "registry", str(root / "capability-registry.json"),
                 "--lock", str(Path(temporary) / "registry-lock.json"), "--mode", "published",
                 "--evidence-time", evidence_time, "--format", "json"],
                cwd=root, capture_output=True, text=True, timeout=180, check=False,
            )
            registry = classify_registry(result)
        except (OSError, subprocess.TimeoutExpired):
            registry = {"status": "invalid", "diagnostics": []}
    return {
        "schema_version": 1,
        "evidence_time": evidence_time,
        "capabilities": capabilities,
        "registry": registry,
        "review_needed": sum(c["status"] == "review-needed" for c in capabilities),
        "invalid": sum(c["status"] == "invalid" for c in capabilities) + (registry["status"] == "invalid"),
    }


def classify_registry(result: subprocess.CompletedProcess[str]) -> dict:
    try:
        report = json.loads(result.stdout)
        diagnostics = report["diagnostics"]
        if report["kind"] != "CapabilityRegistryResolution" or not isinstance(diagnostics, list):
            raise ValueError("Unexpected registry report")
        if result.returncode == 0 and report["outcome"] == "resolved" and report["publication_eligible"] and not diagnostics:
            return {"status": "current", "diagnostics": []}
        # The registry wraps each expired package in WS-REG-005. It is review
        # work only when every underlying problem is explicitly an expiry.
        underlying = [d for d in diagnostics if not (
            d.get("requirement") == "WS-REG-005"
            and d.get("message") == "Resolved Adapter Conformance evidence is stale, mismatched, missing, or incomplete."
        )]
        expired = result.returncode == 1 and report["outcome"] == "failed" and bool(underlying) and all(
            d.get("requirement") == "WS-AC-004" and (
                d.get("message", "").startswith("Evidence expired after the Capability cadence on ")
                or d.get("message", "").startswith("Human evidence expired on ")
            ) for d in underlying
        )
        return {"status": "review-needed" if expired else "invalid", "diagnostics": diagnostics}
    except (KeyError, TypeError, ValueError):
        return {"status": "invalid", "diagnostics": []}


def markdown(report: dict) -> str:
    lines = ["# Capability evidence review", "",
             "Current-date evidence checks are separate from historical release and code tests.",
             "An expiry-only result is review work, not current Adapter Conformance or permission to execute.",
             "", "| Capability | Evidence status |", "| --- | --- |"]
    for item in report["capabilities"]:
        lines.append("| " + item["path"] + " | " + item["status"] + " |")
    for item in report["capabilities"]:
        if item["diagnostics"]:
            lines += ["", "## " + item["path"], ""]
            lines += ["- " + d["path"] + ": " + d["message"] for d in item["diagnostics"]]
    lines += ["", "## Immutable published registry", "", "Evidence status: " + report["registry"]["status"], ""]
    lines += ["- " + d["path"] + ": " + d["message"] for d in report["registry"]["diagnostics"]]
    lines += ["", "Renew through the declared automated checks and any required human review. Preserve original evidence and approvals; changing dates alone is insufficient.", ""]
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--evidence-time", default=datetime.now(timezone.utc).date().isoformat())
    parser.add_argument("--output-dir", type=Path, required=True)
    args = parser.parse_args()
    date.fromisoformat(args.evidence_time)
    report = collect(ROOT, args.evidence_time)
    args.output_dir.mkdir(parents=True, exist_ok=True)
    (args.output_dir / "report.json").write_text(json.dumps(report, indent=2) + "\n")
    (args.output_dir / "report.md").write_text(markdown(report))
    print(f"Evidence review: {report['review_needed']} overdue, {report['invalid']} invalid; {len(report['capabilities'])} capabilities checked.")
    return 1 if report["invalid"] else 0


if __name__ == "__main__":
    sys.exit(main())
