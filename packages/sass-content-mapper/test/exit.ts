import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter
} from 'vscode-jsonrpc/node'

import pkg from '../package.json' with { type: 'json' }

const fileName = fileURLToPath(new URL('../fixtures/exit.scss', import.meta.url))
const projectHandle = `${pkg.name}@${pkg.version}:0`

/**
 * Start the mapper and transform a file, then close its stdin and wait until it exits.
 *
 * @param pending
 *   The content of a file that’s still being compiled when stdin is closed.
 * @returns
 *   The exit code of the mapper.
 */
async function closeStdin(pending?: string): Promise<null | number> {
  const [command, ...args] = pkg.typescript.contentMapper.exec
  assert.ok(command)
  using proc = spawn(command, args, {
    stdio: ['pipe', 'pipe', 'inherit'],
    cwd: dirname(import.meta.dirname),
    // If the mapper doesn’t respond or exit in time, it’s killed. Pending requests are then
    // rejected, and the exit code is null.
    timeout: 10_000
  })
  const exited = once(proc, 'exit')
  const connection = createMessageConnection(
    new StreamMessageReader(proc.stdout),
    new StreamMessageWriter(proc.stdin)
  )

  // Reject pending requests if the mapper exits, instead of waiting forever.
  proc.once('exit', () => connection.dispose())

  connection.listen()

  await connection.sendRequest('initialize')
  await connection.sendRequest('openProject', { configFileName: '', projectHandle })

  if (pending != null) {
    connection
      .sendRequest('transform', { content: pending, fileName: `${fileName}.scss`, projectHandle })
      .catch(() => {
        // The mapper exits before it responds.
      })
  }

  // Requests are handled in order, so once this is done, the pending file is being compiled.
  await connection.sendRequest('transform', {
    content: '.a {\n  color: red;\n}\n',
    fileName,
    projectHandle
  })

  proc.stdin.end()

  const [code] = await exited
  return code
}

// If TypeScript stops without shutting the mapper down, for example because it crashed, the mapper
// only sees its stdin close. The `sass-embedded` compiler runs in a separate process, which keeps
// the mapper alive unless it’s disposed.
test('exits when stdin is closed', async () => {
  assert.equal(await closeStdin(), 0)
})

test('exits when stdin is closed while a file is being compiled', async () => {
  // This never finishes compiling.
  assert.equal(await closeStdin('@while true {}'), 0)
})
