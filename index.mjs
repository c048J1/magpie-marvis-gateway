// Marvis 本地网关 → Magpie 中转插件
// 网关：http://127.0.0.1:8088（Python 标准库，兼容 OpenAI chat completions）
// 前置：机器上有一份网关项目（serve.py）+ Python 3.8+，具体看仓库 README。
// 插件加载时会探活网关，没起就自动后台拉起；别人机器上没装则静默跳过。

import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { homedir } from "node:os"
import { spawn, spawnSync } from "node:child_process"

// 插件自己所在的目录。ESM 下没有 __dirname，不能用 process.cwd()
// （Magpie 可能从别的工作目录加载插件），必须从 import.meta.url 反推。
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))

const PROVIDER = "marvis-proxy"
const BASE = "http://127.0.0.1:8088/v1"
const ROOT = "http://127.0.0.1:8088"

// ---------- 网关自启（仿 workbuddy 的 ensureDaemon 模式，通用版）----------
// 插件被 Magpie 加载时探活一次：网关健康就复用，否则后台拉起常驻进程。
// 别人机器上没网关/没 Python 时静默跳过，绝不影响插件其余功能。

// 探活：不只是 200，还要确认是咱们的网关（有 models + uskey），
// 防止 8088 被别的程序占了却误当成网关。
async function probeGateway(ms = 1200) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), ms)
  try {
    const res = await fetch(`${ROOT}/health`, { signal: ctrl.signal })
    if (!res.ok) return false
    const d = await res.json()
    return d?.ok === true && Array.isArray(d.models) && !!d.uskey
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

// 找网关项目目录：环境变量 > 插件目录附近 > 常见下载位置
function findGatewayDir() {
  const env = process.env.MARVIS_GATEWAY_DIR
  if (env && existsSync(join(env, "serve.py"))) return env
  const here = PLUGIN_DIR
  const guesses = [
    join(here, "_marvis_proxy", "Marvis-proxy-public-main"),
    join(here, "..", "_marvis_proxy", "Marvis-proxy-public-main"),
    join(here, "..", "..", "Marvis-proxy-public-main"),
    join(homedir(), "Downloads", "Marvis-proxy-public-main"),
    join(homedir(), "Downloads", "Marvis-proxy-public"),
    join(homedir(), "Documents", "Marvis-proxy-public-main"),
    join(homedir(), "marvis-proxy"),
  ]
  for (const g of guesses) if (existsSync(join(g, "serve.py"))) return g
  return null
}

// 找 Python：环境变量 > 常见安装路径（existsSync，不依赖 spawn）> PATH > py -3
function findPython() {
  const env = process.env.MARVIS_PYTHON
  if (env && existsSync(env)) return { bin: env, args: [] }
  // 官方安装包常见位置：C:\Python3xx、%LOCALAPPDATA%\Programs\Python\Python3xx
  const dirs = []
  for (const v of ["313", "312", "311", "310", "39", "314", "315"]) {
    dirs.push(`C:\\Python${v}\\pythonw.exe`, `C:\\Python${v}\\python.exe`)
    if (process.env.LOCALAPPDATA) dirs.push(join(process.env.LOCALAPPDATA, "Programs", "Python", `Python${v}`, "pythonw.exe"))
  }
  for (const p of dirs) if (existsSync(p)) return { bin: p, args: [] }
  for (const name of ["pythonw.exe", "python.exe", "pythonw", "python"]) {
    const r = spawnSync(name, ["-c", "import sys"], { windowsHide: true, timeout: 3000 })
    if (r.status === 0) return { bin: name, args: [] }
  }
  const py = spawnSync("py", ["-3", "-c", "import sys"], { windowsHide: true, timeout: 3000 })
  if (py.status === 0) return { bin: "py", args: ["-3"] }
  return null
}

let kickStarted = false
function ensureGateway() {
  if (kickStarted) return
  kickStarted = true
  ;(async () => {
    try {
      if (await probeGateway()) return // 网关健康，直接复用，不重复拉
    } catch {}
    const dir = findGatewayDir()
    const py = findPython()
    if (!dir || !py) return // 没装网关/Python：静默，Magpie 里会显示红字引导
    try {
      const child = spawn(py.bin, [...py.args, "serve.py"], {
        cwd: dir,
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
      })
      child.unref()
      // 拉起后短暂轮询等就绪（后台进行，不阻塞插件加载，最多 ~5 秒）
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 500))
        if (await probeGateway(600)) break
      }
    } catch {}
  })()
}

ensureGateway()

