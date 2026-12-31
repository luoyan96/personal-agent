#!/usr/bin/env python3
"""Retire superseded Guangzhou DeepChat build artifacts under the deployment lock."""

import argparse
from dataclasses import dataclass
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import sys
import tarfile


PROJECT = "deepchat-clean-20261127"
OPS_ROOT = Path("/opt/research-openim/ops")
BACKUP_ROOT = Path("/srv/research-openim-backups")
IMAGE_REPOSITORY = "research-openim-api"
IMAGE_REPOSITORY_NAMES = {IMAGE_REPOSITORY, f"docker.io/library/{IMAGE_REPOSITORY}"}
RELEASE_NAME = re.compile(r"deepchat-(?:release|hotfix|guidance)-[0-9]+\.[0-9]+\.[0-9]+-([a-f0-9]{40})")
OPENIM_RELEASE_NAME = re.compile(r"deepchat-release-1\.2\.0-[a-f0-9]{40}")
REVISION_ID = re.compile(r"[a-f0-9]{40}")
IMAGE_ID = re.compile(r"sha256:[a-f0-9]{64}")
CHECKSUM = re.compile(r"([a-f0-9]{64}) [ *](.+)")
ARCHIVE_NAME = "build-context.tar.gz"
SOURCE_ROOTS = (("apps", "api"), ("packages", "contracts"))
BLOCK_SIZE = 1024 * 1024


class UnsafeRetention(Exception):
    pass


def require(condition, message):
    if not condition:
        raise UnsafeRetention(message)


def canonical(path):
    require(path.resolve(strict=True) == path, f"noncanonical path {path.name}")
    return path


def regular(path):
    require(stat.S_ISREG(canonical(path).stat().st_mode), f"invalid file {path.name}")
    return path


def digest(stream):
    result = hashlib.sha256()
    for block in iter(lambda: stream.read(BLOCK_SIZE), b""):
        result.update(block)
    return result.hexdigest()


def checksum_entries(directory, name, *, absolute=False):
    entries = {}
    for line in regular(directory / name).read_text(encoding="utf-8").splitlines():
        match = CHECKSUM.fullmatch(line)
        require(match, f"invalid entry in {name}")
        recorded = Path(match[2])
        require(recorded.is_absolute() == absolute and ".." not in recorded.parts, f"invalid path in {name}")
        target = directory / recorded
        require(target not in entries, f"duplicate entry in {name}")
        entries[target] = match[1]
    require(entries, f"empty manifest {name}")
    return entries


def verify_checksums(directory, name, required=(), *, absolute=False, all_entries=False):
    entries = checksum_entries(directory, name, absolute=absolute)
    targets = {directory / item for item in required}
    require(targets <= entries.keys(), f"missing entries in {name}")
    for path in entries if all_entries else targets:
        with regular(path).open("rb") as stream:
            require(digest(stream) == entries[path], f"checksum mismatch for {path.name}")
    return entries.keys()


def marker(path):
    return datetime.strptime(regular(path).read_text(encoding="ascii"), "%Y-%m-%dT%H:%M:%SZ\n")


