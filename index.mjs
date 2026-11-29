// Marvis 本地网关 → Magpie 中转插件
// 网关地址：http://127.0.0.1:8088（纯 Python 标准库，兼容 OpenAI chat completions）
// 前置：网关先跑起来（run.bat / python serve.py），并在控制台登录一次 QQ 账号。

const PROVIDER = "marvis-proxy"
const BASE = "http://127.0.0.1:8088/v1"
const ROOT = "http://127.0.0.1:8088"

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

export const MarvisLocalGatewayPlugin = async () => ({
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
    // Magpie 自己的钩子：把网关侧的账号状态与今日请求数显示在账号卡片上。
    // 网关 /admin/* 在 admin_token 为空时本机免鉴权。
    async usage() {
      try {
        const [hRes, uRes] = await Promise.all([
          fetch(`${ROOT}/health`),
          fetch(`${ROOT}/admin/usage?days=1`),
        ])
        if (!hRes.ok) throw new Error(`health ${hRes.status}`)
        const h = await hRes.json()
        const u = uRes.ok ? await uRes.json() : null
        const active = h?.accounts?.active ?? 0
        const req = u?.total?.requests ?? 0
        return {
          user: "Marvis 本地网关",
          plan: `账号 ${active} 个在线`,
          error: active ? "" : "网关还没有登录账号：打开控制台用手机 QQ 登录一次",
          windows: [
            {
              name: "今日请求",
              display: `${req} 次`,
              aside: true, // 只展示，不参与路由（网关用量不代表模型额度）
            },
          ],
        }
      } catch (e) {
        return { error: `连不上网关（${e.message}）：先启动 run.bat` }
      }
    },
  },
})
