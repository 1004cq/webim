"""Run locally by default. Pass --url explicitly to test an existing HTTPS site."""
import argparse
import hashlib
import json
import os
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright, expect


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
        response = page.goto(url)
        assert response.ok and urlsplit(page.url)[:2] == origin
        if site:
            assert "max-age=31536000" in response.headers.get("strict-transport-security", "")
            assert "frame-ancestors 'none'" in response.headers.get("content-security-policy", "")
            assert response.headers.get("referrer-policy") == "no-referrer"
            assert response.headers.get("x-content-type-options") == "nosniff"
        expect(page.locator(".pair")).to_be_visible()
        assert page.evaluate("document.body.scrollWidth <= innerWidth")
        page.set_default_timeout(15000)

    expect(host.locator("h1")).to_have_text("Private chat")
    expect(guest.locator("h1")).to_have_text("私密直连")
    host.click(".language")
    host.reload()
    expect(host.locator("html")).to_have_attribute("lang", "zh-CN")
    host.emulate_media(color_scheme="dark")
    expect(host.locator("html")).to_have_attribute("data-theme", "dark")
    host.click(".light")
    host.reload()
    expect(host.locator("html")).to_have_attribute("data-theme", "light")
    host.click(".auto")
    expect(host.locator("html")).to_have_attribute("data-theme", "dark")
    guest.click(".dark")
    expect(guest.locator("html")).to_have_attribute("data-theme", "dark")
    guest.click(".light")
    host.click(".actions .primary")
    host.wait_for_selector(".ticket")
    code = host.inner_text(".ticket strong")
    expect(host.locator(".timer")).to_contain_text("后过期")
    host.click(".language")
    expect(host.locator(".timer")).to_contain_text("Expires in")
    expect(host.locator(".ticket strong")).to_have_text(code)
    guest.fill(".actions input", code.lower())
    guest.click(".actions form button")
    for page in [host, guest]:
        page.wait_for_selector(".chat")
    safety = host.inner_text(".chat-head strong")
    assert len(safety) == 19 and safety == guest.inner_text(".chat-head strong")

    message = "<b>测试文本🔒</b>"
    host.fill("#draft", message)
    host.press("#draft", "Enter")
    guest.click(".dark")
    guest.fill("#draft", "草稿")
    guest.click(".language")
    expect(guest.locator("#draft")).to_have_value("草稿")
    expect(guest.locator(".chat-head b")).to_have_text("Encrypted chat")
    expect(guest.locator(".bubble")).to_have_text(message)
    guest.fill("#draft", "收到，hello!")
    guest.press("#draft", "Enter")
    expect(host.locator(".bubble:not(.own)")).to_have_text("收到，hello!")
    guest.fill("#draft", "https://example.org/chat")
    guest.click(".compose button")
    expect(host.locator(".bubble b")).to_contain_text("example.org")

    data = os.urandom(2**21 + 17)
    host.set_input_files("#attachment", {
        "name": "sample.bin", "mimeType": "application/octet-stream", "buffer": data,
    })
    # Exercise the actual browser download, including the filename and bytes.
    with guest.expect_download() as event:
        guest.locator("a[download]").click()
    download = event.value
    assert download.suggested_filename == "sample.bin"
    assert hashlib.sha256(download.path().read_bytes()).digest() == hashlib.sha256(data).digest()

    guest.set_input_files("#attachment", {
        "name": "screen.png", "mimeType": "image/png", "buffer": guest.screenshot(),
    })
    host.wait_for_function("document.querySelector('.bubble img')?.naturalWidth > 0")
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
    host.wait_for_function("document.querySelector('.bubble video')?.videoWidth > 0")
    # A missing WebSocket listener must not produce a vacuous pass.
    fields = {
        "create": {"instance"}, "join": {"code", "claim", "instance", "attempt"},
        "resume": {"code", "token", "instance", "attempt"},
        "offer": {"sdp", "epoch"}, "answer": {"sdp", "epoch"},
        "ice": {"candidate", "epoch"}, "complete": {"epoch", "code"},
    }
    frames = [json.loads(frame) for frame in signals]
    assert {"create", "join", "offer", "answer"} <= {f["type"] for f in frames}
    for frame in frames:
        assert frame["action"] == "sendmessage"
        if frame["type"] in ("offer", "answer") and "snapshot" in frame:
            assert frame.pop("snapshot") is True
            assert frame.pop("code") == code
        assert set(frame) == {"action", "type"} | fields[frame["type"]]
    for private in (message, "收到，hello!", "https://example.org/chat", "sample.bin", "screen.png", "clip.webm", safety):
        assert not any(private in frame for frame in signals)

    host.click(".chat-head button")
    for page in [host, guest]:
        page.wait_for_selector(".actions .primary")
        expect(page.locator(".bubble")).to_have_count(0)
    expect(guest.locator(".error")).to_have_text("The other person disconnected.")
    guest.fill(".actions input", code)
    guest.click(".actions form button")
    expect(guest.locator(".error")).to_contain_text("already used", timeout=15000)
    guest.click(".language")
    expect(guest.locator(".error")).to_contain_text("已被使用", timeout=15000)
    # A fresh pairing gets fresh keys. Reload one live peer with unsent text.
    host.click(".actions .primary")
    host.wait_for_selector(".ticket")
    guest.fill(".actions input", host.inner_text(".ticket strong"))
    guest.click(".actions form button")
    for page in [host, guest]:
        page.wait_for_selector(".chat")
    new_safety = host.inner_text(".chat-head strong")
    assert safety != new_safety == guest.inner_text(".chat-head strong")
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
                    if (data.type === 'resume') window.resumed = true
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
                if (window.holdReady && this.label === 'control' && bytes.byteLength !== 32) {
                    window.keyExchanged = true
                    return
                }
                return send.call(this, bytes)
            }
        })()""")
        page.goto("http://127.0.0.1:3000")
        page.wait_for_selector(".actions .primary")
        return page

    def start():
        host, guest = mobile(), mobile()
        host.click(".actions .primary")
        host.wait_for_selector(".ticket")
        guest.fill(".actions input", host.inner_text(".ticket strong"))
        return host, guest

    def verify(host, guest):
        for page in [host, guest]:
            page.wait_for_selector(".chat")
            assert page.evaluate("localStorage.getItem('webim-session') === null")
        assert host.inner_text(".chat-head strong") == guest.inner_text(".chat-head strong")
        guest.fill("#draft", "recovered")
        guest.press("#draft", "Enter")
        expect(host.locator(".bubble")).to_have_text("recovered")
        host.close()
        guest.close()
        assert not errors, errors

    # No overlap between the offerer's and answerer's signaling sockets.
    # Reload the discarded host, switch twice, then finish the handshake.
    host, guest = start()
    host.evaluate("suspend()")
    host.wait_for_function("socket.readyState === WebSocket.CLOSED")
    guest.click(".actions form button")
    expect(guest.locator(".waiting > p")).to_contain_text("Code accepted")
    guest.evaluate("suspend()")
    guest.wait_for_function("socket.readyState === WebSocket.CLOSED")
    host.reload()
    host.wait_for_function("window.snapshot === 'offer'")
    host.evaluate("suspend()")
    host.wait_for_function("socket.readyState === WebSocket.CLOSED")
    guest.evaluate("foreground()")
    guest.wait_for_function("window.snapshot === 'answer'")
    guest.evaluate("suspend()")
    guest.wait_for_function("socket.readyState === WebSocket.CLOSED")
    host.evaluate("foreground()")
    verify(host, guest)

    # Discard after the server consumed the code but before the browser
    # received the response. A retry must recover only the original guest.
    host, guest = start()
    guest.evaluate("window.loseReply = true")
    guest.click(".actions form button")
    guest.wait_for_function("window.lostReply")
    guest.reload()
    verify(host, guest)

    # The signaling socket can still report OPEN on return. A duplicate
    # joined must preserve an in-progress handshake. A reload must rekey.
    host, guest = start()
    for page in [host, guest]:
        page.evaluate("window.holdReady = true")
    guest.click(".actions form button")
    for page in [host, guest]:
        page.wait_for_function("window.keyExchanged")
        page.evaluate("foreground()")
        page.wait_for_function("window.resumed")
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
    run(browser, args.url)
    if not args.url:
        recovery(browser)
    browser.close()
    print("WebIM browser checks passed")
