import test from 'node:test'
import assert from 'node:assert/strict'
import { Signaling } from '../signaling-cf/worker.js'

const turn = { TURN_KEY_ID: 'test', TURN_KEY_API_TOKEN: 'test' }
const servers = [{ urls: ['turn:turn.cloudflare.com:3478?transport=udp'], username: 'temporary', credential: 'temporary' }]
const fallback = []

// Emulate Durable Object storage, including clone-on-write and cold starts.
async function service(env = {}, disk = {}) {
  const state = {
    blockConcurrencyWhile(fn) { this.ready = fn() },
    storage: {
      async list({ prefix }) {
        return new Map(Object.entries(structuredClone(disk)).filter(([key]) => key.startsWith(prefix)))
      },
      async setAlarm(time) { disk.alarm = time },
      async delete(keys) { for (const key of [keys].flat()) delete disk[key] },
      async get(keys) { return new Map(keys.map(k => [k, structuredClone(disk[k])])) },
      async put(key, value) {
        Object.assign(disk, structuredClone(typeof key === 'string' ? { [key]: value } : key))
      },
    },
  }
  const worker = new Signaling(state, env.fixture ? turn : env)
  await state.ready
  if (env.fixture) worker.iceServers = async () => servers
  const replies = {}
  worker.post = (id, event) => { replies[id] = event; return worker.conns.has(id) }
  function connect(id) {
    worker.conns.set(id, { expiresAt: Math.floor(Date.now() / 1000) + 900 })
  }
  return { worker, connect, replies }
}

test('one racing join wins and only the original guest can recover after a cold start', async () => {
  const disk = {}
  const { worker, connect, replies } = await service({ fixture: true }, disk)
  for (const id of ['host', 'alice', 'bob']) connect(id)
  await worker.create('host', '')
  const { code } = replies.host
  const join = id => ({ type: 'join', code, claim: id[0].repeat(32), attempt: 1 })
  await Promise.all(['alice', 'bob'].map(id => worker.bind(id, join(id))))
  const winner = disk['room:' + code].peer
  const loser = winner === 'alice' ? 'bob' : 'alice'
  assert.equal(replies[winner].type, 'joined')
  assert.equal(replies[loser].reason, 'expired')
  assert.equal(disk.conns[winner].code, code)
  assert.equal(disk.conns[loser].code, undefined)
  assert.equal(disk.turnUsage.count, 2)
  const next = await service({ fixture: true }, disk)
  next.connect('retry')
  await next.worker.bind('retry', { ...join(loser), attempt: 2 })
  assert.equal(next.replies.retry.reason, 'expired')
  await next.worker.bind('retry', { ...join(winner), attempt: 2 })
  assert.notEqual(next.replies.retry.token, replies[winner].token)
  await next.worker.relay('retry', { code, epoch: next.replies.retry.epoch }, null)
  assert.equal(disk['room:' + code].peerClaim, undefined)
  assert.equal(disk['room:' + code].peerToken, undefined)
  assert.equal(disk['room:' + code].hostToken, undefined)
})

test('late TURN replies cannot reopen a canceled pairing', async () => {
  const { worker, connect, replies } = await service({ fixture: true })
  connect('host')
  connect('peer')
  await worker.create('host', '')
  const { code } = replies.host
  const pending = Promise.withResolvers()
  const started = Promise.withResolvers()
  worker.iceServers = () => { started.resolve(); return pending.promise }
  const binding = worker.bind('peer', { type: 'join', code })
  await started.promise
  await worker.leave('host', code)
  pending.resolve(servers)
  await binding
  assert.equal(replies.peer.type, 'left')
  assert.equal(replies.host.type, 'created')
  assert.equal(worker.rooms.has(code), false)
})

test('concurrent new rooms share a fetch but each counts toward the daily limit', async t => {
  const disk = {}
  const { worker, connect, replies } = await service(turn, disk)
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ iceServers: servers }))
  for (const id of ['a', 'b', 'c', 'd', 'e']) connect(id)
  await Promise.all(['a', 'b'].map(id => worker.create(id, '')))
  await worker.create('c', '')
  for (const id of ['a', 'b', 'c']) assert.deepEqual(replies[id].iceServers, servers)
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(disk.turnUsage.count, 3)
  assert.equal(disk.turnUsage.fetches, 1)
  worker.turnUsage.count = 199
  await worker.create('d', '')
  await worker.bind('e', { type: 'join', code: replies.d.code })
  assert.equal(replies.e.reason, 'relay')
  assert.equal(replies.d.reason, 'relay')
  const next = await service(turn, disk)
  next.connect('blocked')
  await next.worker.create('blocked', '')
  assert.equal(next.replies.blocked.reason, 'relay')
  assert.equal(fetch.mock.callCount(), 1)
})

