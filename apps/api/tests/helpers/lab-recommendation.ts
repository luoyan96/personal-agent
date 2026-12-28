import assert from 'node:assert/strict'

type LabRecommendation = {
  name: string
  labMembers: readonly string[]
  skill: RegExp
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
const recommends = '首选|首推|优先(?:推荐|找|考虑)|推荐|建议(?:优先)?(?:找|请|联系|选|考虑)?|可以(?:优先)?(?:找|请|联系|选|考虑)|可考虑|最(?:合适|适合|匹配|对口)(?:的(?:人选|成员|同伴)?)?是'
const suitability = '(?:是(?:组内|本组|目前|当前)*(?:最(?:直接)?(?:合适|适合|匹配)|首选)|(?:最|更|比较|很)?(?:合适|适合)|(?:最|更)(?:匹配|对口)|值得推荐)'
const referringChoice = /^(?:因此|所以|这事)?(?:找[他她]|[他她])?(?:是(?:组内|本组|目前|当前)*)?(?:最(?:直接)?(?:合适|适合|匹配|对口)|更(?:适合|对口)|直接契合)/u
const negativeChoice = /(?:不(?:是|太)?|别|无法|不能|不要)(?:建议|推荐|考虑|合适|适合|最合适|最适合|匹配|最匹配)|没有(?:合适|匹配)/u
const publishedEvidence = /公开|发布|能力描述|技能|专长|擅长/u
const absentEvidence = /没有|缺少|没(?:写|提)|未(?:写|提|发布)|不包含/u

export function assertLabRecommendation(answer: string, { name, labMembers, skill }: LabRecommendation) {
  const clauses = answer.normalize('NFKC').replace(/[*`]/gu, '').split(/[\r\n。!?;，,]+/u).map(clause => clause.trim()).filter(Boolean)
  const choices = new Map(labMembers.map(member => {
    const subject = escapeRegExp(member)
    return [member, new RegExp(`(?:${recommends})[\\s:「“]*${subject}|${subject}[\\s:」”]*${suitability}`, 'u')]
  }))
  const skillEvidence = new RegExp(skill.source, skill.flags.replace(/[gy]/gu, ''))
  const recommended = new Set<string>()
  let hasEvidence = false
  let subject: string | undefined
  for (const clause of clauses) {
    const mentioned = labMembers.filter(member => clause.includes(member))
    if (mentioned.length) subject = mentioned.length === 1 ? mentioned[0] : undefined
    if (!negativeChoice.test(clause)) {
      for (const [member, choice] of choices) if (choice.test(clause)) recommended.add(member)
      if (subject && !mentioned.length && referringChoice.test(clause)) recommended.add(subject)
    }
    // A reason may follow in a separate clause about the named person.
    if (subject === name && publishedEvidence.test(clause) && skillEvidence.test(clause) && !absentEvidence.test(clause)) hasEvidence = true
  }
  assert.deepEqual([...recommended], [name], `应明确推荐 ${name}。实际回复：${answer}`)
  assert.ok(hasEvidence, `应说明 ${name} 与请求匹配的公开能力。实际回复：${answer}`)
}
