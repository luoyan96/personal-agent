import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const output = resolve(root, 'apps/api/src/generated/personal-assistant-prompts.ts')
const check = process.argv.includes('--check')

const read = path => readFileSync(resolve(root, path), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
const manifest = JSON.parse(read('prompts/personal-assistant/manifest.json'))
if (manifest.id !== 'personal-assistant' || !Number.isSafeInteger(manifest.version) || !Array.isArray(manifest.modes) || !manifest.modes.includes('owner')) {
  throw new Error('Invalid personal-assistant prompt manifest')
}
const layer = id => {
  const value = manifest.layers?.find(item => item.id === id)
  if (!value) throw new Error(`Missing prompt layer ${id}`)
  return value
}
const contractLayer = layer('contract')
const modeLayer = layer('mode')
const personaLayer = layer('persona')
if (!contractLayer.path || !modeLayer.path || !personaLayer.fallback) throw new Error('Prompt layer paths are incomplete')
for (const path of [contractLayer.path, modeLayer.path, personaLayer.fallback]) {
  if (!existsSync(resolve(root, path))) throw new Error(`Missing prompt source ${path}`)
}
const bundle = {
  manifest,
  contract: read(contractLayer.path).trim(),
  mode: read(modeLayer.path).trim(),
  persona: read(personaLayer.fallback).trim(),
}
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
