// Marvis 本地网关 → Magpie 中转插件
// 网关：http://127.0.0.1:8088（Python 标准库，兼容 OpenAI chat completions）
// 前置：机器上有一份网关项目（serve.py）+ Python 3.8+，具体看仓库 README。
// 插件加载时会探活网关，没起就自动后台拉起；别人机器上没装则静默跳过。

import { existsSync, readdirSync, appendFileSync, mkdirSync, copyFileSync, readFileSync, writeFileSync, rmSync, statSync } from "node:fs"
import { inflateRawSync } from "node:zlib"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { homedir, tmpdir } from "node:os"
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

// 自启诊断日志：写到系统临时目录，出问题能看出卡在哪一步。
// 只是诊断用，正常时没有副作用，随时可删。
function logAutostart(msg) {
  try {
    appendFileSync(join(tmpdir(), "marvis-gateway-autostart.log"), `[${new Date().toISOString()}] ${msg}\n`)
  } catch {}
}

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

// ---------- 自带运行时：填个地址就装好（不用装 Python、不用下载网关）----------
// 插件仓库里带一个 runtime.zip（便携 Python + 网关源码，约 12MB）。
// 首次加载时解压到本机 %LOCALAPPDATA%\marvis-gateway，再从已装的 Marvis 客户端
// 抠出 3 个 DLL，然后直接起网关。用户要做的只剩：装客户端、手机扫码登录。

const RUNTIME_DIR =
  process.env.MARVIS_HOME ||
  join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "marvis-gateway")
const RUNTIME_GATEWAY = join(RUNTIME_DIR, "gateway")
const RUNTIME_PYTHON = join(RUNTIME_DIR, "python", "pythonw.exe")
const RUNTIME_ZIP = join(PLUGIN_DIR, "runtime.zip")
const DLL_NAMES = ["beacon_wrapper.dll", "qimei.dll", "beacon_sdk.dll"]

let installTried = false

// 找本机的 Marvis 客户端安装目录（只读，不改它）
function findMarvisClient() {
  for (const d of ["C", "D", "E", "F", "G", "H"]) {
    for (const pf of ["Program Files", "Program Files (x86)"]) {
      const appDir = `${d}:\\${pf}\\Tencent\\Marvis\\Application`
      if (!existsSync(appDir)) continue
      try {
        for (const ver of readdirSync(appDir)) {
          const native = join(appDir, ver, "win32-native")
          if (existsSync(join(native, "beacon_wrapper.dll"))) return { dir: native, ver }
        }
      } catch {}
    }
  }
  return null
}

