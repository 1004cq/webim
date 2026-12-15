use leptos::prelude::*;

pub fn main() {
    console_error_panic_hook::set_once();
    mount_to_body(|| view! { <App /> })
}

#[component]
fn App() -> impl IntoView {
    view! {
        <div style="font-family: system-ui; padding: 2rem; max-width: 800px; margin: 0 auto;">
            <h1>"webim"</h1>
            <p>"端到端加密 Web 即时通信（开发中）"</p>
            <p>"无账号 · WebRTC DataChannel · 支持图片/视频"</p>
        </div>
    }
}
