from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("evidence_monitor", ROOT / "scripts/check-capability-evidence.py")
monitor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(monitor)


def result(diagnostics=(), *, state="current", outcome="valid", code=0):
    return subprocess.CompletedProcess([], code, json.dumps({
        "kind": "CapabilityConformance", "outcome": outcome,
        "adapters": [{"adapter_id": "fixture", "state": state}],
        "diagnostics": list(diagnostics),
    }), "")


EXPIRED = {"requirement": "WS-AC-004", "path": "/evidence/validated_at",
           "message": "Evidence expired after the Capability cadence on 2026-11-02."}


class EvidenceMonitorTests(unittest.TestCase):
    def test_current_evidence_is_current(self):
        self.assertEqual(monitor.classify(result())["status"], "current")

    def test_only_expiry_becomes_review_work(self):
        r = result([EXPIRED], state="stale", outcome="invalid", code=1)
        self.assertEqual(monitor.classify(r)["status"], "review-needed")

    def test_non_expiry_problems_keep_ci_red_even_with_expiry(self):
        for diagnostic in (
            {**EXPIRED, "message": "Evidence cannot be validated after the governed evidence time."},
            {**EXPIRED, "requirement": "WS-AC-003", "message": "Adapter digest mismatch."},
            {**EXPIRED, "requirement": "WS-AC-006", "message": "Missing human review."},
        ):
            with self.subTest(diagnostic=diagnostic):
                r = result([EXPIRED, diagnostic], state="stale", outcome="invalid", code=1)
                self.assertEqual(monitor.classify(r)["status"], "invalid")

    def test_unavailable_and_malformed_results_fail_closed(self):
        for r in (
            subprocess.CompletedProcess([], 127, "not JSON", "unavailable"),
            subprocess.CompletedProcess([], 0, "{}", ""),
            result(state="unavailable"), result(code=1), result(code=124),
        ):
            self.assertEqual(monitor.classify(r)["status"], "invalid")

    def test_collects_every_owned_capability_after_failures(self):
        owned = json.loads((ROOT / "workspace-manifest.json").read_text())["owned_capabilities"]
        bad = result([{**EXPIRED, "requirement": "WS-AC-003"}], state="stale", outcome="invalid", code=1)
        stale = result([EXPIRED], state="stale", outcome="invalid", code=1)
        registry = subprocess.CompletedProcess([], 0, json.dumps({"kind": "CapabilityRegistryResolution", "outcome": "resolved", "publication_eligible": True, "diagnostics": []}), "")
        with patch.object(monitor.subprocess, "run", side_effect=[bad] + [stale] * (len(owned) - 1) + [registry]) as run:
            report = monitor.collect(ROOT, "2026-12-03")
        self.assertEqual(run.call_count, len(owned) + 1)
        for entry, call in zip(owned, run.call_args_list):
            package = ROOT / entry["path"]
            expected = package.parent if package.name == "capability-package.json" else package
            self.assertEqual(call.args[0][3], str(expected))
        self.assertEqual(report["invalid"], 1)
        self.assertEqual(report["review_needed"], len(owned) - 1)
        self.assertIn("review work, not current Adapter Conformance", monitor.markdown(report))

    def test_published_dependency_errors_are_not_silenced(self):
        wrapper = {"requirement": "WS-REG-005", "path": "/capabilities/0", "message": "Resolved Adapter Conformance evidence is stale, mismatched, missing, or incomplete."}
        def registry(diagnostics):
            return subprocess.CompletedProcess([], 1, json.dumps({"kind": "CapabilityRegistryResolution", "outcome": "failed", "diagnostics": diagnostics}), "")
        self.assertEqual(monitor.classify_registry(registry([wrapper, EXPIRED]))["status"], "review-needed")
        self.assertEqual(monitor.classify_registry(registry([wrapper]))["status"], "invalid")
        self.assertEqual(monitor.classify_registry(registry([wrapper, EXPIRED, {**EXPIRED, "requirement": "WS-AC-003"}]))["status"], "invalid")


if __name__ == "__main__":
    unittest.main()
