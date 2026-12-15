// Browser I/O adapter. Session keys and per-stream counters stay in WASM.
const $ = (id) => document.getElementById(id)
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const CONTROL = 0,
  MESSAGE = 1,
  FILE = 2
const LIMIT = 64 * 1024 * 1024,
  CHUNK = 16 * 1024 - 16
let current

export function disconnect(reason = '') {
  const s = current
  if (!s) return
  current = null
  clearTimeout(s.timeout)
  clearInterval(s.clock)
  s.ws?.close()
  s.pc?.close()
  s.keys.free()
  for (const url of s.urls) URL.revokeObjectURL(url)
  $('messages').replaceChildren()
  $('draft').value = ''
  s.notify('upload', '')
  s.notify('download', '')
  s.notify('idle', '')
  s.notify('error', reason)
}
window.addEventListener('pagehide', () => disconnect())

export function connect(keys, code, url, ice, notify) {
  const s = (current = { keys, notify, host: !code, urls: [], candidates: [] })
  try {
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname)
    if (!url) url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/signal'
    if (!local && !url.startsWith('wss://')) return disconnect('endpoint')
    s.iceServers = ice
      ? JSON.parse(ice)
      : local
        ? []
        : [{ urls: 'stun:stun.kinesisvideo.us-east-1.amazonaws.com:443' }]
    const ws = (s.ws = new WebSocket(url))
    s.timeout = setTimeout(() => disconnect('unavailable'), 15000)
    ws.onopen = () => {
      if (current === s) signal(s, code ? { type: 'join', code } : { type: 'create' })
    }
    ws.onclose = () => {
      if (current === s && !s.ready && s.pc?.connectionState !== 'connected') disconnect('unavailable')
    }
    // Lambda invocations may race. Serialize SDP updates and queue early ICE.
    let pending = Promise.resolve()
    ws.onmessage = (event) => {
      pending = pending
        .then(() => {
          if (current === s && !s.ready) return receiveSignal(s, JSON.parse(event.data))
        })
        .catch(() => {
          if (current === s) disconnect('failed')
        })
    }
  } catch {
    disconnect('unavailable')
  }
}

function signal(s, data) {
  if (current === s && s.ws.readyState === WebSocket.OPEN)
    s.ws.send(JSON.stringify({ action: 'sendmessage', ...data }))
}

async function receiveSignal(s, data) {
  if (data.type === 'error') return disconnect(data.reason === 'server' ? 'unavailable' : 'invalid')
  if (data.type === 'left') {
    if (s.pc?.connectionState !== 'connected') disconnect('left')
    return
  }
  if (data.type === 'created') {
    clearTimeout(s.timeout)
    s.notify('waiting', data.code)
    const expiry = Date.now() + 300000
    const tick = () => {
      const t = Math.ceil((expiry - Date.now()) / 1000)
      if (t <= 0) return disconnect('expired')
      s.notify(
        'timer',
        (s.copied ? 'copied:' : 'copy:') + Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'),
      )
    }
    tick()
    s.clock = setInterval(tick, 1000)
    return
  }
  if (data.type === 'ice') {
    // Only the application m-line is negotiated.
    const candidate = { candidate: data.candidate, sdpMLineIndex: 0 }
    if (!s.pc?.remoteDescription) s.candidates.push(candidate)
    else await s.pc.addIceCandidate(candidate)
    return
  }
  if (data.type === 'joined') {
    clearTimeout(s.timeout)
    clearInterval(s.clock)
    s.timeout = setTimeout(() => disconnect('failed'), 45000)
    s.notify('pending', 'securing')
    setupPeer(s)
    if (s.host) await describe(s)
    return
  }
  if (data.type !== (s.host ? 'answer' : 'offer')) throw Error()
  await s.pc.setRemoteDescription(data)
  for (const candidate of s.candidates) await s.pc.addIceCandidate(candidate)
  s.candidates = []
  if (!s.host) await describe(s)
}

async function describe(s) {
  await s.pc.setLocalDescription()
  const { type, sdp } = s.pc.localDescription
  signal(s, { type, sdp })
}

export async function copy(code) {
  const s = current
  try {
    await navigator.clipboard.writeText(code)
    s.copied = true
    if (s === current) s.notify('timer', 'copied')
  } catch {
    if (s === current) s.notify('error', 'manual')
  }
}

