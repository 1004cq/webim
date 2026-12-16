// Resolve Trunk's content hashes at build time. The browser only sees a
// static module import and a fixed WASM URL, never a user-controlled path.
import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = process.env.TRUNK_STAGING_DIR
const modules = readdirSync(dir).filter(name => /^webim-frontend(?:-[a-f0-9]+)?\.js$/.test(name))
if (modules.length !== 1) throw new Error('Expected one webim WASM module')
const js = modules[0]
const wasm = js.replace(/\.js$/, '_bg.wasm')
if (!existsSync(join(dir, wasm))) throw new Error('Missing matching WASM binary')

writeFileSync(join(dir, 'start-' + js), `import init from './${js}'
const startup = document.getElementById('startup')
try {
  await init({ module_or_path: new URL('./${wasm}', import.meta.url) })
  startup.remove()
} catch (error) {
  startup.querySelector('p[lang="en"]').textContent = 'Could not load webim.'
  startup.querySelector('p[lang="zh-CN"]').textContent = 'webim 加载失败。'
  startup.querySelector('a').hidden = false
  throw error
}
`)
