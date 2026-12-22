// Browser I/O adapter. Session keys and per-stream counters stay in WASM.
const $ = (id) => document.getElementById(id)
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const TTL = [0, 30, 300, 3600]
const CONTROL = 0,
  MESSAGE = 1,
  FILE = 2
const LIMIT = 64 * 1024 * 1024,
  CHUNK = 16 * 1024 - 32 - 16,
  READ_SIZE = 16 * CHUNK,
  HIGH_WATER = 512 * 1024
let current

// A pending ticket is a bearer secret. Never persist SDP, keys, counters
// or chat content in browser storage. Discard the ticket on encrypted ready.
const STORE = 'webim-session'
function randomId() {
  const bytes = crypto.getRandomValues(new Uint8Array(24))
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
}

function saveSession({ code, token, nextToken, claim, host, expiresAt, attempt }) {
  try {
    if (code && (token || claim))
      localStorage.setItem(STORE, JSON.stringify({ code, token, nextToken, claim, host, expiresAt, attempt }))
  } catch {}
}
function clearSession(s) {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE))
    if (!s || (saved?.code === s.code && saved.attempt <= s.attempt)) localStorage.removeItem(STORE)
  } catch {}
}

function stopTimers(s) {
  clearTimeout(s.timeout)
  clearTimeout(s.retry)
  clearTimeout(s.watch)
  clearInterval(s.clock)
  clearTimeout(s.lossTimer)
}

export function disconnect(reason = '') {
  const s = current
  if (!s) return
  // Only an explicit user cancellation should revoke a pending ticket.
  if (!reason && !s.ready) signal(s, { type: 'leave', code: s.code })
  current = null
  s.wakeUpload?.()
  clearTimeout(s.sending?.timer)
  s.sending = null
  if (reason !== 'superseded') clearSession(s)
  stopTimers(s)
  s.ws?.close()
  s.pc?.close()
  s.keys.free()
  clearInterval(s.expiryTimer)
  s.expiring.clear()
  $('expiry').value = '0'
  for (const url of s.urls) URL.revokeObjectURL(url)
  $('messages').replaceChildren()
  $('draft').value = ''
  s.notify('upload', '')
  s.notify('download', '')
  s.notify('network', reason === 'relay' ? 'relay_down' : 'disconnected')
  s.notify('idle', '')
  s.notify('error', reason === 'superseded' ? 'failed' : reason)
}

function pairing(s) {
  return current === s && !s.ready
}

// iOS may leave readyState OPEN on a dead TCP connection. Force a new
// binding on return, but retain the PC and in-memory keys if still viable.
function revive() {
  const s = current
  if (s?.ready) {
    sweep(s)
    return updateNetwork(s)
  }
  if (!s || !pairing(s) || document.hidden) return
  clearTimeout(s.watch)
  openSocket(s)
}
window.addEventListener('pageshow', (e) => {
  if (e.persisted) revive()
})
window.addEventListener('online', revive)
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    clearTimeout(current?.watch)
    // Relay gathering can outlast the foreground interval. Publish the
    // partial description with any candidates already gathered.
    if (current?.pc) publish(current, current.pc, true)
  } else revive()
})

function retry(s) {
  if (!pairing(s)) return
  s.notify('network', 'retrying')
  clearTimeout(s.timeout)
  clearTimeout(s.retry)
  clearTimeout(s.watch)
  s.ws?.close()
  s.ws = null
  s.retry = setTimeout(() => openSocket(s), Math.min(500 * 2 ** s.retries++, 8000))
}

