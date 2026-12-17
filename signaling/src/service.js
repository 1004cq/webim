import { setTimeout as delay } from 'node:timers/promises'
import { validCandidate, validSdp } from './validation.js'
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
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
const claimDigest = (claim) =>
  claim && createHash('sha256').update(claim).digest('base64url').slice(0, 32)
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

  async function create(id, instance) {
    const time = now(),
      code = makeCode(),
      token = makeToken(),
      expiresAt = time + 300
    await atomic([
      {
        Put: {
          TableName: rooms,
          Item: {
            code,
            host: id,
            hostToken: claimDigest(token),
            expiresAt,
            rev: 0,
            epoch: 0,
            hostInstance: instance,
            hostAttempt: 0,
          },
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

  // A stale API Gateway socket is not an explicit leave. It may still have
  // a DynamoDB connection row until $disconnect arrives (sometimes much later).
  async function deliver(id, event) {
    try {
      await post(id, event)
      return true
    } catch (e) {
      if (e.name !== 'GoneException') throw e
      return false
    }
  }

  // The room is the only routing authority. Do not copy the other socket ID
  // into connections: simultaneous resumes would each bind to an old ID.
  async function bind(id, data) {
    const { code, type, token, nextToken, claim, instance = '', attempt = 0 } = data
    if (
      !validCode(code) ||
      (type === 'resume' && !validToken(token)) ||
      (nextToken !== undefined && (type !== 'resume' || !validToken(nextToken) || token === nextToken)) ||
      (claim !== undefined && !validToken(claim)) ||
      !Number.isSafeInteger(attempt) ||
      attempt < 0
    )
      return post(id, invalid)
    const secret = nextToken ?? makeToken()
    const presented = type === 'resume' ? claimDigest(token) : undefined
    const successor = claimDigest(secret)
    for (let retry = 0; ; retry++) {
      const entry = await read(room(code))
      const time = now()
      if (!entry || entry.completed || entry.expiresAt <= time) return post(id, expired)
      const joining = type === 'join' && !entry.peer
      // Store only SHA-256 digests. A lost response can be retried with the
      // precommitted successor. The old token alone is immediately useless.
      const matches = stored => tokenEq(presented, stored) || (nextToken && tokenEq(successor, stored))
      let role
      if (type === 'join') {
        // Persist a random guest capability BEFORE sending join. If iOS loses
        // the reply, only the same secret can retry that already-consumed code.
        if (entry.host === id || (!joining && !tokenEq(claimDigest(claim), entry.peerClaim)))
          return post(id, expired)
        role = 'peer'
      } else if (matches(entry.hostToken)) role = 'host'
      else if (matches(entry.peerToken)) role = 'peer'
      else return post(id, expired)

      const other = role === 'host' ? entry.peer : entry.host
      const previous = entry[role + 'Attempt'] ?? 0
      if (!joining && previous && attempt <= previous)
        return post(id, { type: 'error', reason: 'superseded' })
      // Socket churn alone preserves the PC. A new page or a failed PC must
      // start a new negotiation, including new ICE credentials and E2EE keys.
      const restart = joining || (entry.peer && (!instance || instance !== entry[role + 'Instance']))
      const epoch = (entry.epoch ?? 0) + (restart ? 1 : 0)
      const rev = (entry.rev ?? 0) + 1
      // Only a successful first join starts a fresh, fixed recovery window.
      const expiresAt = joining ? time + 300 : entry.expiresAt
      try {
        const remove = restart ? ['offer', 'answer'] : []
        if (type === 'resume' && role === 'peer') remove.push('peerClaim')
        await atomic([
          {
            Update: {
              ...room(code),
              ConditionExpression:
                'hostToken = :host AND expiresAt > :time AND attribute_not_exists(completed) AND ' +
                (entry.rev === undefined ? 'attribute_not_exists(rev)' : 'rev = :prev'),
              UpdateExpression:
                'SET #role = :id, #token = :secret, #instance = :instance, #attempt = :attempt, ' +
                'expiresAt = :expiry, rev = :rev, #epoch = :epoch' +
                (joining && claim ? ', peerClaim = :claim' : '') +
                (remove.length ? ' REMOVE ' + remove.join(', ') : ''),
              ExpressionAttributeNames: {
                '#role': role,
                '#token': role + 'Token',
                '#instance': role + 'Instance',
                '#attempt': role + 'Attempt',
                '#epoch': 'epoch',
              },
              ExpressionAttributeValues: {
                ':host': entry.hostToken,
                ':time': time,
                ':id': id,
                ':secret': successor,
                ':instance': instance,
                ':attempt': attempt,
                ':expiry': expiresAt,
                ':rev': rev,
                ':epoch': epoch,
                ...(joining && claim ? { ':claim': claimDigest(claim) } : {}),
                ...(entry.rev === undefined ? {} : { ':prev': entry.rev }),
              },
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
      } catch (e) {
        // A concurrent join/resume changes rev. Re-read before deciding that
        // a ticket is expired or sending notifications to a superseded peer.
        if (
          e.name !== 'TransactionCanceledException' ||
          retry >= 4 ||
          !e.CancellationReasons?.some((r) =>
            ['ConditionalCheckFailed', 'TransactionConflict'].includes(r?.Code),
          )
        )
          throw e
        await delay(randomInt(5, 25) * (retry + 1))
        continue
      }
      if (!other) return post(id, { type: 'created', code, token: secret, expiresAt, rev })
      const state = { expiresAt, epoch, rev }
      const remote = await read(conn(other))
      // Only the owner receives its bearer token. Relay can arrive before
      // the binding reply, so clients also queue signals by epoch.
      const online =
        remote?.code === code &&
        remote.expiresAt > now() &&
        (await deliver(other, { type: 'joined', ...state }))
      await post(id, { type: online ? 'joined' : 'waiting', token: secret, ...state })
      if (!restart) {
        // Read after binding: an in-flight snapshot either precedes this
        // consistent read or is routed directly to the new socket.
        const latest = await read(room(code))
        const kind = role === 'host' ? 'answer' : 'offer'
        if (latest?.epoch === epoch && latest[role] === id && latest[kind])
          await post(id, { type: kind, sdp: latest[kind], epoch })
      }
      return
    }
  }

  async function leave(id, code) {
    // $disconnect may run before the last frame. Code only selects the row;
    // the API Gateway socket ID must still own its binding at deletion.
    code ??= (await read(conn(id)))?.code
    if (!validCode(code)) return
    try {
      // Return the actual deleted binding even if the other side just resumed.
      const { Attributes: old } = await db.send(
        new DeleteCommand({
          ...room(code),
          ConditionExpression: 'host = :id OR peer = :id',
          ExpressionAttributeValues: { ':id': id },
          ReturnValues: 'ALL_OLD',
        }),
      )
      const other = old.host === id ? old.peer : old.host
      if (other) await deliver(other, { type: 'left' })
    } catch (e) {
      if (e.name !== 'ConditionalCheckFailedException') throw e
    }
  }

  async function relay(id, data, signal) {
    // Completion and the last gathered description can race $disconnect.
    // Always check the role in the room, even with a client-supplied lookup.
    let code = data.code
    const finalFrame = (!signal || data.snapshot === true) && validCode(code)
    if (!finalFrame) {
      const sender = await read(conn(id))
      if (!sender?.code || sender.expiresAt <= now()) return post(id, expired)
      code = sender.code
    }
    const key = room(code)
    const entry = await read(key)
    if (entry?.completed) return
    if (!entry?.peer || entry.expiresAt <= now()) return post(id, expired)
    const role = entry.host === id ? 'host' : entry.peer === id ? 'peer' : null
    if (!role) return post(id, finalFrame ? expired : { type: 'error', reason: 'superseded' })
    const { epoch } = entry
    if (data.epoch !== undefined && data.epoch !== epoch) return
    if (entry[role + 'Instance'] && data.epoch === undefined) return post(id, invalid)
    const kind = role === 'host' ? 'offer' : 'answer'
    if (signal && signal.type !== 'ice' && signal.type !== kind) return post(id, invalid)
    // Keep at most one validated, gathered SDP per side in the existing TTL
    // room. This bridges non-overlapping sockets, never stores channel data,
    // and rejects stale writes after a rebind, restart, completion or leave.
    if (!signal || (data.snapshot === true && signal.type === kind)) {
      try {
        const { Attributes: latest } = await db.send(
          new UpdateCommand({
            ...key,
            ReturnValues: 'ALL_NEW',
            ConditionExpression:
              '#role = :id AND #epoch = :epoch AND expiresAt > :now AND attribute_not_exists(completed)' +
              // An earlier partial SDP must not overwrite more gathered ICE.
              (signal ? ' AND (attribute_not_exists(#kind) OR size(#kind) <= :length)' : ''),
            UpdateExpression: signal
              ? 'SET #kind = :sdp'
              : 'SET completed = :now REMOVE offer, answer, hostToken, peerToken, peerClaim',
            ExpressionAttributeNames: {
              '#role': role,
              '#epoch': 'epoch',
              ...(signal ? { '#kind': kind } : {}),
            },
            ExpressionAttributeValues: {
              ':id': id,
              ':epoch': epoch,
              ':now': now(),
              ...(signal ? { ':sdp': signal.sdp, ':length': signal.sdp.length } : {}),
            },
          }),
        )
        if (signal) await deliver(role === 'host' ? latest.peer : latest.host, { ...signal, epoch })
      } catch (e) {
        if (e.name !== 'ConditionalCheckFailedException') throw e
      }
      return
    }
    const target = role === 'host' ? entry.peer : entry.host
    if (data.epoch !== undefined || entry.hostInstance || entry.peerInstance) signal.epoch = epoch
    await deliver(target, signal)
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
      if (['create', 'join', 'resume'].includes(data.type) && data.transport !== 'cloudflare-turn')
        return post(id, { type: 'error', reason: 'relay' })
      if (data.instance !== undefined && !validToken(data.instance)) return post(id, invalid)
      if (data.type === 'create') return await create(id, data.instance ?? '')
      if (data.type === 'join' || data.type === 'resume') return await bind(id, data)
      if (data.type === 'complete') return await relay(id, data, null)
      if (data.type === 'leave') return await leave(id, data.code)
      const { type, sdp, candidate } = data
      let signal
      if (['offer', 'answer'].includes(type) && validSdp(sdp)) {
        signal = { type, sdp }
      } else if (type === 'ice' && validCandidate(candidate)) {
        signal = { type, candidate }
      } else return post(id, invalid)
      return await relay(id, data, signal)
    } catch (e) {
      if (e.name === 'TransactionCanceledException' && ['create', 'join', 'resume'].includes(data.type))
        return post(id, cancellation(data.type, e))
      if (e.name === 'GoneException') return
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