// 模型表来自网关 models.json。limit 用厂商公开规格，capabilities 决定工具/视觉/推理开关。
const MODELS = {
  "deepseek-v4-1-flash-261017": {
    name: "DeepSeek-V4.1-Flash-1017（视觉）",
    limit: { context: 1000000, output: 32000 },
    tool_call: true,
    reasoning: true,
    modalities: { input: ["text", "image"] },
  },
  "deepseek-v4-pro-external": {
    name: "DeepSeek-V4.1-Flash 防降级（视觉）",
    limit: { context: 1000000, output: 32000 },
    tool_call: true,
    reasoning: true,
    modalities: { input: ["text", "image"] },
  },
  "deepseek-v4-flash-202605": {
    name: "DeepSeek-V4-Flash-202605（视觉）",
    limit: { context: 1000000, output: 32000 },
    tool_call: true,
    reasoning: true,
    modalities: { input: ["text", "image"] },
  },
  "deepseek-v4-flash-ga-260731": {
    name: "DeepSeek-V4-Flash-GA-0731（纯文本）",
    limit: { context: 1000000, output: 32000 },
    tool_call: true,
    reasoning: true,
  },
  hy3: {
    name: "HY3（纯文本）",
    limit: { context: 192000, output: 32000 },
    tool_call: true,
  },
  "HY-Vision-2.0-instruct": {
    name: "HY-Vision-2.0（视觉）",
    limit: { context: 44000, output: 4096 },
    modalities: { input: ["text", "image"] },
  },
  "marvis-vision": {
    name: "HY-Vision-2.0 · marvis-vision 别名",
    limit: { context: 44000, output: 4096 },
    modalities: { input: ["text", "image"] },
  },
}

export const MarvisLocalGatewayPlugin = async () => {
  return {
  // 声明供应商与它自带的模型。用 ??= 以免覆盖用户在 plugins.json 里的配置。
  config: async (cfg) => {
    cfg.provider ??= {}
    cfg.provider[PROVIDER] ??= {
      name: "Marvis 本地网关",
      npm: "@ai-sdk/openai-compatible",
      api: BASE,
      models: MODELS,
    }
  },

  auth: {
    provider: PROVIDER,
    // 网关本机免鉴权（keys 库为空时不校验）；这里用一个占位 key 让账号能挂上，
    // 填什么都能用，留空也行——真正管账户的是网关控制台里的 QQ 登录。
    methods: [
      {
        type: "api",
        label: "Marvis 本地网关（密钥随意，可留空）",
        placeholder: "local",
      },
    ],
    async loader(getAuth) {
      const auth = await getAuth()
      return {
        baseURL: BASE,
        async fetch(input, init) {
          const headers = new Headers(init?.headers || {})
          // 网关默认不校验 key；若用户后来在网关里开了 key，就把账号里的 key 带上。
          if (auth?.key) headers.set("authorization", `Bearer ${auth.key}`)
          return fetch(input, { ...init, headers })
        },
      }
    },
    // Magpie 自己的钩子：把网关侧的钱包余额、账号状态、今日请求显示在账号卡片和额度页。
    // 网关 /admin/* 在 admin_token 为空时本机免鉴权。
    async usage() {
      try {
        const [hRes, wRes, uRes] = await Promise.all([
          fetch(`${ROOT}/health`),
          fetch(`${ROOT}/admin/wallet`),
          fetch(`${ROOT}/admin/usage?days=1`),
        ])
        if (!hRes.ok) throw new Error(`health ${hRes.status}`)
        const h = await hRes.json()
        const w = wRes.ok ? await wRes.json() : null
        const u = uRes.ok ? await uRes.json() : null

        const active = h?.accounts?.active ?? 0
        const cooling = h?.accounts?.cooling ?? 0
        const expired = h?.accounts?.expired ?? 0
        const req = u?.total?.requests ?? 0

        // 没账号就是 red error：Magpie 会把这行标红，替代 windows 显示。
        // 不设 signIn —— 那是给真正走登录流程的供应商用的，咱这账号 key 随便填，
        // 标了会误导用户去 Magpie 里重新登录（其实要去网关控制台加 QQ 号）。
        const error = active
          ? ""
          : "网关还没登录账号：打开控制台用手机 QQ 登录一次（微信不行）"

        const fmt = (n) =>
          n >= 100000000 ? (n / 100000000).toFixed(2) + "亿"
          : n >= 10000 ? (n / 10000).toFixed((n / 10000) % 1 === 0 ? 0 : 1) + "万"
          : String(n)

        const windows = []
        // 钱包余额：给 amount + limit + unit，Magpie 自己按比值画进度条和百分比。
        // 不传 used —— 文档明确说厂商没给就别传，传 0 会被当成"已用 0%"而不是"不知道"。
        // aside:true —— 网关钱包是给人看的展示，不该参与 Magpie 的路由权重。
        if (w?.ok && typeof w.total === "number" && w.total > 0) {
          windows.push({
            name: "Marvis 钱包余额",
            amount: w.avail,
            limit: w.total,
            unit: "token",
            display: `剩 ${fmt(w.avail)} / 共 ${fmt(w.total)} token`,
            aside: true,
          })
        }
        windows.push({
          name: "今日请求",
          display: `${req} 次`,
          aside: true,
        })

        return {
          user: "Marvis 本地网关",
          plan: `账号 ${active} 在线 · ${cooling} 冷却 · ${expired} 过期`,
          error,
          windows,
        }
      } catch (e) {
        // 网关没起来也走红字 error，别标 signIn（原因同上）。
        return { error: `连不上网关：先启动网关（run.bat）。${e.message}` }
      }
    },
  },
  }
}
