"""Run locally by default. Pass --url explicitly to test an existing HTTPS site."""
import argparse
import hashlib
import json
import os
import time
from pathlib import Path
from urllib.parse import urlsplit

import yaml
from playwright.sync_api import sync_playwright, expect


def apply_local_headers(page, *, relay=True):
    if relay:
        # Provider simulation is confined to the browser test harness.
        # Verify the production configuration before redirecting the TURN
        # endpoint to an isolated, real coturn instance on loopback.
        page.add_init_script("""{
          let proto = WebSocket.prototype
          while (!Object.hasOwn(proto, 'onmessage')) proto = Object.getPrototypeOf(proto)
          const descriptor = Object.getOwnPropertyDescriptor(proto, 'onmessage')
          Object.defineProperty(proto, 'onmessage', {
            ...descriptor,
            set(handler) {
              descriptor.set.call(this, event => {
                const data = JSON.parse(event.data)
                if (data.type === 'waiting' && window.reuseRequested) {
                  data.reuseIce = true
                  window.reusedIce = true
                  delete data.iceServers
                } else if (['created', 'joined', 'waiting'].includes(data.type)) {
                  data.iceServers = [{
                    urls: ['stun:127.0.0.1', 'turn:turn.cloudflare.com.invalid:3478',
                           'turn:turn.cloudflare.com:3478?transport=udp'],
                    username: 'imlocal', credential: 'test-only'
                  }]
                }
                handler({data: JSON.stringify(data)})
              })
            }
          })
          window.RTCPeerConnection = class extends RTCPeerConnection {
            constructor(config) {
              if (config.iceTransportPolicy !== 'relay' || config.iceServers.length !== 1 ||
                  config.iceServers[0].urls.join() !== 'turn:turn.cloudflare.com:3478?transport=udp')
                throw Error('Unexpected RTC transport')
              super({...config, iceServers: [{...config.iceServers[0], urls: 'turn:127.0.0.1:3478'}]})
              window.pc = this
            }
          }
        }""")
    # Exercise Amplify's actual policy in the browser without deploying.
    config = yaml.safe_load((Path(__file__).resolve().parents[1] / "customHttp.yml").read_text())
    headers = {h["key"]: h["value"] for h in config["customHeaders"][0]["headers"]}

    def serve(route):
        response = route.fetch()
        route.fulfill(response=response, headers={**response.headers, **headers})

    # Chromium treats intercepted pages as public even on loopback.
    # Limit the test permission to our local origin so /signal can connect.
    if page.context.browser.browser_type.name == "chromium":
        page.context.grant_permissions(["local-network-access"], origin="http://127.0.0.1:3000")
    page.route("http://127.0.0.1:3000/**", serve)
    page.add_init_script("""document.addEventListener('securitypolicyviolation', event => {
        throw new Error('Unexpected CSP violation: ' + event.effectiveDirective)
    })""")


def wait_until(page, condition):
    # Playwright's wait_for_function uses eval inside the page. Poll the
    # browser from the test runner so CSP remains enforced for the app.
    deadline = time.monotonic() + 15
    while not page.evaluate(condition):
        if time.monotonic() >= deadline:
            raise AssertionError(f"Timed out waiting for {condition}")
        page.wait_for_timeout(50)