@dataclass(frozen=True)
class Release:
    directory: Path
    revision: str
    tree: str
    image_id: str
    succeeded: datetime

    @property
    def tag(self):
        return f"{IMAGE_REPOSITORY}:{self.directory.name}"

    @property
    def receipt(self):
        return self.directory / "cutover"

    def stage_manifests(self):
        if OPENIM_RELEASE_NAME.fullmatch(self.directory.name):
            return ("api.checksums", "im.checksums")
        return ("checksums",)

    @classmethod
    def read(cls, directory, *, retained=False):
        match = RELEASE_NAME.fullmatch(directory.name)
        require(match and canonical(directory).is_dir(), "invalid release directory")
        stage_files = {"revision", "tree", "image-id"}
        if retained:
            stage_files.add("candidate-migrations.sha256")
        separate_openim = OPENIM_RELEASE_NAME.fullmatch(directory.name)
        if separate_openim:
            verify_checksums(directory, "api.checksums", stage_files)
            verify_checksums(directory, "im.checksums", {"images.yaml"})
        else:
            verify_checksums(directory, "checksums", stage_files | {"images.yaml"})
        revision, tree, image_id = (regular(directory / name).read_text(encoding="ascii").strip()
                                    for name in ("revision", "tree", "image-id"))
        require(revision == match[1] and REVISION_ID.fullmatch(tree) and IMAGE_ID.fullmatch(image_id),
                "release identity does not match its directory")
        require(regular(directory / "stage.exit").read_text(encoding="ascii") == "0\n", "release did not stage")
        receipt = canonical(directory / "cutover")
        require(not os.path.lexists(receipt / "failed") and not os.path.lexists(receipt / "rolled-back"),
                "release receipt records a failed or reversed cutover")
        verify_checksums(receipt, "verified-receipts.sha256", {"candidate-started", "release-revision"})
        require(regular(receipt / "release-revision").read_text(encoding="ascii") == f"{revision}\n",
                "cutover was for a different release")
        succeeded = marker(receipt / "succeeded")
        require(marker(receipt / "candidate-started") <= succeeded, "invalid cutover chronology")
        release = cls(directory, revision, tree, image_id, succeeded)
        expected_override = (f"services:\n  research-api:\n    image: {release.tag}\n"
                             f"  research-worker:\n    image: {release.tag}\n")
        override = regular(directory / "images.yaml").read_text(encoding="ascii")
        if separate_openim:
            expected_override += f"  openim-server:\n    image: research-openim-server:3.8.3-patch.15-rap2-{revision}\n"
            webhook_override = ('    volumes:\n      - type: bind\n        source: "' + str(directory / "webhooks.yml") +
                                '"\n        target: /openim-server/config/webhooks.yml\n        read_only: true\n'
                                '        bind:\n          create_host_path: false\n')
            if override == expected_override + webhook_override:
                override = expected_override
        require(override == expected_override, "release does not own the application image tag")
        return release


def verify_rollback(current, previous, backup_root):
    require(previous.succeeded < current.succeeded and current.image_id != previous.image_id,
            "current and rollback releases are not distinct and ordered")
    receipt = current.receipt
    verify_checksums(receipt, "verified-receipts.sha256", {
        "rollback-target", "config.sha256", "backup.sha256", "backup-directory",
        "rehearsal.sha256", "production-rehearsal.log", "settings-before", "settings-after",
    }, all_entries=True)
    require(regular(receipt / "rollback-target").read_text(encoding="ascii") ==
            f"{previous.revision} {previous.image_id}\n", "receipt records a different rollback target")
    require(regular(receipt / "settings-before").read_bytes() == regular(receipt / "settings-after").read_bytes(),
            "application settings changed during cutover")
    manifest = "candidate-migrations.sha256"
    old_migrations = regular(previous.directory / manifest).read_bytes()
    require(old_migrations and old_migrations == regular(current.directory / manifest).read_bytes(),
            "migration manifests do not match")
    config = verify_checksums(receipt, "config.sha256", {
        current.directory / "images.yaml", previous.directory / "images.yaml",
    }, absolute=True, all_entries=True)
    backup = Path(regular(receipt / "backup-directory").read_text(encoding="utf-8").strip())
    require(backup.parent == backup_root and canonical(backup).is_dir(), "backup is outside the Guangzhou backup root")
    verify_checksums(receipt, "backup.sha256", {
        backup / name for name in ("platform.sqlite", "research-files.tar", "config.tar", "config-paths", "volumes.tsv")
    }, absolute=True, all_entries=True)
    verify_checksums(receipt, "rehearsal.sha256", {backup / "recovery-check.sqlite"}, absolute=True, all_entries=True)
    return config


def docker(*arguments):
    result = subprocess.run(["docker", *arguments], capture_output=True, text=True, encoding="utf-8", timeout=60)
    require(result.returncode == 0, f"Docker {arguments[0]} {arguments[1]} failed")
    return result.stdout