function openSocket(s) {
  if (!pairing(s)) return
  clearTimeout(s.retry)
  clearTimeout(s.timeout)
  s.ws?.close()
  s.bound = false
  const ws = (s.ws = new WebSocket(s.url))
  const active = () => pairing(s) && s.ws === ws
  s.timeout = setTimeout(() => {
    if (active()) retry(s)
  }, 10000)
  ws.onopen = () => {
    if (!active()) return
    const instance = s.instance
    const transport = 'cloudflare-turn'
    if (!s.code) return signal(s, { type: 'create', instance, transport })
    // Persist before sending: losing the join acknowledgement must not
    // strand a guest with an already-consumed code after a page discard.
    // Write the successor before transmission. If iOS drops the ACK,
    // possession of that same successor proves this is the same retry.
    if (s.token && !s.nextToken) s.nextToken = randomId()
    const attempt = ++s.attempt
    saveSession(s)
    const auth = s.token ? { type: 'resume', token: s.token, nextToken: s.nextToken } : { type: 'join', claim: s.claim }
    // A discarded page has no ICE credentials. Never persist them in the ticket.
    if (s.token && s.iceServers?.length) auth.reuseIce = true
    signal(s, { ...auth, code: s.code, instance, attempt, transport })
  }
  ws.onclose = () => {
    if (active()) retry(s)
  }
  ws.onmessage = (event) => {
    // One queue across socket replacements. Old callbacks cannot close a
    // newer connection or feed ICE into the next negotiation.
    s.pending = s.pending
      .then(() => {
        if (active()) return receiveSignal(s, JSON.parse(event.data))
      })
      .catch(() => {
        if (active()) restart(s)
      })
  }
}

export function connect(keys, code, url, notify) {
  start(keys, code, url, notify, null)
}

export function resume_saved(keys, url, notify) {
  let saved
  try {
    saved = JSON.parse(localStorage.getItem(STORE))
  } catch {}
  if (
    !/^[A-HJ-NP-Z2-9]{8}$/.test(saved?.code) ||
    !/^[A-Za-z0-9_-]{32}$/.test(saved?.token || saved?.claim) ||
    typeof saved.host !== 'boolean' ||
    !Number.isSafeInteger(saved.attempt) || saved.attempt < 0 ||
    (saved.nextToken !== undefined && !/^[A-Za-z0-9_-]{32}$/.test(saved.nextToken)) ||
    !Number.isSafeInteger(saved?.expiresAt) ||
    (saved.expiresAt + (saved.host ? 300 : 0)) * 1000 <= Date.now()
  ) {
    clearSession()
    keys.free()
    return false
  }
  notify('network', 'retrying')
  notify('pending', 'connecting')
  start(keys, saved.code, url, notify, saved)
  return true
}

function start(keys, code, url, notify, saved) {
  const s = (current = {
    keys,
    notify,
    host: saved ? saved.host : !code,
    code,
    token: saved?.token,
    nextToken: saved?.nextToken,
    expiresAt: saved?.expiresAt ?? Math.floor(Date.now() / 1000) + (code ? 300 : 20),
    attempt: saved?.attempt ?? 0,
    retries: 0,
    rev: 0,
    epoch: 0,
    pending: Promise.resolve(),
    early: [],
    urls: new Set(),
    expiring: new Map(),
  })
  try {
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname)
    if (!url) url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/signal'
    if (!local && !url.startsWith('wss://')) return disconnect('endpoint')
    s.url = url
    s.instance = randomId()
    if (!s.host && !s.token) s.claim = saved?.claim ?? randomId()
    s.clock = setInterval(() => tick(s), 1000)
    openSocket(s)
  } catch {
    disconnect('unavailable')
  }
}

function tick(s) {
  if (!pairing(s)) return
  const t = Math.ceil((s.expiresAt * 1000 - Date.now()) / 1000)
  if (t <= 0) {
    // A guest may have consumed the ticket just before the original
    // deadline while the host was away. Only the server knows that fact.
    if (s.host && s.token && !s.epoch && t > -300) {
      if (!s.checkingExpiry) {
        s.checkingExpiry = true
        s.notify('pending', 'connecting')
        if (s.bound) openSocket(s)
      }
      return
    }
    return disconnect(s.code ? 'expired' : 'unavailable')
  }
  if (s.host && !s.epoch)
    s.notify(
      'timer',
      (s.copied ? 'copied:' : 'copy:') + Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'),
    )
}

function signal(s, data) {
  if (s.ws?.readyState === WebSocket.OPEN) s.ws.send(JSON.stringify({ action: 'sendmessage', ...data }))
}

function resetPeer(s) {
  const old = s.pc
  s.pc = null
  old?.close()
  s.keys.renew()
  s.fingerprint = null
  s.sent = s.confirmed = false
}

function restart(s) {
  if (!pairing(s)) return
  clearTimeout(s.watch)
  resetPeer(s)
  s.instance = randomId()
  s.pending = Promise.resolve()
  retry(s)
}

