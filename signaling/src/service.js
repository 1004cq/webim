import { validCandidate, validSdp } from './validation.js'
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import {
  PutCommand,
  GetCommand,
  DeleteCommand,
  UpdateCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb'

// 32 symbols × 8 independent draws = 40 bits. A checksum in the last
// position would reduce the search space by 32 without authenticating a peer.
const codeLength = 8
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const makeCode = () =>
  Array.from({ length: codeLength }, () => alphabet[randomInt(alphabet.length)]).join('')
const validCode = (code) =>
  typeof code === 'string' && code.length === codeLength && [...code].every((c) => alphabet.includes(c))
// Resume tokens let a side whose socket dropped (mobile browsers kill
// background WebSockets) rebind to its room before the ticket expires.
// They are bearer secrets: never log them, compare in constant time.
const makeToken = () => randomBytes(24).toString('base64url')
const validToken = (token) => typeof token === 'string' && /^[A-Za-z0-9_-]{32}$/.test(token)
const tokenEq = (a, b) =>
  validToken(a) && validToken(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b))
const invalid = { type: 'error', reason: 'invalid' }
const expired = { type: 'error', reason: 'expired' }

// Never log the exception, cancellation messages, Items, socket IDs or request
// body. They can contain ticket values, SDP credentials or network addresses.
function cancellation(operation, error) {
  const codes = (error.CancellationReasons ?? [])
    .map((reason) => reason?.Code)
    .filter((code) => code !== 'None')
  if (codes.length && codes.every((code) => code === 'ConditionalCheckFailed')) {
    if (operation === 'join' || operation === 'resume') return expired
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
      code = makeCode(),
      token = makeToken(),
      expiresAt = time + 300
    await atomic([
      {
        Put: {
          TableName: rooms,
          Item: { code, host: id, hostToken: token, expiresAt },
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
    await post(id, { type: 'created', code, token, expiresAt })
  }

  async function join(id, code) {
    if (!validCode(code)) return post(id, invalid)
    const entry = await read(room(code))
    const time = now()
    if (!entry || entry.expiresAt <= time || entry.host === id || entry.peer)
      return post(id, expired)
    const host = entry.host,
      token = makeToken(),
      // Pairing may finish after a reconnect; give recovery its own window.
      expiresAt = Math.max(entry.expiresAt, time + 300)
    const claimRoom = (joined) => ({
      Update: {
        ...room(code),
        ConditionExpression:
          'host = :host AND expiresAt > :time AND attribute_not_exists(peer)',
        UpdateExpression:
          'SET peer = :peer, peerToken = :token, expiresAt = :expiresAt' +
          (joined ? ', joinedAt = :time' : ''),
        ExpressionAttributeValues: {
          ':host': host,
          ':peer': id,
          ':token': token,
          ':expiresAt': expiresAt,
          ':time': time,
        },
      },
    })
    const claimSelf = {
      Update: {
        ...conn(id),
        ConditionExpression: idle,
        UpdateExpression: 'SET peer = :peer, code = :code',
        ExpressionAttributeValues: { ':time': time, ':peer': host, ':code': code },
      },
    }
    const hostConn = await read(conn(host))
    const hostOnline =
      hostConn?.code === code && hostConn.expiresAt > time && !hostConn.peer
    if (hostOnline) {
      try {
        // Consume the ticket and bind both live sockets atomically.
        await atomic([
          claimRoom(true),
          {
            Update: {
              ...conn(host),
              ConditionExpression:
                'code = :code AND expiresAt > :time AND attribute_not_exists(peer)',
              UpdateExpression: 'SET peer = :peer',
              ExpressionAttributeValues: { ':code': code, ':peer': id, ':time': time },
            },
          },
          claimSelf,
        ])
        await post(id, { type: 'joined', token, expiresAt })
        await post(host, { type: 'joined', expiresAt })
        return
      } catch (e) {
        if (e.name !== 'TransactionCanceledException') throw e
        // The host socket may have dropped between the read and the
        // transaction. Fall through and let the peer wait for its return.
      }
    }
    await atomic([claimRoom(false), claimSelf])
    await post(id, { type: 'waiting', token, expiresAt })
  }

  async function resume(id, code, token) {
    if (!validCode(code) || !validToken(token)) return post(id, invalid)
    const entry = await read(room(code))
    const time = now()
    if (!entry || entry.expiresAt <= time) return post(id, expired)
    const role = tokenEq(token, entry.hostToken)
      ? 'host'
      : tokenEq(token, entry.peerToken)
        ? 'peer'
        : null
    if (!role) return post(id, expired)
    const other = role === 'host' ? entry.peer : entry.host
    // Only extend once pairing has started; an unused ticket keeps its
    // original five-minute join window no matter how often the host returns.
    const expiresAt = entry.peer ? Math.max(entry.expiresAt, time + 300) : entry.expiresAt
    await atomic([
      {
        Update: {
          ...room(code),
          ConditionExpression: `${role}Token = :token AND expiresAt > :time`,
          UpdateExpression: `SET ${role} = :id, expiresAt = :expiresAt`,
          ExpressionAttributeValues: { ':token': token, ':id': id, ':expiresAt': expiresAt, ':time': time },
        },
      },
      {
        Update: {
          ...conn(id),
          ConditionExpression: idle,
          UpdateExpression: other ? 'SET code = :code, peer = :peer' : 'SET code = :code',
          ExpressionAttributeValues: other
            ? { ':time': time, ':code': code, ':peer': other }
            : { ':time': time, ':code': code },
        },
      },
    ])
    if (!other) return post(id, { type: 'created', code, token, expiresAt })
    const otherConn = await read(conn(other))
    const otherOnline =
      otherConn &&
      otherConn.expiresAt > time &&
      (otherConn.code === code || otherConn.peer)
    if (!otherOnline) return post(id, { type: 'waiting', token, expiresAt })
    // Point the surviving socket at the new connection and (re)start
    // negotiation on both sides.
    await db.send(
      new UpdateCommand({
        ...conn(other),
        UpdateExpression: 'SET peer = :peer',
        ExpressionAttributeValues: { ':peer': id },
      }),
    )
    try {
      await db.send(
        new UpdateCommand({
          ...room(code),
          ConditionExpression: 'attribute_not_exists(joinedAt)',
          UpdateExpression: 'SET joinedAt = :time',
          ExpressionAttributeValues: { ':time': time },
        }),
      )
    } catch (e) {
      if (e.name !== 'ConditionalCheckFailedException') throw e
    }
    await post(id, { type: 'joined', token, expiresAt })
    await post(other, { type: 'joined', expiresAt })
  }

  async function leave(id) {
    // Explicit cancel: destroy the ticket and tell the other side at once.
    // A bare socket drop is not a leave; the room survives for resume.
    const self = await read(conn(id))
    if (!self?.code) return
    const entry = await read(room(self.code))
    try {
      await db.send(
        new DeleteCommand({
          ...room(self.code),
          ConditionExpression: 'host = :id OR peer = :id',
          ExpressionAttributeValues: { ':id': id },
        }),
      )
    } catch (e) {
      if (e.name !== 'ConditionalCheckFailedException') throw e
      return
    }
    const other = entry?.host === id ? entry?.peer : entry?.host
    if (other) await post(other, { type: 'left' })
  }

  async function disconnect(id) {
    // Keep the room until its ticket expires so either side can resume.
    await db.send(new DeleteCommand(conn(id)))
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
      if (data.type === 'resume') return await resume(id, data.code, data.token)
      if (data.type === 'leave') return await leave(id)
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
      if (
        e.name === 'TransactionCanceledException' &&
        ['create', 'join', 'resume'].includes(data.type)
      )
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
