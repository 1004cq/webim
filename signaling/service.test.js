import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { localDB } from './local.js'
import { service } from './src/service.js'
import { validCandidate, validSdp } from './src/validation.js'

const candidate = 'candidate:123 1 udp 2113937151 device.local 50001 typ relay generation 0'
const sdp = [
  'v=0',
  'o=- 123 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0',
  'a=ice-ufrag:abcd',
  'a=ice-pwd:abcdefghijklmnopqrstuv',
  'a=fingerprint:sha-256 ' + Array(32).fill('AB').join(':'),
  'a=setup:actpass',
  'a=mid:0',
  'a=sctp-port:5000',
  '',
].join('\r\n')

test('single use, routing, disconnect and TTL before physical deletion', async () => {
  const db = await localDB('testRooms', 'testConnections')
  let time = 100
  const responses = new Map()
  const run = service(
    db,
    'testRooms',
    'testConnections',
    async (id, event) => responses.set(id, event),
    () => time,
  )
  const [host, a, b, c] = Array.from({ length: 4 }, () => randomUUID())
  const send = (id, type, fields) =>
    run('sendmessage', id, JSON.stringify({ action: 'sendmessage', transport: 'cloudflare-turn', type, ...fields }))
  for (const id of [host, a, b, c]) await run('$connect', id)
  await send(host, 'create')
  const { code } = responses.get(host)
  assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/)
  await Promise.all([a, b].map((id) => send(id, 'join', { code })))
  const [peer, other] = responses.get(a).type === 'joined' ? [a, b] : [b, a]
  assert.equal(responses.get(peer).type, 'joined')
  assert.equal(responses.get(other).type, 'error')
  await send(other, 'join', { code })
  assert.equal(responses.get(other).type, 'error')
  await send(host, 'offer', { sdp, target: other, text: 'drop' })
  assert.deepEqual(responses.get(peer), { type: 'offer', sdp })
  await send(peer, 'ice', { candidate })
  assert.deepEqual(responses.get(host), { type: 'ice', candidate })
  await send(peer, 'answer', { sdp: 'v=0' })
  assert.equal(responses.get(peer).reason, 'invalid')
  await send(peer, 'ice', { candidate: 'candidate:test' })
  assert.equal(responses.get(peer).reason, 'invalid')
  await send(peer, 'message', { text: 'drop' })
  assert.equal(responses.get(peer).type, 'error')
  assert.deepEqual(responses.get(host), { type: 'ice', candidate })
  await send(peer, 'leave')
  assert.equal(responses.get(host).type, 'left')
  await run('$disconnect', peer)
  await send(other, 'create')
  time += 300
  await send(c, 'join', { code: responses.get(other).code })
  assert.equal(responses.get(c).reason, 'expired')
  time += 600
  await send(host, 'ice', { candidate })
  assert.equal(responses.get(host).reason, 'expired')
  db.destroy()
})

test('WebRTC envelopes reject malformed or oversized input', () => {
  assert.ok(validSdp(sdp))
  assert.ok(validSdp(sdp.replaceAll('\r\n', '\n') + 'a=' + candidate))
  for (const bad of [
    null,
    'v=0',
    sdp.replace('application', 'audio'),
    sdp.replace('t=0 0', 't=0\r'),
    sdp + 'a=candidate:bad',
    sdp + 'a=\x00',
    sdp + 'a=x'.padEnd(2049, 'x'),
    sdp + ('a=' + 'x'.repeat(1022) + '\n').repeat(24),
    sdp + 'm=audio 9 RTP/AVP 0',
    sdp.replace('a=sctp-port:5000', 'a=sctp-port:65536'),
  ])
    assert.equal(validSdp(bad), false)
  assert.ok(validCandidate(candidate))
  assert.ok(validCandidate('candidate:1 1 TCP 123 2001:db8::1 9 typ relay tcptype active'))
  assert.ok(validCandidate('candidate:2 1 udp 123 192.0.2.1 44000 typ relay raddr 0.0.0.0 rport 0'))
  for (const bad of [
    null,
    'candidate:test',
    candidate + '\r\na=x',
    candidate + ' orphan',
    candidate.replace('udp', 'tcp'),
    candidate.replace('device.local', '999.0.0.1'),
    candidate.replace('50001', '65536'),
    candidate.replace('2113937151', '9999999999'),
    candidate.replace('relay', 'unknown'),
    candidate.replace('relay', 'host'),
    candidate.replace('relay', 'srflx'),
    candidate + ' raddr 192.0.2.2 rport 1234',
    candidate + ' x ' + 'x'.repeat(1024),
  ]) {
    assert.equal(validCandidate(bad), false)
  }
})

