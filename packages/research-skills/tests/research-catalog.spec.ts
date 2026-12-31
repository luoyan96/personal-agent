import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { builtinMethods } from '../dist/builtin-methods.js'
import {
  loadResearchSelection,
  researchCatalog,
  researchCatalogSource,
  resolveResearchSelection,
} from '../dist/research-catalog.js'

describe('shared research catalog', () => {
  it('resolves all 70 original module names, with one standalone entry for the DeepChat general method', async () => {
    const url = new URL('../../../agents/skills/.dsh-research-skills/catalog.json', import.meta.url)
    const source = JSON.parse(await readFile(url, 'utf8')) as { assistants: typeof researchCatalog }
    const entries = researchCatalog.flatMap(group => group.skills)
    const upstream = source.assistants.flatMap(group => group.skills)
    const modules = entries.flatMap(skill => skill.modules)
    const allIds = [...entries, ...modules].map(entry => entry.id)
    expect(researchCatalogSource.revision).toMatch(/^[a-f0-9]{40}$/)
    expect(researchCatalog.map(group => group.id)).toEqual([...source.assistants.map(group => group.id), 'general'])
    expect(entries.map(skill => skill.id)).toEqual([...upstream.map(skill => skill.id), 'task-decomposition'])
    expect(modules.map(module => module.id)).toEqual(upstream.flatMap(skill => skill.modules.map(module => module.id)))
    expect(new Set(allIds).size).toBe(allIds.length)
    expect(allIds).toHaveLength(98)

    for (const skill of builtinMethods) {
      const selection = resolveResearchSelection(skill.id)
      if (skill.id === 'task-decomposition') {
        expect(selection).toEqual({ groupId: 'general', skillId: skill.id })
      } else {
        expect(selection?.moduleId).toBe(skill.id)
        expect(entries.some(entry => entry.id === skill.id)).toBe(false)
      }
    }
  })

  it('loads each selected body without all other workflows or any references', async () => {
    for (const group of researchCatalog) {
      for (const skill of group.skills) {
        const result = await loadResearchSelection(skill.id)
        expect(result).toMatchObject({
          selection: { groupId: group.id, skillId: skill.id },
          documents: [{ kind: 'skill', path: `skills/${skill.id}/SKILL.md` }],
          truncated: false,
        })
        for (const module of skill.modules) {
          const chosen = await loadResearchSelection(module.id)
          expect(chosen).toMatchObject({
            selection: { groupId: group.id, skillId: skill.id, moduleId: module.id },
            documents: [{ kind: 'module', path: `skills/${skill.id}/modules/${module.id}/workflow.md` }],
            truncated: false,
          })
          expect(chosen?.documents[0]?.content.startsWith('# ')).toBe(true)
        }
      }
    }
  })

  it('keeps templates scoped to the chosen module and makes different DeepChat material available alongside it', async () => {
    const result = await loadResearchSelection('research-library-curation', { includeReferences: true })
    expect(result?.documents.map(document => document.path)).toEqual([
      'skills/literature-search/modules/research-library-curation/workflow.md',
      'skills/literature-search/modules/research-library-curation/references/output-template.md',
      'legacy/research-library-curation/SKILL.md',
      'legacy/research-library-curation/references/source-note.md',
    ])
    const sameReference = await loadResearchSelection('systematic-literature-review', { includeReferences: true })
    expect(sameReference?.documents.filter(document => document.kind === 'reference')).toHaveLength(1)
    expect(result?.truncated).toBe(false)
  })

  it('rejects prose, invented IDs, and injected paths and honors the selected text budget', async () => {
    for (const input of ['帮我找文献', 'not-a-real-skill', '../paper-drafting', 'skills/paper-drafting', '__proto__']) {
      expect(resolveResearchSelection(input)).toBeUndefined()
      await expect(loadResearchSelection(input, { includeReferences: true })).resolves.toBeUndefined()
    }
    const result = await loadResearchSelection('paper-abstract-writing', { includeReferences: true, maxCharacters: 60 })
    expect(result?.truncated).toBe(true)
    expect(result?.documents).toHaveLength(1)
    expect(result?.documents[0]?.content).toHaveLength(60)
    const complete = await loadResearchSelection('paper-abstract-writing')
    const exact = await loadResearchSelection('paper-abstract-writing', {
      maxCharacters: complete!.documents[0]!.content.length,
      includeReferences: true,
    })
    expect(exact?.documents).toEqual(complete?.documents)
    expect(exact?.truncated).toBe(true)
    await expect(loadResearchSelection('paper-drafting', { maxCharacters: 0 })).resolves.toMatchObject({
      documents: [], truncated: true,
    })
  })
})
