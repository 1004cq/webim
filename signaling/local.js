import { createServer } from 'node:http'
import serve from 'serve-handler'
import { WebSocketServer, WebSocket } from 'ws'
import { randomUUID } from 'node:crypto'
import { CreateTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { withTurn } from './src/turn.js'
import { service } from './src/service.js'

export async function localDB(rooms, connections) {
  const client = new DynamoDBClient({
    endpoint: 'http://127.0.0.1:8765',
    region: 'us-east-1',
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  })
  for (const [TableName, AttributeName] of [
    [rooms, 'code'],
    [connections, 'connectionId'],
  ]) {
    try {
      await client.send(
        new CreateTableCommand({
          TableName,
          BillingMode: 'PAY_PER_REQUEST',
          KeySchema: [{ AttributeName, KeyType: 'HASH' }],
          AttributeDefinitions: [{ AttributeName, AttributeType: 'S' }],
        }),
      )
    } catch (e) {
      if (e.name !== 'ResourceInUseException') throw e
    }
  }
  return DynamoDBDocumentClient.from(client)
}

if (import.meta.main) {
  const clients = new Map()
  const db = await localDB('rooms', 'connections')
  const post = async (id, data) => {
    const socket = clients.get(id)
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(data))
  }
  // Unconfigured local pairing replies contain no ICE servers. The browser
  // rejects them unless the isolated test harness supplies a mock grant.
  const handle = service(db, 'rooms', 'connections', process.env.TURN_KEY_ID ? withTurn(post) : post)
  const http = createServer((req, res) =>
    serve(req, res, { public: '../frontend/dist', directoryListing: false }),
  )
  const server = new WebSocketServer({ server: http, path: '/signal', maxPayload: 30000 })
  server.on('connection', (socket) => {
    const id = randomUUID()
    clients.set(id, socket)
    let pending = handle('$connect', id).catch(() => socket.close())
    function run(route, body) {
      pending = pending
        .then(() => handle(route, id, body))
        .catch((e) => {
          console.error(e.name)
          socket.close()
        })
    }
    socket.on('error', () => socket.close())
    socket.on('message', (data) => run('sendmessage', data.toString()))
    socket.on('close', () => {
      clients.delete(id)
      run('$disconnect')
    })
  })
  const host = process.env.HOST || '127.0.0.1'
  http.listen(3000, host, () => console.log('http://' + host + ':3000'))
}
