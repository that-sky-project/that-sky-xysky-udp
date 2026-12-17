/**
 * Cross-repository control-plane smoke test.
 *
 * Starts the real QWD manager and connects the real node-side QwdClient over a
 * WebSocket, then checks what has to work for the two halves to cooperate:
 *
 *   1. an unauthenticated upgrade is refused at the handshake
 *   2. an authenticated node registers and advertises its room
 *   3. telemetry published by the node is accepted by the manager
 *   4. /allocate reserves on the node and returns the advertised endpoint
 *
 * The manager must be built first (`npm run build` in the qwd project).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { QwdClient } from '../src/qwd/QwdClient.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const managerRoot = path.resolve(here, '../../qwd')
const managerEntry = path.join(managerRoot, 'dist', 'main.js')
// The manager lives in the sibling QWD repository and must be built there.
// A standalone checkout cannot run this cross-repository test, so skip it
// instead of failing on a missing spawn target.
const managerMissing = existsSync(managerEntry)
  ? false
  : `QWD manager not found at ${managerEntry}; check out and build the sibling qwd project`
const TOKEN = 'integration-token'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })

const until = async (predicate, label, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(25)
  }
  assert.fail(`${label} did not settle within ${timeoutMs}ms`)
}

const startManager = async (port) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'qwd-e2e-'))
  const configPath = path.join(dir, 'config.yml')
  writeFileSync(
    configPath,
    [
      'http:',
      '  host: 127.0.0.1',
      `  port: ${port}`,
      `  apiToken: "${TOKEN}"`,
      'logging:',
      '  level: warn',
      '  pretty: false'
    ].join('\n')
  )

  const child = spawn(process.execPath, [managerEntry, configPath], {
    cwd: managerRoot,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let output = ''
  let spawnError
  child.stdout.on('data', chunk => { output += String(chunk) })
  child.stderr.on('data', chunk => { output += String(chunk) })
  child.once('error', error => { spawnError = error })
  try {
    await until(() => spawnError !== undefined || output.includes('listening on'), 'manager listen')
  } catch (error) {
    if (spawnError) throw new Error(`failed to start QWD manager: ${spawnError.message}`)
    throw error
  }
  if (spawnError) throw new Error(`failed to start QWD manager: ${spawnError.message}`)
  return {
    output: () => output,
    stop: () =>
      new Promise(resolve => {
        if (child.exitCode !== null) return resolve()
        child.once('exit', resolve)
        child.kill('SIGTERM')
        setTimeout(() => child.kill('SIGKILL'), 3_000).unref()
      })
  }
}

test('node and manager agree on the control plane end to end', { timeout: 60_000, skip: managerMissing }, async t => {
  const port = await freePort()
  const manager = await startManager(port)
  t.after(() => manager.stop())
  const base = `http://127.0.0.1:${port}`

  // 1. Every HTTP endpoint requires the token.
  assert.equal((await fetch(`${base}/healthz`)).status, 401)
  const health = await (await fetch(`${base}/healthz`, {
    headers: { authorization: `Bearer ${TOKEN}` }
  })).json()
  assert.equal(health.code, 0)

  // 2. A node without a token cannot even complete the upgrade.
  const refused = new QwdClient({
    url: `ws://127.0.0.1:${port}`,
    room: { publicHost: '10.0.0.1', publicPort: 7777, maxPeers: 8 },
    identity: { id: '12345678' },
    logger: { info () {}, warn () {}, debug () {}, error () {} }
  })
  refused.start()
  await delay(300)
  assert.equal(refused.connected, false, 'an unauthenticated upgrade must not connect')
  await refused.stop()

  // 3. An authenticated node registers and advertises its room.
  const commands = []
  const client = new QwdClient({
    url: `ws://127.0.0.1:${port}`,
    room: { publicHost: '10.0.0.1', publicPort: 7777, maxPeers: 8 },
    identity: { id: '12345678' },
    token: TOKEN,
    logger: { info () {}, warn () {}, debug () {}, error () {} },
    snapshot: () => ({ capacity: 8, players: 0, physicalPlayers: 0, activePlayers: 0, reservedSlots: 0, version: 1 }),
    onCommand: command => {
      commands.push(command)
      if (command.cmd === 'room.reserve') {
        return {
          code: 0,
          data: {
            accepted: true,
            reservationId: `allocation-${command.data.playerId}`,
            expiresAt: Date.now() + 30_000,
            capacity: 8,
            physicalPlayers: 0,
            activePlayers: 0,
            reservedSlots: 1,
            version: 1
          }
        }
      }
      return { code: 0, data: {} }
    }
  })
  t.after(() => client.stop())
  client.start()
  await until(() => client.connected, 'node connected')

  const cluster = () => fetch(`${base}/debug/cluster`, { headers: { authorization: `Bearer ${TOKEN}` } }).then(r => r.json())
  await until(() => true, 'noop')
  await delay(200)
  const before = await cluster()
  assert.equal(before.code, 0)
  assert.ok(
    before.data.nodes.some(node => node.rooms.some(room => room.roomId === '12345678')),
    'the manager must know the advertised room'
  )

  // 4. Telemetry is accepted, so the manager sees the roster.
  client.publishTelemetry(
    [{ playerId: 'p1', sessionId: 's1', lvSeq: 1, status: 'ACTIVE', levelId: 42 }],
    1
  )
  await delay(200)
  const after = await cluster()
  const room = after.data.nodes.flatMap(node => node.rooms).find(entry => entry.roomId === '12345678')
  assert.equal(room.players.length, 1)
  assert.equal(room.players[0].playerId, 'p1')

  // 5. Allocation completes a reserve round trip with the node.
  const allocated = await (await fetch(`${base}/allocate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ playerId: 'p2', level: 42 })
  })).json()
  assert.equal(allocated.code, 0, JSON.stringify(allocated))
  assert.equal(allocated.data.roomId, '12345678')
  assert.equal(allocated.data.udpHost, '10.0.0.1')
  assert.equal(allocated.data.udpPort, 7777)
  assert.ok(commands.some(command => command.cmd === 'room.reserve'), 'the node must receive room.reserve')
})
