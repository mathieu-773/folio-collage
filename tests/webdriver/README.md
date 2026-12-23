# WebDriver UI tests (Tauri)

Drives the real desktop app window through `tauri-driver` +
WebKitWebDriver — clicks, keys and DOM assertions in the actual
WebKitGTK webview, unlike the Chromium tests which can't see native
dialogs/drop or WebKitGTK quirks.

## Setup (Ubuntu)

```bash
sudo apt install webkit2gtk-driver   # provides WebKitWebDriver
cargo install tauri-driver --locked  # WebDriver proxy for Tauri apps
npm run build                        # frontend must be embedded
cargo build --release --manifest-path src-tauri/Cargo.toml
```

## Run

```bash
node tests/webdriver/smoke.mjs
# headless (CI / VM without display):
xvfb-run -a dbus-run-session node tests/webdriver/smoke.mjs
```

Env overrides: `FOLIO_BIN` (app binary), `TAURI_DRIVER` (driver path),
`WD_PORT` (default 4444). On headless VMs WebKitGTK may also need
`WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1`,
`WEBKIT_DISABLE_DMABUF_RENDERER=1` and `GDK_BACKEND=x11`; if Mesa/EGL
lives outside system paths, point `LIBGL_DRIVERS_PATH` and
`__EGL_VENDOR_LIBRARY_DIRS` at it (otherwise the app aborts with
"EGL_BAD_PARAMETER").

Smoke coverage: launch + frames render, sample photos load, frame
select + n/m zoom, page lock blocks Smart Compose, Ctrl+E export
dialog opens (Export DPI field present) and Esc closes.