function setupPeer(s) {
  const pc = (s.pc = new RTCPeerConnection({ iceServers: s.iceServers }))
  pc.onicecandidate = ({ candidate }) => {
    if (candidate?.candidate) signal(s, { type: 'ice', candidate: candidate.candidate })
  }
  pc.onconnectionstatechange = () => {
    if (current === s && ['failed', 'closed'].includes(pc.connectionState)) disconnect('left')
  }
  s.channels = ['control', 'message', 'file'].map((label, id) => {
    // crypto.rs reconstructs implicit nonces in delivery order. Keep ordered
    // delivery and leave maxRetransmits and maxPacketLifeTime unset for reliability.
    const channel = pc.createDataChannel(label, { negotiated: true, id, ordered: true })
    channel.binaryType = 'arraybuffer'
    channel.bufferedAmountLowThreshold = 128 * 1024
    channel.onclose = channel.onerror = () => {
      if (current === s) disconnect('left')
    }
    channel.onopen = () => {
      if (current !== s) return
      try {
        if (id === CONTROL) channel.send(s.keys.public_key())
        confirmKeys(s)
      } catch {
        disconnect('failed')
      }
    }
    channel.onmessage = ({ data }) => {
      if (current !== s) return
      try {
        if (!(data instanceof ArrayBuffer) || data.byteLength > 16384) throw Error()
        if (id === CONTROL && !s.fingerprint) {
          s.fingerprint = s.keys.establish(new Uint8Array(data), s.host)
          return confirmKeys(s)
        }
        const plain = s.keys.open(id, new Uint8Array(data))
        if (id === CONTROL) {
          if (decoder.decode(plain) !== 'ready' || s.confirmed) throw Error()
          s.confirmed = true
          confirmKeys(s)
        } else if (id === MESSAGE) {
          showText(decoder.decode(plain), false)
        } else receiveFile(s, plain)
      } catch {
        disconnect('auth')
      }
    }
    return channel
  })
}

function confirmKeys(s) {
  if (!s.fingerprint || s.channels.some((c) => c.readyState !== 'open')) return
  if (!s.sent) {
    send(s, CONTROL, encoder.encode('ready'))
    s.sent = true
  }
  if (s.confirmed && !s.ready) {
    clearTimeout(s.timeout)
    s.ready = true
    s.notify('ready', s.fingerprint)
    s.ws.close()
  }
}

function send(s, id, bytes) {
  const channel = s.channels[id]
  if (current !== s || channel.readyState !== 'open') throw Error()
  channel.send(s.keys.seal(id, bytes))
}

export function send_text() {
  const s = current,
    draft = $('draft')
  const text = draft.value.trim()
  if (!s?.ready || !text) return
  if (s.channels[MESSAGE].bufferedAmount > 256 * 1024) return s.notify('error', 'busy')
  try {
    send(s, MESSAGE, encoder.encode(text))
    draft.value = ''
    s.notify('error', '')
    showText(text, true)
    draft.focus()
  } catch {
    disconnect('failed')
  }
}

async function writable(channel) {
  if (channel.bufferedAmount <= 512 * 1024) return
  await new Promise((resolve, reject) => {
    const done = () => {
      channel.removeEventListener('bufferedamountlow', done)
      channel.removeEventListener('close', done)
      channel.readyState === 'open' ? resolve() : reject()
    }
    channel.addEventListener('bufferedamountlow', done)
    channel.addEventListener('close', done)
  })
}

export async function send_file() {
  const s = current,
    input = $('attachment'),
    file = input.files[0]
  input.value = ''
  if (!s?.ready || !file || s.sending) return
  if (file.size > LIMIT) return s.notify('error', 'limit')
  s.sending = true
  s.notify('error', '')
  s.notify('upload', 'sending')
  try {
    const { name, size, type } = file
    await writable(s.channels[FILE])
    send(s, FILE, encoder.encode(JSON.stringify({ name, size, type })))
    for (let offset = 0; offset < size; offset += CHUNK) {
      await writable(s.channels[FILE])
      const part = await file.slice(offset, offset + CHUNK).arrayBuffer()
      send(s, FILE, new Uint8Array(part))
      s.notify('upload', 'upload:' + Math.floor((Math.min(size, offset + CHUNK) * 100) / size) + '%')
    }
    showFile(s, file, name, true)
    s.notify('upload', '')
    s.sending = false
  } catch {
    if (current === s) disconnect('interrupted')
  }
}

function receiveFile(s, bytes) {
  if (!s.incoming) {
    const { name, size, type } = JSON.parse(decoder.decode(bytes))
    if (
      typeof name !== 'string' ||
      typeof type !== 'string' ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > LIMIT
    )
      throw Error()
    s.incoming = { name, size, type, parts: [], received: 0 }
  } else {
    const f = s.incoming
    if (bytes.length !== Math.min(f.size - f.received, CHUNK)) throw Error()
    f.received += bytes.length
    f.parts.push(bytes)
  }
  const f = s.incoming
  if (f.received === f.size) {
    showFile(s, new Blob(f.parts, { type: f.type }), f.name, false)
    s.incoming = null
    s.notify('download', '')
  } else s.notify('download', 'download:' + Math.floor((f.received * 100) / f.size) + '%')
}

// Never inject peer HTML or fetch external previews.
function append(node, own) {
  const log = $('messages')
  node.className = own ? 'bubble own' : 'bubble'
  log.append(node)
  log.scrollTop = log.scrollHeight
}
function showText(text, own) {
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
    append(a, own)
  } else {
    const p = document.createElement('div')
    p.textContent = text
    append(p, own)
  }
}

function showFile(s, file, name, own) {
  const image = /^image\/(png|jpeg|gif|webp|avif)$/.test(file.type)
  const video = /^video\/(mp4|webm|ogg)$/.test(file.type)
  const blob = image || video ? file : file.slice(0, file.size, 'application/octet-stream')
  const url = URL.createObjectURL(blob)
  s.urls.push(url)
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
  append(box, own)
}
