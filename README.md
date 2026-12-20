# dsh-cache-meter

**给 DSH（DeepSeek Harness）用的 llama.cpp 前缀缓存仪表：把真正的缓存命中率做成输入框下方统计行的第三个药丸。**

![dsh-cache-meter 演示](docs/images/demo.png)

> 截图里最下面一行是 DSH 自带的统计行：`21%` 是宿主 `usage` 药丸（接口上报的 token 账单），
> 中间 `▤ llama.cpp · 88%` 是本插件（后端 `/slots` 实测的前缀缓存命中率），
> 右边 `19%` 是上下文占用。上面浮出的是点开药丸后的明细面板。

---

## 它解决什么问题

DSH 自带的 `usage` 药丸读的是**接口返回的 usage 字段**。本地 llama.cpp / Bionic 这类
OpenAI-compatible 网关，响应里往往只给 `prompt_tokens` / `completion_tokens`，
**没有 `cached_tokens`** —— 于是宿主的「缓存命中」长期显示 0%~5%，看着像缓存完全没工作。

真正的前缀缓存数据在 llama.cpp 自己的 `GET /slots` 里：

| 字段 | 含义 |
|---|---|
| `n_prompt_tokens` | 该槽当前 prompt 总量（含命中缓存的部分） |
| `n_prompt_tokens_cache` | 命中前缀缓存的 token 数 |
| `n_prompt_tokens_processed` | 本次实际新处理（未命中）的 token 数 |
| `is_processing` | 该槽是否正在生成 |

本插件把这份数据读出来，与宿主药丸**并排**显示 —— 两个数字是两个口径，不冲突：

- 宿主 `usage`：整个会话累计的 token 账本（接口给什么就显示什么）。
- 本插件：后端此刻活跃槽位的**前缀缓存**命中率（`cached / prompt`）。

## 显示与交互

- **药丸**：`▤ llama.cpp · 88%`，登记在 `conversation.composer.dock` 槽位（`id: cache-meter`，`order: 2`），
  排在宿主 `activity`（步数/速度）与 `usage`（token 账单）之后，字号、圆角、配色沿用宿主统计控件。
  鼠标悬停 `title` 上给出「命中率 · 活跃槽 x/y」。
- **明细面板**（点药丸，Esc / 点面板外关闭）：
  大号命中率 + 进度条，往下是 `活跃槽位 / 本槽缓存读取 / 本槽未缓存 / 本槽 prompt 总量 / 后端 / 更新`，
  再往下逐槽列出 `槽 0 · 处理中 → 26,439 / 30,057 · 88%`。
- 后端在加载模型、重启中、暂时没响应时：药丸**不卸载、不跳位**，读数变 `—`，
  面板提示「后端未响应，下面是上次读数」。

## 只在「本地模型会话」出现

药丸只对本地模型有意义，所以两重门控，缺一不出：

1. **会话门控**：本会话选中的模型，必须由 `baseURL` 指向回环地址（`127.0.0.1` / `localhost` / `[::1]`）
   的路由提供。走云端（OpenAI / Anthropic / Gemini / 各种转发网关）的会话：
   一个 DOM 节点都不渲染，连 `/status` 轮询都不发。
2. **后端门控**：宿主侧要真的从 `GET /slots` 拿到槽位数组，才认为「这是 llama.cpp」。

判定不是猜的，也不写死 provider 名单：读宿主自己的活配置 `ctx.configForms`
（每个配置条目的**解析后** Config 值），扫出所有回环 `baseURL` 的路由，
收集它们的 provider 键与 `models[].id`，再和本会话的 `{provider, model}` 比对。
所以你新增/删除本地路由、换模型，插件自动跟着变，不用改代码。

> 细节与踩坑记录见 [DEVELOPMENT.md](DEVELOPMENT.md) 第 4.2 节。

**硬约束（刻意不做的事）**：不占用宿主 `usage` 药丸的 id、不改写它的数字、不读它的 DOM ——
OpenAI / Anthropic / Gemini 的缓存读取显示原样保留；只读，不写后端配置、不读凭据库、
不把任何上游密钥外发；只放行回环来源的只读路由。

## 安装

**前置**：DSH（`@deepseek-ai/dsh-*`）已装好并能正常起网页端；本机跑着 `llama-server`
（命令行带 `--port` 与 `--api-key`，插件靠它发现后端）。

