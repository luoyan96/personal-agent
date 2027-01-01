const wordSectionMarker = '@deepchat-word-section-headers-v1 '
const localPath = /(?:file:\/\/[^\s<>"']+|\b[a-z]:[\\/][^\r\n<>"']+|\\\\[^\s<>"']+|\/(?:Users|home|mnt|private|Volumes|root|tmp)\/[^\s<>"']+)/giu
const pageLabel = /^###\s*第\s*\d+\s*页(?:\s*OCR|提取文字)$/u
const numberItem = /^(\d{1,2})\s*[.．、)）]\s*(?=\D)/u
const groupHeading = /^(?:[一二三四五六七八九十]+[、．.]|#{1,5}\s+)\s*\S/u
const checkLanguage = /(?:检查|核查|复核|核对|清单|自查|应当|必须|不得|不能|不要|确保|一致|需要|\b(?:check(?:list)?|verify|ensure|must|shall|should|required|criteria|validate)\b)/iu

export const sanitizeLearningText = (value: string) => value.replace(localPath, match=>'█'.repeat(match.length))

export const maskExampleNumbers = (value: string) => value
  .replace(/\p{N}|[零〇一二两三四五六七八九十百千万亿点]+(?=\s*(?:%|％|毫秒|秒|分钟|小时|毫米|厘米|米|克|毫升|升|摄氏度|个样本|倍))/gu,
    part=>'□'.repeat(part.length))

type Quote = { start:number; end:number; excerpt:string }
type FileEvidence = {
  role:'template'|'checklist'|'worked_example'
  title:string
  selectionDescription:string
  summary:string
  quotes:Quote[]
  wordSectionHeaders?:string[]
}

function lines(text: string) {
  return [...text.matchAll(/[^\r\n]+/gu)].flatMap(match=>{
    const excerpt = match[0].trim()
    if (!excerpt || excerpt.includes('█') || excerpt.includes('[本地资料目录]')) return []
    const start = match.index + match[0].indexOf(excerpt)
    return [{start,end:start+excerpt.length,excerpt}]
  })
}

function quotePrefix(line: Quote, max=120) {
  const excerpt = line.excerpt.slice(0,max).replace(/[\ud800-\udbff]$/u,'').trimEnd()
  return {...line,end:line.start+excerpt.length,excerpt}
}

function wordHeaders(metadata: string, body: Quote[]) {
  if (metadata.length > 1_250) return undefined
  let declared: unknown
  try { declared = JSON.parse(metadata) } catch { return undefined }
  if (!Array.isArray(declared) || declared.length<3 || declared.length>8 ||
      !declared.every((header):header is string=>typeof header==='string' && header.length>=2 && header.length<=80 &&
        header===header.trim() && !/[\p{Cc}<>→]/u.test(header)) || new Set(declared).size!==declared.length || declared.join(' → ').length>450)
    return undefined
  let from = 0
  const quotes: Quote[] = []
  for (const header of declared) {
    const at = body.findIndex((line,index)=>index>=from && line.excerpt===header)
    if (at < 0) return undefined
    quotes.push(body[at]!)
    from = at+1
  }
  return {headers:declared,quotes}
}

function checklist(body: Quote[]) {
  const items = body.filter(line=>numberItem.test(line.excerpt) && checkLanguage.test(line.excerpt))
  if (items.length<3 || !(body.slice(0,3).some(line=>checkLanguage.test(line.excerpt)) ||
      body.filter(line=>groupHeading.test(line.excerpt)).length>=2)) return undefined
  const chosen = new Map<number,Quote>()
  // Keep an item from each visible section before taking further individual items.
  const groups = body.flatMap((line,index)=>groupHeading.test(line.excerpt) ? [index] : [])
  for (const [index,at] of groups.entries()) {
    const next = groups[index+1] ?? body.length
    const item = body.slice(at+1,next).find(line=>numberItem.test(line.excerpt) && checkLanguage.test(line.excerpt))
    if (item) chosen.set(item.start,item)
  }
  for (const item of items) {
    if (chosen.size>=8) break
    chosen.set(item.start,item)
  }
  return [...chosen.values()].sort((a,b)=>a.start-b.start).slice(0,8).map(line=>quotePrefix(line))
}

function numberedOrganization(body: Quote[]) {
  const numbered = body.flatMap(line=>{
    const number = numberItem.exec(line.excerpt)?.[1]
    return number && line.excerpt.length>=14 ? [{line,number:Number(number)}] : []
  })
  let group: typeof numbered = []
  for (const item of numbered) {
    const last = group.at(-1)
    if (item.number===1) group = [item]
    else if (last && item.number===last.number+1 && item.line.start-last.line.end<2_000) group.push(item)
    if (group.length===3) return group.map(({line})=>quotePrefix(line,100))
  }
}

export function extractedFileEvidence(relativePath: string, text: string) {
  const metadataEnd = /\.docx$/iu.test(relativePath) && text.startsWith(wordSectionMarker) ? text.indexOf('\n') : -1
  const queueText = metadataEnd>=0 ? ' '.repeat(metadataEnd)+text.slice(metadataEnd) : text
  const body = lines(sanitizeLearningText(queueText))
  const evidence: FileEvidence[] = []
  const headerData = metadataEnd>=0 ? wordHeaders(text.slice(wordSectionMarker.length,metadataEnd),body) : undefined
  const filename = sanitizeLearningText(relativePath.split('/').at(-1)!).slice(0,72)
  if (headerData) evidence.push({
    role:'template',title:`原件分节顺序 · ${filename}`,selectionDescription:'原 Word 文档提取的默认分节页眉，按实际顺序，用于匹配相同体例的完整交付物。',
    summary:headerData.headers.join(' → '),quotes:headerData.quotes,wordSectionHeaders:headerData.headers,
  })
  const checks = !headerData ? checklist(body) : undefined
  if (checks) evidence.push({
    role:'checklist',title:`原件列明的核查项 · ${filename}`,selectionDescription:'原件中的编号核查条目，用于检查同类交付物。',
    summary:'按原件顺序排列的核查项。按本次交付要求核对适用条目。',quotes:checks,
  })
  const pageStart = body.findIndex(line=>pageLabel.test(line.excerpt))
  const secondPage = pageStart>=0 ? body.findIndex((line,index)=>index>pageStart && pageLabel.test(line.excerpt)) : -1
  const organization = !headerData && !checks && secondPage>=0 ? numberedOrganization(body.slice(secondPage+1)) : undefined
  if (organization) evidence.push({
    role:'worked_example',title:`原件可见的编号组织 · ${filename}`,selectionDescription:'多页原件中可直接对照的连续编号和条目排列，只参考相同类型成稿的组织。',
    summary:'原件中的连续编号条目。组织写法仅供对照，原件实例事实不适用于本次交付。',quotes:organization,
  })
  return {queueText,evidence}
}
