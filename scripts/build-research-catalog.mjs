import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const validId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const validReference = /^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/
const isId = id => typeof id === 'string' && validId.test(id)
const textFile = async path => (await readFile(path, 'utf8')).replace(/\r\n/g, '\n')
const generated = '// Generated from agents/skills by copy-skills.mjs.\n'

export async function buildResearchCatalog(source, output, parseImportedSkill, methods) {
  const snapshot = join(source, '.dsh-research-skills')
  const provenance = JSON.parse(await textFile(join(source, '.dsh-research-skills.json')))
  const { assistants } = JSON.parse(await textFile(join(snapshot, 'catalog.json')))
  const assetsFolder = 'research-catalog-assets'
  const assets = join(output, assetsFolder)
  await rm(assets, { recursive: true, force: true })
  await mkdir(assets)
  const registered = new Set()
  const loaders = []
  const existing = new Map(methods.map(method => [method.id, method]))

  async function packageDocuments(id, document, references) {
    if (!isId(id) || registered.has(id)) throw new Error(`Invalid or duplicate research ID: ${id}`)
    registered.add(id)
    await writeFile(join(assets, `${id}.js`), `${generated}export default ${JSON.stringify(document)};\n`)
    let loader = `body: () => import('./${assetsFolder}/${id}.js').then(value => value.default)`
    if (references.length) {
      await writeFile(join(assets, `${id}.references.js`), `${generated}export default ${JSON.stringify(references)};\n`)
      loader += `, references: () => import('./${assetsFolder}/${id}.references.js').then(value => value.default)`
    }
    loaders.push(`  [${JSON.stringify(id)}, { ${loader} }],`)
  }

  async function loadBody(path, id) {
    const body = parseImportedSkill([{ path: 'SKILL.md', text: await textFile(join(snapshot, path)) }])
    if (body.name !== id) throw new Error(`Research workflow name does not match its ID: ${path}`)
    return body
  }

  const catalog = []
  const groups = new Set(['general'])
  for (const group of assistants) {
    if (!isId(group.id) || groups.has(group.id) || !group.title?.trim()) {
      throw new Error(`Invalid research group: ${group.id}`)
    }
    groups.add(group.id)
    const skills = []
    for (const skill of group.skills) {
      if (!isId(skill.id) || !skill.title?.trim()) throw new Error(`Invalid research skill: ${skill.id}`)
      const skillPath = `skills/${skill.id}`
      const entryPath = `${skillPath}/SKILL.md`
      const body = await loadBody(entryPath, skill.id)
      await packageDocuments(skill.id, { kind: 'skill', path: entryPath, content: body.instructions }, [])
      const modules = []
      for (const module of skill.modules) {
        if (!isId(module.id) || !module.title?.trim() || !module.summary?.trim()) {
          throw new Error(`Invalid research workflow: ${module.id}`)
        }
        const modulePath = `${skillPath}/modules/${module.id}`
        const workflowPath = `${modulePath}/workflow.md`
        const workflow = await loadBody(workflowPath, module.id)
        const references = []
        for (const name of module.references) {
          if (typeof name !== 'string' || !validReference.test(name)) {
            throw new Error(`Invalid research reference: ${module.id}/${name}`)
          }
          const path = `${modulePath}/references/${name}`
          references.push({ kind: 'reference', path, content: await textFile(join(snapshot, path)) })
        }
        const method = existing.get(module.id)
        if (method) {
          const supplements = method.package.references.filter(file => file.path.startsWith('references/') &&
            !references.some(reference => reference.content.trim() === file.text.trim()))
          if (supplements.length) {
            // These DeepChat variants contain local guidance that the upstream module
            // does not share. Retain that guidance and its links as optional material.
            references.push({
              kind: 'reference', path: `legacy/${module.id}/SKILL.md`, content: method.package.instructions,
            })
            for (const file of supplements) {
              references.push({ kind: 'reference', path: `legacy/${module.id}/${file.path}`, content: file.text })
            }
          }
        }
        await packageDocuments(module.id, { kind: 'module', path: workflowPath, content: workflow.instructions }, references)
        modules.push({
          id: module.id, title: module.title, summary: module.summary,
          references: references.map(reference => reference.path.split('/').at(-1)),
        })
      }
      skills.push({ id: skill.id, title: skill.title, description: body.description, modules })
    }
    catalog.push({ id: group.id, title: group.title, skills })
  }

  const general = existing.get('task-decomposition')
  if (!general) throw new Error('Missing DeepChat task-decomposition method')
  const { id, displayName, package: { description, instructions } } = general
  const generalReferences = general.package.references
    .filter(file => file.path.startsWith('references/'))
    .map(file => ({ kind: 'reference', path: `skills/${id}/${file.path}`, content: file.text }))
  await packageDocuments(id, { kind: 'skill', path: `skills/${id}/SKILL.md`, content: instructions }, generalReferences)
  catalog.push({ id: 'general', title: '通用科研任务', skills: [{ id, title: displayName, description, modules: [] }] })
  for (const id of existing.keys()) {
    if (!registered.has(id)) throw new Error(`Legacy research method needs a catalog entry: ${id}`)
  }

  const data = [
    generated.trimEnd(),
    `export const catalog = ${JSON.stringify(catalog)};`,
    `export const source = ${JSON.stringify(provenance)};`,
    'export const documentLoaders = new Map([',
    ...loaders,
    ']);\n',
  ].join('\n')
  await writeFile(join(output, 'research-catalog-data.js'), data)
  console.log(`Packaged ${registered.size} shared research entries in ${catalog.length} groups.`)
}
