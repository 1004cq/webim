import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { ApiGatewayManagementApiClient } from '@aws-sdk/client-apigatewaymanagementapi'
import { handler } from './src/index.js'

test('Lambda handles WebSocket routes without logging bodies or returning SDK errors', async (t) => {
  const calls = []
  const logs = ['log', 'info', 'warn', 'error', 'debug'].map((level) =>
    t.mock.method(console, level, () => {}),
  )
  const secret = 'private-test-data'
  t.mock.method(DynamoDBDocumentClient.prototype, 'send', async (command) => {
    calls.push(command.constructor.name)
    if (command.input.TransactItems) throw new Error(secret)
    return {}
  })
  const replies = []
  t.mock.method(ApiGatewayManagementApiClient.prototype, 'send', async ({ input }) => {
    assert.equal(input.ConnectionId, 'socket-1')
    replies.push(JSON.parse(input.Data.toString()))
  })
  const route = (routeKey, data) =>
    handler({ requestContext: { routeKey, connectionId: 'socket-1' }, body: JSON.stringify(data) })
  assert.equal((await route('$connect')).statusCode, 200)
  assert.equal(
    (await route('sendmessage', { action: 'sendmessage', transport: 'cloudflare-turn', type: 'text', text: secret })).statusCode,
    200,
  )
  assert.equal((await route('sendmessage', { action: 'sendmessage', transport: 'cloudflare-turn', type: 'create' })).statusCode, 500)
  assert.equal((await route('$disconnect')).statusCode, 200)
  assert.deepEqual(calls, [
    'UpdateCommand', 'PutCommand', 'UpdateCommand', 'UpdateCommand',
    'TransactWriteCommand', 'DeleteCommand',
  ])
  assert.deepEqual(replies, [
    { type: 'error', reason: 'invalid' },
    { type: 'error', reason: 'server' },
  ])
  for (const log of logs) assert.equal(log.mock.callCount(), 0)
})

test('Lambda only discloses short-lived Cloudflare credentials on authorized pairing replies', async t => {
  const { withTurn } = await import('./src/turn.js')
  const post = async (_, data) => data
  const pair = { type: 'joined' }
  const credentials = { username: 'ephemeral', credential: 'temporary' }
  const key = { TURN_KEY_ID: 'key', TURN_KEY_API_TOKEN: 'private' }
  const url = 'turns:turn.cloudflare.com:443?transport=tcp'
  const provider = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ iceServers: [{ ...credentials, urls: [url, 'turn:other.example', 'stun:example.org'] }] }))
  assert.equal((await withTurn(post, {})('a', pair)).reason, 'relay')
  const reply = withTurn(post, key)
  assert.deepEqual(await reply('a', { type: 'left' }), { type: 'left' })
  assert.equal(provider.mock.callCount(), 0)
  assert.deepEqual(await reply('a', pair), { ...pair, iceServers: [{ ...credentials, urls: [url] }] })
  await reply('b', pair)
  assert.equal(provider.mock.callCount(), 1)
})
