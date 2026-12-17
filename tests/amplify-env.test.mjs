import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const script = fileURLToPath(new URL('../scripts/check-amplify-env.mjs', import.meta.url))
const endpoint = 'wss://example.execute-api.us-east-1.amazonaws.com/prod'
function check(url, ice = '') {
  const result = spawnSync(process.execPath, [script], {
    env: { WEBIM_SIGNAL_URL: url, WEBIM_ICE_SERVERS: ice },
    encoding: 'utf8',
  })
  assert.ifError(result.error)
  assert.doesNotMatch(result.stdout + result.stderr, /DO_NOT_LOG/)
  return result.status
}

test('accepts a staged WSS endpoint without static ICE configuration', () => {
  for (const ice of [
    '',
    '[]',
  ]) {
    assert.equal(check(endpoint, ice), 0)
  }
})

test('rejects missing stages, insecure URLs, credentials and malformed ICE without echoing inputs', () => {
  for (const url of [
    '',
    'ws://example.org/prod',
    'wss://example.org/',
    'wss://example.org',
    'wss://DO_NOT_LOG@example.org/prod',
    endpoint + '?token=DO_NOT_LOG',
    endpoint + '#DO_NOT_LOG',
  ]) {
    assert.equal(check(url), 1)
  }
  for (const ice of [
    '[{"urls":"stun:example.org:3478"}]',
    '[{"urls":["turns:example.org:443?transport=tcp","stun:example.org"]}]',
    'DO_NOT_LOG',
    'null',
    '{}',
    '[{}]',
    '[{"urls":[]}]',
    '[{"urls":"https://DO_NOT_LOG"}]',
    '[{"urls":"turns:example.org","credential":"DO_NOT_LOG"}]',
  ]) {
    assert.equal(check(endpoint, ice), 1)
  }
})
