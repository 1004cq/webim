import { validCandidate, validSdp } from './validation.js'
import { randomInt } from 'node:crypto'
import { PutCommand, GetCommand, DeleteCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb'

// 32 symbols × 8 independent draws = 40 bits. A checksum in the last
// position would reduce the search space by 32 without authenticating a peer.
const codeLength = 8
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const makeCode = () =>
  Array.from({ length: codeLength }, () => alphabet[randomInt(alphabet.length)]).join('')
const validCode = (code) =>
  typeof code === 'string' && code.length === codeLength && [...code].every((c) => alphabet.includes(c))
const invalid = { type: 'error', reason: 'invalid' }
const expired = { type: 'error', reason: 'expired' }

// Never log the exception, cancellation messages, Items, socket IDs or request
// body. They can contain ticket values, SDP credentials or network addresses.
function cancellation(operation, error) {
  const codes = (error.CancellationReasons ?? [])
    .map((reason) => reason?.Code)
    .filter((code) => code !== 'None')
  if (codes.length && codes.every((code) => code === 'ConditionalCheckFailed')) {
    if (operation === 'join') return expired
    return invalid
  }
  const category = codes.includes('TransactionConflict')
    ? 'conflict'
    : codes.some((code) => ['ThrottlingError', 'ProvisionedThroughputExceeded'].includes(code))
      ? 'throttled'
      : 'unknown'
  console.warn({ event: 'transaction_canceled', operation, category })
  return { type: 'error', reason: 'server' }
}

export function service(db, rooms, connections, post, now = () => Math.floor(Date.now() / 1000)) {
  const conn = (connectionId) => ({ TableName: connections, Key: { connectionId } })
  const room = (code) => ({ TableName: rooms, Key: { code } })
  const read = async (key) => (await db.send(new GetCommand({ ...key, ConsistentRead: true }))).Item
  const atomic = (TransactItems) => db.send(new TransactWriteCommand({ TransactItems }))
  const idle = 'expiresAt > :time AND attribute_not_exists(peer) AND attribute_not_exists(code)'

  async function create(id) {
    const time = now(),
      code = makeCode()
    await atomic([
      {
        Put: {
          TableName: rooms,
          Item: { code, host: id, expiresAt: time + 300 },
          ConditionExpression: 'attribute_not_exists(code) OR expiresAt <= :time',
          ExpressionAttributeValues: { ':time': time },
        },
      },
      {
        Update: {
          ...conn(id),
          ConditionExpression: idle,
          UpdateExpression: 'SET code = :code',
          ExpressionAttributeValues: { ':time': time, ':code': code },
        },
      },
    ])
    await post(id, { type: 'created', code })
  }

  async function join(id, code) {
    if (!validCode(code)) return post(id, invalid)
    const entry = await read(room(code))
    const time = now()
    if (!entry || entry.expiresAt <= time || entry.host === id) return post(id, expired)
    const host = entry.host
    // Consume the ticket and bind both live sockets in one conditional transaction.
    await atomic([
      {
        Delete: {
          ...room(code),
          ConditionExpression: 'host = :host AND expiresAt > :time',
          ExpressionAttributeValues: { ':host': host, ':time': time },
        },
      },
      {
        Update: {
          ...conn(host),
          ConditionExpression: 'code = :code AND expiresAt > :time AND attribute_not_exists(peer)',
          UpdateExpression: 'SET peer = :peer REMOVE code',
          ExpressionAttributeValues: { ':code': code, ':peer': id, ':time': time },
        },
      },
      {
        Update: {
          ...conn(id),
          ConditionExpression: idle,
          UpdateExpression: 'SET peer = :peer',
          ExpressionAttributeValues: { ':time': time, ':peer': host },
        },
      },
    ])
    await post(id, { type: 'joined' })
    await post(host, { type: 'joined' })
  }

  async function disconnect(id) {
    // Deletion serializes against a concurrent join. Never delete a reissued ticket.
    const { Attributes: old } = await db.send(
      new DeleteCommand({ ...conn(id), ReturnValues: 'ALL_OLD' }),
    )
    if (old?.code) {
      try {
        await db.send(
          new DeleteCommand({
            ...room(old.code),
            ConditionExpression: 'host = :id',
            ExpressionAttributeValues: { ':id': id },
          }),
        )
      } catch (e) {
        if (e.name !== 'ConditionalCheckFailedException') throw e
      }
    }
    if (old?.peer) await post(old.peer, { type: 'left' })
  }

  async function message(id, body) {
    if (typeof body !== 'string' || Buffer.byteLength(body) > 30000) return post(id, invalid)
    let data
    try {
      data = JSON.parse(body)
    } catch {
      return post(id, invalid)
    }
    if (data?.action !== 'sendmessage') return post(id, invalid)
    try {
      if (data.type === 'create') return await create(id)
      if (data.type === 'join') return await join(id, data.code)
      const { type, sdp, candidate } = data
      let signal
      if (['offer', 'answer'].includes(type) && validSdp(sdp)) {
        signal = { type, sdp }
      } else if (type === 'ice' && validCandidate(candidate)) {
        signal = { type, candidate }
      } else return post(id, invalid)
      const sender = await read(conn(id))
      if (!sender?.peer || sender.expiresAt <= now()) return post(id, expired)
      await post(sender.peer, signal)
    } catch (e) {
      if (e.name === 'TransactionCanceledException' && ['create', 'join'].includes(data.type))
        return post(id, cancellation(data.type, e))
      if (e.name === 'GoneException') return post(id, { type: 'left' })
      throw e
    }
  }

  return async (route, id, body) => {
    if (route === '$connect')
      return db.send(
        new PutCommand({ TableName: connections, Item: { connectionId: id, expiresAt: now() + 900 } }),
      )
    if (route === '$disconnect') return disconnect(id)
    if (route === 'sendmessage') return message(id, body)
  }
}