def confirm_codes(first, second):
    controls = ["#draft", ".compose button", "#attachment", "#expiry"]
    for page in [first, second]:
        page.wait_for_selector(".verification")
        expect(page.locator(".verification button")).to_be_enabled()
        expect(page.locator("#messages")).to_be_hidden()
        assert page.evaluate("document.body.scrollWidth <= innerWidth")
        for selector in controls:
            expect(page.locator(selector)).to_be_disabled()
    code = first.inner_text(".verification strong")
    assert len(code) == 19 and code == second.inner_text(".verification strong")

    first.click(".verification button")
    expect(first.locator(".verification button")).to_be_disabled()
    expect(second.locator(".verification [role=status]")).to_contain_text(
        "other person confirmed" if second.locator("html").get_attribute("lang") == "en" else "对方已确认"
    )
    for page in [first, second]:
        for selector in controls:
            expect(page.locator(selector)).to_be_disabled()

    # Simulate script-dispatched events to exercise the transport guard,
    # even when the native input and button prevent interaction.
    first.evaluate("""() => {
        const draft = document.querySelector('#draft')
        draft.value = 'blocked'
        draft.form.requestSubmit()
        draft.value = ''
        const files = new DataTransfer()
        files.items.add(new File(['blocked'], 'blocked.txt'))
        const input = document.querySelector('#attachment')
        input.files = files.files
        input.dispatchEvent(new Event('change', {bubbles:true}))
    }""")
    second.click(".verification button")
    for page in [first, second]:
        expect(page.locator(".verification")).to_be_hidden()
        expect(page.locator(".chat-head strong")).to_have_text(code)
        expect(page.locator(".bubble")).to_have_count(0)
        for selector in controls:
            expect(page.locator(selector)).to_be_enabled()
    return code


def choose_setting(page, selector):
    preferences = page.locator("header .preferences")
    expect(preferences).to_be_visible()
    expect(preferences.locator('[aria-pressed="true"]')).to_have_count(2)
    option = preferences.locator(selector)
    option.click()
    expect(option).to_have_attribute("aria-pressed", "true")
    expect(preferences.locator('[aria-pressed="true"]')).to_have_count(2)


def check_pairing_layout(page):
    expect(page.locator(".pair img")).to_have_count(0)
    wait_until(page, "document.querySelector('header .brand img')?.naturalWidth > 0")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    for selector in (".choices .primary", ".choices input", ".choices form button"):
        expect(page.locator(selector)).to_be_in_viewport(ratio=1)


def check_settings_layout(browser):
    for width, height in [(320, 568), (389, 651), (390, 844), (844, 390), (1200, 820)]:
        page = browser.new_page(viewport={"width": width, "height": height},
                                locale="zh-CN", reduced_motion="reduce")
        apply_local_headers(page)
        page.goto("http://127.0.0.1:3000")
        preferences = page.locator("header .preferences")
        expect(preferences.locator("button")).to_have_count(5)
        check_pairing_layout(page)
        for option in preferences.locator("button").all():
            box = option.bounding_box()
            assert box["x"] >= 0 and box["x"] + box["width"] <= width
            assert box["width"] >= 44 and box["height"] >= 44
        choose_setting(page, 'button[lang="en"]')
        choose_setting(page, 'button[data-mode="dark"]')
        expect(page.locator("dialog[open]")).to_have_count(0)
        page.reload()
        expect(preferences.locator('button[lang="en"]')).to_have_attribute("aria-pressed", "true")
        expect(preferences.locator('button[data-mode="dark"]')).to_have_attribute("aria-pressed", "true")
        check_pairing_layout(page)
        page.close()


def check_information(page, titles):
    links = page.locator("footer .info-links button")
    expect(links).to_have_text(titles)
    dialog = page.locator("#information")
    for index, title in enumerate(titles):
        links.nth(index).click()
        expect(dialog).to_be_visible()
        expect(dialog.locator("h2")).to_have_text(title)
        if index == 0:
            question = dialog.locator("details").first
            question.locator("summary").click()
            expect(question.locator("p")).to_be_visible()
        elif index == 1:
            expect(dialog).to_contain_text("Cloudflare")
        else:
            expect(dialog.locator("section").last).to_be_visible()
        assert dialog.locator(".info-body").evaluate("el => el.scrollWidth <= el.clientWidth")
        dialog.locator("button").click()
        expect(dialog).to_be_hidden()


