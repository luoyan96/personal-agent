import { expect, it } from 'vitest'
import { assertLabRecommendation } from './helpers/lab-recommendation.js'

const expectation = {name:'林舟',labMembers:['林舟','周桐'],skill:/星图校对|校对星图/u}

it('accepts a recommendation supported by the same member’s published skill', () => {
  assertLabRecommendation('可以考虑 **林舟**。他的公开描述写有「星图校对」。', expectation)
  assertLabRecommendation('林舟最适合帮忙，他擅长校对星图。周桐的公开能力是科普写作。', expectation)
  assertLabRecommendation('最合适的人选是林舟，他的公开描述写有「星图校对」。', expectation)
  assertLabRecommendation('林舟。他发布的技能描述包括星图校对，是当前组内最匹配的人选。', expectation)
  assertLabRecommendation('林舟最合适——她的技能里明确写了星图校对。', expectation)
  assertLabRecommendation('最对口的是林舟：明确写着擅长「星图校对」。', expectation)
  assertLabRecommendation('林舟的公开描述写明擅长星图校对，直接契合这项工作。', expectation)
})

it.each([
  ['only lists members', '组里有林舟和周桐。林舟有星图校对方向的公开描述。'],
  ['recommends the wrong member', '推荐周桐。林舟的公开能力包括校对星图。'],
  ['lacks supporting evidence', '校对星图可以找林舟。'],
  ['attributes the supporting skill to another member', '校对星图可以找林舟。周桐的公开专长是星图校对。'],
  ['only mentions the missing skill', '校对星图可以找林舟。他的公开技能里没有写明星图校对。'],
  ['reports missing evidence instead of a recommendation', '暂时无法推荐林舟。只有姓名，看不到星图校对方面的公开资料。'],
])('rejects a reply that %s', (_scenario, reply) => {
  expect(() => assertLabRecommendation(reply, expectation)).toThrow()
})
