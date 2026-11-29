// 这个页面运行在 Magpie 的沙箱 iframe 里。
// 规则：任何一步都不能抛出未接住的错误，否则 Magpie 会显示「此页面已停止工作」。
// 所以全部逻辑包在 async IIFE + try/catch 里，连 magpie 对象是否存在都先判断。

const $ = (id) => document.getElementById(id)
const setText = (id, text) => {
  const el = $(id)
  if (el) el.textContent = text
}
const fmtNum = (n) =>
  typeof n !== "number" ? "—" : n >= 1000000 ? (n / 1000000).toFixed(1) + "M" : n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n)

// 任何 bridge 调用都可能一直不返回，超时就当读不到，绝不让页面卡在「读取中…」
const withTimeout = (p, ms) =>
  Promise.race([
    Promise.resolve(p),
    new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms)),
  ])

// 「复制控制台网址」按钮——不依赖 magpie，先绑好，保证一定能用。
// 沙箱 iframe 里直接跳转会白屏，所以改成复制到剪贴板，让用户粘到浏览器地址栏。
const CONSOLE_URL = "http://127.0.0.1:8088/"
try {
  const btn = $("open-console")
  if (btn) {
    btn.addEventListener("click", async () => {
      let done = false
      // 现代剪贴板 API
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(CONSOLE_URL)
          done = true
        }
      } catch (e) {
        // 沙箱可能禁用剪贴板，走下面的降级
      }
      // 降级：临时 textarea + execCommand('copy')
      if (!done) {
        try {
          const ta = document.createElement("textarea")
          ta.value = CONSOLE_URL
          ta.style.position = "fixed"
          ta.style.opacity = "0"
          document.body.appendChild(ta)
          ta.select()
          done = document.execCommand("copy")
          document.body.removeChild(ta)
        } catch (e) {
          done = false
        }
      }
      setText("copy-tip", done
        ? "已复制网址，粘到浏览器地址栏打开就行。"
        : `复制被浏览器拦了，请手动选中这个网址：${CONSOLE_URL}`)
    })
  }
  setText("console-url", CONSOLE_URL)

  // 问号排查面板开关
  const helpBtn = $("help-toggle")
  const helpPanel = $("help-panel")
  if (helpBtn && helpPanel) {
    helpBtn.addEventListener("click", () => {
      try {
        const open = helpPanel.hidden
        helpPanel.hidden = !open
        helpBtn.textContent = open ? "×" : "?"
        helpBtn.setAttribute("aria-expanded", String(open))
      } catch (e) {
        // 忽略
      }
    })
  }
} catch (e) {
  // 忽略
}

;(async () => {
  try {
    // bridge.js 可能没加载成功，先判断对象在不在
    if (typeof magpie === "undefined") {
      setText("status-title", "页面环境未就绪")
      setText("status-detail", "请用 Magpie 打开本页；独立浏览器里读不到用量，但网关不受影响。")
      return
    }

    // 等 bridge 就绪（magpie.ready 可能是 Promise，也可能 undefined）
    try {
      if (magpie.ready && typeof magpie.ready.then === "function") {
        try { await withTimeout(magpie.ready, 4000) } catch (e) { /* 超时继续渲染 */ }
      }
    } catch (e) {
      // ready 失败也继续往下走，尽量渲染
    }

    // 今日用量：magpie 侧只给调用数/错误/token/费用等公开信息，读不到密钥。
    try {
      const s = await withTimeout(magpie.read("usage:summary", { period: "today" }), 6000)
      setText("calls", fmtNum(s.calls))
      setText("errors", fmtNum(s.errors))
      setText("tokens", fmtNum(s.tokens))
      setText("cost", typeof s.cost === "number" ? "$" + s.cost.toFixed(2) : "—")
      setText("status-title", "插件已连接")
      setText("status-detail", "网关地址 127.0.0.1:8088 · 账号状态请在控制台查看")
      const dot = $("dot")
      if (dot) dot.classList.add("ok")
      const top = (s.models || []).slice(0, 3).map((m) => m.model || m.id).filter(Boolean)
      if (top.length) setText("usage-note", "常用模型：" + top.join("、"))
    } catch (e) {
      setText("status-title", "读不到用量")
      setText("status-detail", "这不影响网关使用，去控制台看账号和请求日志即可。")
    }
  } catch (e) {
    // 兜底：任何意外都只写文案，绝不抛出
    try {
      setText("status-title", "页面初始化失败")
      setText("status-detail", "不影响网关使用，去控制台查看即可。")
    } catch (e2) {
      // 忽略
    }
  }
})()
