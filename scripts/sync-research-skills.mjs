import { execFileSync } from 'node:child_process'
import { cp, lstat, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../agents/skills/', import.meta.url))
const target = join(root, '.dsh-research-skills')
const { revision } = JSON.parse(await readFile(join(root, '.dsh-research-skills.json'), 'utf8'))
const [checkout, mode, ...extra] = process.argv.slice(2)
if (!checkout || (mode !== undefined && mode !== '--check') || extra.length) {
  throw new Error('Usage: node scripts/sync-research-skills.mjs <dsh-research-skills checkout> [--check]')
}
if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('Pin a full upstream commit SHA')

const existing = await lstat(target).catch(error => {
  if (error.code !== 'ENOENT') throw error
})
if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) {
  throw new Error(`Invalid snapshot directory: ${target}`)
}

async function snapshotFiles(directory, prefix = '') {
  const files = []
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(directory, entry.name)
    const name = prefix + entry.name
    if (entry.isDirectory()) files.push(...await snapshotFiles(path, name + '/'))
    else if (entry.isFile()) files.push(name)
    else throw new Error(`Unexpected snapshot file type: ${name}`)
  }
  return files
}

const archive = execFileSync('git', ['-C', resolve(checkout), 'archive', '--format=tar', revision,
  'assistants', 'catalog.json', 'fixtures', 'skills', 'templates'])
const staged = await mkdtemp(join(tmpdir(), 'dsh-research-skills-'))
try {
  execFileSync('tar', ['-xf', '-', '-C', staged], { input: archive })
  const files = await snapshotFiles(staged)
  // The pinned snapshot contains only UTF-8 text. Match the host repo's LF
  // attributes instead of depending on the exported commit's working endings.
  for (const name of files) {
    const path = join(staged, name)
    if (!/\.(md|json|ya?ml)$/.test(name)) throw new Error(`Unexpected snapshot format: ${name}`)
    const text = await readFile(path, 'utf8')
    if (text.includes('\r\n')) await writeFile(path, text.replace(/\r\n/g, '\n'))
  }
  if (mode === '--check') {
    const actual = await snapshotFiles(target)
    if (JSON.stringify(files) !== JSON.stringify(actual)) throw new Error('Snapshot file list differs from the pinned revision')
    for (const name of files) {
      const expected = await readFile(join(staged, name))
      const copy = await readFile(join(target, name))
      if (!expected.equals(copy)) throw new Error(`Snapshot content differs: ${name}`)
    }
    console.log(`Verified ${files.length} snapshot files from ${revision}.`)
  } else {
    // Replace only the known generated snapshot, so deletions upstream are reflected here.
    if (existing) await rm(target, { recursive: true })
    await cp(staged, target, { recursive: true, errorOnExist: true, force: false })
    console.log(`Copied ${files.length} snapshot files from ${revision}.`)
  }
} finally {
  await rm(staged, { recursive: true })
}