test('transaction errors are classified without logging sensitive fields', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const secret = 'private-test-data'
  for (const [code, category] of [
    ['ConditionalCheckFailed', null],
    ['TransactionConflict', 'conflict'],
    ['ThrottlingError', 'throttled'],
    ['ValidationError', 'unknown'],
    [undefined, 'unknown'],
  ]) {
    const db = {
      async send(command) {
        if (command.input.Key) return { Item: { host: 'host', expiresAt: 100 } }
        throw Object.assign(new Error(secret), {
          name: 'TransactionCanceledException',
          CancellationReasons: code
            ? [{ Code: 'None' }, { Code: code, Message: secret, Item: { secret } }]
            : undefined,
        })
      },
    }
    const run = service(
      db,
      'rooms',
      'connections',
      async (_, payload) => payload,
      () => 1,
    )
    const result = await run(
      'sendmessage',
      secret,
      JSON.stringify({ action: 'sendmessage', transport: 'cloudflare-turn', type: 'join', code: 'ABCDEFGH' }),
    )
    assert.equal(result.reason, category ? 'server' : 'expired')
    if (category)
      assert.deepEqual(warn.mock.calls.at(-1).arguments, [
        { event: 'transaction_canceled', operation: 'join', category },
      ])
  }
  assert.equal(warn.mock.callCount(), 4)
})

test('only eight unambiguous symbols reach the room lookup', async () => {
  let reads = 0
  const db = {
    async send() {
      reads++
      return {}
    },
  }
  const run = service(db, 'rooms', 'connections', async (_, payload) => payload)
  const join = (code) =>
    run('sendmessage', 'guest', JSON.stringify({ action: 'sendmessage', transport: 'cloudflare-turn', type: 'join', code }))
  for (const code of [
    null,
    12345678,
    'ABCDEFG',
    'ABCDEFGHJ',
    ...[...'01IO- '].map((c) => 'ABCDEFG' + c),
  ]) {
    assert.equal((await join(code)).reason, 'invalid')
  }
  assert.equal(reads, 0)
  for (const c of 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789') {
    assert.equal((await join('ABCDEFG' + c)).reason, 'expired')
  }
  assert.equal(reads, 32)
})

test('ticket remains usable at 299 seconds but is revoked when a waiting host leaves', async (t) => {
  const db = await localDB('testRooms', 'testConnections')
  t.after(() => db.destroy())
  let time = 100
  const responses = new Map()
  const run = service(
    db,
    'testRooms',
    'testConnections',
    async (id, event) => responses.set(id, event),
    () => time,
  )
  const [host, guest, abandoned] = [randomUUID(), randomUUID(), randomUUID()]
  const send = (id, type, code) =>
    run('sendmessage', id, JSON.stringify({ action: 'sendmessage', transport: 'cloudflare-turn', type, code }))
  for (const id of [host, guest, abandoned]) await run('$connect', id)
  await send(abandoned, 'create')
  await send(abandoned, 'leave')
  await run('$disconnect', abandoned)
  await send(guest, 'join', responses.get(abandoned).code)
  assert.equal(responses.get(guest).reason, 'expired')

  await send(host, 'create')
  time += 299
  await send(guest, 'join', responses.get(host).code)
  assert.equal(responses.get(guest).type, 'joined')
  assert.equal(responses.get(host).type, 'joined')
})

