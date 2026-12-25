// 只向当前 GeckoSession 登记本次主文档。宿主脚本始终在网页环境执行。
(() => {
  const nonce = Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-")
  browser.runtime.sendNativeMessage("webview", { nonce }).catch(() => {})
  const source = window.prompt("android.webkit.document", nonce)
  if (source) window.wrappedJSObject.eval(source)
})()
