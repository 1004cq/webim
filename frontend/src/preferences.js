// Apply the stored theme before first paint. Storage may be disabled.
const systemTheme = matchMedia('(prefers-color-scheme: dark)')
const root = document.documentElement
function applyTheme(mode) {
  root.dataset.theme = mode === 'auto' ? (systemTheme.matches ? 'dark' : 'light') : mode
  root.dataset.mode = mode
}
let initialMode
try { initialMode = localStorage.getItem('webim.theme') } catch {}
applyTheme(['light','dark'].includes(initialMode) ? initialMode : 'auto')
systemTheme.addEventListener('change', () => {
  if (root.dataset.mode === 'auto') applyTheme('auto')
})
window.themeMode = () => root.dataset.mode
window.selectTheme = mode => {
  applyTheme(mode)
  try { localStorage.setItem('webim.theme', mode) } catch {}
}

let language
try { language = localStorage.getItem('webim.language') } catch {}
function applyLanguage(en) {
  root.lang = en ? 'en' : 'zh-CN'
  document.title = en ? 'webim · Private chat' : 'webim · 私密聊天'
}
applyLanguage(language ? language === 'en' : !/^zh(-|$)/i.test(navigator.language))
window.isEnglish = () => root.lang === 'en'
window.setEnglish = en => {
  applyLanguage(en)
  try { localStorage.setItem('webim.language', root.lang) } catch {}
}

// Offer a manual retry even if the WASM or its loader never arrives.
// Never auto-reload a slow connection or interrupt a recovered session.
setTimeout(() => {
  const retry = document.querySelector('#startup a')
  if (retry) retry.hidden = false
}, 10000)

// Safari can shrink only the visual viewport while the keyboard is open.
const viewport = window.visualViewport
function fitChat() {
  if (viewport.scale !== 1) return
  const height = viewport.height + 'px'
  const resized = root.style.getPropertyValue('--visible-height') !== height
  root.style.setProperty('--visible-height', height)
  root.style.setProperty('--visible-top', viewport.offsetTop + 'px')
  if (resized && document.activeElement?.id === 'draft') {
    const log = document.getElementById('messages')
    requestAnimationFrame(() => { log.scrollTop = log.scrollHeight })
  }
}
if (viewport) {
  viewport.addEventListener('resize', fitChat)
  viewport.addEventListener('scroll', fitChat)
  fitChat()
}