test('host drop keeps the ticket; peer waits and pairing resumes on return', async () => {
  const db = await localDB('testRooms2', 'testConnections2')
  let time = 1000
  const responses = new Map()
  const run = service(
    db,
    'testRooms2',
    'testConnections2',
    async (id, event) => responses.set(id, event),
    () => time,
  )
  const [host, peer, host2, peer2, stranger] = Array.from({ length: 5 }, () => randomUUID())
  const send = (id, type, fields) =>
    run('sendmessage', id, JSON.stringify({ action: 'sendmessage', transport: 'cloudflare-turn', type, ...fields }))
  for (const id of [host, peer, host2, peer2, stranger]) await run('$connect', id)

  await send(host, 'create')
  const { code, token } = responses.get(host)
  assert.match(token, /^[A-Za-z0-9_-]{32}$/)

  // Host backgrounds: socket drops, ticket must survive.
  await run('$disconnect', host)
  await send(peer, 'join', { code })
  assert.equal(responses.get(peer).type, 'waiting')
  const peerToken = responses.get(peer).token
  assert.match(peerToken, /^[A-Za-z0-9_-]{32}$/)

  // Wrong token cannot hijack the room.
  await send(stranger, 'resume', { code, token: 'A'.repeat(32) })
  assert.equal(responses.get(stranger).reason, 'expired')

  // Host returns on a new socket: both sides get joined.
  await send(host2, 'resume', { code, token })
  assert.equal(responses.get(host2).type, 'joined')
  assert.equal(responses.get(peer).type, 'joined')

  // Signaling routes to the rebound socket.
  await send(peer, 'ice', { candidate })
  assert.deepEqual(responses.get(host2), { type: 'ice', candidate })

  // Peer drops and resumes; host is re-notified and routing follows.
  await run('$disconnect', peer)
  await send(peer2, 'resume', { code, token: peerToken })
  assert.equal(responses.get(peer2).type, 'joined')
  assert.equal(responses.get(host2).type, 'joined')
  await send(host2, 'ice', { candidate })
  assert.deepEqual(responses.get(peer2), { type: 'ice', candidate })

  // Explicit leave destroys the ticket.
  await send(peer2, 'leave')
  assert.equal(responses.get(host2).type, 'left')
  await send(stranger, 'resume', { code, token })
  assert.equal(responses.get(stranger).reason, 'expired')
  db.destroy()
})

test('unused ticket keeps its join window across host resumes', async () => {
  const db = await localDB('testRooms3', 'testConnections3')
  let time = 5000
  const responses = new Map()
  const run = service(
    db,
    'testRooms3',
    'testConnections3',
    async (id, event) => responses.set(id, event),
    () => time,
  )
  const [host, host2, peer] = Array.from({ length: 3 }, () => randomUUID())
  const send = (id, type, fields) =>
    run('sendmessage', id, JSON.stringify({ action: 'sendmessage', transport: 'cloudflare-turn', type, ...fields }))
  for (const id of [host, host2, peer]) await run('$connect', id)
  await send(host, 'create')
  const { code, token, expiresAt } = responses.get(host)
  await run('$disconnect', host)
  time += 240
  await send(host2, 'resume', { code, token })
  assert.equal(responses.get(host2).type, 'created')
  assert.equal(responses.get(host2).expiresAt, expiresAt)
  time += 61
  await send(peer, 'join', { code })
  assert.equal(responses.get(peer).reason, 'expired')
  db.destroy()
})

