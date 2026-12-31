"""Exercise the generated backend stage and promote paths with synthetic inputs."""

from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest


wire_retention = runpy.run_path(str(Path(__file__).with_name("package-backend-release.py")))["wire_retention"]

TEMPLATE = r'''#!/bin/bash
set -Eeuo pipefail
mode=$1
scripts=tooling
ops_root=operations
project=example
ops=$ops_root/current
old_ops=$ops_root/previous
receipt=$ops/cutover
revision=candidate-revision
old_revision=previous-revision
old_image=previous-image
old_manifest=tooling/migrations
new_manifest=tooling/migrations
saved=backup

flock() { [[ "$*" == '-w 45 9' ]] && : <&9; }
exec 9< "$ops_root/acceptcat-deploy.lock"
flock -w 45 9

if [[ $mode == stage ]]; then
  mkdir "$ops"
  install -m 600 "$scripts/"{deploy.sh,db-proof.py,runtime-proof.py,source.pin,probe.sh,backend.patch} "$ops/"
  cmp -s "$old_manifest" "$new_manifest"
  (cd "$ops" && sha256sum deploy.sh db-proof.py runtime-proof.py probe.sh source.pin backend.patch > checksums)
  exit 0
fi

scripts=$ops
(cd "$ops" && sha256sum -c --status checksums)
mkdir "$receipt"
finish() { local result=$?; if (( result )); then printf 'failed\n' > "$receipt/failed"; fi; }
trap finish EXIT
rehearse() { [[ "$*" == "$saved" ]]; }
anon_probes() { [[ $mode != probe-failure ]]; }
sync() {
  [[ $mode != sync-failure ]] || return 18
  [[ -s $receipt/succeeded ]] || return 21
  printf 'synced\n' > "$receipt/success-synced"
}
timeout() {
  local program="$scripts/release-"retention.py
  [[ "$*" == "120 python3 $program $ops_root $project $ops $old_ops" ]] || return 22
  [[ -s $receipt/success-synced && -s $receipt/succeeded ]] || return 23
  [[ $(cat <&9) == release-lock ]] || return 24
  (cd "$receipt" && sha256sum -c --status verified-receipts.sha256) || return 25
  [[ $(<"$receipt/rollback-target") == "$old_revision $old_image" ]] || return 26
  printf 'retention invoked\n'
  [[ $mode != retention-failure ]] || return 19
}

rehearse "$saved" > "$receipt/production-rehearsal.log"
phase=verify
printf 'fixture\n' > "$receipt/openim-transport.log"
printf 'fixture\n' > "$receipt/worker.log"
anon_probes > "$receipt/probes.log"
printf '%s\n' "$revision" > "$receipt/release-revision"
(cd "$receipt" && sha256sum production-rehearsal.log \
  openim-transport.log worker.log probes.log release-revision > verified-receipts.sha256)
date -u +%FT%TZ > "$receipt/succeeded"
sync -f "$receipt"
'''


class BackendPackageTests(unittest.TestCase):
    def run_fixture(self, mode):
        with tempfile.TemporaryDirectory() as trial:
            root = Path(trial)
            tooling = root / "tooling"
            tooling.mkdir()
            operations = root / "operations"
            operations.mkdir()
            (operations / "acceptcat-deploy.lock").write_bytes(b"release-lock\n")
            (tooling / "deploy.sh").write_bytes(wire_retention(TEMPLATE).encode())
            for name in ("db-proof.py", "runtime-proof.py", "source.pin", "probe.sh", "backend.patch", "migrations", "release-retention.py"):
                (tooling / name).write_bytes(b"fixture\n")
            stage = subprocess.run(["bash", "tooling/deploy.sh", "stage"], cwd=root, capture_output=True, text=True)
            self.assertEqual(stage.returncode, 0, stage.stderr)
            current = operations / "current"
            self.assertRegex((current / "checksums").read_text(), r"(?m)^[0-9a-f]{64} [ *]release-retention\.py$")
            promoted = subprocess.run(["bash", "operations/current/deploy.sh", mode], cwd=root, capture_output=True, text=True)
            receipt = current / "cutover"
            return promoted, {file.name: file.read_text() for file in receipt.iterdir()}

    def test_retention_runs_only_after_the_verified_cutover(self):
        promoted, receipt = self.run_fixture("promote")
        self.assertEqual(promoted.returncode, 0, promoted.stderr)
        self.assertIn("RELEASE_RETENTION_SUCCEEDED", promoted.stdout)
        self.assertIn("succeeded", receipt)
        self.assertRegex(receipt["verified-receipts.sha256"], r"(?m)^[0-9a-f]{64} [ *]rollback-target$")
        self.assertEqual(receipt["retention.log"], "retention invoked\n")

    def test_retention_failure_leaves_promotion_successful(self):
        promoted, receipt = self.run_fixture("retention-failure")
        self.assertEqual(promoted.returncode, 0, promoted.stderr)
        self.assertIn("RELEASE_RETENTION_WARNING exit=19", promoted.stderr)
        self.assertIn("succeeded", receipt)
        self.assertNotIn("failed", receipt)

    def test_verification_or_receipt_sync_failure_prevents_retention(self):
        for mode, expected_exit in (("probe-failure", 1), ("sync-failure", 18)):
            with self.subTest(mode=mode):
                promoted, receipt = self.run_fixture(mode)
                self.assertEqual(promoted.returncode, expected_exit, promoted.stderr)
                self.assertIn("failed", receipt)
                self.assertNotIn("retention.log", receipt)

    def test_missing_or_duplicate_integration_points_fail_packaging(self):
        for source in (TEMPLATE.replace('sync -f "$receipt"', "true"), wire_retention(TEMPLATE)):
            with self.assertRaises(ValueError):
                wire_retention(source)


if __name__ == "__main__":
    unittest.main()
