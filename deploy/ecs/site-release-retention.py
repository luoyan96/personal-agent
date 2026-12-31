#!/usr/bin/env python3
import argparse
import hashlib
import os
from pathlib import Path
import re
import stat
import sys


OPS = Path('/opt/research-openim/ops')
SITE = Path('/var/www/deepchat-official')
VERSION = r'(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}'
SHA = r'[a-f0-9]{64}'
REVISION = r'[a-f0-9]{40}'
RELEASE_DIR = re.compile(rf'deepchat-({VERSION})-site-({REVISION})')
INSTALLER = re.compile(rf'DeepChat_({VERSION})\.exe')
RECEIPT = re.compile(rf'({REVISION}) ({SHA}) ([1-9][0-9]{{0,11}}) ({SHA})\n')


def directory(path):
    return path.is_dir() and path.resolve(strict=True) == path


def regular(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode):
        raise ValueError(f'expected regular file: {path.name}')
    return info


def digest(path):
    regular(path)
    with path.open('rb') as stream:
        result = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            result.update(chunk)
    return result.hexdigest()


def matches_index(path, installer, sha):
    return (digest(path) == sha
            and f'./download/{installer}'.encode() in path.read_bytes())


def has_rollback_backup(path, installer, sha):
    if not directory(path):
        return False
    try:
        return (regular(path / 'canon').st_size > 0 and regular(path / 'legacy').st_size > 0
                and matches_index(path / 'index.html', installer, sha))
    except (OSError, ValueError):
        return False


def receipt(path, revision, installer):
    marker = path / 'success'
    if regular(marker).st_size > 200:
        raise ValueError('invalid success receipt')
    record = RECEIPT.fullmatch(marker.read_text(encoding='ascii'))
    if not record or record[1] != revision:
        raise ValueError('invalid success receipt')
    if not matches_index(path / 'index.html', installer, record[2]):
        raise ValueError('success receipt does not match staged homepage')
    return record[2], int(record[3]), record[4]


def version(installer):
    match = INSTALLER.fullmatch(installer)
    if not match:
        raise ValueError('invalid installer filename')
    return tuple(map(int, match[1].split('.')))


def cleanup(ops, site, revision, installer, previous, prior_index_sha, previous_sha, apply=False):
    previous_version = version(previous)
    if (not re.fullmatch(REVISION, revision) or version(installer) <= previous_version
            or not re.fullmatch(SHA, prior_index_sha) or not re.fullmatch(SHA, previous_sha)
            or not directory(ops) or not directory(site / 'download')):
        raise ValueError('invalid site retention scope')
    current = ops / f'deepchat-{INSTALLER.fullmatch(installer)[1]}-site-{revision}'
    if not directory(current):
        raise ValueError('missing current site release directory')
    index_sha, size, sha = receipt(current, revision, installer)
    if (not matches_index(site / 'index.html', installer, index_sha)
            or regular(site / 'download' / installer).st_size != size
            or digest(site / 'download' / installer) != sha):
        raise ValueError('current site release does not match public files')
    if not any(has_rollback_backup(backup, previous, prior_index_sha) for backup in current.glob('before.*')):
        raise ValueError('missing verified previous homepage and configuration backup')
    if digest(site / 'download' / previous) != previous_sha:
        raise ValueError('previous installer does not match public file')

    total = 0
    for release in sorted(ops.iterdir()):
        match = RELEASE_DIR.fullmatch(release.name)
        if not match:
            continue
        filename = f'DeepChat_{match[1]}.exe'
        staged = release / filename
        if version(filename) >= previous_version or not directory(release) or not staged.exists():
            continue
        try:
            before = regular(staged)
            _, size, sha = receipt(release, match[2], filename)
            if before.st_nlink != 1 or before.st_size != size or digest(staged) != sha:
                raise ValueError('staged installer does not match success receipt')
            after = regular(staged)
            if (not os.path.samestat(before, after) or after.st_nlink != 1
                    or before.st_size != after.st_size or before.st_mtime_ns != after.st_mtime_ns
                    or before.st_ctime_ns != after.st_ctime_ns):
                raise ValueError('staged installer changed during validation')
            if apply:
                staged.unlink()
            total += size
            action = 'removed' if apply else 'would-remove'
            print(f'SITE_RETENTION {action} {release.name}/{filename} {size} bytes', flush=True)
        except (OSError, ValueError) as error:
            print(f'SITE_RETENTION kept {release.name}/{filename} ({error})', file=sys.stderr)
    print(f'SITE_RETENTION complete {total} bytes', flush=True)


def main():
    import fcntl

    parser = argparse.ArgumentParser(description='Clean up verified historic private website installers')
    parser.add_argument('revision')
    parser.add_argument('installer')
    parser.add_argument('previous')
    parser.add_argument('prior_index_sha')
    parser.add_argument('previous_sha')
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    try:
        if os.geteuid() != 0:
            raise ValueError('site retention requires root')
        lock = regular(OPS / 'acceptcat-deploy.lock')
        inherited = os.fstat(9)
        if not stat.S_ISREG(inherited.st_mode) or (inherited.st_dev, inherited.st_ino) != (lock.st_dev, lock.st_ino):
            raise ValueError('deployment lock must be open on descriptor 9')
        fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
        cleanup(OPS, SITE, **vars(args))
    except (OSError, ValueError) as error:
        print(f'SITE_RETENTION skipped ({error})', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