async function receiveSignal(s, data) {
  if (data.type === 'error') {
    if (data.reason === 'relay') return disconnect('relay')
    if (data.reason === 'limited') return disconnect('limited')
    if (data.reason === 'server') return retry(s)
    // The other side may have confirmed and retired signaling just before
    // our resume. Only its authenticated ready frame can finish this chat.
    if (data.reason === 'expired' && s.sent && s.pc?.connectionState === 'connected') {
      clearTimeout(s.timeout)
      s.ws?.close()
      s.ws = null
      s.timeout = setTimeout(() => {
        if (pairing(s)) disconnect('failed')
      }, 10000)
      return
    }
    if (data.reason === 'superseded') return disconnect('superseded')
    return disconnect(s.checkingExpiry ? 'expired' : 'invalid')
  }
  if (data.type === 'left') return disconnect('left')
  if (['created', 'waiting', 'joined'].includes(data.type)) {
    // A rebind notification from the other side can overtake our own
    // acknowledgement. Keep the token even if the room revision is older.
    if (data.token) {
      s.token = data.token
      s.nextToken = s.claim = undefined
      if (data.rev < s.rev) saveSession(s)
    }
    if (data.rev < s.rev) return
    clearTimeout(s.timeout)
    clearTimeout(s.watch)
    // Only accept authenticated Cloudflare TURN entries. No static ICE
    // configuration or saved preference may relax this on resume.
    s.iceServers = cloudflareServers(data.reuseIce === true ? s.iceServers : data.iceServers)
    if (!s.iceServers.length) return relayFailed(s)
    s.notify('network', data.type === 'created' ? 'waiting' : 'relaying')
    s.bound = true
    s.retries = 0
    s.rev = data.rev ?? s.rev
    s.code = data.code || s.code
    s.expiresAt = data.expiresAt
    saveSession(s)
    if (data.type === 'created') {
      s.notify('waiting', s.code)
      return tick(s)
    }
    const waiting = data.type === 'waiting'
    s.notify('pending', waiting ? 'peer_wait' : 'securing')
    if (waiting && !data.epoch) return
    const epoch = data.epoch ?? 1
    if (s.pc && s.epoch !== epoch) resetPeer(s)
    s.epoch = epoch
    if (!s.pc) {
      try { setupPeer(s) } catch { return relayFailed(s) }
      if (!pairing(s)) return
      if (s.host) await describe(s, s.pc)
    } else publish(s, s.pc)
    if (!pairing(s) || !s.pc || !s.bound) return
    for (const frame of s.early.splice(0)) {
      if (frame.epoch > epoch) s.early.push(frame)
      else if ((frame.epoch ?? 1) === epoch) await applySignal(s, s.pc, frame)
    }
    if (!document.hidden && pairing(s) && s.bound) {
      // Waiting peers may have disjoint socket lifetimes. Poll for a
      // gathered description without tearing down the current handshake.
      s.watch = setTimeout(
        () => {
          if (!document.hidden && pairing(s)) waiting ? openSocket(s) : restart(s)
        },
        waiting ? 12000 : 45000,
      )
    }
    return
  }
  if (!['offer', 'answer', 'ice'].includes(data.type)) return
  if ((data.epoch ?? 1) < s.epoch) return
  if (!s.pc || !s.bound || data.epoch > s.epoch) {
    if (s.early.length < 128) s.early.push(data)
    return
  }
  await applySignal(s, s.pc, data)
}

async function applySignal(s, pc, data) {
  if (data.type === 'ice')
    return relayCandidate(data.candidate) ? addIce(pc, data.candidate) : relayFailed(s)
  if (!relaySdp(data.sdp)) return relayFailed(s)
  if (data.type !== (s.host ? 'answer' : 'offer')) return
  if (!pc.remoteDescription) {
    await pc.setRemoteDescription({ type: data.type, sdp: data.sdp })
    if (s.pc !== pc || !pairing(s)) return
    for (const line of data.sdp.split(/\r?\n/))
      if (line.startsWith('a=candidate:')) pc.seen.add(line.slice(2))
    for (const candidate of pc.queued) await addIce(pc, candidate)
    if (s.pc !== pc || !pairing(s)) return
    pc.queued.clear()
    if (!s.host) await describe(s, pc)
  } else {
    // A replayed description may contain candidates missed during the drop.
    // Applying a second answer in stable state would throw.
    for (const line of data.sdp.split(/\r?\n/))
      if (line.startsWith('a=candidate:')) await addIce(pc, line.slice(2))
  }
}