async function pairing(t) {
  const db = await localDB('mobileRooms', 'mobileConnections')
  t.after(() => db.destroy())
  const events = new Map()
  const gone = new Set()
  let time = 1000
  const run = service(
    db,
    'mobileRooms',
    'mobileConnections',
    async (id, event) => {
      if (gone.has(id)) throw Object.assign(new Error(), { name: 'GoneException' })
      events.get(id).push(event)
    },
    () => time,
  )
  const socket = async () => {
    const id = randomUUID()
    events.set(id, [])
    await run('$connect', id)
    return {
      id,
      events: events.get(id),
      get last() {
        return this.events.at(-1)
      },
      drop: () => run('$disconnect', id),
      send: (type, fields) =>
        run('sendmessage', id, JSON.stringify({ action: 'sendmessage', transport: 'cloudflare-turn', type, ...fields })),
    }
  }
  const host = await socket(),
    peer = await socket()
  const hi = 'h'.repeat(32),
    pi = 'p'.repeat(32)
  await host.send('create', { instance: hi })
  const { code, token } = host.last
  const claim = 'g'.repeat(32)
  const join = { code, claim, instance: pi, attempt: 1 }
  return {
    host,
    peer,
    socket,
    gone,
    join,
    code,
    asHost: { code, token, instance: hi, attempt: 1 },
    asPeer: {
      code,
      get token() {
        return peer.events.find((e) => e.token).token
      },
      instance: pi,
      attempt: 2,
    },
    advance: (seconds) => {
      time += seconds
    },
  }
}

test('simultaneous resumes route both ways, reject stale sockets and keep the original deadline', async (t) => {
  const { host, peer, socket, join, asHost, asPeer, advance } = await pairing(t)
  await peer.send('join', join)
  const { epoch, expiresAt } = peer.last
  assert.equal(host.last.token, undefined)
  advance(290)
  const a = await socket(),
    b = await socket()
  await Promise.all([a.send('resume', asHost), b.send('resume', asPeer)])
  for (const sock of [a, b]) {
    const latest = sock.events.toSorted((x, y) => y.rev - x.rev)[0]
    assert.equal(latest.type, 'joined')
    assert.equal(latest.epoch, epoch)
    assert.equal(latest.expiresAt, expiresAt)
  }
  await host.send('leave')
  await peer.send('ice', { epoch, candidate })
  assert.equal(peer.last.reason, 'superseded')
  await Promise.all([host.drop(), peer.drop()])
  await a.send('offer', { sdp, epoch })
  assert.deepEqual(b.last, { type: 'offer', sdp, epoch })
  await b.send('ice', { candidate, epoch })
  assert.deepEqual(a.last, { type: 'ice', candidate, epoch })
  const delayed = await socket()
  const renewed = a.events.find(e => e.token).token
  await delayed.send('resume', { ...asHost, token: renewed })
  assert.equal(delayed.last.reason, 'superseded')
  advance(10)
  await delayed.send('resume', { ...asHost, token: renewed, attempt: 2 })
  assert.equal(delayed.last.reason, 'expired')
  await b.send('ice', { candidate, epoch })
  assert.equal(b.last.reason, 'expired')
})

test('GoneException and lost join acknowledgement preserve one exclusive claim', async (t) => {
  const { host, peer, gone, socket, join, asHost, code } = await pairing(t)
  gone.add(host.id)
  await peer.send('join', join)
  assert.equal(peer.last.type, 'waiting')
  const { epoch } = peer.last
  await peer.drop()
  const retry = await socket(),
    other = await socket()
  await other.send('join', { code })
  assert.equal(other.last.reason, 'expired')
  await other.send('join', { ...join, claim: 'x'.repeat(32) })
  assert.equal(other.last.reason, 'expired')
  await retry.send('join', { ...join, attempt: 2 })
  assert.equal(retry.last.type, 'waiting')
  assert.equal(retry.last.epoch, epoch)
  await retry.send('ice', { candidate, epoch })
  assert.equal(retry.last.type, 'waiting')
  await other.send('resume', asHost)
  assert.equal(retry.last.type, 'joined')
  await retry.drop()
  await retry.send('leave', { code })
  assert.equal(other.last.type, 'left')
})

