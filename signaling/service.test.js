import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { localDB } from './local.js'
import { service } from './src/service.js'
import { validCandidate, validSdp } from './src/validation.js'

const candidate = 'candidate:123 1 udp 2113937151 device.local 50001 typ host generation 0'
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
    run('sendmessage', id, JSON.stringify({ action: 'sendmessage', type, ...fields }))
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
  assert.ok(validCandidate('candidate:1 1 TCP 123 2001:db8::1 9 typ host tcptype active'))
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
    candidate.replace('host', 'unknown'),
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
      JSON.stringify({ action: 'sendmessage', type: 'join', code: 'ABCDEFGH' }),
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
    run('sendmessage', 'guest', JSON.stringify({ action: 'sendmessage', type: 'join', code }))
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
    run('sendmessage', id, JSON.stringify({ action: 'sendmessage', type, code }))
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
    run('sendmessage', id, JSON.stringify({ action: 'sendmessage', type, ...fields }))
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
    run('sendmessage', id, JSON.stringify({ action: 'sendmessage', type, ...fields }))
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