def inspect_one(run_docker, kind, target):
    items = json.loads(run_docker(kind, "inspect", target))
    require(isinstance(items, list) and len(items) == 1 and isinstance(items[0], dict), "invalid Docker inspection")
    return items[0]


def verify_image(run_docker, release):
    image = inspect_one(run_docker, "image", release.tag)
    labels = image["Config"]["Labels"]
    require(image["Id"] == release.image_id and release.tag in image["RepoTags"] and
            labels.get("org.opencontainers.image.revision") == release.revision and
            labels.get("io.deepchat.source-tree") == release.tree, "Docker image does not match the release identity")
    return image


def removable_tag(image, tag):
    owned_digests = all(repository in IMAGE_REPOSITORY_NAMES and IMAGE_ID.fullmatch(identifier)
                        for repository, _, identifier in (item.partition("@") for item in image["RepoDigests"] or []))
    return image["RepoTags"] == [tag] and owned_digests


def verify_live(run_docker, project, release):
    for service in ("research-api", "research-worker"):
        name = f"{project}-{service}-1"
        item = inspect_one(run_docker, "container", name)
        labels, state = item["Config"]["Labels"], item["State"]
        require(item["Name"] == f"/{name}" and labels.get("com.docker.compose.project") == project and
                labels.get("com.docker.compose.service") == service and item["Image"] == release.image_id and
                item["Config"]["Image"] == release.tag and state["Status"] == "running" and item["RestartCount"] == 0,
                "live API or worker does not match the verified release")
        if service == "research-api":
            require(state["Health"]["Status"] == "healthy", "live API is unhealthy")


def container_references(run_docker):
    ids = run_docker("container", "ls", "--all", "--quiet", "--no-trunc").splitlines()
    require(ids and all(re.fullmatch(r"[a-f0-9]{64}", item) for item in ids), "invalid Docker container inventory")
    items = json.loads(run_docker("container", "inspect", *ids))
    references = {item["Id"]: item["Image"] for item in items}
    require(len(items) == len(ids) and references.keys() == set(ids) and all(map(IMAGE_ID.fullmatch, references.values())),
            "Docker container inventory changed or contained an unknown image")
    names = {item["Config"]["Image"].removeprefix("docker.io/library/") for item in items}
    return set(references.values()), names


def local_image_tags(run_docker):
    rows = run_docker("image", "ls", "--all", "--no-trunc", "--format", "{{.Repository}} {{.Tag}} {{.ID}}").splitlines()
    tags = {}
    for row in rows:
        repository, tag, image_id = row.split()
        require(IMAGE_ID.fullmatch(image_id), "invalid Docker image inventory")
        if repository != "<none>" and tag != "<none>":
            tags[f"{repository}:{tag}"] = image_id
    return tags


def file_identity(entry):
    return (entry.st_dev, entry.st_ino, entry.st_mode, entry.st_nlink, entry.st_size, entry.st_mtime_ns, entry.st_ctime_ns)


def duplicate_context(archive, source):
    """The archived build input must still exist in the retained source tree."""
    archive_stat = regular(archive).stat()
    identity = file_identity(archive_stat)
    if archive_stat.st_nlink != 1 or not canonical(source).is_dir():
        return None
    covered = set()
    with tarfile.open(archive, "r:gz") as bundle:
        for member in bundle:
            parts = PurePosixPath(member.name).parts
            if member.isdir():
                require(any(parts[:2] == root or parts == root[:len(parts)] for root in SOURCE_ROOTS) and
                        ".." not in parts, "archive contains an unexpected directory")
                continue
            require(member.isfile() and parts[:2] in SOURCE_ROOTS and ".." not in parts,
                    "archive contains an unexpected build input")
            original = regular(source.joinpath(*parts))
            entry = original.stat()
            require(entry.st_size == member.size and (entry.st_mode & 0o111) == (member.mode & 0o111),
                    "archive does not match the retained build inputs")
            with bundle.extractfile(member) as archived, original.open("rb") as kept:
                require(digest(archived) == digest(kept), "archive does not match the retained build inputs")
            covered.add(parts[:2])
    require(covered == set(SOURCE_ROOTS), "archive does not contain both build inputs")
    require(file_identity(archive.lstat()) == identity, "archive changed during verification")
    return identity


