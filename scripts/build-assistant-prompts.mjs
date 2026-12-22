import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const output = resolve(root, 'apps/api/src/generated/personal-assistant-prompts.ts')
const check = process.argv.includes('--check')

const read = path => readFileSync(resolve(root, path), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
const manifest = JSON.parse(read('prompts/personal-assistant/manifest.json'))
if (manifest.id !== 'personal-assistant' || !Number.isSafeInteger(manifest.version) || manifest.version < 1 || !Array.isArray(manifest.layers)) {
  throw new Error('Invalid personal-assistant prompt manifest')
}
const compile = id => {
  const layers = manifest.layers.filter(layer => layer.id === id)
  if (layers.length !== 1) throw new Error(`Expected one prompt layer ${id}`)
  const { path, maxBytes } = layers[0]
  if (typeof path !== 'string' || !Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error(`Invalid prompt layer ${id}`)
  const content = read(path).trim().replace(/^#{1,6} +/gm, '')
  if (!content || Buffer.byteLength(content, 'utf8') > maxBytes) throw new Error(`Empty or oversized prompt layer ${id}`)
  return content
}
const ids = manifest.layers.map(layer => layer.id)
if (ids.some(id => typeof id !== 'string' || !/^[a-z][a-zA-Z0-9]*$/.test(id) || id === 'version') ||
    new Set(ids).size !== ids.length || !ids.includes('contract') || !ids.includes('owner')) {
  throw new Error('Invalid or duplicate prompt layer identifier')
}
const bundle = { version: manifest.version, ...Object.fromEntries(ids.map(id => [id, compile(id)])) }
const digest = createHash('sha256').update(JSON.stringify(bundle)).digest('hex')
const generated = `// Generated from prompts/personal-assistant. Do not edit.\n`
  + `export const PERSONAL_ASSISTANT_PROMPTS = ${JSON.stringify(bundle, null, 2)}\n\n`
  + `export const PERSONAL_ASSISTANT_PROMPT_DIGEST = ${JSON.stringify(digest)}\n`

if (check) {
  if (!existsSync(output)) throw new Error('Generated prompt file is missing; run pnpm prompts:build')
  const current = readFileSync(output, 'utf8').replace(/\r\n/g, '\n')
  if (current !== generated) throw new Error('Generated prompt file is stale; run pnpm prompts:build')
  console.log(`Prompt bundle is current (${digest.slice(0, 12)}).`)
} else {
  mkdirSync(dirname(output), { recursive: true })
  writeFileSync(output, generated, 'utf8')
  console.log(`Generated prompt bundle (${digest.slice(0, 12)}).`)
}
