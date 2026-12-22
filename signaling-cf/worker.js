// webim signaling on Cloudflare: one Durable Object serializes all rooms.
// Protocol-compatible with the previous AWS Lambda/DynamoDB service:
// create / join / resume / leave / complete / offer / answer / ice,
// one-time 8-char codes, resume tokens, epochs, gathered-SDP snapshots.
// Only updated browsers and rooms using mandatory Cloudflare TURN may pair.
const transport = 'cloudflare-turn'
const relayError = { type: 'error', reason: 'relay' }

function cloudflareServers(list) {
  if (!Array.isArray(list)) return []
  const allowed = /^turns?:turn\.cloudflare\.com(?::(?:53|80|443|3478|5349))?(?:\?transport=(?:udp|tcp))?$/i
  return list.flatMap(server => {
    if (typeof server?.username !== 'string' || !server.username.trim() ||
        typeof server.credential !== 'string' || !server.credential.trim()) return []
    const urls = [server.urls].flat().filter(url => typeof url === 'string' && allowed.test(url))
    return urls.length ? [{ urls, username: server.username, credential: server.credential }] : []
  })
}

const codeLength = 8
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const invalid = { type: 'error', reason: 'invalid' }
const expired = { type: 'error', reason: 'expired' }
const now = () => Math.floor(Date.now() / 1000)

function randomInt(max) {
  const buf = new Uint32Array(1)
  const limit = Math.floor(0x100000000 / max) * max
  do crypto.getRandomValues(buf)
  while (buf[0] >= limit)
  return buf[0] % max
}
const makeCode = () =>
  Array.from({ length: codeLength }, () => alphabet[randomInt(alphabet.length)]).join('')
const validCode = (code) =>
  typeof code === 'string' && code.length === codeLength && [...code].every((c) => alphabet.includes(c))
