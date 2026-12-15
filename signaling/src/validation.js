import { isIP } from 'node:net'

function port(value) {
  return /^\d{1,5}$/.test(value) && Number(value) > 0 && Number(value) <= 65535
}

// This application negotiates one SCTP component. Browsers can hide host IPs
// behind mDNS names. Accept DNS labels without resolving them on the server.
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

export function validCandidate(value) {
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
    !/^(host|srflx|prflx|relay)$/.test(kind)
  )
    return false

  const extensions = new Map()
  for (let i = 8; i < fields.length; i += 2) {
    const key = fields[i],
      val = fields[i + 1]
    if (!/^[a-z0-9-]+$/i.test(key) || extensions.has(key)) return false
    if (key === 'raddr' && !address(val)) return false
    // Privacy-preserving relay candidates can have raddr 0.0.0.0 rport 0.
    if (key === 'rport' && val !== '0' && !port(val)) return false
    extensions.set(key, val)
  }
  return transport.toLowerCase() === 'tcp'
    ? /^(active|passive|so)$/.test(extensions.get('tcptype'))
    : !extensions.has('tcptype')
}

// Bound work before parsing. Check the WebIM data-only envelope; the peer's
// WebRTC stack still performs full SDP negotiation and DTLS verification.
export function validSdp(value) {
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
