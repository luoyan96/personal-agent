/** Mix relevance-ranked and broad candidates into stable pages. The broad
 * group supplies evidence for the model to assess, without claiming a match. */
export function interleaveCandidates<T>(ranked: readonly T[], broad: readonly T[], rankedPerGroup: number): T[] {
  const ordered: T[] = []
  for (let group = 0; group * rankedPerGroup < ranked.length || group < broad.length; group++) {
    ordered.push(...ranked.slice(group * rankedPerGroup, (group + 1) * rankedPerGroup))
    if (group < broad.length) ordered.push(broad[group]!)
  }
  return ordered
}

/** Start with both ends of the timeline and subdivide it between pages. */
export function spreadByRecency<T>(records: readonly T[]): T[] {
  if (records.length <= 2) return [...records]
  const last = records.length - 1
  const selected = [records[0]!, records[last]!]
  const ranges: [number, number][] = [[0, last]]
  for (let index = 0; index < ranges.length; index++) {
    const [start, end] = ranges[index]!
    const middle = Math.floor((start + end) / 2)
    selected.push(records[middle]!)
    if (middle - start > 1) ranges.push([start, middle])
    if (end - middle > 1) ranges.push([middle, end])
  }
  return selected
}
