#!/usr/bin/env python3
"""Package an approved private Guangzhou backend release with release retention."""

import argparse
import hashlib
import importlib.util
from pathlib import Path
import re
import shutil
import tarfile
import tempfile


RETENTION = "release-retention.py"
STAGE_INSTALL = 'install -m 600 "$scripts/"{deploy.sh,db-proof.py,runtime-proof.py,source.pin,probe.sh,backend.patch}'
STAGE_SEAL = 'sha256sum deploy.sh db-proof.py runtime-proof.py probe.sh source.pin backend.patch'
RELEASE_REVISION_RECEIPT = 'printf \'%s\\n\' "$revision" > "$receipt/release-revision"'
ROLLBACK_TARGET = 'printf \'%s %s\\n\' "$old_revision" "$old_image" > "$receipt/rollback-target"'
RECEIPT_SEAL = 'openim-transport.log worker.log probes.log release-revision > verified-receipts.sha256'
DEPLOYMENT_COMMIT = 'date -u +%FT%TZ > "$receipt/succeeded"\nsync -f "$receipt"'
RETENTION_HOOK = r'''trap - EXIT
if timeout 120 python3 "$scripts/release-retention.py" "$ops_root" "$project" "$ops" "$old_ops" \
    > "$receipt/retention.log" 2>&1; then
  printf 'RELEASE_RETENTION_SUCCEEDED\n' || :
else
  retention_status=$?
  printf 'RELEASE_RETENTION_WARNING exit=%s, see cutover/retention.log\n' "$retention_status" >&2 || :
fi'''


def wire_retention(deploy):
    edits = (
        (STAGE_INSTALL, STAGE_INSTALL.removesuffix("}") + f",{RETENTION}" + "}"),
        (STAGE_SEAL, STAGE_SEAL + f" {RETENTION}"),
        (RELEASE_REVISION_RECEIPT, RELEASE_REVISION_RECEIPT + "\n" + ROLLBACK_TARGET),
        (RECEIPT_SEAL, RECEIPT_SEAL.replace(" >", " rollback-target >", 1)),
        (DEPLOYMENT_COMMIT, DEPLOYMENT_COMMIT + "\n" + RETENTION_HOOK),
    )
    anchors = (
        'exec 9< "$ops_root/acceptcat-deploy.lock"\nflock -w 45 9',
        STAGE_INSTALL,
        'cmp -s "$old_manifest" "$new_manifest"',
        STAGE_SEAL,
        'trap finish EXIT',
        'rehearse "$saved" > "$receipt/production-rehearsal.log"',
        'phase=verify\n',
        'anon_probes > "$receipt/probes.log"',
        RELEASE_REVISION_RECEIPT,
        RECEIPT_SEAL,
        DEPLOYMENT_COMMIT,
    )
    if RETENTION in deploy or any(deploy.count(anchor) != 1 for anchor in anchors):
        raise ValueError("The approved deployment template does not match the retention integration")
    positions = [deploy.index(anchor) for anchor in anchors]
    if positions != sorted(positions):
        raise ValueError("The approved deployment template orders the stage or cutover steps differently")
    for anchor, replacement in edits:
        deploy = deploy.replace(anchor, replacement, 1)
    return deploy


def load_packer(path):
    spec = importlib.util.spec_from_file_location("approved_backend_packer", path)
    packer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(packer)
    return packer


def verify_package(bundle, deploy, retention):
    expected = {"deploy.sh": deploy, RETENTION: retention}
    with tarfile.open(bundle / "tooling.tar.xz", "r:xz") as archive:
        for name, content in expected.items():
            matches = [member for member in archive.getmembers() if member.name == name]
            if len(matches) != 1 or not matches[0].isfile() or archive.extractfile(matches[0]).read() != content:
                raise ValueError(f"The generated Cloud Assistant payload does not contain the expected {name}")
    deploy_digest = hashlib.sha256(deploy).hexdigest()
    promote = (bundle / "promote.sh").read_text(encoding="utf-8")
    if deploy_digest not in promote or 'exec bash "$ops/deploy.sh" promote' not in promote:
        raise ValueError("The generated promotion command does not invoke the sealed deployment script")


def package(repo, revision, tooling, output):
    if not re.fullmatch(r"[a-f0-9]{40}", revision):
        raise ValueError("Expected the approved full Git commit SHA")
    if output.exists() or output.is_symlink():
        raise FileExistsError("The release output must be a new private directory")

    retention = Path(__file__).with_name(RETENTION).read_bytes().replace(b"\r\n", b"\n")
    deploy = wire_retention((tooling / "deploy.sh").read_text(encoding="utf-8")).encode("utf-8")
    with tempfile.TemporaryDirectory(prefix=".deepchat-package-", dir=output.parent) as work:
        prepared = Path(work)
        shutil.copyfile(tooling / "pack.py", prepared / "pack.py")
        packer = load_packer(prepared / "pack.py")
        if "deploy.sh" not in packer.TOOLS or RETENTION in packer.TOOLS:
            raise ValueError("Unexpected approved packaging input list")
        for name in packer.TOOLS:
            if name != Path(name).name or name == "pack.py":
                raise ValueError("Unexpected approved packaging input path")
            if name != "deploy.sh":
                shutil.copyfile(tooling / name, prepared / name)
        (prepared / "deploy.sh").write_bytes(deploy)
        (prepared / RETENTION).write_bytes(retention)
        packer.TOOLS = (*packer.TOOLS, RETENTION)
        packer.package(repo, revision)
        bundle = prepared / f"pinned-{revision}"
        verify_package(bundle, deploy, retention)
        bundle.rename(output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("repo", type=Path, help="repository containing the approved candidate commit")
    parser.add_argument("revision", help="approved full Git commit SHA")
    parser.add_argument("tooling", type=Path, help="private directory containing the approved pack.py and its inputs")
    parser.add_argument("output", type=Path, help="new bundle directory inside a private existing directory")
    args = parser.parse_args()
    package(args.repo.resolve(strict=True), args.revision, args.tooling.resolve(strict=True), args.output.absolute())


if __name__ == "__main__":
    main()
