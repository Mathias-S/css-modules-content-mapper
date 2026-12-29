import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createContentMapper } from 'content-mapper-test-utils'

const script = `
import { startMapper } from './lib/core.js'

startMapper({
  diagnosticSource: 'Test',
  preprocess() {
    throw new Error('Preprocessor exploded')
  }
})
`

const invalidMapScript = `
import { createBraceSyntax, startMapper } from './lib/core.js'

startMapper({
  diagnosticSource: 'Test',
  preprocess() {
    return {
      css: '.a {}',
      map: { version: 3, names: [], mappings: 'AAAA' },
      syntax: createBraceSyntax('#')
    }
  }
})
`

// `slow` waits for `fast` to start, or times out if transforms run sequentially.
const concurrentScript = `
import { setTimeout } from 'node:timers/promises'
import { createBraceSyntax, startMapper } from './lib/core.js'

const { promise: fastStarted, resolve } = Promise.withResolvers()

startMapper({
  diagnosticSource: 'Test',
  async preprocess({ content }) {
    let css = '.' + content + ' {}'
    if (content === 'broken') {
      throw new Error('Broken')
    }
    if (content === 'fast') {
      resolve()
    }
    if (content === 'slow') {
      const isConcurrent = await Promise.race([
        fastStarted.then(() => true),
        setTimeout(200, false)
      ])
      css += isConcurrent ? '.concurrent {}' : '.sequential {}'
    }
    return {
      css,
      map: { version: 3, sources: [], names: [], mappings: '' },
      syntax: createBraceSyntax('#')
    }
  }
})
`

const classFixture = new URL('../fixtures/class/', import.meta.url)

/**
 * @returns
 *   A mapper that reports whether transforms overlap.
 */
function createConcurrentMapper(): ReturnType<typeof createContentMapper> {
  return createContentMapper(new URL('../package.json', import.meta.url), {
    exec: ['node', '--input-type=module', '--eval', concurrentScript]
  })
}

test('transforms different files concurrently', async () => {
  using contentMapper = await createConcurrentMapper()
  await using project = await contentMapper.openProject(classFixture)

  const [slow, fast] = await Promise.all([
    project.transform('/slow.css', 'slow'),
    project.transform('/fast.css', 'fast')
  ])
  assert.match(slow.text, /readonly slow: string/)
  assert.match(slow.text, /readonly concurrent: string/)
  assert.match(fast.text, /readonly fast: string/)
})

test('transforms the same file in the requested order', async () => {
  using contentMapper = await createConcurrentMapper()
  await using project = await contentMapper.openProject(classFixture)

  const [slow, brokenAfterSlow, fast, brokenAfterFast] = await Promise.all([
    project.transform('/test.css', 'slow'),
    project.transform('/test.css', 'broken'),
    project.transform('/test.css', 'fast'),
    project.transform('/test.css', 'broken')
  ])
  assert.match(slow.text, /readonly sequential: string/)
  assert.match(fast.text, /readonly fast: string/)

  // A failed transform keeps the result of the version right before it.
  assert.equal(brokenAfterSlow.text, slow.text)
  assert.equal(brokenAfterSlow.diagnostics?.length, 1)
  assert.equal(brokenAfterFast.text, fast.text)
  assert.equal(brokenAfterFast.diagnostics?.length, 1)
})

test('reports an invalid source map as a diagnostic', async () => {
  using contentMapper = await createContentMapper(new URL('../package.json', import.meta.url), {
    exec: ['node', '--input-type=module', '--eval', invalidMapScript]
  })

  await using project = await contentMapper.openProject(
    new URL('../fixtures/class/', import.meta.url)
  )

  const { diagnostics, ...result } = await project.transform('/test.css', '.a {}')
  assert.deepEqual(result, {
    extension: '.ts',
    text: 'declare const styles: {}\n\nexport default styles\n',
    mappings: []
  })

  // The rest of the message comes from the source map parser.
  assert.equal(diagnostics?.length, 1)
  const [diagnostic] = diagnostics
  assert.match(String(diagnostic?.messageText), /^Cannot generate types for this file: /)
  assert.equal(diagnostic?.code, 2001)
  assert.equal(diagnostic.start, 0)
  assert.equal(diagnostic.length, 0)
})

test('reports an error thrown by the preprocessor as a diagnostic', async () => {
  using contentMapper = await createContentMapper(new URL('../package.json', import.meta.url), {
    exec: ['node', '--input-type=module', '--eval', script]
  })

  assert.deepEqual(contentMapper.initializeResult, {
    positionEncoding: 'utf-16',
    diagnosticSource: 'Test'
  })

  await using project = await contentMapper.openProject(
    new URL('../fixtures/class/', import.meta.url)
  )

  const result = await project.transform('/test.css', '.a {}')
  assert.deepEqual(result, {
    extension: '.ts',
    text: 'declare const styles: {}\n\nexport default styles\n',
    mappings: [],
    diagnostics: [
      {
        messageText: 'Cannot compile this file: Preprocessor exploded.',
        start: 0,
        length: 0,
        code: 2000
      }
    ]
  })
})