test('alternating sockets replay gathered SDP only to the same negotiation, then purge on restart and ready', async (t) => {
  const { host, peer, socket, join, asHost, asPeer } = await pairing(t)
  await host.drop()
  await peer.send('join', join)
  const { epoch } = peer.last
  await peer.drop()
  const a = await socket()
  await a.send('resume', asHost)
  assert.equal(a.last.type, 'waiting')
  const snapshot = { sdp: sdp + 'a=' + candidate + '\r\n', epoch, snapshot: true }
  await a.drop()
  await a.send('offer', { ...snapshot, code: join.code })
  await a.send('offer', { ...snapshot, code: join.code, sdp })
  const b = await socket()
  await b.send('resume', asPeer)
  assert.deepEqual(b.last, { type: 'offer', sdp: snapshot.sdp, epoch })
  await b.send('answer', snapshot)
  const c = await socket()
  await c.send('resume', { ...asHost, token: a.events.find(e => e.token).token, attempt: 2 })
  assert.deepEqual(c.last, { type: 'answer', sdp: snapshot.sdp, epoch })
  const reload = await socket()
  await reload.send('resume', { ...asPeer, token: b.events.find(e => e.token).token, attempt: 3, instance: 'n'.repeat(32) })
  assert.equal(reload.last.type, 'joined')
  const next = reload.last.epoch
  assert.ok(next > epoch)
  const count = reload.events.length
  await c.send('offer', snapshot)
  await c.send('ice', { epoch, candidate })
  assert.equal(reload.events.length, count)
  await c.send('offer', { ...snapshot, epoch: next })
  assert.equal(reload.last.epoch, next)
  await reload.drop()
  await reload.send('complete', { code: join.code, epoch: next })
  const after = await socket()
  await after.send('resume', { ...asHost, token: c.events.find(e => e.token).token, attempt: 3 })
  assert.equal(after.last.reason, 'expired')
})

test('host resume racing first join cannot lose the new host binding', async (t) => {
  const { host, peer, socket, join, asHost } = await pairing(t)
  await host.drop()
  const a = await socket()
  await Promise.all([a.send('resume', asHost), peer.send('join', join)])
  for (const sock of [a, peer]) assert.ok(sock.events.some((e) => e.type === 'joined'))
  const epoch = a.events.find((e) => e.type === 'joined').epoch
  await a.send('offer', { sdp, epoch })
  assert.deepEqual(peer.last, { type: 'offer', sdp, epoch })
})

test('join just before expiry lets an offline host restore after the original deadline', async (t) => {
  const { host, peer, socket, join, asHost, advance } = await pairing(t)
  const deadline = host.last.expiresAt
  await host.drop()
  advance(299)
  await peer.send('join', join)
  assert.equal(peer.last.expiresAt, deadline + 299)
  advance(2)
  const restored = await socket()
  await restored.send('resume', asHost)
  assert.equal(restored.last.type, 'joined')
  assert.equal(restored.last.expiresAt, deadline + 299)
})

test('Lambda request budgets share the TTL table and reset at the next minute', async () => {
  const { admit } = await import('./src/budget.js')
  const db = await localDB('testRooms', 'testConnections')
  const ctx = { identity: { sourceIp: randomUUID() }, routeKey: 'sendmessage' }
  const create = JSON.stringify({ type: 'create' })
  for (let i = 0; i < 10; i++)
    assert.equal(await admit(db, 'testConnections', ctx, create, 100), true)
  assert.equal(await admit(db, 'testConnections', ctx, create, 100), false)
  assert.equal(await admit(db, 'testConnections', ctx, '{"type":"resume"}', 100), true)
  assert.equal(await admit(db, 'testConnections', ctx, create, 120), true)
})

test('resume rotates both guest capabilities and survives a dropped rotation reply', async t => {
  const { peer, socket, join, asPeer } = await pairing(t)
  await peer.send('join', join)
  const nextToken = 'Y'.repeat(32)
  const a = await socket()
  await a.send('resume', { ...asPeer, nextToken })
  assert.equal(a.last.token, nextToken)
  const b = await socket()
  await b.send('resume', { ...asPeer, attempt: 3 })
  assert.equal(b.last.reason, 'expired')
  await b.send('join', { ...join, attempt: 3 })
  assert.equal(b.last.reason, 'expired')
  await b.send('resume', { ...asPeer, attempt: 3, nextToken })
  assert.equal(b.last.token, nextToken)
})