### 方式 A：直接作为 profile 依赖（推荐）

编辑你的 profile 目录（`~/.dsh/profiles/<名字>/package.json`）：

```jsonc
{
  "dependencies": {
    "dsh-cache-meter": "github:CTERkitty/dsh-cache-meter#v0.3.0"
  },
  "dsh": {
    "profile": {
      "bundles": [
        // …你原有的 bundle…
        "dsh-cache-meter"
      ]
    }
  }
}
```

然后在 profile 目录执行 `npm install`（会拉取 GitHub 上的 tag）。

### 方式 B：本地目录（改代码时用）

```jsonc
"dependencies": { "dsh-cache-meter": "link:E:\\path\\to\\dsh-cache-meter" }
```

`bundles` 数组同样加 `"dsh-cache-meter"`。

### 生效

- 首次安装：**重启一次 DSH**（host 一半不热重载）。
- 之后只改 `lib/client.js`：宿主 `@deepseek-ai/dsh-client-hmr` 会热重载，不用重启、不用刷新页面。
  改 `lib/index.js` / `package.json` / `cordis.patch.yml` 仍需重启。

装好后：在**本地模型会话**里应看到 `▤ llama.cpp` 药丸；切到云端模型会话药丸消失。

## 数据从哪来（host 一半怎么工作）

1. **发现后端**：`spawn powershell` 读 `llama-server.exe` 的进程命令行，解析 `--port` / `--api-key`
   （端口每次启动动态分配、key 可能变），结果缓存 30 秒，避免每个请求都拉起 PowerShell。
2. **拉 `/slots`**：只统计 `n_prompt_tokens > 0` 的**活跃槽位**，空槽不参与分母（否则命中率被摊薄）；
   命中率 = 活跃槽缓存之和 / 活跃槽 prompt 之和。
3. **回吐只读路由**：`GET /plugins/dsh-cache-meter/status`，仅回环来源可访问，`cache-control: no-store`。
4. **前端**：每 5 秒拉一次（页面隐藏时不打请求），解析成药丸与面板。

`GET /plugins/dsh-cache-meter/status` 返回示例：

```json
{
  "ok": true,
  "backend": { "port": 61772 },
  "activeSlots": 1,
  "totalSlots": 4,
  "totalPrompt": 30057,
  "totalCached": 26439,
  "totalProcessed": 3562,
  "cacheRatio": 0.8796,
  "slots": [
    { "id": 0, "processing": true, "prompt": 30057, "cached": 26439, "processed": 3562, "cacheRatio": 0.8796 }
  ],
  "fetchedAt": 1766266000000
}
```

后端不可达 / 解析不到 llama-server 时返回 `{ "ok": false, "error": "...", "slots": [] }`。

## 目录结构

```
dsh-cache-meter/
├─ lib/index.js         host 一半：后端发现 + /slots 聚合 + 只读路由
├─ lib/client.js        浏览器一半：composer dock 药丸 + 明细面板 + 会话门控
├─ cordis.patch.yml     bundle 挂载声明（纯 insert，不带运行期覆盖）
├─ package.json         DSH 插件契约（exports / dsh.bundle.patch / dsh.client.platform）
├─ DEVELOPMENT.md       完整开发经验：加载器契约、槽位契约、门控读法、探针取证方法、变更留痕
└─ docs/images/         演示图
```

## 兼容性

- DSH 0.3.0-rc.4 实测（2026-12-21，Windows）。
- 依赖的 client 服务：`slots`、`configForms`、`remote`、`remote.models`、`modelDirectories`。
  全部写在 `lib/client.js` 的 `exports.inject` 里；DSH 升级若改了服务名，插件会因
  `inject` 未满足而不加载（而不是崩页面）。
- 后端只认 `llama-server.exe` 进程（llama.cpp / Bionic 等同款）。、Ollama、LM Studio 等
  即使挂在回环地址上也不会被识别成药丸数据源。

## 开发

```bash
# 语法自检
node --check lib/client.js
node --check lib/index.js
```

热重载、槽位契约、门控判定链、探针取证方法、变更留痕都写在 [DEVELOPMENT.md](DEVELOPMENT.md)，接手前先看它。

## License

MIT © 2026 CTERkitty
