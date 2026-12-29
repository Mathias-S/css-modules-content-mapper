import type { ChildProcess } from 'node:child_process'
import type { TestContext } from 'node:test'

import type { EmbeddedCompiler } from '../lib/embedded-compiler.js'

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { test } from 'node:test'

import * as embedded from 'sass-embedded'

import { createEmbeddedCompiler } from '../lib/embedded-compiler.js'

type SassApi = Parameters<typeof createEmbeddedCompiler>[0]

// The types of `sass-embedded` are a copy of those of `sass`, but differ slightly.
const sass = embedded as unknown as SassApi

const sources = Array.from({ length: 20 }, (value, index) => `.class-${index} {\n  color: red;\n}`)

/**
 * Track the compiler’s child processes and clean up after the test.
 *
 * @param t
 *   The test context.
 * @param api
 *   The Sass API to use.
 * @returns
 *   The compiler, its first child and all children spawned so far.
 */
async function createCompiler(
  t: TestContext,
  api = sass
): Promise<{ child: ChildProcess; children: ChildProcess[]; compiler: EmbeddedCompiler }> {
  const children: ChildProcess[] = []
  const onChildProcess = (message: unknown): void => {
    children.push((message as { process: ChildProcess }).process)
  }
  subscribe('child_process', onChildProcess)
  t.after(() => {
    unsubscribe('child_process', onChildProcess)
  })

  const compiler = await createEmbeddedCompiler(api)
  t.after(() => compiler.dispose())
  const [child] = children
  assert.ok(child)
  return { child, children, compiler }
}

test('restarts the process if it exited while idle', { timeout: 10_000 }, async (t) => {
  const { child, children, compiler } = await createCompiler(t)

  await compiler.compileString('.before {\n  color: red;\n}', {})
  const exited = once(child, 'exit')
  child.kill('SIGKILL')
  await exited

  const { css } = await compiler.compileString('.after {\n  color: red;\n}', {})
  assert.equal(css, '.after {\n  color: red;\n}')
  assert.equal(children.length, 2)
})

test('retries queued compilations if the process exits', { timeout: 10_000 }, async (t) => {
  const { child, children, compiler } = await createCompiler(t)

  // The process is killed before the compilations are sent to it.
  const results = Promise.all(sources.map((source) => compiler.compileString(source, {})))
  child.kill('SIGKILL')

  assert.deepEqual(
    (await results).map(({ css }) => css),
    sources
  )
  // The compilations share one new process.
  assert.equal(children.length, 2)
})

test('retries running compilations if the process exits', { timeout: 10_000 }, async (t) => {
  const { child, children, compiler } = await createCompiler(t)

  // Sass limits how many compilations run at the same time, so this uses only a few.
  const running = sources.slice(0, 5)
  let importCount = 0
  const results = Promise.all(
    running.map((contents, index) =>
      compiler.compileString(`@use 'test:class-${index}'`, {
        importers: [
          {
            async canonicalize(url) {
              importCount += 1
              // Sass is now waiting for the imports of all compilations.
              if (importCount === running.length) {
                child.kill('SIGKILL')
              }
              if (importCount <= running.length) {
                await once(child, 'exit')
              }
              return new URL(url)
            },
            load: () => ({ contents, syntax: 'scss' })
          }
        ]
      })
    )
  )

  assert.deepEqual(
    (await results).map(({ css }) => css),
    running
  )
  // Each compilation was running when the process was killed, and was retried once.
  assert.equal(importCount, running.length * 2)
  assert.equal(children.length, 2)
})

test('rejects if the process keeps exiting', { timeout: 10_000 }, async (t) => {
  const { children, compiler } = await createCompiler(t)
  const killAll = setInterval(() => {
    for (const child of children) {
      child.kill('SIGKILL')
    }
  })
  t.after(() => clearInterval(killAll))

  // This never finishes by itself.
  await assert.rejects(compiler.compileString('@while true {}', {}), {
    message: 'The Sass compiler exited unexpectedly'
  })
  clearInterval(killAll)
  assert.equal(children.length, 2)

  // It’s still possible to recover.
  const { css } = await compiler.compileString('.a {\n  color: red;\n}', {})
  assert.equal(css, '.a {\n  color: red;\n}')
})

test('recovers if the process can’t be restarted', { timeout: 10_000 }, async (t) => {
  let canStart = true
  const { child, compiler } = await createCompiler(t, {
    ...sass,
    async initAsyncCompiler() {
      if (!canStart) {
        // Oversized arguments make spawn throw instead of emitting an error.
        spawn(process.execPath, ['x'.repeat(2 ** 24)])
      }
      return sass.initAsyncCompiler()
    }
  })

  const exited = once(child, 'exit')
  child.kill('SIGKILL')
  await exited

  canStart = false
  await assert.rejects(compiler.compileString('.a {\n  color: red;\n}', {}), { syscall: 'spawn' })

  canStart = true
  const { css } = await compiler.compileString('.a {\n  color: red;\n}', {})
  assert.equal(css, '.a {\n  color: red;\n}')
})

test('doesn’t retry compile errors', { timeout: 10_000 }, async (t) => {
  const { children, compiler } = await createCompiler(t)

  await assert.rejects(compiler.compileString('.a { color: $undefined }', {}), embedded.Exception)
  assert.equal(children.length, 1)
})