async function addIce(pc, candidate) {
  if (!pc.remoteDescription) {
    if (pc.queued.size < 128) pc.queued.add(candidate)
  } else if (pc.seen.size < 128 && !pc.seen.has(candidate)) {
    pc.seen.add(candidate)
    try {
      await pc.addIceCandidate({ candidate, sdpMLineIndex: 0 })
    } catch (error) {
      // One unusable candidate must not discard the other viable paths.
      if (error.name !== 'OperationError') throw error
    }
  }
}

async function describe(s, pc) {
  await pc.setLocalDescription()
  publish(s, pc)
}

function publish(s, pc, snapshot = false) {
  if (!pairing(s) || s.pc !== pc || !s.bound || !pc.localDescription) return
  const { type, sdp } = pc.localDescription
  if (!relaySdp(sdp)) return relayFailed(s)
  const gathered = snapshot || pc.iceGatheringState === 'complete'
  signal(s, { type, sdp, epoch: s.epoch, ...(gathered ? { snapshot: true, code: s.code } : {}) })
}

export async function copy(code) {
  const s = current
  if (!s || s.ready || code !== s.code) return
  try {
    await navigator.clipboard.writeText(code)
  } catch {
    if (pairing(s) && !s.epoch) s.notify('error', 'manual')
    return
  }
  if (pairing(s) && !s.epoch) {
    s.copied = true
    s.notify('error', '')
    tick(s)
  }
}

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

// Trickle and complete SDP snapshots must obey the same policy. Reject
// related-address fields that expose more than a redacted placeholder.
function relayCandidate(line) {
  const fields = line.trim().split(/\s+/)
  return fields[6] === 'typ' && fields[7] === 'relay' &&
    !/\braddr (?!0\.0\.0\.0(?: |$)|::(?: |$))/i.test(line) && !/\brport (?!0(?: |$))/i.test(line)
}
function relaySdp(sdp) {
  return sdp.split(/\r?\n/).every(line => !/^a=candidate:/i.test(line) || relayCandidate(line.slice(2)))
}

function relayFailed(s) {
  if (current !== s) return
  signal(s, { type: 'leave', code: s.code || undefined })
  disconnect('relay')
}