const makeToken = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(24))
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}
const validToken = (token) => typeof token === 'string' && /^[A-Za-z0-9_-]{32}$/.test(token)
async function claimDigest(claim) {
  if (!claim) return undefined
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(claim))
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
    .slice(0, 32)
}
const tokenEq = (a, b) => {
  if (!validToken(a) || !validToken(b)) return false
  let diff = 0
  for (let i = 0; i < 32; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

// --- SDP / candidate validation (ported from signaling/src/validation.js) ---
function port(value) {
  return /^\d{1,5}$/.test(value) && Number(value) > 0 && Number(value) <= 65535
}
function isIP(value) {
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(value))
    return value.split('.').every((part) => Number(part) <= 255)
  return value.includes(':') && /^[0-9a-f:]+$/i.test(value)
}
function address(value) {
  if (isIP(value)) return true
  return (
    value.length <= 253 &&
    /[a-z]/i.test(value) &&
    value
      .replace(/\.$/, '')
      .split('.')
      .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  )
}
function validCandidate(value) {
  if (typeof value !== 'string' || value.length > 1024 || /[^ -~]/.test(value)) return false
  const fields = value.split(' ')
  if (fields.length < 8 || fields.length % 2 || fields.includes('')) return false
  const [foundation, component, transport, priority, host, number, typ, kind] = fields
  if (
    !/^candidate:[a-zA-Z0-9+/]{1,32}$/.test(foundation) ||
    component !== '1' ||
    !/^(udp|tcp)$/i.test(transport) ||
    !/^\d{1,10}$/.test(priority) ||
    Number(priority) < 1 ||
    Number(priority) > 0x7fffffff ||
    !address(host) ||
    !port(number) ||
    typ !== 'typ' ||
    kind !== 'relay'
  )
    return false
  const extensions = new Map()
  for (let i = 8; i < fields.length; i += 2) {
    const key = fields[i],
      val = fields[i + 1]
    if (!/^[a-z0-9-]+$/i.test(key) || extensions.has(key)) return false
    if (key === 'raddr' && !['0.0.0.0', '::'].includes(val)) return false
    if (key === 'rport' && val !== '0') return false
    extensions.set(key, val)
  }
  return transport.toLowerCase() === 'tcp'
    ? /^(active|passive|so)$/.test(extensions.get('tcptype'))
    : !extensions.has('tcptype')
}
function validSdp(value) {
  if (typeof value !== 'string' || value.length > 24 * 1024 || /[^\r\n -~]/.test(value)) return false
  const lines = value.split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  if (
    lines.length < 5 ||
    lines.length > 256 ||
    lines[0] !== 'v=0' ||
    !/^o=\S+ \d+ \d+ IN IP[46] \S+$/.test(lines[1]) ||
    !/^s=[ -~]{1,2046}$/.test(lines[2])
  )
    return false
  let media = false,
    timing = false
  for (const line of lines.slice(3)) {
    if (line.length > 2048 || !/^[a-z]=[ -~]+$/.test(line) || /^[vos]=/.test(line)) return false
    if (line.startsWith('t=')) {
      if (media || !/^t=\d+ \d+$/.test(line)) return false
      timing = true
    }
    if (line.startsWith('m=')) {
      const match = /^m=application (\d+) (?:UDP|TCP)\/DTLS\/SCTP webrtc-datachannel$/.exec(line)
      if (!timing || media || !match || !port(match[1])) return false
      media = true
    }
    if (line.startsWith('a=candidate:') && (!media || !validCandidate(line.slice(2)))) return false
  }
  return (
    media &&
    lines.some((line) => /^a=sctp-port:\d+$/.test(line) && port(line.slice(12))) &&
    lines.some((line) => /^a=ice-ufrag:[a-z0-9+/]{4,256}$/i.test(line)) &&
    lines.some((line) => /^a=ice-pwd:[a-z0-9+/]{22,256}$/i.test(line)) &&
    lines.some((line) => /^a=fingerprint:sha-256 (?:[a-f0-9]{2}:){31}[a-f0-9]{2}$/i.test(line))
  )
}

// --- Durable Object ---
export class Signaling {
  constructor(state, env) {
    this.state = state
    this.env = env
    this.turnConfigured = !!env.TURN_KEY_ID && !!env.TURN_KEY_API_TOKEN
    this.rooms = new Map()
    this.conns = new Map()
    this.creating = new Set()
    this.turnCache = null
    this.turnRequest = null
    this.budgets = new Map()
    this.turnUsage = { day: '', count: 0 }
    state.blockConcurrencyWhile(async () => {
      const saved = await state.storage.get(['rooms', 'conns', 'turnUsage', 'budgets'])
      const rooms = saved.get('rooms')
      // Migrate old rooms once. Keep large SDP pairs in separate records:
      // one global object would hit the storage value limit after a few rooms.
      if (rooms) {
        for (const [code, room] of Object.entries(rooms))
          await state.storage.put('room:' + code, room)
        await state.storage.delete('rooms')
      }
      for (const [key, room] of await state.storage.list({ prefix: 'room:' }))
        this.rooms.set(key.slice(5), room)
      this.budgets = new Map(Object.entries(saved.get('budgets') || {}))
      const conns = saved.get('conns')
      if (conns) this.conns = new Map(Object.entries(conns))
      const turnUsage = saved.get('turnUsage')
      if (turnUsage) this.turnUsage = turnUsage
      if (this.rooms.size || this.conns.size) await this.persist()
    })
  }

  // One global Durable Object serializes these fixed-window counters.
  allow(key, max, seconds) {
    const time = now()
    let counter = this.budgets.get(key)
    if (!counter || counter.until <= time) {
      if (!counter && this.budgets.size >= 512) return false
      counter = { count: 0, until: time + seconds }
      this.budgets.set(key, counter)
    }
    if (counter.count >= max) return false
    counter.count++
    return true
  }

  async alarm() {
    for (const ws of this.state.getWebSockets()) {
      const conn = this.conns.get(ws.deserializeAttachment()?.id)
      if (!conn || conn.expiresAt <= now()) ws.close(1008, 'expired')
    }
    await this.persist()
  }

  async persist(code, saveUsage = false) {
    const time = now()
    const remove = []
    for (const [key, entry] of this.rooms) {
      if (entry.expiresAt <= time) {
        this.rooms.delete(key)
        remove.push('room:' + key)
      }
    }
    for (const [id, conn] of this.conns)
      if (conn.expiresAt <= time) this.conns.delete(id)
    for (const [key, counter] of this.budgets)
      if (counter.until <= time) this.budgets.delete(key)
    const changes = { conns: Object.fromEntries(this.conns), budgets: Object.fromEntries(this.budgets) }
    if (saveUsage) changes.turnUsage = this.turnUsage
    if (code && this.rooms.has(code)) changes['room:' + code] = this.rooms.get(code)
    else if (code) remove.push('room:' + code)
    // No intervening await: Durable Object coalesces the binding and room writes.
    const storage = this.state.storage
    const pending = [storage.put(changes)]
    if (remove.length) pending.push(storage.delete([...new Set(remove)]))
    if (this.rooms.size || this.conns.size || this.budgets.size) {
      const next = Math.min(...Array.from(this.rooms.values(), r => r.expiresAt),
        ...Array.from(this.conns.values(), c => c.expiresAt),
        ...Array.from(this.budgets.values(), b => b.until))
      pending.push(storage.setAlarm(next * 1000))
    }
    await Promise.all(pending)
  }

  socket(id) {
    for (const ws of this.state.getWebSockets())
      if (ws.deserializeAttachment()?.id === id) return ws
    return null
  }
  post(id, event) {
    const ws = this.socket(id)
    if (!ws) return false
    try {
      ws.send(JSON.stringify(event))
      return true
    } catch {
      return false
    }
  }

  // One admission per room role, even on a shared cache hit. Authenticated
  // retries reuse that admission. Bound actual provider calls independently
  // because hibernation clears the credential cache, but not room ownership.
  reserveTurn(key) {
    if (!this.turnConfigured) return false
    const day = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
    if (this.turnUsage.day !== day) this.turnUsage = { day, count: 0 }
    const used = this.turnUsage[key] ?? 0
    if (used >= 200) return false
    this.turnUsage[key] = used + 1
    return true
  }

  async iceServers() {
    if (!this.turnConfigured) return []
    if (this.turnCache && this.turnCache.until > Date.now()) return this.turnCache.servers
    this.turnRequest ??= this.fetchTurn().finally(() => { this.turnRequest = null })
    return this.turnRequest
  }

  async fetchTurn() {
    if (!this.reserveTurn('fetches')) return []
    await this.state.storage.put('turnUsage', this.turnUsage)
    try {
      const res = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${this.env.TURN_KEY_ID}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          // Leave time for the signaling reply before the browser retries.
          signal: AbortSignal.timeout(3000),
          headers: {
            Authorization: `Bearer ${this.env.TURN_KEY_API_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ttl: 3600 }),
        },
      )
      if (!res.ok) return []
      const data = await res.json()
      const servers = cloudflareServers(data.iceServers)
      if (!servers.length) return []
      // Leave more than both five-minute pairing windows on the one-hour TTL.
      this.turnCache = { servers, until: Date.now() + 45 * 60 * 1000 }
      return servers
    } catch {
      return []
    }
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket')
      return new Response('expected websocket', { status: 426 })
    const ip = request.headers.get('CF-Connecting-IP')
    const ipHash = ip && await claimDigest(ip)
    if (!ipHash || this.conns.size >= 128 || this.state.getWebSockets().length >= 128 ||
        !this.allow('connect:' + ipHash, 40, 60))
      return new Response('Busy', { status: 429, headers: { 'Retry-After': '60' } })
    const pair = new WebSocketPair()
    const id = crypto.randomUUID()
    this.state.acceptWebSocket(pair[1])
    pair[1].serializeAttachment({ id })
    this.conns.set(id, { expiresAt: now() + 900, ipHash })
    await this.persist()
    return new Response(null, { status: 101, webSocket: pair[0] })
  }

  async webSocketMessage(ws, raw) {
    const { id } = ws.deserializeAttachment()
    const conn = this.conns.get(id)
    // Count malformed frames before parsing and preserve the budget on hibernation.
    const meta = ws.deserializeAttachment()
    if (!conn || conn.expiresAt <= now() || (meta.frames ?? 0) >= 192) {
      ws.close(1008, 'limit')
      return
    }
    ws.serializeAttachment({ ...meta, frames: (meta.frames ?? 0) + 1 })
    if (typeof raw !== 'string' || raw.length > 30000) return this.post(id, invalid)
    let data
    try {
      data = JSON.parse(raw)
    } catch {
      return this.post(id, invalid)
    }
    if (data?.action !== 'sendmessage') return this.post(id, invalid)
    if (data.instance !== undefined && !validToken(data.instance)) return this.post(id, invalid)
    if (['create', 'join', 'resume'].includes(data.type) && data.transport !== transport)
      return this.post(id, relayError)
    if (data.type === 'create') return this.create(id, data.instance ?? '')
    if (data.type === 'join' || data.type === 'resume') {
      if (!this.allow('bind:' + conn.ipHash, 40, 60) || (meta.binds ?? 0) >= 6)
        return this.post(id, { type: 'error', reason: 'limited' })
      ws.serializeAttachment({ ...ws.deserializeAttachment(), binds: (meta.binds ?? 0) + 1 })
      return this.bind(id, data)
    }
    if (data.type === 'complete') return this.relay(id, data, null)
    if (data.type === 'leave') return this.leave(id, data.code)
    const { type, sdp, candidate } = data
    let signal
    if (['offer', 'answer'].includes(type) && validSdp(sdp)) signal = { type, sdp }
    else if (type === 'ice' && validCandidate(candidate)) signal = { type, candidate }
    else return this.post(id, invalid)
    return this.relay(id, data, signal)
  }

  async webSocketClose(ws) {
    const { id } = ws.deserializeAttachment()
    this.conns.delete(id)
    await this.persist()
  }
  async webSocketError(ws) {
    return this.webSocketClose(ws)
  }

  idle(id) {
    const conn = this.conns.get(id)
    return conn && conn.expiresAt > now() && !conn.code && !this.creating.has(id)
  }

  async create(id, instance) {
    const token = makeToken()
    const hostToken = await claimDigest(token)
    if (!this.idle(id)) return this.post(id, invalid)
    const ipHash = this.conns.get(id)?.ipHash
    if (this.rooms.size >= 96 || (ipHash && !this.allow('create:' + ipHash, 30, 3600)))
      return this.post(id, { type: 'error', reason: 'limited' })
    if (!this.reserveTurn('count')) return this.post(id, relayError)
    // A second frame on this socket must not spend another grant while
    // the provider request is in flight. Never persist an in-flight lock.
    this.creating.add(id)
    let iceServers
    try {
      await this.state.storage.put('turnUsage', this.turnUsage)
      iceServers = await this.iceServers()
    } finally {
      this.creating.delete(id)
    }
    if (!iceServers.length) return this.post(id, relayError)
    // Recheck admission after waiting for the provider.
    if (!this.idle(id) || this.rooms.size >= 96) return this.post(id, invalid)
    const time = now()
    let code = makeCode()
    while (this.rooms.has(code) && this.rooms.get(code).expiresAt > time) code = makeCode()
    const expiresAt = time + 300
    this.rooms.set(code, {
      transport, code,
      host: id,
      hostToken,
      expiresAt,
      rev: 0,
      epoch: 0,
      hostInstance: instance,
      hostAttempt: 0,
    })
    this.conns.get(id).code = code
    await this.persist(code)
    if (this.rooms.get(code)?.host === id)
      this.post(id, { type: 'created', code, token, expiresAt, rev: 0, iceServers })
  }

  async bind(id, data) {
    const { code, type, token, nextToken, claim, instance = '', attempt = 0 } = data
    if (
      !validCode(code) ||
      (type === 'resume' && !validToken(token)) ||
      (nextToken !== undefined && (type !== 'resume' || !validToken(nextToken) || token === nextToken)) ||
      (claim !== undefined && !validToken(claim)) ||
      !Number.isSafeInteger(attempt) ||
      attempt < 0 ||
      !this.idle(id)
    )
      return this.post(id, invalid)
    // Hash before reading the room. No await between deciding who owns
    // this single-use code and recording the binding and recovery claim.
    const secret = nextToken ?? makeToken()
    const [digest, presented, successor] = await Promise.all([
      claimDigest(claim), claimDigest(type === 'resume' ? token : undefined), claimDigest(secret),
    ])
    if (!this.idle(id)) return this.post(id, invalid)
    const entry = this.rooms.get(code)
    const time = now()
    if (!entry || entry.transport !== transport || entry.completed || entry.expiresAt <= time) return this.post(id, expired)
    const joining = type === 'join' && !entry.peer
    // Store only SHA-256 digests. A lost response can be retried with the
    // precommitted successor. The old token alone is immediately useless.
    const matches = stored => tokenEq(presented, stored) || (nextToken && tokenEq(successor, stored))
    let role
    if (type === 'join') {
      if (entry.host === id || (!joining && !tokenEq(digest, entry.peerClaim)))
        return this.post(id, expired)
      role = 'peer'
    } else if (matches(entry.hostToken)) role = 'host'
    else if (matches(entry.peerToken)) role = 'peer'
    else return this.post(id, expired)

    const other = role === 'host' ? entry.peer : entry.host
    const previous = entry[role + 'Attempt'] ?? 0
    if (!joining && previous && attempt <= previous)
      return this.post(id, { type: 'error', reason: 'superseded' })
    // Only an authenticated, still-live page waiting alone can reuse its
    // credentials. New pages and notifications to the other side need a grant.
    const reuseIce = type === 'resume' && data.reuseIce === true && !!instance &&
      entry[role + 'Instance'] === instance && !this.conns.has(other) &&
      this.turnConfigured
    const restart = joining || (entry.peer && (!instance || instance !== entry[role + 'Instance']))
    const epoch = (entry.epoch ?? 0) + (restart ? 1 : 0)
    const rev = (entry.rev ?? 0) + 1
    const expiresAt = joining ? time + 300 : entry.expiresAt

    // Reserve before publishing the single-use claim. No await here: two
    // concurrent joins must never both acquire the guest grant.
    if (joining && !this.reserveTurn('count')) {
      this.rooms.delete(code)
      await this.persist(code)
      this.post(other, relayError)
      return this.post(id, relayError)
    }
    entry[role] = id
    entry[role + 'Token'] = successor
    if (type === 'resume' && role === 'peer') delete entry.peerClaim
    entry[role + 'Instance'] = instance
    entry[role + 'Attempt'] = attempt
    entry.expiresAt = expiresAt
    entry.rev = rev
    entry.epoch = epoch
    if (joining && digest) entry.peerClaim = digest
    if (restart) {
      delete entry.offer
      delete entry.answer
    }
    this.conns.get(id).code = code
    await this.persist(code, joining)

    const iceServers = reuseIce ? null : await this.iceServers()
    // A leave, replacement socket or completed handshake can win during TURN I/O.
    if (this.rooms.get(code) !== entry || entry.completed || entry[role] !== id) return
    if (!reuseIce && !iceServers.length) {
      // Joining consumes the code. Retire both bindings on a failed grant.
      if (entry.rev === rev) {
        this.rooms.delete(code)
        await this.persist(code)
        if (other) this.post(other, relayError)
      }
      return this.post(id, relayError)
    }
    const grant = reuseIce ? { reuseIce: true } : { iceServers }
    if (!other) return this.post(id, { type: 'created', code, token: secret, expiresAt, rev, ...grant })
    const state = { expiresAt, epoch, rev }
    const remote = this.conns.get(other)
    const online =
      !reuseIce && remote?.code === code &&
      remote.expiresAt > now() &&
      this.post(other, { type: 'joined', ...state, iceServers })
    this.post(id, { type: online ? 'joined' : 'waiting', token: secret, ...state, ...grant })
    if (!restart) {
      const kind = role === 'host' ? 'answer' : 'offer'
      const latest = this.rooms.get(code)
      if (latest?.epoch === epoch && latest[role] === id && latest[kind])
        this.post(id, { type: kind, sdp: latest[kind], epoch })
    }
  }

  async leave(id, code) {
    code ??= this.conns.get(id)?.code
    if (!validCode(code)) return
    const entry = this.rooms.get(code)
    if (!entry || (entry.host !== id && entry.peer !== id)) return
    this.rooms.delete(code)
    await this.persist(code)
    const other = entry.host === id ? entry.peer : entry.host
    if (other) this.post(other, { type: 'left' })
  }

  async relay(id, data, signal) {
    let code = data.code
    const finalFrame = (!signal || data.snapshot === true) && validCode(code)
    if (!finalFrame) {
      const sender = this.conns.get(id)
      if (!sender?.code || sender.expiresAt <= now()) return this.post(id, expired)
      code = sender.code
    }
    const entry = this.rooms.get(code)
    if (entry?.completed) return
    if (!entry?.peer || entry.transport !== transport || entry.expiresAt <= now()) return this.post(id, expired)
    const role = entry.host === id ? 'host' : entry.peer === id ? 'peer' : null
    if (!role) return this.post(id, finalFrame ? expired : { type: 'error', reason: 'superseded' })
    const { epoch } = entry
    if (data.epoch !== undefined && data.epoch !== epoch) return
    if (entry[role + 'Instance'] && data.epoch === undefined) return this.post(id, invalid)
    const kind = role === 'host' ? 'offer' : 'answer'
    if (signal && signal.type !== 'ice' && signal.type !== kind) return this.post(id, invalid)
    if (!signal || (data.snapshot === true && signal.type === kind)) {
      if (signal) {
        if (entry[kind] && entry[kind].length > signal.sdp.length) return
        entry[kind] = signal.sdp
        await this.persist(code)
        this.post(role === 'host' ? entry.peer : entry.host, { ...signal, epoch })
      } else {
        entry.completed = now()
        delete entry.offer
        delete entry.answer
        delete entry.hostToken
        delete entry.peerToken
        delete entry.peerClaim
        await this.persist(code)
      }
      return
    }
    const target = role === 'host' ? entry.peer : entry.host
    if (data.epoch !== undefined || entry.hostInstance || entry.peerInstance) signal.epoch = epoch
    this.post(target, signal)
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.pathname === '/signal' || url.pathname === '/signal/') {
      const origin = request.headers.get('Origin')
      if (origin && origin !== 'https://webim.cq.je')
        return new Response('forbidden origin', { status: 403 })
      const stub = env.SIGNALING.get(env.SIGNALING.idFromName('global'))
      return stub.fetch(request)
    }
    return new Response('not found', { status: 404 })
  },
}