def check_startup_retry(browser):
    page = browser.new_page(locale="zh-CN")
    apply_local_headers(page)
    page.route("**/*.wasm", lambda route: route.abort())
    page.goto("http://127.0.0.1:3000")
    expect(page.get_by_role("link", name="重新加载")).to_be_visible()
    page.unroute("**/*.wasm")
    page.get_by_role("link", name="重新加载").click()
    expect(page.locator(".pair")).to_be_visible()
    expect(page.locator("#startup")).to_have_count(0)
    page.close()


def run(browser, site):
    url = site or "http://127.0.0.1:3000"
    origin = urlsplit(url)[:2]
    errors, signals, sockets, scripts = [], [], [], []

    def watch_socket(ws):
        sockets.append(urlsplit(ws.url).scheme)
        ws.on("framesent", lambda frame: signals.append(frame))

    def watch_request(request):
        if request.resource_type == "script":
            scripts.append(urlsplit(request.url)[:2])

    host = browser.new_page(locale="en-US", viewport={"width": 1240, "height": 800})
    guest = browser.new_page(locale="zh-CN", viewport={"width": 375, "height": 768})
    for page in [host, guest]:
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("websocket", watch_socket)
        page.on("request", watch_request)
        if not site:
            apply_local_headers(page)
        response = page.goto(url)
        assert response.ok and urlsplit(page.url)[:2] == origin
        assert "max-age=31536000" in response.headers.get("strict-transport-security", "")
        csp = response.headers.get("content-security-policy", "")
        assert "frame-ancestors 'none'" in csp and "script-src 'self'" in csp
        assert "'unsafe-inline'" not in csp and "'unsafe-eval'" not in csp
        assert response.headers.get("referrer-policy") == "no-referrer"
        assert response.headers.get("x-content-type-options") == "nosniff"
        assert response.headers.get("x-frame-options") == "DENY"
        expect(page.locator(".pair")).to_be_visible()
        assert page.evaluate("document.body.scrollWidth <= innerWidth")
        page.set_default_timeout(15000)

    expect(host.locator("h1")).to_have_text("Private chat")
    expect(guest.locator("h1")).to_have_text("私密聊天")
    check_information(host, ["FAQ", "Privacy Policy", "Disclaimer"])
    check_information(guest, ["常见问题", "隐私政策", "免责声明"])
    choose_setting(host, 'button[lang="zh-CN"]')
    host.reload()
    expect(host.locator("html")).to_have_attribute("lang", "zh-CN")
    host.emulate_media(color_scheme="dark")
    expect(host.locator("html")).to_have_attribute("data-theme", "dark")
    choose_setting(host, 'button[data-mode="light"]')
    host.reload()
    expect(host.locator("html")).to_have_attribute("data-theme", "light")
    choose_setting(host, 'button[data-mode="auto"]')
    expect(host.locator("html")).to_have_attribute("data-theme", "dark")
    choose_setting(guest, 'button[data-mode="dark"]')
    expect(guest.locator("html")).to_have_attribute("data-theme", "dark")
    choose_setting(guest, 'button[data-mode="light"]')
    host.click(".actions .primary")
    host.wait_for_selector(".ticket")
    code = host.inner_text(".ticket strong")
    expect(host.locator(".timer")).to_contain_text("后过期")
    choose_setting(host, 'button[lang="en"]')
    expect(host.locator(".timer")).to_contain_text("Expires in")
    expect(host.locator(".ticket strong")).to_have_text(code)
    guest.fill(".choices input", code.lower())
    guest.click(".actions form button")
    for page in [host, guest]:
        page.wait_for_selector(".chat")
    expect(guest.locator(".verification button")).to_have_text("已核对安全码")
    expect(host.locator(".verification button")).to_have_text("I’ve checked the safety code")
    safety = confirm_codes(host, guest)

    message = "<b>测试文本🔒</b>"
    host.fill("#draft", message)
    host.press("#draft", "Enter")
    guest.fill("#draft", "草稿")
    choose_setting(guest, 'button[data-mode="dark"]')
    expect(guest.locator("#draft")).to_have_value("草稿")
    choose_setting(guest, 'button[lang="en"]')
    guest.click(".help")
    help_dialog = guest.locator('dialog[aria-labelledby="help-title"]')
    help_dialog.get_by_role("button", name="Privacy Policy").click()
    expect(guest.locator("#info-title")).to_have_text("Privacy Policy")
    guest.keyboard.press("Escape")
    expect(guest.locator("#information")).to_be_hidden()
    expect(help_dialog).to_be_visible()
    help_dialog.locator(".primary").click()
    expect(guest.locator("#draft")).to_have_value("草稿")
    expect(guest.locator(".chat-head b")).to_have_text("Connected · Encrypted")
    expect(guest.locator(".bubble")).to_have_text(message)
    expect(guest.locator(".bubble *")).to_have_count(0)
    # A non-HTTP URL remains a text node, never a clickable link.
    host.fill("#draft", "javascript:void(0)")
    host.press("#draft", "Enter")
    expect(guest.locator(".bubble").last).to_have_text("javascript:void(0)")
    expect(guest.locator("a.bubble")).to_have_count(0)
    guest.fill("#draft", "收到，hello!")
    guest.press("#draft", "Enter")
    expect(host.locator(".bubble:not(.own)")).to_have_text("收到，hello!")
    guest.fill("#draft", "https://example.org/chat")
    guest.click(".compose button")
    expect(host.locator(".bubble b")).to_contain_text("example.org")

    data = os.urandom(2**21 + 17)
    host.evaluate("""() => {
        window.fileReads = 0
        const slice = File.prototype.slice
        File.prototype.slice = function(...args) {
            window.fileReads++
            return slice.apply(this, args)
        }
    }""")
    host.set_input_files("#attachment", {
        "name": "sample.bin", "mimeType": "application/octet-stream", "buffer": data,
    })
    # Exercise the actual browser download, including the filename and bytes.
    with guest.expect_download() as event:
        guest.locator("a[download]").click()
    download = event.value
    assert download.suggested_filename == "sample.bin"
    assert hashlib.sha256(download.path().read_bytes()).digest() == hashlib.sha256(data).digest()
    expect(host.locator("#attachment")).to_be_enabled()
    assert 0 < host.evaluate("window.fileReads") <= 10
    with guest.expect_download() as event:
        host.set_input_files("#attachment", {
            "name": "empty.txt", "mimeType": "text/plain", "buffer": b"",
        })
        guest.locator('a[download="empty.txt"]').click()
    assert event.value.path().stat().st_size == 0

    guest.set_input_files("#attachment", {
        "name": "screen.png", "mimeType": "image/png", "buffer": guest.screenshot(),
    })
    wait_until(host, "document.querySelector('.bubble img')?.naturalWidth > 0")
    expect(guest.locator("#attachment")).to_be_enabled()
    guest.evaluate("""async () => {
        const canvas = document.createElement('canvas')
        const ctx = canvas.getContext('2d')
        const recorder = new MediaRecorder(canvas.captureStream(10), {mimeType:'video/webm'})
        const clip = new Promise(resolve => recorder.ondataavailable = e => resolve(e.data))
        recorder.start()
        ctx.fillRect(0,0,100,100)
        await new Promise(resolve => setTimeout(resolve,300))
        recorder.stop()
        const files = new DataTransfer()
        files.items.add(new File([await clip],'clip.webm',{type:'video/webm'}))
        const input = document.getElementById('attachment')
        input.files = files.files
        input.dispatchEvent(new Event('change', {bubbles:true}))
    }""")
    wait_until(host, "document.querySelector('.bubble video')?.videoWidth > 0")
    # A missing WebSocket listener must not produce a vacuous pass.
    fields = {
        "create": {"instance"}, "join": {"code", "claim", "instance", "attempt"},
        "resume": {"code", "token", "nextToken", "instance", "attempt"},
        "offer": {"sdp", "epoch"}, "answer": {"sdp", "epoch"},
        "ice": {"candidate", "epoch"}, "complete": {"epoch", "code"},
    }
    frames = [json.loads(frame) for frame in signals]
    assert {"create", "join", "offer", "answer"} <= {f["type"] for f in frames}
    for frame in frames:
        assert frame["action"] == "sendmessage"
        if frame["type"] in ("create", "join", "resume"):
            assert frame.pop("transport") == "cloudflare-turn"
        if frame["type"] == "resume" and "reuseIce" in frame:
            assert frame.pop("reuseIce") is True
        for line in [frame.get("candidate", ""), *frame.get("sdp", "").splitlines()]:
            if line.startswith(("candidate:", "a=candidate:")):
                assert line.split()[6:8] == ["typ", "relay"]
        if frame["type"] in ("offer", "answer") and "snapshot" in frame:
            assert frame.pop("snapshot") is True
            assert frame.pop("code") == code
        assert set(frame) == {"action", "type"} | fields[frame["type"]]
    for private in (message, "收到，hello!", "https://example.org/chat", "sample.bin", "screen.png", "clip.webm", safety):
        assert not any(private in frame for frame in signals)

    # A click must still land when the draft loses focus in a short viewport.
    host.set_viewport_size({"width": 375, "height": 360})
    host.focus("#draft")
    expect(host.locator("#draft")).to_be_in_viewport(ratio=1)
    host.click(".chat-head button")
    for page in [host, guest]:
        page.wait_for_selector(".actions .primary")
        expect(page.locator(".bubble")).to_have_count(0)
    host.set_viewport_size({"width": 1240, "height": 800})
    expect(guest.locator(".error")).to_have_text("The other person disconnected.")
    guest.fill(".choices input", code)
    guest.click(".actions form button")
    expect(guest.locator(".error")).to_contain_text("already used", timeout=15000)
    choose_setting(guest, 'button[lang="zh-CN"]')
    expect(guest.locator(".error")).to_contain_text("已被使用", timeout=15000)
    # A fresh pairing gets fresh keys. Reload one live peer with unsent text.
    host.click(".actions .primary")
    host.wait_for_selector(".ticket")
    guest.fill(".choices input", host.inner_text(".ticket strong"))
    guest.click(".actions form button")
    for page in [host, guest]:
        page.wait_for_selector(".chat")
    assert safety != confirm_codes(guest, host)
    host.fill("#draft", "before refresh")
    host.press("#draft", "Enter")
    expect(guest.locator(".bubble")).to_have_text("before refresh")
    host.fill("#draft", "private draft")
    host.reload()
    for page in [host, guest]:
        page.wait_for_selector(".actions .primary")
        expect(page.locator(".bubble")).to_have_count(0)
        expect(page.locator("#draft")).to_have_value("")
    expect(guest.locator(".error")).to_have_text("对方已断开连接")
    assert scripts and all(source == origin for source in scripts)
    assert sockets and all(s == ("wss" if site else "ws") for s in sockets)
    assert not errors, errors


