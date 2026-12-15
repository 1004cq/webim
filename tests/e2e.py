"""Run against the local server with Python Playwright and its Chromium shell."""
import hashlib
import json
import os

from playwright.sync_api import sync_playwright, expect


def run(browser):
    errors, signals = [], []
    host = browser.new_page(locale="en-US", viewport={"width": 1240, "height": 800})
    guest = browser.new_page(locale="zh-CN", viewport={"width": 375, "height": 768})
    for page in [host, guest]:
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("websocket", lambda ws: ws.on("framesent", lambda frame: signals.append(frame)))
        page.goto("http://127.0.0.1:3000")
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
    guest.fill("#draft", "https://example.org/chat")
    guest.click(".compose button")
    expect(host.locator(".bubble b")).to_contain_text("example.org")

    data = os.urandom(2**21 + 17)
    host.set_input_files("#attachment", {
        "name": "sample.bin", "mimeType": "application/octet-stream", "buffer": data,
    })
    digest = guest.locator("a[download]").evaluate("""async a => {
        const data = await (await fetch(a.href)).arrayBuffer()
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data))
        return Array.from(digest, n => n.toString(16).padStart(2,'0')).join('')
    }""")
    assert digest == hashlib.sha256(data).hexdigest()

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
    assert all(json.loads(frame)["type"] in {"create","join","offer","answer","ice"} for frame in signals)
    assert not any(message in frame or "sample.bin" in frame for frame in signals)

    host.click(".chat-head button")
    for page in [host, guest]:
        page.wait_for_selector(".actions .primary")
        expect(page.locator(".bubble")).to_have_count(0)
    guest.fill(".actions input", code)
    guest.click(".actions form button")
    expect(guest.locator(".error")).to_contain_text("already used", timeout=15000)
    guest.click(".language")
    expect(guest.locator(".error")).to_contain_text("已被使用", timeout=15000)
    assert not errors, errors


with sync_playwright() as pw:
    browser = pw.chromium.launch()
    run(browser)
    browser.close()
    print("WebIM browser checks passed")
