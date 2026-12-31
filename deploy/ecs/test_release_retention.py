"""Offline fixtures for the Guangzhou release retention boundary."""

from contextlib import redirect_stdout
import hashlib
import importlib.util
from io import StringIO
import json
from pathlib import Path
import sys
import tarfile
from tempfile import TemporaryDirectory
import unittest


SPEC = importlib.util.spec_from_file_location("release_retention", Path(__file__).with_name("release-retention.py"))
retention = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = retention
SPEC.loader.exec_module(retention)


def write(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8", newline="\n")
    return path


def checksums(directory, name, targets):
    rows = []
    for target in targets:
        content = (directory / target).read_bytes()
        rows.append(f"{hashlib.sha256(content).hexdigest()}  {target}\n")
    write(directory / name, "".join(rows))


class FakeDocker:
    def __init__(self):
        self.images = {}
        self.containers = {}
        self.mutations = []
        self.blocked_tags = set()

    def add_image(self, release):
        self.images[release.tag] = {
            "Id": release.image_id,
            "Config": {"Labels": {
                "org.opencontainers.image.revision": release.revision,
                "io.deepchat.source-tree": release.tree,
            }},
            "RepoTags": [release.tag],
            "RepoDigests": [],
        }

    def add_container(self, service, release, identifier, *, project=retention.PROJECT, live=True):
        name = f"{project}-{service}-1"
        self.containers[name] = {
            "Name": f"/{name}",
            "Id": identifier * 64,
            "Image": release.image_id,
            "Config": {"Image": release.tag, "Labels": {
                "com.docker.compose.project": project,
                "com.docker.compose.service": service,
            }},
            "State": {"Status": "running" if live else "exited", "Health": {"Status": "healthy"}},
            "RestartCount": 0,
        }

    def __call__(self, kind, operation, *arguments):
        if (kind, operation) == ("image", "ls"):
            return "\n".join(f"{tag.replace(':', ' ')} {image['Id']}" for tag, image in self.images.items())
        if (kind, operation) == ("image", "inspect"):
            return json.dumps([self.images[arguments[0]]])
        if (kind, operation) == ("container", "ls"):
            if "--all" not in arguments:
                raise AssertionError("container inventory must include stopped containers")
            return "\n".join(container["Id"] for container in self.containers.values())
        if (kind, operation) == ("container", "inspect"):
            if len(arguments[0]) == 64:
                return json.dumps([item for item in self.containers.values() if item["Id"] in arguments])
            return json.dumps([self.containers[arguments[0]]])
        if (kind, operation) == ("image", "rm") and arguments[0] == "--no-prune" and len(arguments) == 2:
            if arguments[1] in self.blocked_tags:
                raise retention.UnsafeRetention("Docker refused the removal")
            self.mutations.append((kind, operation, *arguments))
            del self.images[arguments[1]]
            return ""
        raise AssertionError((kind, operation, arguments))


class ReleaseRetentionTest(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve() / "ops"
        self.backup_root = self.root.parent / "backups"
        self.docker = FakeDocker()
        self.history = self.release("1", second=1)
        self.previous = self.release("2", second=2)
        self.current = self.release("3", second=3)
        self.docker.add_container("research-api", self.current, "a")
        self.docker.add_container("research-worker", self.current, "b")
        self.rollback_proof()

    def release(self, character, second, *, kind="guidance", version="1.2.1"):
        revision = character * 40
        directory = self.root / f"deepchat-{kind}-{version}-{revision}"
        tag = f"research-openim-api:{directory.name}"
        write(directory / "revision", f"{revision}\n")
        write(directory / "tree", f"{'e' * 40}\n")
        write(directory / "image-id", f"sha256:{character * 64}\n")
        write(directory / "stage.exit", "0\n")
        override = f"services:\n  research-api:\n    image: {tag}\n  research-worker:\n    image: {tag}\n"
        if version == "1.2.0":
            override += f"  openim-server:\n    image: research-openim-server:3.8.3-patch.15-rap2-{revision}\n"
        write(directory / "images.yaml", override)
        write(directory / "candidate-migrations.sha256", "synthetic migration manifest\n")
        stage = ["revision", "tree", "image-id", "candidate-migrations.sha256"]
        if version == "1.2.0":
            checksums(directory, "api.checksums", stage)
            checksums(directory, "im.checksums", ["images.yaml"])
        else:
            checksums(directory, "checksums", stage + ["images.yaml"])
        receipt = directory / "cutover"
        write(receipt / "succeeded", f"2026-12-31T12:00:{second:02}Z\n")
        write(receipt / "candidate-started", "2026-12-31T12:00:00Z\n")
        write(receipt / "release-revision", f"{revision}\n")
        checksums(receipt, "verified-receipts.sha256", ["release-revision", "candidate-started"])
        source = directory / "source"
        write(source / "apps/api/index.js", "api\n")
        write(source / "packages/contracts/index.js", "contracts\n")
        with tarfile.open(directory / retention.ARCHIVE_NAME, "w:gz") as archive:
            archive.add(source, arcname=".")
        release = retention.Release.read(directory)
        self.docker.add_image(release)
        return release

    def rollback_proof(self):
        receipt = self.current.receipt
        backup = self.backup_root / "verified-stop-write-copy"
        for name in ("platform.sqlite", "research-files.tar", "config.tar", "config-paths", "volumes.tsv", "recovery-check.sqlite"):
            write(backup / name, f"test artifact {name}\n")
        write(receipt / "backup-directory", f"{backup}\n")
        write(receipt / "rollback-target", f"{self.previous.revision} {self.previous.image_id}\n")
        write(receipt / "production-rehearsal.log", "Both application images opened the copy\n")
        write(receipt / "settings-before", "Runtime settings\n")
        write(receipt / "settings-after", "Runtime settings\n")
        checksums(receipt, "config.sha256", [release.directory / "images.yaml" for release in (self.history, self.previous, self.current)])
        checksums(receipt, "backup.sha256", sorted(path for path in backup.iterdir() if path.name != "recovery-check.sqlite"))
        checksums(receipt, "rehearsal.sha256", [backup / "recovery-check.sqlite"])
        self.seal_receipt()

    def seal_receipt(self):
        checksums(self.current.receipt, "verified-receipts.sha256", [
            "release-revision", "candidate-started", "rollback-target", "config.sha256", "backup.sha256",
            "rehearsal.sha256", "backup-directory", "production-rehearsal.log", "settings-before", "settings-after",
        ])

    def retain(self):
        with redirect_stdout(StringIO()):
            return retention.retain(self.root, retention.PROJECT, self.current.directory,
                                    self.previous.directory, self.backup_root, self.docker)

    def assert_kept(self, release):
        self.assertIn(release.tag, self.docker.images)
        self.assertTrue((release.directory / retention.ARCHIVE_NAME).is_file())

    def test_removes_only_proven_historical_artifacts_and_is_idempotent(self):
        newer_stage = self.release("4", second=4, kind="release")
        failed_stage = self.release("5", second=0)
        write(failed_stage.receipt / "failed", "failed cutover\n")
        other_project = self.release("6", second=0)
        base_tag = "node:24-bookworm"
        self.docker.images[base_tag] = {"Id": "sha256:" + "7" * 64}
        self.docker.add_container("worker", other_project, "c", project="other-project", live=False)
        receipt_before = (self.history.receipt / "verified-receipts.sha256").read_bytes()
        backup_before = {path: path.read_bytes() for path in self.backup_root.glob("*/*")}
        self.retain()
        self.retain()
        self.assertEqual(self.docker.mutations, [("image", "rm", "--no-prune", self.history.tag)])
        self.assertFalse((self.history.directory / retention.ARCHIVE_NAME).exists())
        self.assertTrue((self.history.directory / "images.yaml").is_file())
        self.assertTrue((self.history.directory / "source/apps/api/index.js").is_file())
        self.assertEqual((self.history.receipt / "verified-receipts.sha256").read_bytes(), receipt_before)
        for path, content in backup_before.items():
            self.assertEqual(path.read_bytes(), content)
        self.assertIn(base_tag, self.docker.images)
        for release in (self.current, self.previous, newer_stage, failed_stage, other_project):
            self.assert_kept(release)

    def test_preserves_aliases_and_images_shared_with_the_rollback_release(self):
        alias = "other-project:stable"
        self.docker.images[self.history.tag]["RepoTags"].append(alias)
        self.docker.images[alias] = self.docker.images[self.history.tag]
        shared = self.release("4", second=0)
        write(shared.directory / "image-id", f"{self.previous.image_id}\n")
        checksums(shared.directory, "checksums", ["revision", "tree", "image-id", "images.yaml", "candidate-migrations.sha256"])
        self.docker.images[shared.tag]["Id"] = self.previous.image_id
        self.retain()
        self.assert_kept(self.history)
        self.assert_kept(shared)
        self.assertIn(alias, self.docker.images)
        self.assertEqual(self.docker.mutations, [])

    def test_missing_or_wrong_rollback_target_blocks_cleanup(self):
        target = self.current.receipt / "rollback-target"
        target.unlink()
        with self.assertRaises(OSError):
            self.retain()
        write(target, f"{self.history.revision} {self.history.image_id}\n")
        self.seal_receipt()
        with self.assertRaisesRegex(retention.UnsafeRetention, "different rollback target"):
            self.retain()
        self.assert_kept(self.history)
        self.assertEqual(self.docker.mutations, [])

    def test_backup_tampering_blocks_cleanup(self):
        backup = self.backup_root / "verified-stop-write-copy" / "platform.sqlite"
        write(backup, "tampered test artifact\n")
        with self.assertRaisesRegex(retention.UnsafeRetention, "checksum mismatch"):
            self.retain()
        self.assert_kept(self.history)
        self.assertEqual(self.docker.mutations, [])

    def test_live_image_or_health_mismatch_blocks_cleanup(self):
        worker = self.docker.containers[f"{retention.PROJECT}-research-worker-1"]
        worker["Image"] = self.previous.image_id
        with self.assertRaisesRegex(retention.UnsafeRetention, "live API or worker"):
            self.retain()
        worker["Image"] = self.current.image_id
        api = self.docker.containers[f"{retention.PROJECT}-research-api-1"]
        api["State"]["Health"]["Status"] = "unhealthy"
        with self.assertRaisesRegex(retention.UnsafeRetention, "unhealthy"):
            self.retain()
        self.assert_kept(self.history)
        self.assertEqual(self.docker.mutations, [])

    def test_preserves_archive_with_unmatched_source(self):
        write(self.history.directory / "source/apps/api/index.js", "modified source\n")
        self.retain()
        self.assertNotIn(self.history.tag, self.docker.images)
        self.assertTrue((self.history.directory / retention.ARCHIVE_NAME).is_file())

    def test_does_not_delete_previously_retagged_image(self):
        self.docker.images[self.history.tag]["Id"] = "sha256:" + "9" * 64
        self.retain()
        self.assert_kept(self.history)
        self.assertEqual(self.docker.mutations, [])

    def test_accepts_own_digest_and_historical_split_stage_proof(self):
        self.docker.images[self.history.tag]["RepoDigests"] = [f"research-openim-api@sha256:{'f' * 64}"]
        release = self.release("4", second=0, kind="release", version="1.2.0")
        openim = f"research-openim-server:3.8.3-patch.15-rap2-{release.revision}"
        self.docker.images[openim] = {"Id": "sha256:" + "7" * 64}
        self.retain()
        self.assertEqual({mutation[-1] for mutation in self.docker.mutations}, {self.history.tag, release.tag})
        self.assertIn(openim, self.docker.images)
        self.assertTrue((release.directory / "images.yaml").is_file())

    def test_protects_foreign_digest(self):
        self.docker.images[self.history.tag]["RepoDigests"] = [f"other-project/api@sha256:{'f' * 64}"]
        self.retain()
        self.assert_kept(self.history)
        self.assertEqual(self.docker.mutations, [])

    def test_protects_archives_when_source_was_not_retained(self):
        (self.history.directory / "source").rename(self.history.directory / "source-older-copy")
        self.retain()
        self.assertNotIn(self.history.tag, self.docker.images)
        self.assertTrue((self.history.directory / retention.ARCHIVE_NAME).is_file())

    def test_protects_archive_used_by_release_evidence(self):
        checksums(self.history.directory, "checksums", [
            "revision", "tree", "image-id", "images.yaml", "candidate-migrations.sha256", retention.ARCHIVE_NAME,
        ])
        self.retain()
        self.assertNotIn(self.history.tag, self.docker.images)
        self.assertTrue((self.history.directory / retention.ARCHIVE_NAME).is_file())

    def test_preserves_container_configured_tag_with_distinct_image_id(self):
        other = self.release("4", second=0)
        self.docker.add_container("worker", other, "c", project="other-project", live=False)
        container = self.docker.containers["other-project-worker-1"]
        container["Config"]["Image"] = f"docker.io/library/{self.history.tag}"
        self.assertTrue(self.retain())
        self.assert_kept(self.history)
        self.assert_kept(other)
        self.assertEqual(self.docker.mutations, [])

    def test_continues_when_docker_refuses_an_independent_removal(self):
        other = self.release("4", second=0)
        self.docker.blocked_tags.add(self.history.tag)
        self.assertFalse(self.retain())
        self.assert_kept(self.history)
        self.assertNotIn(other.tag, self.docker.images)
        self.assertFalse((other.directory / retention.ARCHIVE_NAME).exists())


if __name__ == "__main__":
    unittest.main()