// 整目录复制（DLL 之间有依赖，只拷 3 个关键文件可能缺依赖）
function copyDirAll(src, dst) {
  let n = 0
  mkdirSync(dst, { recursive: true })
  let entries
  try {
    entries = readdirSync(src, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const f of entries) {
    const s = join(src, f.name)
    const d = join(dst, f.name)
    if (f.isDirectory()) {
      n += copyDirAll(s, d)
      continue
    }
    try {
      copyFileSync(s, d)
      n++
    } catch {}
  }
  return n
}

// 找本机已有的另一个网关副本里的 native（客户端卸载了也能用）
function findGatewayNative() {
  const cands = [
    process.env.MARVIS_GATEWAY_DIR,
    join(PLUGIN_DIR, "_marvis_proxy", "Marvis-proxy-public-main"),
    join(PLUGIN_DIR, "..", "_marvis_proxy", "Marvis-proxy-public-main"),
    join(PLUGIN_DIR, "..", "..", "_marvis_proxy", "Marvis-proxy-public-main"),
    join(homedir(), "Downloads", "Marvis-proxy-public-main"),
    join(homedir(), "Desktop", "Marvis-proxy-public-main"),
    join(homedir(), "marvis-proxy"),
  ]
  for (const c of cands) {
    if (!c) continue
    const nat = join(c, "native")
    try {
      for (const ver of readdirSync(nat)) {
        const d = join(nat, ver, "win32-native")
        if (existsSync(join(d, "beacon_wrapper.dll"))) return { dir: d, ver }
      }
    } catch {}
  }
  return null
}

// 备好 DLL：客户端 > 本机已有副本；都复制整个目录
function extractDlls(gatewayDir) {
  const target = join(gatewayDir, "native")
  try {
    for (const ver of readdirSync(target)) {
      if (existsSync(join(target, ver, "win32-native", "beacon_wrapper.dll"))) return true
    }
  } catch {}
  const client = findMarvisClient()
  if (client) {
    const n = copyDirAll(client.dir, join(target, client.ver, "win32-native"))
    logAutostart(`dlls copied from client ${client.dir} (${n} files)`)
    if (n > 0) return true
  }
  const other = findGatewayNative()
  if (other) {
    const n = copyDirAll(other.dir, join(target, other.ver, "win32-native"))
    logAutostart(`dlls copied from ${other.dir} (${n} files)`)
    if (n > 0) return true
  }
  logAutostart("no marvis client and no existing native dir; skip dll copy")
  return false
}

// 纯 JS 解 zip（只依赖 node 自带的 zlib），不需要系统装什么、也不调用外部程序
function unzipTo(zipPath, destDir) {
  const buf = readFileSync(zipPath)
  let eocd = -1
  const minPos = Math.max(0, buf.length - 65558)
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error("zip 结构不对，找不到目录区")
  const count = buf.readUInt16LE(eocd + 10)
  let off = buf.readUInt32LE(eocd + 16)
  let written = 0
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break
    const method = buf.readUInt16LE(off + 10)
    const compSize = buf.readUInt32LE(off + 20)
    const nameLen = buf.readUInt16LE(off + 28)
    const extraLen = buf.readUInt16LE(off + 30)
    const commentLen = buf.readUInt16LE(off + 32)
    const localOff = buf.readUInt32LE(off + 42)
    const name = buf.toString("utf8", off + 46, off + 46 + nameLen)
    off += 46 + nameLen + extraLen + commentLen
    if (name.endsWith("/")) continue
    const lnameLen = buf.readUInt16LE(localOff + 26)
    const lextraLen = buf.readUInt16LE(localOff + 28)
    const dataStart = localOff + 30 + lnameLen + lextraLen
    const raw = buf.subarray(dataStart, dataStart + compSize)
    const data = method === 0 ? raw : inflateRawSync(raw)
    const out = join(destDir, name)
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, data)
    written++
  }
  return written
}

