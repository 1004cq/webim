// Runs before compilation. Build variables are embedded in public WASM.
// Never include their values or parser errors in build logs.
const { WEBIM_SIGNAL_URL: endpoint, WEBIM_ICE_SERVERS: ice } = process.env
function fail(message) {
  console.error(message)
  process.exit(1)
}

try {
  const url = new URL(endpoint)
  if (
    !/^wss:\/\/[^/\s?#@]+\/[^\s?#]+$/.test(endpoint) ||
    url.pathname === '/' ||
    url.username ||
    url.password ||
    endpoint.includes('\\')
  )
    throw new Error()
} catch {
  fail('Set WEBIM_SIGNAL_URL to a wss:// endpoint with a stage and no credentials, query or fragment.')
}

if (ice) {
  try {
    const servers = JSON.parse(ice)
    if (!Array.isArray(servers)) throw new Error()
    for (const server of servers) {
      if (!server || Object.keys(server).some(key => key !== "urls")) throw new Error()
      const urls = Array.isArray(server.urls) ? server.urls : [server.urls]
      if (
        !urls.length ||
        !urls.every(
          (url) =>
            typeof url === 'string' &&
            /^(stun|stuns|turn|turns):[^/\s?#@]+(?:\?transport=(?:udp|tcp))?$/i.test(url),
        )
      ) {
        throw new Error()
      }
    }
  } catch {
    fail('WEBIM_ICE_SERVERS must be a JSON array of RTCIceServer objects with STUN or TURN URLs.')
  }
}
