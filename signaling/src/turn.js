// The Lambda adapter and local Node server keep the long-lived Cloudflare
// secret server-side. Only authorized pairing replies can request a grant.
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

export function withTurn(post, env = process.env) {
  let cached, pending
  async function grant() {
    const { TURN_KEY_ID: id, TURN_KEY_API_TOKEN: token } = env
    if (!id || !token) return []
    try {
      const url = 'https://rtc.live.cloudflare.com/v1/turn/keys/' +
        encodeURIComponent(id) + '/credentials/generate-ice-servers'
      const response = await fetch(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 3600 }),
      })
      if (!response.ok) return []
      const servers = cloudflareServers((await response.json()).iceServers)
      if (servers.length) cached = { servers, until: Date.now() + 50 * 60 * 1000 }
      return servers
    } catch {
      return []
    }
  }
  return async (id, payload) => {
    if (!['created', 'joined', 'waiting'].includes(payload.type)) return post(id, payload)
    const iceServers = cached?.until > Date.now() ? cached.servers
      : await (pending ??= grant().finally(() => { pending = null }))
    return post(id, iceServers.length ? { ...payload, iceServers } : { type: 'error', reason: 'relay' })
  }
}