function setupPeer(s) {
  const pc = (s.pc = new RTCPeerConnection({ iceServers: s.iceServers, iceTransportPolicy: 'relay' }))
  if (pc.getConfiguration().iceTransportPolicy !== 'relay') return relayFailed(s)
  const active = () => current === s && s.pc === pc
  pc.queued = new Set()
  pc.seen = new Set()
  pc.onicecandidate = ({ candidate }) => {
    if (!active() || !s.bound || s.ready) return
    if (candidate?.candidate && !relayCandidate(candidate.candidate))
      return relayFailed(s)
    if (candidate?.candidate) signal(s, { type: 'ice', candidate: candidate.candidate, epoch: s.epoch })
  }
  pc.onicegatheringstatechange = () => {
    if (active() && pc.iceGatheringState === 'complete') {
      if (!/^a=candidate:.* typ relay\b/m.test(pc.localDescription?.sdp))
        return relayFailed(s)
      publish(s, pc, true)
    }
  }
  const lost = () => {
    if (!active()) return
    const failed = pc.connectionState === 'failed' || pc.iceConnectionState === 'failed'
    if (s.ready) disconnect(s.interrupted || failed ? 'lost' : 'left')
    else if (failed) relayFailed(s)
    else restart(s)
  }
  pc.onconnectionstatechange = () => {
    if (!active()) return
    if (['failed', 'closed'].includes(pc.connectionState)) return lost()
    if (s.ready) updateNetwork(s)
    else if (pc.connectionState === 'connected') s.notify('network', 'securing')
  }
  pc.oniceconnectionstatechange = () => {
    if (!active()) return
    if (pc.iceConnectionState === 'failed') return lost()
    if (s.ready) updateNetwork(s)
  }
  s.channels = ['control', 'message', 'file'].map((label, id) => {
    // crypto.rs reconstructs implicit nonces in delivery order. Keep ordered
    // delivery and leave maxRetransmits and maxPacketLifeTime unset for reliability.
    const channel = pc.createDataChannel(label, { negotiated: true, id, ordered: true })
    channel.binaryType = 'arraybuffer'
    channel.bufferedAmountLowThreshold = 128 * 1024
    channel.onclose = channel.onerror = lost
    channel.onopen = () => {
      if (!active()) return
      try {
        if (id === CONTROL) channel.send(s.keys.public_key())
        confirmKeys(s)
      } catch {
        disconnect('failed')
      }
    }
    channel.onmessage = ({ data }) => {
      if (!active()) return
      try {
        if (!(data instanceof ArrayBuffer) || data.byteLength > 16384) throw Error()
        if (id === CONTROL && !s.fingerprint) {
          s.fingerprint = s.keys.establish(new Uint8Array(data), s.host)
          return confirmKeys(s)
        }
        if (id === CONTROL) return receiveControl(s, decoder.decode(s.keys.open(id, new Uint8Array(data))))
        // Channels are independently ordered. A first payload may beat the
        // final control ACK, but never both authenticated confirmations.
        if (!s.ready || !s.localVerified || !s.peerVerified) throw Error()
        const plain = s.keys.open(id, new Uint8Array(data))
        if (id === MESSAGE) showText(decoder.decode(plain.subarray(1)), false, TTL[plain[0]])
        else receiveFile(s, plain)
      } catch {
        disconnect('auth')
      }
    }
    return channel
  })
}

function receiveControl(s, text) {
  if (text === 'ready' && !s.confirmed) {
    s.confirmed = true
    return confirmKeys(s)
  }
  if (!s.ready) throw Error()
  if (text === 'verified' && !s.peerVerified) {
    s.peerVerified = true
    return updateVerification(s)
  }
  if (text === 'verified-ack' && s.localVerified && s.peerVerified && !s.unlocked) {
    s.unlocked = true
    return s.notify('verification', 'unlocked')
  }
  // Receipt IDs travel only inside authenticated file and control frames.
  // Ignore a late receipt after timeout. It cannot confirm a later file.
  if (s.unlocked && /^file-received:[A-Za-z0-9_-]{32}$/.test(text)) {
    const upload = s.sending
    if (!upload?.timer || text !== 'file-received:' + upload.receipt) return
    clearTimeout(upload.timer)
    showFile(s, upload.file, upload.file.name, true, upload.ttl)
    s.sending = null
    return s.notify('upload', '')
  }
  // Reject duplicates, out-of-order confirmations and unknown commands.
  throw Error()
}

// Only the encrypted, ordered control channel carries confirmation. The
// safety code is compared out of band and never sent to the signaling API.
export function confirm_safety() {
  const s = current
  if (!s?.ready || s.interrupted || s.localVerified) return
  try {
    send(s, CONTROL, encoder.encode('verified'))
    s.localVerified = true
    updateVerification(s)
  } catch {
    disconnect('failed')
  }
}

function updateVerification(s) {
  if (s.localVerified && s.peerVerified) {
    // Wait for the peer's ACK before sending on another channel. Otherwise
    // a message or file could overtake our own confirmation.
    send(s, CONTROL, encoder.encode('verified-ack'))
    s.notify('verification', 'both')
  } else s.notify('verification', s.localVerified ? 'local' : 'peer')
}

// A completed signaling socket closes normally. Only WebRTC reflects
// live chat connectivity. Keep verification and chat history on brief loss.
function updateNetwork(s) {
  const pc = s.pc
  const connected = pc.connectionState === 'connected' &&
    ['connected', 'completed'].includes(pc.iceConnectionState)
  s.interrupted = !connected
  s.notify('network', connected ? 'connected' : 'interrupted_link')
  if (connected) {
    clearTimeout(s.lossTimer)
    s.lossTimer = null
    s.wakeUpload?.()
  } else {
    s.lossTimer ??= setTimeout(() => {
      if (current === s && s.interrupted) disconnect('lost')
    }, 20000)
  }
}