// 自愈：网关源码/控制台被误删时从自带 runtime.zip 补回来。
// 有些清理工具会把 api/cap/core/console 这些"看起来像依赖"的目录删掉，只留 serve.py，
// 结果 pythonw 一加载就报 No module named 'api'，网关永远起不来；控制台也会白屏报 index.html 找不到。
// 每次拉起网关前先补一遍：缺哪个补哪个，已有的（含 serve.py/配置/数据）一律不动。
function repairGatewayModules(dir) {
  if (!dir || !existsSync(RUNTIME_ZIP)) return false
  const probes = ["api/admin.py", "cap/wallet.py", "core/pool.py", "core/version.py",
    "cap/marvis_sign.py", "cap/marvis_sdk/bridge.mjs",
    "console/static/index.html", "console/static/js/app.js", "console/static/css/console.css"]
  if (probes.every((p) => existsSync(join(dir, p)))) return true
  try {
    const buf = readFileSync(RUNTIME_ZIP)
    let eocd = -1
    const minPos = Math.max(0, buf.length - 65558)
    for (let i = buf.length - 22; i >= minPos; i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
    }
    if (eocd < 0) return false
    const count = buf.readUInt16LE(eocd + 10)
    let off = buf.readUInt32LE(eocd + 16)
    let fixed = 0
    for (let i = 0; i < count; i++) {
      if (buf.readUInt32LE(off) !== 0x02014b50) break
      const method = buf.readUInt16LE(off + 10)
      const compSize = buf.readUInt32LE(off + 20)
      const nameLen = buf.readUInt16LE(off + 28)
      const extraLen = buf.readUInt16LE(off + 30)
      const commentLen = buf.readUInt16LE(off + 32)
      const localOff = buf.readUInt32LE(off + 42)
      const name = buf.toString("utf8", off + 46, off + 46 + nameLen)
      off += 46 + nameLen + extraLen + commentLen
      // 只补网关源码 + 控制台静态文件；python 运行时 / 数据 / 配置一律跳过
      if (!name.startsWith("gateway/") || name.endsWith("/")) continue
      const rel = name.slice("gateway/".length)
      if (!/^(api|cap|core|tools|console)\//.test(rel)) continue
      const out = join(dir, rel)
      if (existsSync(out)) continue
      const lnameLen = buf.readUInt16LE(localOff + 26)
      const lextraLen = buf.readUInt16LE(localOff + 28)
      const dataStart = localOff + 30 + lnameLen + lextraLen
      const raw = buf.subarray(dataStart, dataStart + compSize)
      const data = method === 0 ? raw : inflateRawSync(raw)
      mkdirSync(dirname(out), { recursive: true })
      writeFileSync(out, data)
      fixed++
    }
    if (fixed) logAutostart(`repaired ${fixed} gateway modules in ${dir}`)
    return probes.every((p) => existsSync(join(dir, p)))
  } catch (e) {
    logAutostart(`repair modules error: ${e?.message || e}`)
    return false
  }
}

// 解压 runtime.zip 并备好 DLL；已装过就直接返回
function installRuntime() {
  if (existsSync(join(RUNTIME_GATEWAY, "serve.py")) && existsSync(RUNTIME_PYTHON)) {
    extractDlls(RUNTIME_GATEWAY)
    return RUNTIME_GATEWAY
  }
  if (installTried) return null
  installTried = true
  if (!existsSync(RUNTIME_ZIP)) {
    logAutostart("runtime.zip not found in plugin dir")
    return null
  }
  try {
    mkdirSync(RUNTIME_DIR, { recursive: true })
    const n = unzipTo(RUNTIME_ZIP, RUNTIME_DIR)
    logAutostart(`extracted ${n} files to ${RUNTIME_DIR}`)
    if (!existsSync(join(RUNTIME_GATEWAY, "serve.py"))) return null
    extractDlls(RUNTIME_GATEWAY)
    return RUNTIME_GATEWAY
  } catch (e) {
    logAutostart(`install error: ${e?.message || e}`)
    return null
  }
}

// 找网关项目目录：环境变量 > 插件自带运行时 > 插件目录附近 > 常见下载位置 > 各盘浅层扫描
// 关键：Magpie 从 GitHub 装的插件运行在它自己的缓存目录里，
// 插件目录附近根本不会有网关，所以必须有盘符扫描兜底。
function findGatewayDir() {
  const env = process.env.MARVIS_GATEWAY_DIR
  if (env && existsSync(join(env, "serve.py"))) return env
  // 已经解压过运行时（以后每次启动走这里，秒开）
  if (existsSync(join(RUNTIME_GATEWAY, "serve.py"))) {
    extractDlls(RUNTIME_GATEWAY)
    return RUNTIME_GATEWAY
  }
  const here = PLUGIN_DIR
  const guesses = [
    join(here, "_marvis_proxy", "Marvis-proxy-public-main"),
    join(here, "..", "_marvis_proxy", "Marvis-proxy-public-main"),
    join(here, "..", "..", "Marvis-proxy-public-main"),
    join(homedir(), "Downloads", "Marvis-proxy-public-main"),
    join(homedir(), "Downloads", "Marvis-proxy-public"),
    join(homedir(), "Documents", "Marvis-proxy-public-main"),
    join(homedir(), "Desktop", "Marvis-proxy-public-main"),
    join(homedir(), "Desktop", "Marvis-proxy-public"),
    join(homedir(), "marvis-proxy"),
  ]
  for (const g of guesses) if (existsSync(join(g, "serve.py"))) return g
  const scanned = scanGateway()
  if (scanned) return scanned
  // 常见位置和盘符扫描都没找到 → 解压插件自带的运行时（填地址即用的兜底）
  return installRuntime()
}

// 盘符扫描兜底：根下浅层找名字带 marvis / proxy 的目录，
// 再往下一层看有没有 serve.py。限制目录数量，避免卡住插件加载。
function scanGateway() {
  const skip = new Set([
    "windows", "program files", "program files (x86)", "programdata", "$recycle.bin",
    "system volume information", "appdata", "node_modules", ".git", "perflogs",
    "recovery", "intel", "amd64", "temp", "tmp", "users", "wsl", "msys64",
  ])
  let count = 0
  const hasServe = (p) => {
    try { return existsSync(join(p, "serve.py")) } catch { return false }
  }
  // 命中关键词的目录，连它下面一层一起看
  const checkDeep = (p) => {
    if (hasServe(p)) return p
    try {
      for (const s of readdirSync(p, { withFileTypes: true })) {
        if (s.isDirectory() && hasServe(join(p, s.name))) return join(p, s.name)
      }
    } catch {}
    return null
  }
  const walk = (dir, depth) => {
    if (count > 3000) return null
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return null }
    for (const e of entries) {
      if (!e.isDirectory()) continue
      const n = e.name.toLowerCase()
      if (skip.has(n)) continue
      count++
      const full = join(dir, e.name)
      // 名字像网关 → 深挖
      if (n.includes("marvis") || n.includes("proxy")) {
        const hit = checkDeep(full)
        if (hit) return hit
      }
      // 浅层继续下探（最多 3 层）
      if (depth < 2) {
        const r = walk(full, depth + 1)
        if (r) return r
      }
    }
    return null
  }
  for (const d of ["C", "D", "E", "F", "G"]) {
    const r = walk(`${d}:\\`, 0)
    if (r) return r
  }
  return null
}

