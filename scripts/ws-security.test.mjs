import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { test } from 'node:test'

const pluginRequire = createRequire(import.meta.resolve('@cloudflare/vite-plugin'))
const wranglerRequire = createRequire(import.meta.resolve('wrangler'))
const poolRequire = createRequire(import.meta.resolve('@cloudflare/vitest-pool-workers'))
const targets = [
  ['vite-plugin', pluginRequire('ws')],
  ['wrangler/miniflare', createRequire(wranglerRequire.resolve('miniflare'))('ws')],
  ['vitest-pool/miniflare', createRequire(poolRequire.resolve('miniflare'))('ws')],
]

for (const [name, WebSocket] of targets) {
  async function pair(t) {
    const server = new WebSocket.Server({ host: '127.0.0.1', port: 0 })
    await once(server, 'listening')
    const connected = once(server, 'connection')
    const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`)
    client.on('error', () => {})
    t.after(async () => {
      client.terminate()
      for (const socket of server.clients) socket.terminate()
      await new Promise((resolve) => server.close(resolve))
    })
    const [socket] = await connected
    socket.on('error', () => {})
    await once(client, 'open')
    return { client, socket }
  }

  test(`${name} keeps responding to completed pings`, { timeout: 10000 }, async (t) => {
    const { client, socket } = await pair(t)
    for (let i = 0; i < 64; i++) {
      const pong = once(client, 'pong')
      client.ping(String(i))
      const [data] = await pong
      assert.equal(data.toString(), String(i))
    }
    assert.equal(socket.readyState, WebSocket.OPEN)
  })

  test(`${name} terminates when automatic pongs cannot drain`, { timeout: 10000 }, async (t) => {
    const { client, socket } = await pair(t)
    // Simulate backpressure without allocating an unbounded socket buffer.
    // Real loopback Ping frames pass through ws's receiver and autoPong.
    const pending = []
    socket.pong = (_data, _mask, callback) => pending.push(callback)
    const received = new Promise((resolve) => {
      let count = 0
      socket.on('ping', () => { if (++count === 61) resolve() })
    })
    for (let i = 0; i < 61; i++) client.ping('bounded-fixture')
    await received
    assert.notEqual(socket.readyState, WebSocket.OPEN, 'terminate before buffering a 61st pending pong')
    assert.equal(pending.length, 60)
  })
}