test('duplicate create during TURN I/O cannot spend a second admission', async () => {
  const { worker, connect, replies } = await service(turn)
  connect('host')
  const started = Promise.withResolvers()
  const grant = Promise.withResolvers()
  worker.iceServers = () => { started.resolve(); return grant.promise }
  const first = worker.create('host', '')
  await started.promise
  await worker.create('host', '')
  assert.equal(replies.host.reason, 'invalid')
  grant.resolve(servers)
  await first
  assert.equal(replies.host.type, 'created')
  assert.equal(worker.turnUsage.count, 1)
})

test('24 waiting polls, lost join reply and cold resumes share two TURN admissions', async t => {
  const disk = {}
  let ms = Date.UTC(2026, 0, 2)
  t.mock.method(Date, 'now', () => ms)
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ iceServers: servers }))
  const { worker, connect, replies } = await service(turn, disk)
  connect('host')
  await worker.create('host', '')
  const { code, token: hostToken } = replies.host
  worker.conns.delete('host')
  const instance = 'I'.repeat(32)
  const join = { type: 'join', code, claim: 'P'.repeat(32), instance }
  connect('guest')
  await worker.bind('guest', { ...join, attempt: 1 })
  connect('retry')
  await worker.bind('retry', { ...join, attempt: 2 })
  let token = replies.retry.token
  for (let i = 0; i < 24; i++) {
    ms += 12000
    const id = 'poll' + i
    // Even if the DO hibernates between all 24 polls, no provider request.
    const poll = await service(turn, disk)
    poll.connect(id)
    await poll.worker.bind(id, { type: 'resume', code, token, instance, reuseIce: true, attempt: i + 3 })
    assert.equal(poll.replies[id].type, 'waiting')
    assert.equal(poll.replies[id].reuseIce, true)
    assert.equal(poll.replies[id].iceServers, undefined)
    token = poll.replies[id].token
  }
  assert.equal(disk.turnUsage.count, 2)
  assert.equal(fetch.mock.callCount(), 1)
  assert.ok(!JSON.stringify(disk).includes('temporary'))
  disk.turnUsage.count = 200
  const cold = await service(turn, disk)
  cold.connect('reload')
  await cold.worker.bind('reload', {
    type: 'resume', code, token, instance: 'N'.repeat(32), reuseIce: true, attempt: 27,
  })
  assert.deepEqual(cold.replies.reload.iceServers, servers)
  cold.connect('return')
  await cold.worker.bind('return', { type: 'resume', code, token: hostToken, attempt: 1 })
  assert.equal(cold.replies.return.type, 'joined')
  assert.equal(disk.turnUsage.count, 200)
  assert.equal(disk.turnUsage.fetches, 2)
  assert.equal(fetch.mock.callCount(), 2)
})

test('provider budget survives hibernation and resets on the next UTC+8 day', async t => {
  let ms = Date.UTC(2026, 0, 2, 15, 59, 59)
  t.mock.method(Date, 'now', () => ms)
  const disk = { turnUsage: { day: '2026-01-02', count: 12, fetches: 200 } }
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ iceServers: servers }))
  const { worker } = await service(turn, disk)
  assert.deepEqual(await worker.iceServers(), [])
  assert.equal(fetch.mock.callCount(), 0)
  ms += 1000
  assert.deepEqual(await worker.iceServers(), servers)
  assert.deepEqual(disk.turnUsage, { day: '2026-01-03', count: 0, fetches: 1 })
})

test('TURN timeout fails closed and does not poison subsequent requests', async t => {
  const { worker } = await service(turn)
  const timeout = t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort())
  const fetch = t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
    signal.throwIfAborted()
  })
  assert.deepEqual(await worker.iceServers(), fallback)
  assert.equal(timeout.mock.calls[0].arguments[0], 3000)
  fetch.mock.mockImplementation(async () => Response.json({ iceServers: servers }))
  assert.deepEqual(await worker.iceServers(), servers)
})

