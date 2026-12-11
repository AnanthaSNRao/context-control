import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'context-control',
  component: 'Pane',
  requestId: 'context-control',
  props: {
    title: 'Context',
    isFocused: true,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

test('the pane draws before the context is read, on every surface', async $ => {
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /reading context/ }))?.text).toBe('reading context…')
    expect((await ui.find({ type: 'Text', text: /nothing marked/ }))?.text).toBe('nothing marked · 0 pinned')
    expect(await ui.find({ key: 'apply' })).toBeDefined()
    await ui.unmount()
  }
})

test('filter, sort and mode buttons change the view', async $ => {
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const label = async (key: string) => (await ui.find({ key }))?.text

  expect(await label('filter')).toBe('all')
  await ui.press({ key: 'filter' })
  expect(await label('filter')).toBe('suggested')

  expect(await label('sort')).toBe('by size')
  await ui.press({ key: 'sort' })
  expect(await label('sort')).toBe('in order')

  expect(await label('mode')).toBe('press marks')
  await ui.press({ key: 'mode' })
  expect(await label('mode')).toBe('press pins')
  await ui.unmount()
})

test('the context switcher stays on main when there are no subagents', async ($, on) => {
  // The engine beneath: no subagents, an empty conversation.
  on('agent.list', () => ({ value: [] }))
  on('session.messages', () => ({ value: [] }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200_000 }, rateLimits: [] } }))
  on('clock.now', () => ({ value: 1_000 }))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ key: 'context' }))?.text).toBe('context: main')
  await ui.press({ key: 'context' })
  expect((await ui.find({ key: 'context' }))?.text).toBe('context: main')
  expect((await ui.find({ key: 'apply' }))?.text).toBe('apply')
  await ui.unmount()
})
