/**
 * @import { ChildProcess } from 'node:child_process'
 * @import * as Sass from 'sass'
 */

import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { once } from 'node:events'

const unexpectedExitMessage = 'The Sass compiler exited unexpectedly'

/**
 * @typedef EmbeddedCompiler
 * @property {(source: string, options: Sass.StringOptions<'async'>) =>
 *   Promise<Sass.CompileResult>} compileString
 *   Supports concurrent compilations.
 * @property {() => Promise<void>} dispose
 *   Stop the compiler process.
 */

/**
 * @typedef CompilerProcess
 * @property {ChildProcess | undefined} child
 *   The captured child process, if available.
 * @property {Promise<Sass.AsyncCompiler>} compiler
 *   The Sass compiler.
 * @property {boolean} exited
 *   Whether the process has exited.
 * @property {Set<() => void>} exitListeners
 *   Exit callbacks for running compilations.
 */

/**
 * Start a Sass compiler process.
 *
 * `sass-embedded` doesn’t expose its child process and may leave compilations pending or throw
 * uncaught errors if it exits. Capture the process using Node.js diagnostics.
 *
 * @param {typeof Sass} sass
 *   The `sass-embedded` API.
 * @returns {CompilerProcess}
 *   The compiler process.
 */
function startProcess(sass) {
  /** @type {ChildProcess | undefined} */
  let child

  /**
   * @param {unknown} message
   *   The Node.js child process event.
   */
  function captureChild(message) {
    child = /** @type {{ process: ChildProcess }} */ (message).process
  }

  /** @type {Promise<Sass.AsyncCompiler>} */
  let compiler
  // Sass spawns the child synchronously.
  subscribe('child_process', captureChild)
  try {
    compiler = sass.initAsyncCompiler()
  } finally {
    unsubscribe('child_process', captureChild)
  }

  /** @type {CompilerProcess} */
  const compilerProcess = { child, compiler, exited: false, exitListeners: new Set() }

  /**
   * Notify running compilations of the exit.
   */
  function onExit() {
    compilerProcess.exited = true
    for (const listener of compilerProcess.exitListeners) {
      listener()
    }
  }

  child?.once('exit', onExit)
  // Startup failures either emit an error or reject the compiler promise.
  child?.once('error', onExit)
  compiler.catch(onExit)
  child?.stdin?.on('error', () => {
    // The exit handler covers writes to a dead process.
  })

  return compilerProcess
}

/**
 * Compile a string using a compiler process.
 *
 * @param {CompilerProcess} compilerProcess
 *   The process to use.
 * @param {string} source
 *   The Sass source to compile.
 * @param {Sass.StringOptions<'async'>} options
 *   The Sass options.
 * @returns {Promise<Sass.CompileResult>}
 *   The compiled result.
 * @throws {Error}
 *   If compilation fails or the process exits.
 */
async function compileUsing(compilerProcess, source, options) {
  const compiler = await compilerProcess.compiler
  if (compilerProcess.exited) {
    throw new Error(unexpectedExitMessage)
  }

  /** @type {PromiseWithResolvers<never>} */
  const { promise: exit, reject } = Promise.withResolvers()
  const onExit = () => reject(new Error(unexpectedExitMessage))

  compilerProcess.exitListeners.add(onExit)
  try {
    return await Promise.race([compiler.compileStringAsync(source, options), exit])
  } finally {
    compilerProcess.exitListeners.delete(onExit)
  }
}

/**
 * Reuse a single Sass compiler process. If it exits unexpectedly, restart it and retry pending
 * compilations once.
 *
 * @param {typeof Sass} sass
 *   The `sass-embedded` API.
 * @returns {Promise<EmbeddedCompiler>}
 *   The compiler.
 * @throws {Error}
 *   If the first process can’t be started.
 */
export async function createEmbeddedCompiler(sass) {
  let current = startProcess(sass)
  let disposed = false
  // If either rejects, the other may never settle.
  await Promise.all([current.compiler, current.child && once(current.child, 'spawn')])

  /**
   * Restart the compiler if needed.
   *
   * @returns {CompilerProcess}
   *   The process to use.
   */
  function getProcess() {
    if (current.exited && !disposed) {
      current = startProcess(sass)
    }
    return current
  }

  return {
    async compileString(source, options) {
      const compilerProcess = getProcess()
      try {
        return await compileUsing(compilerProcess, source, options)
      } catch (error) {
        // Only retry if the process exited. Otherwise this is a compile error.
        if (!compilerProcess.exited || disposed) {
          throw error
        }
      }
      return compileUsing(getProcess(), source, options)
    },

    async dispose() {
      disposed = true
      if (current.child) {
        // Disposing the compiler would wait for running compilations, which may never finish.
        current.child.kill('SIGKILL')
      } else if (!current.exited) {
        const compiler = await current.compiler
        await compiler.dispose()
      }
    }
  }
}
