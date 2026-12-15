import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { localDB } from './local.js'
import { service } from './src/service.js'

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
  assert.match(code, /^[A-Z2-9]{8}$/)
  await Promise.all([a, b].map((id) => send(id, 'join', { code })))
  const [peer, other] = responses.get(a).type === 'joined' ? [a, b] : [b, a]
  assert.equal(responses.get(peer).type, 'joined')
  assert.equal(responses.get(other).type, 'error')
  await send(other, 'join', { code })
  assert.equal(responses.get(other).type, 'error')
  await send(host, 'offer', { sdp: 'v=0', target: other, text: 'drop' })
  assert.deepEqual(responses.get(peer), { type: 'offer', sdp: 'v=0' })
  await send(peer, 'message', { text: 'drop' })
  assert.equal(responses.get(peer).type, 'error')
  assert.equal(responses.get(host).type, 'joined')
  await run('$disconnect', peer)
  assert.equal(responses.get(host).type, 'left')
  await send(other, 'create')
  time += 300
  await send(c, 'join', { code: responses.get(other).code })
  assert.equal(responses.get(c).reason, 'expired')
  time += 600
  await send(host, 'ice', { candidate: 'candidate:test' })
  assert.equal(responses.get(host).reason, 'expired')
  db.destroy()
})