test('admission survives hibernation and repeated bind attempts are bounded', async () => {
  const disk = {}
  const { worker, connect, replies } = await service({ fixture: true }, disk)
  connect('a')
  let meta = { id: 'a' }
  const ws = { deserializeAttachment: () => meta, serializeAttachment: x => { meta = x } }
  for (let i = 0; i < 7; i++)
    await worker.webSocketMessage(ws, JSON.stringify({ action: 'sendmessage', type: 'join', transport: 'cloudflare-turn', code: 'ABCDEFGH' }))
  assert.equal(replies.a.reason, 'limited')
  assert.equal(worker.allow('test', 1, 60), true)
  await worker.persist()
  const cold = await service({ fixture: true }, disk)
  assert.equal(cold.worker.allow('test', 1, 60), false)
  assert.ok(disk.alarm)
})

test('worker persists token digests and refuses the previous token after rotation', async () => {
  const disk = {}
  const { worker, connect, replies } = await service({ fixture: true }, disk)
  for (const id of ['h', 'a', 'b']) connect(id)
  await worker.create('h', '')
  const { code, token } = replies.h
  const nextToken = 'Z'.repeat(32)
  await worker.bind('a', { type: 'resume', code, token, nextToken, attempt: 1 })
  assert.equal(replies.a.token, nextToken)
  for (const secret of [token, nextToken]) assert.ok(!JSON.stringify(disk).includes(secret))
  await worker.bind('b', { type: 'resume', code, token, attempt: 2 })
  assert.equal(replies.b.reason, 'expired')
  await worker.bind('b', { type: 'resume', code, token, nextToken, attempt: 2 })
  assert.equal(replies.b.token, nextToken)
})

test('only credentialed Cloudflare TURN endpoints reach clients', async t => {
  const { worker } = await service(turn)
  const mixed = [
    { ...servers[0], urls: ['stun:stun.cloudflare.com:3478', 'turn:turn.cloudflare.com.invalid:3478',
      'turn:turn.cloudflare.com@invalid:443', ...servers[0].urls] },
    { urls: 'turn:turn.cloudflare.com:3478' },
    { ...servers[0], credential: '' },
  ]
  t.mock.method(globalThis, 'fetch', async () => Response.json({ iceServers: mixed }))
  assert.deepEqual(await worker.iceServers(), servers)
})

test('no TURN grant means no usable room, including on join', async () => {
  const { worker, connect, replies } = await service()
  connect('host')
  await worker.create('host', '')
  assert.equal(replies.host.reason, 'relay')
  assert.equal(worker.rooms.size, 0)
  assert.equal(worker.turnUsage.count, 0)
  const active = await service({ fixture: true })
  active.connect('host')
  await active.worker.create('host', '')
  const { code } = active.replies.host
  active.connect('peer')
  active.worker.iceServers = async () => []
  await active.worker.bind('peer', { type: 'join', code })
  for (const id of ['host', 'peer']) assert.equal(active.replies[id].reason, 'relay')
  assert.equal(active.worker.rooms.size, 0)
})

test('legacy pairing and non-relay candidates are refused before forwarding', async () => {
  const { worker, connect, replies } = await service({ fixture: true })
  connect('a')
  let meta = { id: 'a' }
  const ws = { deserializeAttachment: () => meta, serializeAttachment: value => { meta = value } }
  const send = event => worker.webSocketMessage(ws, JSON.stringify({ action: 'sendmessage', ...event }))
  await send({ type: 'create' })
  assert.equal(replies.a.reason, 'relay')
  for (const suffix of ['host', 'srflx', 'prflx', 'relay raddr 192.0.2.1 rport 4567']) {
    await send({ type: 'ice', candidate: 'candidate:1 1 udp 123 192.0.2.2 5600 typ ' + suffix })
    assert.equal(replies.a.reason, 'invalid')
  }
  await send({ type: 'ice', candidate: 'candidate:1 1 udp 123 192.0.2.2 5600 typ relay raddr 0.0.0.0 rport 0' })
  assert.equal(replies.a.reason, 'expired')
})