// 找 Python：环境变量 > 常见安装路径（existsSync，不依赖 spawn）> PATH > py -3
function findPython() {
  // 插件自带运行时优先，用户不用自己装 Python
  if (existsSync(RUNTIME_PYTHON)) return { bin: RUNTIME_PYTHON, args: [] }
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
  // 兜底：扫各盘根下一层，找名字以 python 开头的目录（比如 F:\python-3.15.2-amd64）
  for (const d of ["C", "D", "E", "F", "G"]) {
    let entries
    try { entries = readdirSync(`${d}:\\`, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      if (!e.isDirectory() || !e.name.toLowerCase().startsWith("python")) continue
      const base = join(`${d}:\\`, e.name)
      for (const exe of ["pythonw.exe", "python.exe"]) {
        const p = join(base, exe)
        if (existsSync(p)) return { bin: p, args: [] }
      }
    }
  }
  return null
}

// 网关健康缓存：刚确认过活着就 60 秒内不再探活，避免每个请求都多花时间。
let lastHealthyAt = 0
// 正在进行的启动，让并发调用共用同一次启动。
let starting = null

// 跨实例启动锁。Magpie 会同时加载插件好几次，每个实例都判断"网关没起"就各拉一个 python，
// 几个进程抢 8088 端口。用目录做原子锁（mkdir 成功才算拿到），只让第一个去启动。
// 锁里写持有者 pid：持有者进程没了、或锁超过 30 秒，就立刻接管，绝不会卡死在"有人在启动"。
const LOCK_DIR = join(tmpdir(), "marvis-gateway-start.lock")
const LOCK_OWNER = join(LOCK_DIR, "owner.json")

function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e?.code === "EPERM" // 进程在，只是没权限碰
  }
}

function acquireLock() {
  try {
    const st = statSync(LOCK_DIR)
    const age = Date.now() - st.mtimeMs
    let stale = age > 30_000
    if (!stale) {
      try {
        const o = JSON.parse(readFileSync(LOCK_OWNER, "utf8"))
        if (o?.pid && !pidAlive(o.pid)) stale = true // 持有者已经死了，马上接管
      } catch {}
    }
    if (stale) {
      logAutostart(`stale lock (age=${Math.round(age / 1000)}s), take over`)
      try { rmSync(LOCK_DIR, { recursive: true, force: true }) } catch {}
    }
  } catch {}
  try {
    mkdirSync(LOCK_DIR)
    try { writeFileSync(LOCK_OWNER, JSON.stringify({ pid: process.pid, at: Date.now() })) } catch {}
    return true
  } catch {
    return false
  }
}