function confirmKeys(s) {
  if (!s.fingerprint || s.channels.some((c) => c.readyState !== 'open')) return
  if (!s.sent) {
    send(s, CONTROL, encoder.encode('ready'))
    s.sent = true
  }
  if (s.confirmed && !s.ready) {
    stopTimers(s)
    clearSession(s)
    s.ready = true
    // Fresh for every handshake, never restored from the pairing ticket.
    s.localVerified = s.peerVerified = s.unlocked = false
    s.early = []
    signal(s, { type: 'complete', epoch: s.epoch, code: s.code })
    s.token = s.nextToken = s.claim = s.iceServers = undefined
    updateNetwork(s)
    s.notify('ready', s.fingerprint)
    s.ws?.close()
  }
}

function send(s, id, bytes) {
  const channel = s.channels[id]
  if (current !== s || channel.readyState !== 'open' || (id !== CONTROL && !s.unlocked)) throw Error()
  channel.send(s.keys.seal(id, bytes))
}

export function send_text() {
  const s = current,
    draft = $('draft')
  const text = draft.value.trim()
  if (!s?.unlocked || s.interrupted || !text) return
  if (s.channels[MESSAGE].bufferedAmount > 256 * 1024) return s.notify('error', 'busy')
  try {
    // The lifetime is authenticated inside the frame, never sent to signaling.
    const ttl = Number($('expiry').value)
    const bytes = encoder.encode(text)
    const payload = new Uint8Array(bytes.length + 1)
    payload[0] = TTL.indexOf(ttl)
    payload.set(bytes, 1)
    send(s, MESSAGE, payload)
    draft.value = ''
    s.notify('error', '')
    showText(text, true, ttl)
    draft.focus()
  } catch {
    disconnect('failed')
  }
}

// An open DataChannel can still buffer data during ICE loss. Wait before
// sealing the next frame so a pause never advances or replays a ratchet step.
function waitForUpload(s, channel) {
  if (current !== s || channel.readyState !== 'open') throw Error()
  return new Promise(resolve => {
    const wake = () => {
      channel.removeEventListener('bufferedamountlow', wake)
      channel.removeEventListener('close', wake)
      s.wakeUpload = null
      resolve()
    }
    s.wakeUpload = wake
    channel.addEventListener('close', wake)
    if (!s.interrupted) channel.addEventListener('bufferedamountlow', wake)
  })
}

function progress(s, direction, size) {
  let last = -1
  return (bytes) => {
    const percent = Math.floor((bytes * 100) / size)
    if (percent === last) return
    last = percent
    s.notify(direction, direction + ':' + percent + '%')
  }
}

export async function send_file() {
  const s = current,
    input = $('attachment'),
    file = input.files[0]
  input.value = ''
  if (!s?.unlocked || s.interrupted || !file || s.sending) return
  if (file.size > LIMIT) return s.notify('error', 'limit')
  s.notify('error', '')
  s.notify('upload', 'sending')
  try {
    const { name, size, type } = file
    const ttl = Number($('expiry').value)
    const channel = s.channels[FILE]
    const report = progress(s, 'upload', size)
    const receipt = randomId()
    const upload = (s.sending = { file, ttl, receipt })
    while (s.interrupted || channel.bufferedAmount > HIGH_WATER) await waitForUpload(s, channel)
    send(s, FILE, encoder.encode(JSON.stringify({ name, size, type, ttl, receipt })))
    // Batch disk reads only. Each ordered frame still advances its own
    // ratchet exactly once and has room for the 32-byte DH header and 16-byte tag.
    for (let offset = 0; offset < size; offset += READ_SIZE) {
      const batch = new Uint8Array(await file.slice(offset, offset + READ_SIZE).arrayBuffer())
      if (batch.length !== Math.min(size - offset, READ_SIZE)) throw Error()
      for (let i = 0; i < batch.length; i += CHUNK) {
        while (s.interrupted || channel.bufferedAmount > HIGH_WATER) await waitForUpload(s, channel)
        const part = batch.subarray(i, i + CHUNK)
        send(s, FILE, part)
        const queued = offset + i + part.length
        if (queued < size) report(queued)
      }
    }
    // Successful send() only means queued locally, including for empty files.
    s.notify('upload', 'awaiting_receipt')
    upload.timer = setTimeout(() => {
      if (current !== s || s.sending !== upload) return
      s.sending = null
      s.notify('upload', '')
      s.notify('error', 'unconfirmed')
    }, 60000)
  } catch {
    if (current === s) disconnect('interrupted')
  }
}

