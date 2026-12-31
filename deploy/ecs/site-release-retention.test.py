import contextlib
import hashlib
import importlib.util
import io
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest


sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('site_retention', HERE / 'site-release-retention.py')
retention = importlib.util.module_from_spec(spec)
spec.loader.exec_module(retention)


def sha(content):
    return hashlib.sha256(content).hexdigest()


class SiteRetentionTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.ops = self.root / 'ops'
        self.ops.mkdir()
        self.site = self.root / 'site'
        (self.site / 'download').mkdir(parents=True)
        self.previous, self.prior_index, prior_exe = self.release('1.0.48', 'b')
        self.current, live_index, live_exe = self.release('1.2.0', 'c')
        (self.site / 'index.html').write_bytes(live_index)
        (self.site / 'download' / self.current.name).write_bytes(live_exe)
        (self.site / 'download' / self.previous.name).write_bytes(prior_exe)
        self.backup = self.current.parent / 'before.real'
        self.backup.mkdir()
        (self.backup / 'index.html').write_bytes(self.prior_index)
        (self.backup / 'canon').write_bytes(b'active rollback nginx configuration')
        (self.backup / 'legacy').write_bytes(b'compatibility rollback nginx configuration')
        self.args = (self.ops, self.site, 'c' * 40, self.current.name, self.previous.name,
                     sha(self.prior_index), sha(prior_exe))

    def release(self, version, digit):
        revision = digit * 40
        folder = self.ops / f'deepchat-{version}-site-{revision}'
        folder.mkdir()
        exe = folder / f'DeepChat_{version}.exe'
        index = f'<a href="./download/{exe.name}">Windows</a>'.encode()
        content = f'installer {version}'.encode()
        (folder / 'index.html').write_bytes(index)
        (folder / 'success').write_bytes(f'{revision} {sha(index)} {len(content)} {sha(content)}\n'.encode())
        exe.write_bytes(content)
        return exe, index, content

    def run_cleanup(self, apply=False):
        logs = io.StringIO()
        with contextlib.redirect_stdout(logs), contextlib.redirect_stderr(logs):
            retention.cleanup(*self.args, apply=apply)
        return logs.getvalue()

    def test_removes_only_verified_staging_older_than_rollback(self):
        old, _, content = self.release('1.0.41', 'd')
        no_receipt, _, _ = self.release('1.0.40', 'e')
        (no_receipt.parent / 'success').unlink()
        bad, _, _ = self.release('1.0.42', 'f')
        bad.write_bytes(b'x' * bad.stat().st_size)
        bad_index, _, _ = self.release('1.0.43', '1')
        (bad_index.parent / 'index.html').write_bytes(b'wrong homepage')
        staged_between, _, _ = self.release('1.1.0', '2')
        stray, _, _ = self.release('1.0.48', '3')
        newer, _, _ = self.release('1.2.1', '4')
        nested = self.backup / old.name
        nested.write_bytes(content)
        part = old.with_suffix('.exe.part')
        part.write_bytes(content)
        public = self.site / 'download' / old.name
        public.write_bytes(content)

        self.assertIn('would-remove', self.run_cleanup())
        self.assertTrue(old.is_file())
        self.assertIn('removed', self.run_cleanup(apply=True))
        self.assertFalse(old.exists())
        for path in (self.current, self.previous, no_receipt, bad, bad_index, staged_between,
                     stray, newer, nested, part, public, self.backup / 'canon', old.parent / 'success'):
            self.assertTrue(path.is_file(), path)
        self.assertIn('complete 0 bytes', self.run_cleanup(apply=True))

    def test_stale_release_or_unverified_rollback_skips_everything(self):
        old, _, _ = self.release('1.0.41', 'd')
        index = self.site / 'index.html'
        current_index = index.read_bytes()
        index.write_bytes(self.prior_index)
        with self.assertRaisesRegex(ValueError, 'current site release'):
            self.run_cleanup(apply=True)
        index.write_bytes(current_index)
        (self.backup / 'index.html').unlink()
        with self.assertRaisesRegex(ValueError, 'previous homepage and configuration backup'):
            self.run_cleanup(apply=True)
        (self.backup / 'index.html').write_bytes(self.prior_index)
        (self.site / 'download' / self.previous.name).write_bytes(b'wrong installer')
        with self.assertRaisesRegex(ValueError, 'previous installer'):
            self.run_cleanup(apply=True)
        self.assertTrue(old.is_file())

    def test_symbolic_links_are_preserved(self):
        old, _, content = self.release('1.0.41', 'd')
        public = self.site / 'download' / old.name
        public.write_bytes(content)
        old.unlink()
        try:
            old.symlink_to(public)
        except OSError:
            self.skipTest('no permission to create symbolic links')
        self.run_cleanup(apply=True)
        self.assertTrue(old.is_symlink())
        self.assertEqual(public.read_bytes(), content)

    def test_hard_links_are_preserved(self):
        old, _, content = self.release('1.0.41', 'd')
        public = self.site / 'download' / old.name
        public.write_bytes(content)
        old.unlink()
        old.hardlink_to(public)
        self.run_cleanup(apply=True)
        self.assertTrue(old.is_file())
        self.assertEqual(public.read_bytes(), content)

    def test_enrollment_generates_a_pinned_setup_and_only_hooks_publish_success(self):
        template = (r'''#!/usr/bin/env bash
exec 9<>/opt/research-openim/ops/acceptcat-deploy.lock
flock -w 60 9
if [[ -f success ]]; then
  check_origin index.html "$win" "$winbytes"
  printf 'SITE120_OK %s %s %s\n' "$rev" "$winbytes" "$winsha"
  exit
fi
trap rollback EXIT
check_origin index.html "$win" "$winbytes"
printf '%s %s %s %s\n' "$rev" "$indexsha" "$winbytes" "$winsha" > success
printf 'SITE120_OK %s %s %s\n' "$rev" "$winbytes" "$winsha"
''')
        publisher = self.root / 'publish.sh'
        publisher.write_text(template, encoding='utf-8')
        command = ['node', str(HERE / 'site-enable-retention.mjs'), str(self.root)]
        subprocess.run(command, check=True, capture_output=True)
        changed = publisher.read_text(encoding='utf-8')
        setup = (self.root / 'cloud-site-retention-setup.sh').read_text(encoding='utf-8')
        source = (HERE / 'site-release-retention.py').read_bytes()
        digest = sha(source)
        self.assertIn(digest, changed)
        self.assertIn(digest, setup)
        self.assertEqual(len(re.findall(r'^ *retain_installers$', changed, re.MULTILINE)), 2)
        self.assertGreater(changed.index('  retain_installers\n'), changed.index('flock -w 60 9'))
        self.assertIn('> success\ntrap - EXIT\nretain_installers\n', changed)
        self.assertIn('mv -fT -- "$temporary" "$target"', setup)
        subprocess.run(command, check=True, capture_output=True)
        self.assertEqual(publisher.read_text(encoding='utf-8'), changed)
        publisher.write_text(template.replace('flock -w 60 9', 'false'), encoding='utf-8')
        invalid = subprocess.run(command, capture_output=True)
        self.assertNotEqual(invalid.returncode, 0)
        self.assertNotIn('retain_installers', publisher.read_text(encoding='utf-8'))


if __name__ == '__main__':
    unittest.main()