function releaseLock() {
  try { rmSync(LOCK_DIR, { recursive: true, force: true }) } catch {}
}

// 可重复调用：网关活着就直接用，死了就再拉起来。
// 插件加载时调一次，之后每次发请求、每次看额度也会调——中途挂了能自愈。
async function ensureGateway() {
  if (Date.now() - lastHealthyAt < 60_000) return true
  try {
    if (await probeGateway(1200)) {
      lastHealthyAt = Date.now()
      // 网关活着也可能被清理工具删掉源码/控制台文件。顺手补一遍，齐全则秒过。
      // 这样用户下次打开 Magpie（插件加载）就会自动补回，不用手动重装。
      try {
        const d = findGatewayDir()
        if (d) repairGatewayModules(d)
      } catch {}
      return true
    }
  } catch {}

  if (starting) {
    await starting
    return Date.now() - lastHealthyAt < 60_000
  }

  starting = (async () => {
    try {
      if (!acquireLock()) {
        // 别的实例正在启动：等它起来，不重复拉进程
        logAutostart("another instance is starting, waiting")
        for (let i = 0; i < 20; i++) {
          await new Promise((r) => setTimeout(r, 500))
          try {
            if (await probeGateway(700)) {
              lastHealthyAt = Date.now()
              logAutostart("gateway ready (started by another instance)")
              return
            }
          } catch {}
        }
        logAutostart("waited 10s but gateway still down, give up this round")
        return
      }

      try {
        logAutostart(`plugin_dir=${PLUGIN_DIR}`)
        // 拿到锁后再探一次：可能刚好在等锁期间别人已经起好了
        if (await probeGateway(700)) {
          lastHealthyAt = Date.now()
          logAutostart("gateway up after lock, skip spawn")
          return
        }
        const dir = findGatewayDir()
        const py = findPython()
        logAutostart(`gateway_dir=${dir || "NOT FOUND"} python=${py ? py.bin : "NOT FOUND"}`)
        if (dir) repairGatewayModules(dir)
        if (!dir || !py) {
          // 没装网关/Python：静默，Magpie 里会显示红字引导
          logAutostart("skip: gateway or python not found")
          return
        }
        try {
          const child = spawn(py.bin, [...py.args, "serve.py"], {
            cwd: dir,
            detached: true,
            stdio: "ignore",
            windowsHide: true,
            env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
          })
          child.unref()
          logAutostart(`spawned pid=${child.pid} cwd=${dir}`)
          // 拉起后轮询等就绪（最多 ~10 秒）
          for (let i = 0; i < 20; i++) {
            await new Promise((r) => setTimeout(r, 500))
            if (await probeGateway(600)) {
              lastHealthyAt = Date.now()
              logAutostart("gateway ready after spawn")
              return
            }
          }
          logAutostart("spawned but never became ready")
        } catch (e) {
          logAutostart(`spawn error: ${e?.message || e}`)
        }
      } finally {
        // 等就绪后再放锁，避免别的实例在"已 spawn 但还没起好"的窗口里又拉一个
        releaseLock()
      }
    } catch (e) {
      logAutostart(`ensure error: ${e?.message || e}`)
    } finally {
      starting = null
    }
  })()

  await starting
  return Date.now() - lastHealthyAt < 60_000
}

// 插件加载时先试一次（不 await，不阻塞 Magpie）
ensureGateway().catch(() => {})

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
          // 发请求前确认网关在：中途被关掉/崩了会自动拉起来，不用手动开
          await ensureGateway().catch(() => {})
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
      // 看额度前也确认网关在，别让用户看到"连不上"
      await ensureGateway().catch(() => {})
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
