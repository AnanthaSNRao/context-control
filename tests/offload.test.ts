import { expect, test } from 'claude-code/testing'

import { emptyIndex, fileFor, findEntry, mergeIndex } from '../src/offload'
import type { Original } from '../src/plan'

const o = (id: string, short: string, extra: Partial<Original> = {}): Original => ({
  id,
  short,
  kind: 'tool-result',
  tool: 'Read',
  label: '/a.ts',
  tokens: 100,
  text: 'body',
  ...extra,
})

test('file names are safe for any id', () => {
  expect(fileFor('img:1a2b3c4d.2')).toBe('img_1a2b3c4d_2.json')
  expect(fileFor('toolu_01AbC')).toBe('toolu_01AbC.json')
})

test('the index records each apply and keeps no content', () => {
  const idx = mergeIndex(emptyIndex(), [o('toolu_1', '1'), o('img:9', 'img-9', { kind: 'image', image: { mediaType: 'image/png', data: 'AAAA' } })], 'a1', 10)
  expect(idx.applies).toEqual([{ applyId: 'a1', at: 10, ids: ['toolu_1', 'img:9'] }])
  expect(JSON.stringify(idx).includes('AAAA')).toBe(false)
  expect(JSON.stringify(idx).includes('body')).toBe(false)
  expect(idx.items['img:9']?.file).toBe('img_9.json')
})

test('entries are found by full or short id; the newest wins on a repeat', () => {
  let idx = mergeIndex(emptyIndex(), [o('toolu_AAAA1111', 'AAAA1111')], 'a1', 10)
  idx = mergeIndex(idx, [o('toolu_BBBBAAAA1111', 'AAAA1111')], 'a2', 20)
  expect(findEntry(idx, 'toolu_AAAA1111')?.applyId).toBe('a1')
  expect(findEntry(idx, 'AAAA1111')?.applyId).toBe('a2')
  expect(findEntry(idx, 'nope')).toBe(undefined)
})
