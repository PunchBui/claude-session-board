import test from 'node:test'
import assert from 'node:assert/strict'
import { splitFences, nestItems } from '../public/richtext.js'

test('plain text stays one text part', () => {
  assert.deepEqual(splitFences('hello\nworld'), [{ type: 'text', text: 'hello\nworld' }])
})

test('a fenced block becomes a code part between text parts', () => {
  const parts = splitFences('See this:\n\n```\nhttps://gitlab.example.com/g/p/-/merge_requests/54\n```\n\nThen run it.')
  assert.deepEqual(parts, [
    { type: 'text', text: 'See this:' },
    { type: 'code', lang: '', text: 'https://gitlab.example.com/g/p/-/merge_requests/54' },
    { type: 'text', text: 'Then run it.' },
  ])
})

test('keeps the language label and blank lines inside code', () => {
  const [part] = splitFences('```js\nconst a = 1\n\nconst b = 2\n```')
  assert.equal(part.lang, 'js')
  assert.equal(part.text, 'const a = 1\n\nconst b = 2')
})

test('handles several blocks and an unterminated fence', () => {
  const parts = splitFences('```\none\n```\ntext\n```bash\nnpm test')
  assert.deepEqual(parts.map((p) => p.type), ['code', 'text', 'code'])
  assert.equal(parts[2].text, 'npm test')
  assert.equal(parts[2].lang, 'bash')
})

test('triple backticks on a single line are not a fence', () => {
  assert.deepEqual(splitFences('use ```inline``` here'), [{ type: 'text', text: 'use ```inline``` here' }])
})

test('indented fences inside lists are recognised', () => {
  const parts = splitFences('- step\n  ```\n  npm start\n  ```')
  assert.deepEqual(parts.map((p) => p.type), ['text', 'code'])
})

import { parseBlocks } from '../public/richtext.js'

test('parses a pipe table with alignment', () => {
  const [t] = parseBlocks('| Platform | Result |\n|---|:-:|\n| Facebook | Posted |\n| TikTok | Under review |')
  assert.equal(t.type, 'table')
  assert.deepEqual(t.header, ['Platform', 'Result'])
  assert.deepEqual(t.aligns, [null, 'center'])
  assert.deepEqual(t.rows, [['Facebook', 'Posted'], ['TikTok', 'Under review']])
})

test('table cells keep links and pad short rows', () => {
  const [t] = parseBlocks('a | b\n--|--\nhttps://x.co/s |')
  assert.deepEqual(t.rows, [['https://x.co/s', '']])
})

test('text around a table stays separate', () => {
  const blocks = parseBlocks('Done:\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nBye')
  assert.deepEqual(blocks.map((b) => b.type), ['para', 'table', 'para'])
})

test('a lone pipe line is not a table', () => {
  assert.deepEqual(parseBlocks('a | b\nc | d').map((b) => b.type), ['para'])
})

test('headings, lists, quotes and rules', () => {
  const blocks = parseBlocks('## Title\n- one\n  - two\n1. first\n> note\n---')
  assert.deepEqual(blocks.map((b) => b.type), ['heading', 'list', 'list', 'quote', 'rule'])
  assert.equal(blocks[1].items[1].depth, 1)
  assert.equal(blocks[2].ordered, true)
})

test('indented bullets nest under the numbered item above them', () => {
  const [block] = parseBlocks('1. First\n  - detail a\n  - detail b\n2. Second\n  - detail c')
  const tree = nestItems(block.items)
  assert.deepEqual(tree.map((n) => n.text), ['First', 'Second'])
  assert.deepEqual(tree[0].children.map((n) => [n.text, n.ordered]), [['detail a', false], ['detail b', false]])
  assert.deepEqual(tree[1].children.map((n) => n.text), ['detail c'])
})

test('a jump of two levels still nests under the nearest shallower item', () => {
  const [block] = parseBlocks('- top\n      - deep\n  - mid')
  const tree = nestItems(block.items)
  assert.equal(tree.length, 1)
  assert.deepEqual(tree[0].children.map((n) => n.text), ['deep', 'mid'])
})

test('an indented paragraph after a blank line stays inside its item and the list keeps going', () => {
  const blocks = parseBlocks('1. Pick one. It needs:\n  - Japan\n\n   My earlier test hit a wall.\n\n2. Add logging\n3. Ask the owners')
  assert.deepEqual(blocks.map((b) => b.type), ['list'])
  const tree = nestItems(blocks[0].items)
  assert.deepEqual(tree.map((n) => n.text), ['Pick one. It needs:', 'Add logging', 'Ask the owners'])
  assert.deepEqual(tree[0].children[0].paras, ['My earlier test hit a wall.'])
  assert.deepEqual(blocks[0].items.map((i) => i.number), [1, null, 2, 3])
})

test('a list starting at 2 keeps its first number', () => {
  const [block] = parseBlocks('2. Add logging\n3. Ask the owners')
  assert.equal(block.start, 2)
})

test('blank lines between numbered items keep one list', () => {
  const blocks = parseBlocks('1. one\n\n2. two\n\n3. three')
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].items.length, 3)
})

test('an unindented paragraph after a list still ends it', () => {
  const blocks = parseBlocks('1. one\n2. two\n\nDone.')
  assert.deepEqual(blocks.map((b) => b.type), ['list', 'para'])
})

test('a directly following indented line continues the item text', () => {
  const [block] = parseBlocks('1. one\n   more of one\n2. two')
  assert.equal(block.items[0].text, 'one\nmore of one')
  assert.equal(block.items.length, 2)
})

test('a mermaid fence is a code part labelled mermaid', async () => {
  const { isMermaid } = await import('../public/mermaid.js')
  const [part] = splitFences('```mermaid\nflowchart LR\n  A --> B\n```')
  assert.equal(part.type, 'code')
  assert.equal(isMermaid(part.lang), true)
  assert.equal(isMermaid('js'), false)
  assert.equal(isMermaid(' Mermaid '), true)
})
