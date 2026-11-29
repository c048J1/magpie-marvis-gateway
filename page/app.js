await magpie.ready

const $ = (id) => document.getElementById(id)
const fmtNum = (n) =>
  typeof n !== "number" ? "—" : n >= 1000000 ? (n / 1000000).toFixed(1) + "M" : n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n)

// 今日用量：magpie 侧只给调用数/错误/token/费用等公开信息，读不到密钥。
try {
  const s = await magpie.read("usage:summary", { period: "today" })
  $("calls").textContent = fmtNum(s.calls)
  $("errors").textContent = fmtNum(s.errors)
  $("tokens").textContent = fmtNum(s.tokens)
  $("cost").textContent = typeof s.cost === "number" ? "$" + s.cost.toFixed(2) : "—"
  $("status-title").textContent = "插件已连接"
  $("status-detail").textContent = "网关地址 127.0.0.1:8088 · 账号状态请在控制台查看"
  $("dot").classList.add("ok")
  const top = (s.models || []).slice(0, 3).map((m) => m.model || m.id).filter(Boolean)
  if (top.length) $("usage-note").textContent = "常用模型：" + top.join("、")
} catch (e) {
  $("status-title").textContent = "读不到用量"
  $("status-detail").textContent = "这不影响网关使用，去控制台看账号和请求日志即可。"
}

// 沙箱页面不能 fetch 网关，但可以把自己跳转到控制台，由框架接管显示。
$("open-console").addEventListener("click", () => {
  window.location.href = "http://127.0.0.1:8088/"
})