def check_relay(browser):
    def client(with_turn):
        page = browser.new_page(locale="en-US")
        apply_local_headers(page, relay=with_turn)
        page.goto("http://127.0.0.1:3000")
        expect(page.locator("#relay-only")).to_have_count(0)
        expect(page.locator(".transport")).to_contain_text("Not connected")
        return page

    host = client(False)
    host.click(".actions .primary")
    expect(host.locator("#pair-error")).to_contain_text("TURN unavailable")
    host.close()
    host, peer = client(True), client(True)
    host.click(".actions .primary")
    host.wait_for_selector(".ticket")
    expect(host.locator(".transport")).to_contain_text("Credentials ready")
    host.evaluate("""() => {
        const saved = JSON.parse(localStorage.getItem('webim-session'))
        saved.relayOnly = false
        localStorage.setItem('webim-session', JSON.stringify(saved))
    }""")
    host.reload()
    host.wait_for_selector(".ticket")
    peer.fill(".choices input", host.inner_text(".ticket strong"))
    peer.click(".actions form button")
    confirm_codes(host, peer)
    for page in [host, peer]:
        assert page.evaluate("""async () => {
          const stats = await pc.getStats()
          const pair = [...stats.values()].find(x => x.type === 'candidate-pair' && x.nominated)
          return pc.getConfiguration().iceTransportPolicy === 'relay' &&
            stats.get(pair.localCandidateId).candidateType === 'relay' &&
            stats.get(pair.remoteCandidateId).candidateType === 'relay'
        }""")
        expect(page.locator(".identity small")).to_contain_text("Cloudflare TURN · Verified")
    # Disconnect after metadata and one encrypted chunk, with the file
    # DataChannel still open. Hold encrypted receipts independently of ICE.
    host.evaluate("""() => {
        const send = RTCDataChannel.prototype.send
        window.framesSent = 0
        RTCDataChannel.prototype.send = function(bytes) {
            send.call(this, bytes)
            if (this.label === 'file' && ++framesSent === 2) {
                Object.defineProperty(pc, 'connectionState', {configurable:true, value:'disconnected'})
                pc.dispatchEvent(new Event('connectionstatechange'))
            }
        }
    }""")
    peer.evaluate("""() => {
        const send = RTCDataChannel.prototype.send
        window.receipts = []
        RTCDataChannel.prototype.send = function(bytes) {
            if (this.label === 'control') receipts.push(() => send.call(this, bytes))
            else send.call(this, bytes)
        }
    }""")
    payload = os.urandom(65536)
    host.set_input_files("#attachment", {
        "name": "pause.bin", "mimeType": "application/octet-stream", "buffer": payload,
    })
    expect(host.locator(".feedback label").first).to_contain_text("Transfer paused")
    expect(peer.locator(".feedback label").last).to_contain_text("Receiving")
    assert host.evaluate("framesSent") == 2
    expect(host.locator(".identity b")).to_have_text("Reconnecting…")
    expect(host.locator("#draft")).to_be_disabled()
    host.evaluate("delete pc.connectionState; pc.dispatchEvent(new Event('connectionstatechange'))")
    expect(host.locator(".identity b")).to_have_text("Connected · Encrypted")
    expect(host.locator("#draft")).to_be_enabled()
    with peer.expect_download() as event:
        peer.locator('a[download="pause.bin"]').click()
    assert event.value.path().read_bytes() == payload
    expect(host.locator(".feedback label").first).to_contain_text("Waiting for receipt")
    expect(host.locator(".bubble")).to_have_count(0)
    expect(host.locator("#attachment")).to_be_disabled()
    peer.evaluate("receipts.shift()()")
    expect(host.locator('a[download="pause.bin"]')).to_be_visible()
    expect(host.locator("#attachment")).to_be_enabled()

    # A timeout leaves delivery unknown. A late ACK must not confirm the
    # next file, even when both files are empty and share the same name.
    host.evaluate("""() => {
        const schedule = window.setTimeout
        window.setTimeout = (fn, ms, ...args) => {
            if (ms === 60000) window.expireReceipt = fn
            return schedule(fn, ms, ...args)
        }
    }""")
    empty = {"name": "empty.bin", "mimeType": "application/octet-stream", "buffer": b""}
    host.set_input_files("#attachment", empty)
    wait_until(peer, "receipts.length === 1")
    host.evaluate("expireReceipt()")
    expect(host.locator(".feedback [role=alert]")).to_contain_text("No file receipt")
    expect(host.locator("#attachment")).to_be_enabled()
    host.set_input_files("#attachment", empty)
    wait_until(peer, "receipts.length === 2")
    peer.evaluate("receipts.shift()()")
    peer.fill("#draft", "still connected")
    peer.press("#draft", "Enter")
    expect(host.locator(".bubble:not(.own)")).to_have_text("still connected")
    expect(host.locator('a[download="empty.bin"]')).to_have_count(0)
    expect(host.locator("#attachment")).to_be_disabled()
    peer.evaluate("receipts.shift()()")
    expect(host.locator('a[download="empty.bin"]')).to_have_count(1)
    expect(host.locator("#attachment")).to_be_enabled()
    host.close()
    peer.close()


