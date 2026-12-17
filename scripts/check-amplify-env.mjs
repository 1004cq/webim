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

if (ice && ice !== '[]')
  fail('Remove WEBIM_ICE_SERVERS. Cloudflare TURN credentials must come from signaling.')