function receiveFile(s, bytes) {
  if (!s.incoming) {
    const { name, size, type, ttl, receipt } = JSON.parse(decoder.decode(bytes))
    if (
      !TTL.includes(ttl) ||
      (receipt !== undefined && (typeof receipt !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(receipt))) ||
      typeof name !== 'string' ||
      typeof type !== 'string' ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > LIMIT
    )
      throw Error()
    s.incoming = { name, size, type, ttl, receipt, parts: [], received: 0, report: progress(s, 'download', size) }
  } else {
    const f = s.incoming
    if (bytes.length !== Math.min(f.size - f.received, CHUNK)) throw Error()
    f.received += bytes.length
    f.parts.push(bytes)
  }
  const f = s.incoming
  if (f.received === f.size) {
    showFile(s, new Blob(f.parts, { type: f.type }), f.name, false, f.ttl)
    s.incoming = null
    s.notify('download', '')
    // Older senders do not request or understand receipts.
    if (f.receipt) send(s, CONTROL, encoder.encode('file-received:' + f.receipt))
  } else f.report(f.received)
}

// Never inject peer HTML or fetch external previews.
// Browser suspension delays callbacks. Sweep again before resuming chat.
// Downloads, screenshots and copies outside this page cannot be revoked.
function sweep(s) {
  const now = Date.now()
  for (const [node, { deadline, url }] of s.expiring) {
    if (deadline > now) continue
    node.remove()
    s.expiring.delete(node)
    if (url) {
      const video = node.querySelector('video')
      if (video) {
        video.pause()
        video.removeAttribute('src')
        video.load()
      }
      URL.revokeObjectURL(url)
      s.urls.delete(url)
    }
  }
  if (!s.expiring.size) {
    clearInterval(s.expiryTimer)
    s.expiryTimer = null
  }
}

function append(node, own, ttl, url) {
  if (!TTL.includes(ttl)) throw Error()
  if (ttl) {
    const s = current
    const duration = { 30: '30s', 300: '5m', 3600: '1h' }
    node.dataset.expiry = '◷ ' + duration[ttl]
    s.expiring.set(node, { deadline: Date.now() + ttl * 1000, url })
    s.expiryTimer ??= setInterval(() => sweep(s), 1000)
  }
  const log = $('messages')
  node.className = own ? 'bubble own' : 'bubble'
  log.append(node)
  log.scrollTop = log.scrollHeight
}
function showText(text, own, ttl) {
  let link
  try {
    link = new URL(text)
  } catch {}
  if (link && ['http:', 'https:'].includes(link.protocol) && !/\s/.test(text)) {
    const a = document.createElement('a')
    a.href = link.href
    a.target = '_blank'
    a.rel = 'noopener noreferrer'
    const title = document.createElement('b')
    title.textContent = '↗  ' + link.host
    a.append(title, link.href)
    append(a, own, ttl)
  } else {
    const p = document.createElement('div')
    p.textContent = text
    append(p, own, ttl)
  }
}

function showFile(s, file, name, own, ttl) {
  const image = /^image\/(png|jpeg|gif|webp|avif)$/.test(file.type)
  const video = /^video\/(mp4|webm|ogg)$/.test(file.type)
  const blob = image || video ? file : file.slice(0, file.size, 'application/octet-stream')
  const url = URL.createObjectURL(blob)
  s.urls.add(url)
  const box = document.createElement('div')
  if (image || video) {
    const preview = document.createElement(image ? 'img' : 'video')
    if (video) preview.controls = true
    preview.src = url
    preview.onload = preview.onloadedmetadata = () => {
      if (box === $('messages').lastElementChild) $('messages').scrollTop = $('messages').scrollHeight
    }
    box.append(preview)
  }
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.textContent = '↓  ' + name + ' · ' + Math.ceil(file.size / 1024) + ' KiB'
  box.append(a)
  append(box, own, ttl, url)
}