def recovery(browser):
    """Use real WebRTC and local signaling. Simulate only browser lifecycle failures."""
    errors = []

    def mobile():
        page = browser.new_page(locale="en-US", viewport={"width": 390, "height": 844})
        page.set_default_timeout(15000)
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.add_init_script("""(() => {
            window.WebSocket = class extends WebSocket {
                constructor(url) {
                    super(url)
                    window.socket = this
                    if (window.suspended) this.close()
                    this.addEventListener('message', event => {
                        if (window.loseReply) {
                            event.stopImmediatePropagation()
                            window.lostReply = true
                        }
                    })
                }
                send(raw) {
                    const data = JSON.parse(raw)
                    if (data.snapshot) window.snapshot = data.type
                    if (data.type === 'resume') {
                        window.resumed = true
                        window.reuseRequested = data.reuseIce === true
                    }
                    super.send(raw)
                }
            }
            window.suspend = () => {
                window.suspended = true
                Object.defineProperty(document, 'hidden', {configurable:true, value:true})
                document.dispatchEvent(new Event('visibilitychange'))
                window.socket.close()
            }
            window.foreground = () => {
                window.suspended = false
                delete document.hidden
                document.dispatchEvent(new Event('visibilitychange'))
            }
            const send = RTCDataChannel.prototype.send
            RTCDataChannel.prototype.send = function(bytes) {
                if (window.holdReady && this.label === 'control' && bytes.byteLength !== 132) {
                    window.keyExchanged = true
                    return
                }
                return send.call(this, bytes)
            }
        })()""")
        apply_local_headers(page)
        page.goto("http://127.0.0.1:3000")
        page.wait_for_selector(".actions .primary")
        return page

    def start():
        host, guest = mobile(), mobile()
        host.click(".actions .primary")
        host.wait_for_selector(".ticket")
        guest.fill(".choices input", host.inner_text(".ticket strong"))
        return host, guest

    def verify(host, guest):
        for page in [host, guest]:
            page.wait_for_selector(".chat")
            assert page.evaluate("localStorage.getItem('webim-session') === null")
        confirm_codes(host, guest)
        guest.fill("#draft", "recovered")
        guest.press("#draft", "Enter")
        expect(host.locator(".bubble")).to_have_text("recovered")
        host.close()
        guest.close()
        assert not errors, errors

    # Delay the host's final control ACK while another channel delivers
    # the first message. Both users have confirmed, but only the host has
    # received its ACK. The guest must stay locked until its ACK arrives.
    host, guest = start()
    guest.click(".actions form button")
    for page in [host, guest]:
        page.wait_for_selector(".verification")
    host.evaluate("""() => {
        let controlCount = 0
        const send = RTCDataChannel.prototype.send
        RTCDataChannel.prototype.send = function(bytes) {
            if (this.label === 'control' && ++controlCount === 2) {
                window.releaseAck = () => send.call(this, bytes)
                return
            }
            return send.call(this, bytes)
        }
    }""")
    host.click(".verification button")
    guest.click(".verification button")
    host.fill("#draft", "first")
    host.press("#draft", "Enter")
    expect(guest.locator(".bubble")).to_have_count(1)
    expect(guest.locator("#draft")).to_be_disabled()
    expect(guest.locator(".bubble")).to_be_hidden()
    host.evaluate("releaseAck()")
    expect(guest.locator("#draft")).to_be_enabled()
    expect(guest.locator(".bubble")).to_have_text("first")
    host.close()
    guest.close()

    # Lifetime is an encrypted per-item setting. Simulate returning from
    # suspension after the deadline, without waiting 30 real seconds.
    host, guest = start()
    guest.click(".actions form button")
    confirm_codes(host, guest)
    host.select_option("#expiry", "30")
    host.fill("#draft", "temporary")
    host.press("#draft", "Enter")
    host.set_input_files("#attachment", {"name": "temporary.txt", "mimeType": "text/plain", "buffer": b"hello"})
    guest.fill("#draft", "kept")
    guest.press("#draft", "Enter")
    for page in [host, guest]:
        expect(page.locator(".bubble[data-expiry]")).to_have_count(2)
        expect(page.locator(".bubble")).to_have_count(3)
        page.evaluate("""() => {
          const now = Date.now()
          Date.now = () => now + 31000
          window.removed = []
          const revoke = URL.revokeObjectURL
          URL.revokeObjectURL = url => { removed.push(url); revoke.call(URL, url) }
          document.dispatchEvent(new Event('visibilitychange'))
        }""")
        expect(page.locator(".bubble")).to_have_text("kept")
        assert page.evaluate("removed.length === 1")
    host.close()
    guest.close()

    # Reload after the server committed rotation but its reply was lost.
    host, guest = start()
    host.evaluate("window.loseReply = true; foreground()")
    wait_until(host, "window.lostReply")
    host.reload()
    host.wait_for_selector(".ticket")
    guest.click(".actions form button")
    verify(host, guest)

    # No overlap between the offerer's and answerer's signaling sockets.
    # Reload the discarded host, switch twice, then finish the handshake.
    host, guest = start()
    host.evaluate("suspend()")
    wait_until(host, "socket.readyState === WebSocket.CLOSED")
    guest.click(".actions form button")
    expect(guest.locator(".waiting > p")).to_contain_text("Code accepted")
    guest.evaluate("suspend()")
    wait_until(guest, "socket.readyState === WebSocket.CLOSED")
    host.reload()
    wait_until(host, "window.snapshot === 'offer'")
    host.evaluate("suspend()")
    wait_until(host, "socket.readyState === WebSocket.CLOSED")
    guest.evaluate("foreground()")
    wait_until(guest, "window.snapshot === 'answer'")
    assert guest.evaluate("window.reusedIce === true")
    guest.evaluate("suspend()")
    wait_until(guest, "socket.readyState === WebSocket.CLOSED")
    host.evaluate("foreground()")
    verify(host, guest)

    # Discard after the server consumed the code but before the browser
    # received the response. A retry must recover only the original guest.
    host, guest = start()
    guest.evaluate("window.loseReply = true")
    guest.click(".actions form button")
    wait_until(guest, "window.lostReply")
    guest.reload()
    verify(host, guest)

    # The signaling socket can still report OPEN on return. A duplicate
    # joined must preserve an in-progress handshake. A reload must rekey.
    host, guest = start()
    for page in [host, guest]:
        page.evaluate("window.holdReady = true")
    guest.click(".actions form button")
    for page in [host, guest]:
        wait_until(page, "window.keyExchanged")
        page.evaluate("foreground()")
        wait_until(page, "window.resumed")
    host.evaluate("window.holdReady = false")
    guest.reload()
    verify(host, guest)


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--url", help="HTTPS origin of an already deployed WebIM site")
args = parser.parse_args()
if args.url is not None:
    target = urlsplit(args.url)
    if target.scheme != "https" or not target.hostname or target.username or target.password:
        parser.error("--url requires HTTPS without embedded credentials")

with sync_playwright() as pw:
    browser = pw.chromium.launch()
    if not args.url:
        check_startup_retry(browser)
        check_settings_layout(browser)
        check_relay(browser)
    run(browser, args.url)
    if not args.url:
        recovery(browser)
    browser.close()
    print("WebIM browser checks passed")