def retain(root, project, current_path, previous_path, backup_root, run_docker=docker):
    require(current_path.parent == root and previous_path.parent == root, "retained releases are outside the ops root")
    current = Release.read(current_path, retained=True)
    previous = Release.read(previous_path, retained=True)
    protected_config = verify_rollback(current, previous, backup_root)
    verify_image(run_docker, current)
    verify_image(run_docker, previous)
    verify_live(run_docker, project, current)
    used_images, used_tags = container_references(run_docker)
    protected_images = used_images | {current.image_id, previous.image_id}
    tags = local_image_tags(run_docker)
    removable = []
    for directory in sorted(root.iterdir()):
        if directory in (current_path, previous_path) or not RELEASE_NAME.fullmatch(directory.name):
            continue
        try:
            release = Release.read(directory)
            if release.succeeded >= previous.succeeded or release.image_id in protected_images or release.tag in used_tags:
                continue
            remove_image = release.tag in tags
            if remove_image:
                image = verify_image(run_docker, release)
                if tags[release.tag] != release.image_id or not removable_tag(image, release.tag):
                    continue
            archive = directory / ARCHIVE_NAME
            archive_identity = None
            if (os.path.lexists(archive) and archive not in protected_config and
                    all(archive not in checksum_entries(directory, name) for name in release.stage_manifests())):
                try:
                    archive_identity = duplicate_context(archive, directory / "source")
                except (UnsafeRetention, OSError, RuntimeError, tarfile.TarError, EOFError):
                    print(f"RELEASE_RETENTION_KEPT_ARCHIVE release={directory.name}")
            removable.append((release, remove_image, archive, archive_identity))
        except (UnsafeRetention, OSError, RuntimeError, ValueError, KeyError, TypeError) as error:
            print(f"RELEASE_RETENTION_KEPT release={directory.name} reason={error}")

    verify_live(run_docker, project, current)
    removed_images, removed_archives, failures = 0, 0, 0
    for release, remove_image, archive, archive_identity in removable:
        if remove_image:
            used_images, used_tags = container_references(run_docker)
            if release.image_id in used_images or release.tag in used_tags:
                continue
            image = verify_image(run_docker, release)
            if not removable_tag(image, release.tag):
                continue
            try:
                run_docker("image", "rm", "--no-prune", release.tag)
            except (UnsafeRetention, OSError, subprocess.SubprocessError):
                failures += 1
                print(f"RELEASE_RETENTION_KEPT_IMAGE release={release.directory.name}")
                continue
            removed_images += 1
        if archive_identity is not None and file_identity(archive.lstat()) == archive_identity:
            archive.unlink()
            removed_archives += 1
    print(f"RELEASE_RETENTION_RESULT image_tags={removed_images} build_context_archives={removed_archives} failures={failures}")
    return failures == 0


def verify_deploy_lock(root):
    import fcntl

    lock = regular(root / "acceptcat-deploy.lock").stat()
    descriptor = os.fstat(9)
    require((descriptor.st_dev, descriptor.st_ino) == (lock.st_dev, lock.st_ino), "deployment lock FD 9 is missing")
    fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ops_root", type=Path)
    parser.add_argument("project")
    parser.add_argument("current", type=Path)
    parser.add_argument("previous", type=Path)
    args = parser.parse_args()
    try:
        require(args.project == PROJECT and args.ops_root == OPS_ROOT and canonical(args.ops_root).is_dir(),
                "retention only runs for the Guangzhou production deployment")
        verify_deploy_lock(args.ops_root)
        return 0 if retain(args.ops_root, args.project, args.current, args.previous, BACKUP_ROOT) else 1
    except (UnsafeRetention, OSError, RuntimeError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        print(f"RELEASE_RETENTION_SKIPPED reason={error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
