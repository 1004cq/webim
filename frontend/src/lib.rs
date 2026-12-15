mod crypto;

use crypto::Session;
use leptos::prelude::*;
use wasm_bindgen::prelude::*;

#[wasm_bindgen(module = "/src/webrtc.js")]
extern "C" {
    fn connect(keys: Session, code: &str, url: &str, ice: &str, notify: JsValue);
    fn disconnect();
    fn copy(code: &str);
    fn send_text();
    fn send_file();
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = window, js_name = selectTheme)]
    fn select_theme(mode: &str);
}

#[wasm_bindgen(start)]
pub fn main() {
    console_error_panic_hook::set_once();
    leptos::mount::mount_to_body(App);
}

#[component]
fn Icon(path: &'static str) -> impl IntoView {
    view! {<svg aria-hidden="true" viewBox="0 0 24 24"><path d=path/></svg>}
}
const LOCK: &str =
    "M6 10h12q2 0 2 2v8q0 2-2 2H6q-2 0-2-2v-8q0-2 2-2ZM7 10V7a5 5 0 0 1 10 0v3M12 15v2";
const ARROW: &str = "M4 12h16m-7-7 7 7-7 7";

#[component]
fn App() -> impl IntoView {
    let (phase, set_phase) = signal(String::from("idle"));
    let (info, set_info) = signal(String::new());
    let (error, set_error) = signal(String::new());
    let (timer, set_timer) = signal(String::new());
    let (code, set_code) = signal(String::new());
    let (upload, set_upload) = signal(String::new());
    let (download, set_download) = signal(String::new());
    let help = NodeRef::<leptos::html::Dialog>::new();
    let chatting = move || phase.get() == "ready";
    let waiting = move || phase.get() == "waiting";
    let start = move |ticket: String| {
        if phase.get_untracked() != "idle" {
            return;
        }
        let Ok(keys) = Session::fresh() else {
            set_error.set("浏览器安全随机数不可用".into());
            return;
        };
        set_error.set(String::new());
        set_phase.set("pending".into());
        set_info.set("正在连接信令服务…".into());
        let notify =
            Closure::<dyn Fn(String, String)>::new(move |event: String, data: String| match event
                .as_str()
            {
                "timer" => set_timer.set(data),
                "error" => set_error.set(data),
                "upload" => set_upload.set(data),
                "download" => set_download.set(data),
                _ => {
                    set_error.set(String::new());
                    set_info.set(data);
                    set_phase.set(event);
                }
            });
        connect(
            keys,
            &ticket,
            option_env!("WEBIM_SIGNAL_URL").unwrap_or(""),
            option_env!("WEBIM_ICE_SERVERS").unwrap_or(""),
            notify.into_js_value(),
        );
    };
    let join = move |ev: web_sys::SubmitEvent| {
        ev.prevent_default();
        let ticket = code
            .get_untracked()
            .split_whitespace()
            .collect::<String>()
            .to_ascii_uppercase();
        if ticket.len() != 8
            || !ticket
                .chars()
                .all(|c| "ABCDEFGHJKLMNPQRSTUVWXYZ23456789".contains(c))
        {
            set_error.set("请输入有效的 8 位连接码".into());
            return;
        }
        start(ticket);
    };
    let cancel = move |_| {
        disconnect();
        set_code.set(String::new());
    };
    view! {
        <header>
            <div class="brand">
                <svg viewBox="0 0 36 36" aria-hidden="true">
                    <path fill="currentColor" stroke="none" d="M2 11Q2 3 10 3H26Q34 3 34 11V22Q34 29 26 29H15L7 35V29Q2 28 2 22Z"/>
                    <path stroke="white" stroke-width="2.6" d="M10 13l4 8 4-7 4 7 4-8"/>
                </svg>"webim"
            </div>
            <div class="tools">
                <div class="themes" role="group" aria-label="外观模式">
                    <button class="light" title="浅色模式" aria-label="浅色模式" on:click=move |_| select_theme("light")>
                        <Icon path="M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>
                    </button>
                    <button class="dark" title="暗色模式" aria-label="暗色模式" on:click=move |_| select_theme("dark")>
                        <Icon path="M21 13A9 9 0 1 1 11 3a7.5 7.5 0 0 0 10 10Z"/>
                    </button>
                    <button class="auto" title="跟随系统" aria-label="跟随系统" on:click=move |_| select_theme("auto")>
                        <Icon path="M4 4h16q2 0 2 2v9q0 2-2 2H4q-2 0-2-2V6q0-2 2-2ZM12 17v4M8 21h8"/>
                    </button>
                </div>
            <button class="plain" aria-label="使用说明" on:click=move |_| {let _ = help.get().unwrap().show_modal();}>
                <Icon path="M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M9 9a3 3 0 1 1 5 2.2Q12 12 12 14M12 17v.1"/>
                "使用说明"
            </button>
            </div>
        </header>
        <main>
            <section class="pair" hidden=chatting>
                <div class="art">
                    <img src="connection.svg" alt=""/>
                    <h1>"私密直连"</h1>
                    <p>"无需注册，开启点对点加密聊天"</p>
                </div>
                <div class="actions">
                    <div hidden=move || phase.get() != "idle">
                        <h2>"建立连接"</h2>
                        <p>"创建连接码，或使用对方的连接码加入。"</p>
                        <button class="primary" on:click=move |_| start(String::new())>
                            <Icon path="M5 12h14M12 5v14"/>"创建连接码"
                        </button>
                        <div class="divider">"或"</div>
                        <form on:submit=join>
                            <input aria-label="连接码" autocomplete="off" placeholder="输入 8 位连接码" maxlength="12"
                                prop:value=code on:input=move |ev| {set_code.set(event_target_value(&ev));set_error.set(String::new());}/>
                            <button class="outline">"加入"<Icon path=ARROW/></button>
                        </form>
                    </div>
                    <div hidden=move || matches!(phase.get().as_str(),"idle"|"ready")>
                        <h2>{move || if waiting() {"等待对方加入"} else {"正在建立连接"}}</h2>
                        <p>{move || if waiting() {"请通过可信渠道将连接码发给对方。".into()} else {info.get()}}</p>
                        <div hidden=move || !waiting()>
                            <button class="ticket" on:click=move |_| copy(&info.get_untracked())>
                                <strong>{info}</strong><Icon path="M9 9h12v12H9zM15 5V3H3v12h2"/>
                            </button>
                            <p class="timer">{timer}</p>
                        </div>
                        <button class="outline cancel" on:click=cancel>"取消连接"</button>
                    </div>
                    <p class="error" role="alert">{error}</p>
                </div>
            </section>
            <section class="chat" hidden=move || !chatting()>
                <div class="chat-head">
                    <div><b><Icon path=LOCK/>"已加密连接"</b><small>"请与对方核对安全码 "<strong>{info}</strong></small></div>
                    <button class="outline" on:click=cancel>"断开连接"</button>
                </div>
                <div id="messages" role="log" aria-label="消息"></div>
                <div class="feedback" aria-live="polite"><span>{upload}</span><span>{download}</span><span>{error}</span></div>
                <form class="compose" on:submit=move |ev| { ev.prevent_default(); send_text(); }>
                    <label class="attach" title="发送文件">
                        <Icon path="M21 11 11 21A6 6 0 0 1 3 12L14 2a4 4 0 0 1 6 6L9 18a2 2 0 0 1-3-3L16 6"/>
                        <input id="attachment" type="file" aria-label="发送文件" on:change=move |_| send_file()
                            disabled=move || !upload.get().is_empty()/>
                    </label>
                    <input id="draft" autocomplete="off" aria-label="消息" placeholder="输入消息或链接" maxlength="4000"/>
                    <button aria-label="发送"><Icon path=ARROW/></button>
                </form>
            </section>
        </main>
        <footer><Icon path=LOCK/>"端到端加密"<i/>"一次性连接码"<i/>"无云端记录"</footer>
        <dialog node_ref=help>
            <h2>"使用说明"</h2>
            <ol>
                <li>"一方创建连接码，另一方在 5 分钟内输入并加入。每个码只能使用一次。"</li>
                <li>"连接后，通过电话等可信渠道核对双方安全码。若不一致，请立即断开。"</li>
                <li>"可发送文字、网址或最大 64 MiB 的文件。传输时请保持页面打开。"</li>
                <li>"断开或刷新会清空本页聊天。已下载的文件仍保留在设备上。"</li>
            </ol>
            <form method="dialog"><button class="primary">"知道了"</button></form>
        </dialog>
    }
}
