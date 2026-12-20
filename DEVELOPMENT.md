# DSH（Harness）本地插件开发经验 —— 缓存命中率挂件（dsh-cache-meter）

> 适用对象：DeepSeek Harness / DSHgo 这类同源 harness 的本地插件。目标是在客户端挂一个只读挂件，
> 回源本机 llama.cpp 后端 `/slots`，把前缀缓存命中率显示出来。
> 源插件目录：`E:\DeepSeek\其他\01_DSH\dsh-cache-meter\`

---

## 一、背景：为什么不能直接用现成缓存面板

- harness 走 OpenAI-compatible 网关（本地 Bionic，`http://127.0.0.1:1235/v1`）。
- 网关响应的 `usage` **不带 `cached_tokens`**，只有 `prompt_tokens / completion_tokens / completion_tokens_details`，
  所以客户端自带 Token 面板永远显示 **缓存命中 0%、缓存读取 0 tok**。这是客户端解析不到字段，不是后端没缓存。
- 真正的前缀缓存命中率在 llama.cpp 原生 `GET /slots` 里：

| 字段 | 含义 |
|---|---|
| `n_prompt_tokens` | 该槽当前 prompt 总量（含缓存） |
| `n_prompt_tokens_cache` | 命中前缀缓存的 token 数 |
| `n_prompt_tokens_processed` | 本次新处理（未命中）的 token 数 |
| `is_processing` | 是否正在处理 |

### 踩过的回源坑（别再走）

1. **网关不透传 `/slots`**：1235 只代理 `/v1`，`/slots`、`/props`、`/health`、`/v1/slots` 都 404 / `Unexpected endpoint or method`。
   必须直连 llama-server 的**后端动态端口**。
2. **后端端口动态、key 每次启动可能变**：不能写死端口和 key。要在 host 侧运行时解析。
3. **harness 里存的 apiKey 不是后端真实 key**（DSH provider 里 `QWEN35BA3B_API_KEY=1234`，网关转发不校验），
   直连 `/slots` 用它会 401。真实 key 在 llama-server 进程命令行 `--api-key` 里。
4. **后端 503 时是 `Loading model`**：此时 `/slots` 不可用，挂件要容错显示"后端不可达"，不能报错崩掉。

---

## 二、插件结构（5 个文件，host / client 两半 + 挂载声明）

```
dsh-cache-meter/
├── package.json        # 包元信息 + dsh.bundle / dsh.client 声明 + exports
├── cordis.patch.yml    # bundle 挂载声明（纯 insert 行，把插件挂进配置树）
├── lib/
│   ├── index.js       # host 一半：后端发现 + 聚合 + 只读路由
│   └── client.js      # 浏览器一半：挂件组件 + 定时拉取
└── README.md
```

### 1. `package.json` 必备字段（契约，缺一项就不被收录）

```json
{
  "name": "dsh-cache-meter",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "main": "lib/index.js",
  "exports": {
    ".": "./lib/index.js",
    "./client": "./lib/client.js",
    "./package.json": "./package.json"
  },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": { "platform": "web", "immediately": true }
  }
}
```

逐条对应加载器契约：

- `exports["./client"]` 必须存在（字符串路径）；客户端扫描靠它定位浏览器产物。
- `dsh.client.platform === "web"`：否则 `resolveMeta` 返回 `null`，不收进 client graph。
- `dsh.client.immediately: true`：stage-one 立即脚本（挂件需要首屏就出现）。
- `dsh.bundle.patch`：指向包内 patch yml；缺 `dsh.bundle` 会被当成普通依赖、不算 profile layer。
- 不需要 `engines` / `peerDependencies`：不写即视为兼容（对照官方 whale-widget 也是空的）。
- 不要写死 `platforms`（留 `undefined` 表示全平台）；写了不匹配当前 OS 会被 `assertBundlePlatform` 跳过。

### 2. `cordis.patch.yml`（bundle 挂载声明）

纯 insert 行，不带配置覆盖：

```yaml
- insert:
    - id: cache-meter
      name: 'dsh-cache-meter'
```

- `name` 必须等于 package.json 的 `name`，loader 按它解析模块。
- `id` 是配置树里的条目 id，全局唯一即可。

### 3. host 一半 `lib/index.js`

职责：发现后端 → 聚合 → 挂回环只读路由。要点：

- **后端发现**：`spawn powershell` 读 `llama-server.exe` 进程命令行，正则解析 `--port` / `--api-key`。
  - wmic 在本机弃用，要用 `Get-CimInstance Win32_Process`。
  - 解析结果缓存 **30 秒**（避免每个请求都拉起一次 PowerShell；单次解析实测约 460ms，可接受）。
- **聚合口径**：只统计 `n_prompt_tokens > 0` 的活跃槽，**空槽不摊薄命中率**；
  `cacheRatio = Σ cached / Σ prompt`。
- **路由**：`webServer.register({ kind: 'exact', path: '/plugins/<name>/status', handler })`。
  - 只允许回环（`127.0.0.0/8`、`::1`、`localhost`）。
  - 只读：不写后端配置、不读凭据库、不把上游密钥外发。
- **导出契约**：`export function apply(ctx, config)`，可选 `export const ROUTE_BASE`。
  - 服务注入：`ctx.inject(['webServer'], (webCtx) => { ... })`。
  - 清理：返回 dispose 函数，effect 里把路由注册的撤销函数收集起来。

### 4. client 一半 `lib/client.js`（v0.2.0 起：composer dock 药丸）

沿用 harness 通用 `ModuleLoader` 结构（与 dsh-mcloud-proxy / dsh-thinking-levels 一致）：

```js
window.__ModuleLoader__.load({
  id: 'dsh-cache-meter',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    var React = require('react');
    var ReactDOM = require('react-dom');   // 明细面板 portal 用
    // ...组件...
    function apply(ctx) {
      injectStyles();
      ctx.effect(function () {
        var dispose = ctx.slots.inject('conversation.composer.dock', function () {
          return ctx.slots.register({ name: 'conversation.composer.dock', id: 'cache-meter', order: 2 }, CacheMeterPill);
        });
        return function () { try { dispose(); } catch {} };
      }, 'dsh-cache-meter: dock');
      return function () {};
    }
    exports.apply = apply;
    exports.inject = ['slots'];
    exports.name = 'dsh-cache-meter';
    return module.exports;
  },
});
```

#### 为什么从 `shell.overlay`（右下角浮窗）改成 `conversation.composer.dock`

旧版把挂件固定钉在窗口右下角：和宿主 UI 没有任何关系、遮挡正文、永远占着屏幕，
而且和宿主自己的「缓存命中 %」并排出现两个口径不同的百分比，很容易被当成 bug。

`conversation.composer.dock` 是输入框卡片下方的「环境行」，宿主自己往里登记了两个条目
（都在 `dsh-client-ui-chat/src/client/apply.ts` 里）：

| id | order | 内容 |
|---|---|---|
| `activity` | 0 | 轮次 / 步数 / 输出速度（另有 LLM 耗时、工具耗时、TTFT） |
| `usage` | 1 | token 总量 + 缓存命中 % + 上下文占用 |

本插件登记第三个条目 `cache-meter`、`order: 2`，排在这两个之后。
**关键点：id 必须是自己的**——槽位目录写得很直白：新 id 是「加在旁边」，
复用宿主 id（`usage`）则是「占掉那个格子、替换它」。复用 `usage` 就等于接管
OpenAI / Anthropic / Gemini 三种协议的缓存显示，这正是用户明确禁止的事。

#### 视觉契约（照抄宿主统计药丸，别自己发明尺寸）

对照 `dsh-client-ui-chat/src/client/chat/StatsPills.tsx` + `StatsPills.module.css`：

- 外层：`inline-flex`，`font-size: calc(var(--dsh-content-font-size-secondary,13px) - 1px)`，
  `line-height: calc(20px + var(--dsh-content-font-delta-secondary,0px))`。
- 药丸：`inline-flex`、`gap: 6px`、`padding: 1px 8px`、`border-radius: var(--dsw-radius-sm)`、
  背景透明、`color: var(--dsw-alias-label-tertiary)`、`font-variant-numeric: tabular-nums`、`white-space: nowrap`。
- hover / 展开：`background: var(--dsw-alias-interactive-bg-hover)`，`color: var(--dsw-alias-label-secondary)`。
- 分隔符：`color: var(--dsw-alias-separator-primary)`。
- 图标 14px，`stroke: currentColor`（没有 primitives 里的 icon 可用，药丸里内联了 14px 线稿 SVG）。
- 明细面板：`position: fixed; z-index: 1100; border-radius: var(--dsw-radius-lg)`，
  背景 `var(--dsw-specific-menu)`、阴影 `var(--dsw-elevation-prominent)`，与宿主
  `stat-dialog.module.css` 的同一套 token 对齐。

#### 协议隔离（用户硬要求，改代码时别破坏）

1. **判定口径**：host 的 `/status` 只有在后端 `GET /slots` 真返回槽位数组时才给
   `ok: true`；前端 `isLlamaCpp(data)` = `ok === true && totalSlots > 0`。
   不满足就 `return null`——不渲染药丸、不渲染面板、不插任何样式类以外的节点。
   OpenAI / Anthropic / Gemini 端点没有 `/slots`（或返回 404 / 结构异常），
   走的就是这条路，所以它们原来的缓存读数完全不受影响。
2. **不抢 id**：只加 `cache-meter`，绝不注册 `usage` / `activity`。
3. **不改数字**：不去 patch 宿主的 `sessionStats`、不写 localStorage、不覆盖 fetch。
4. **两个百分比并列是设计**：宿主 `usage` 是「会话累计 token 账本」，
   本插件是「后端此刻活跃槽位的前缀缓存命中率」，标签上用 `llama.cpp` 前缀区分。

#### 其它要点

- 数据轮询：`fetch('/plugins/dsh-cache-meter/status')` 每 5 秒；`document.hidden` 时跳过，
  重新可见立刻补一次。
- 明细面板用 `ReactDOM.createPortal` 挂到 `document.body`：槽位文档明确要求
  「fixed overlay 必须 portal 到 body，因为 docked composer 会裁剪它」。
- 关闭方式：Esc、点面板外、再点一次药丸。位置在打开时按药丸 `getBoundingClientRect()`
  反算，`resize` 时重算，左右各留 12px 内边距。
- 文案：本轮没接 locale 服务（那要额外 locale 资源 + 重启才挂载），
  按页面 `lang` 做中英二选一（`STRINGS.zh` / `STRINGS.en`）。
- CSS 走宿主语义 token 并全部带兜底值，不硬编码深浅色色值。
- 样式注入用 `<style id="dcm-css">` 判重，client 模块热重载时不会重复插入。

---

## 三、注册进 profile（本地 link 方式，四步）

profile 根：`C:\Users\HomeMyPC\.dsh\profiles\desktop\`（Dshgo 若是同源，目录结构类比）。

1. **`package.json` dependencies** 加 link：
   ```json
   "dsh-cache-meter": "link:E:\\DeepSeek\\其他\\01_DSH\\dsh-cache-meter"
   ```
2. **`dsh.profile.bundles`** 数组末尾加包名：`"dsh-cache-meter"`。
   > 只加 dependencies 不加 bundles 不行：bundles 才是被 `loadProfileDirectory` 解析成 patch layer 的清单。
3. **`node_modules` 建链接**到源目录（SymbolicLink 最稳；Junction 也可，但对照生效样板用的是 SymbolicLink）。
4. **写 lockfile**：用 harness 自带 pnpm `install` 刷新 `pnpm-lock.yaml`。
   - 自带 node：`C:\Users\HomeMyPC\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe`
   - 自带 pnpm：`...\dependencies\pnpm\bin\pnpm.cjs`

### 本地 link 路径要写对

- 路径里的中文目录（`其他`）和反斜杠在 JSON 里要转义。
- 对照教训：曾把 mcloud 的 link 写成不存在的 `E:\DeepSeek\dsh-mcloud-proxy`，真实源在
  `E:\DeepSeek\其他\01_DSH\dsh-mcloud-proxy`，路径错了 bundle 解析不到会被 skip。

---

## 四、最关键的一条教训：**改完必须重启 harness，运行中进程不热重载插件清单**

> 这一节说的是**插件清单**（profile `package.json` / `dsh.profile.bundles` / link / patch）。
> v0.2.0 补：`lib/client.js` 是热重载的，改它不用重启，见下面的「4.1」。

排查"挂件不显示"时最容易误判的点：

- harness 进程在 **04:27** 启动；profile `package.json` 04:44 才写入、lockfile 04:44、patch 05:06。
- 运行中进程启动时一次性解析 profile 快照，**中途加依赖 / 建链接 / 改 bundle 列表不会被重读**，
  所以挂件一直不出现。
- `cordis.yml`（运行时合成快照）时间戳就是进程启动时间，可用来判断当前进程读到的是哪份清单。

### 挂载失败排查顺序（从外到内）

1. **先重启 harness**（托盘彻底退出再开），排除"进程早于配置写入"这个最常见原因。
2. 看 host 启动 stderr 是否有：`dsh: skipping profile bundle "<包名>": <原因>`。
   - 解析不到目录 → link / 路径 / dependencies 问题；
   - `declares no dsh.bundle` → package.json 缺 `dsh.bundle`；
   - 平台不支持 → `platforms` 声明问题；
   - 版本不兼容 → `engines.dsh` / peerDependencies 版本范围。
3. 静态复刻 bundle 解析（用自带 node）：`createRequire(anchor).resolve.paths(name)` 找 `node_modules/<name>/package.json`，
   确认目录定位、`dsh.bundle`、patch 文件存在、`exports./client`、`dsh.client.platform=web` 都在。
4. host 模块单独 `import()` 验证：导出 `apply` 为 function，模拟最小 ctx 调 `apply` 不抛。
5. `node --check` 分别过 `lib/index.js` / `lib/client.js` 语法。
6. 前端仍不显示：开 DevTools 控制台，搜 `cache-meter` / `client-modules` / `FAILED fiber`，看是 client 没收录还是组件注册抛错。

### 4.1 client 一半是热重载的（2026-12-21 实测）

- 宿主 `@deepseek-ai/dsh-client-hmr` 每 **500ms** stat 轮询 client graph 里每个条目的浏览器产物
  （`dsh.client.immediately` 那一类），mtime 变了就推 `rebuilt` 给已连接的页面；
  页面重新 import 该模块、重跑 `apply`，旧条目随之 dispose。**不需要重启 DSH，也不需要刷新页面。**
- 实测验证方式（不靠肉眼、不靠截图）：改完 `lib/client.js` 后立刻查在线槽位：
  用 `cordis_inspect` 的 `Slots.listSubTree`，`root: "conversation.composer.dock"`，
  看 `occupants` 里有没有 `{ registrant: "dsh-cache-meter", id: "cache-meter", order: 2, active: true }`。
  有 = 客户端已重载并登记成功。
- **不热重载的是 host 一半**（`lib/index.js`）以及 `package.json` / `cordis.patch.yml`：
  这些改了要重启 DSH。所以能只改 client 就不要动 host——本次改版就是这样做到「零重启」的。

### 4.2 会话级门控：为什么只能放在 client 一半（v0.3.0）

需求：药丸只对**本地模型会话**显示；走云端模型的会话不该看见它。

正确判定需要两样东西：①本会话选中的 `{provider, model}`；②该 provider 的 `baseURL` 是否回环。
① 客户端能拿（`ctx.modelDirectories.directoryFor(sessionId).store`，快照 `.current`）。
② 只有 host 侧配置知道。

可选的读法逐条排除过，别重复试：

| 做法 | 结论 |
|---|---|
| `ctx.remote.models.catalog()` | 只有 provider id / name / models，**没有 baseURL**，用不上 |
| 在 `ModelSelection` 里找 baseURL | 类型就是 `{provider, model, reasoningEffort?}`，没有端点 |
| 问 host 后端 `/status` 要模型名 | 现有 payload 只有端口 / 槽位 / 命中率，没有 `props.model_path`；加字段要改 `lib/index.js` → 要重启 → 违反约束 |
| 拿 llama-server 端口和 provider 端口比对 | 本机 provider 走 `localhost:1235` 网关，后端端口是启动时动态分配的，永远对不上 |
| 浏览器直连 llama.cpp 查 `/props` | 跨域 + CSP，还会把后端端口暴露给页面 |
| 写死「本地 provider id 白名单」 | 最脆：用户加一条本地路由就得改代码，已否决 |

#### 4.2.1 先踩的坑一：`exports.inject` 没声明服务，`ctx.*` 全是 undefined

DSH 的 client 插件里，**任何服务都必须写进自己的 `exports.inject` 才可见**。v0.3.0 第一版只写了
`['slots']`，于是 `ctx.remote`、`ctx.configForms` 全部是 `undefined`，`loadLocalRoutes()` 每帧
都走 error 分支 → 门控退到 always-on → **所有会话都显示药丸**（用户报的现象）。

对照材料：宿主自己的 `dsh-client-ui-settings-account/src/client/index.ts` 的 inject 是
`['slots','locale','remote','remote.account','remote.models','theme','configForms','remoteAccess','uiResponsive']`；
`dsh-client-ui-settings-models/src/client/config-form.ts:245` 也明写「every caller declare
`remote.settings` in its own `inject`」。

取证不是靠猜：临时在 client 里塞一个 HTTP 探针（`POST http://127.0.0.1:53999/probe`，
`mode:'no-cors'`，本地 node 收），日志里出现宿主报错
`cannot get property "configForms" without inject`，根因一次钉死。探针验证完已全部删除。

#### 4.2.2 先踩的坑二：`ctx.remote.settings.describe()` 在本机是空表

按 `docs/subsystems/settings.md` 推理（settings 服务会「投影 active profile entries 的 Config」、
form namespace 就是条目 id、`redactSecrets` 只抹 `role('secret')` 所以 `baseURL` 保留、
桌面页是 `owner` 能读）看起来很完美，但实测 `namespaces: []`：

- 本机 profile 目录里**没有 settings 文档**（`hasDocument:false`），配置真值只写在
  `cordis.patch.yml`；`settings/describe` 只投影「设置文档里的命名空间」，46 个活跃条目一个都不在里面。
- 而且 `describe()` 返回的是 **observable 不是数组**，值在
  `describe().store.getSnapshot().view.namespaces`；第一版把它当数组（`value.namespaces`）读，
  即使有值也读不到。

结论：**别再用 `settings/describe` 做门控**，这条路在本机结构上就是空的。

#### 4.2.3 最终方案：`ctx.configForms`（宿主 loader 的活配置镜像）

- `ctx.configForms.describe().store.getSnapshot().view.namespaces` = **所有带 Config schema 的条目**
  （本机 46 个）。
- `ctx.configForms.get(id).store.getSnapshot().value` = 该条目**解析后的 Config 真值**，同步可读。
- 实测形状有两类，都要扫：

  - `llm-pi-ai`：`value.providers.<providerId> = { baseURL, models[], ... }`
    （`all-savorheart`→`https://api.savorheart.com/v1`、`yidongfree`→`http://127.0.0.1:8787/v1`、
    `qwen35ba3b`→`http://localhost:1235/v1`、`chaowen`/`fluxtoken`/`xkzil` 都是公网）。
  - `llm-deepseek`：平铺 `baseURL` + `models[]`（`http://localhost:1235/v1`，
    模型 `qwen4-35b-a3b-ud-abliterated`）。它的 provider 路由 id 是宿主内置的
    `deepseek-official`，**config 里没有这个字符串**，只能靠模型 id 认出来。

  所以门控要用「provider 命中 ∪ model 命中」两条腿，缺一不可。

实现（`lib/client.js`）：

1. `loadLocalRoutes(ctx)` → `ctx.configForms.describe().store.getSnapshot().view.namespaces`，
   逐个 `ctx.configForms.get(ns).store.getSnapshot().value`（函数 `readFormValue`）。
2. 对每个条目的 value 递归 `scanLocalRoutes()`：
    `baseURL / baseUrl / apiBase / endpoint` 命中
    `/^(?:https?:\/\/)?(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)(?::|\/|$)/i`
    的子树 → 收集 `models[].id`、`model`，以及所在 `providers.<key>` 的键。
3. 结果进 `local.models` / `local.providers`（每次整表重建，不增量），TTL 60s；
   订阅 `ctx.configForms.describe().store`（1.5s 节流）重算，另外保留
   `settings/document-updated` 与 `llm/models-updated` 两个 remote 事件。
4. `isLocalSelection({provider, model})`：`model` 或 `provider` 命中白名单即本地会话。
5. 新会话（`directory.current === null`）用 `ctx.remote.models.catalog()` 的
   `value.default` 当兜底选择，否则新开的本地会话会因为「还没存过选择」被误判成非本地。

三处坑写在这里，免得后人重踩：

1. **早退不能放在 hook 中间**。v0.3.0 第一版把 `if (!localSession) return null;` 写在
   `useStatus()` 之后、三个 `useEffect` 之前，从云端会话切回本地会话会触发
   「Rendered more hooks than during the previous render」。早退必须放在**所有 hook 之后**。
2. **隐藏时连轮询都停**。`useStatus(enabled)` 的 effect 依赖 `enabled`，
   非本地会话不 `setInterval`、不 `fetch`，后端 `/slots` 和 host 路由都不会被无谓地打。
3. **降级要保守且分两种**：`ctx.configForms` 不存在 / 抛错 / 命名空间**一个值都读不到** →
   `status='error'` → 退回 v0.2 的「一直显示」，并在 console 留一条 `[dsh-cache-meter]` 警告；
   读得到值、但**一条回环路由都没有** → `status='ready'` + 空白名单
   → 这台机器就是全云端配置，一律不显示。两种情况区别对待，别合并。

验证方法（不用重启、不用 DevTools）：

- 本地模型会话：药丸在，读数正常。
- 切到云端模型会话（或新开会话选云端模型）：药丸消失，统计行不留空位。
- 想确认配置真读到了：`cordis_inspect` 看不到 client 内部状态。本轮验证过的通道是
  **本地 HTTP 探针**：client 里 `fetch('http://127.0.0.1:53999/probe', {mode:'no-cors', body: JSON.stringify(...)})`，
  本地 `node probe-server.mjs` 收。要点：`no-cors` 只发不读响应就能通（不要试图读 body / status）；
  探针服务必须先起好再改代码，否则日志是空的，会误判成「通道不通」。验证完把探针全删。
  （localStorage 没用：LevelDB 的 `.ldb` 是压缩块，读不到明文。）

---

## 五、复用清单（搬到 Dshgo 时逐项核对）

- [ ] 包目录含 `package.json`（exports `.` / `./client` / `./package.json`，`dsh.bundle.patch`，`dsh.client.platform=web`）
- [ ] `cordis.patch.yml` 纯 insert 行，`name` 与包名一致
- [ ] host 导出 `apply(ctx, config)`，服务用 `ctx.inject(['webServer'], ...)`
- [ ] client 用 `window.__ModuleLoader__.load`，`exports.apply / exports.inject=[...] / exports.name`
- [ ] **inject 写全**：用到的服务一个都不能少（`slots` / `configForms` / `remote` / `remote.models` / `modelDirectories`…），少一个就是 `undefined`
- [ ] 前端登记 `conversation.composer.dock` 条目（**自己的新 id**，别复用 `usage`），`slots.register` 带 `name / id / order`
- [ ] 需要按会话门控时：`ctx.configForms`（**不是** `remote.settings.describe`）扫回环 `baseURL`，provider + model 两条腿，别写死 id
- [ ] 门控的早退放在所有 hook 之后；隐藏时关掉轮询
- [ ] 后端发现：进程命令行解析 `--port` / `--api-key`，缓存短 TTL，容错 503/超时/不可达
- [ ] 聚合口径：只算 `n_prompt_tokens > 0` 的活跃槽，空槽不摊薄
- [ ] 路由只放行回环，只读，不外泄 key
- [ ] profile `package.json`：dependencies 加 link + `dsh.profile.bundles` 加包名
- [ ] `node_modules` 链接到源目录，lockfile 刷新
- [ ] **重启 harness** 后再看挂件；不显示按第四节顺序排查

## 六、本机实测数据（口径参考）

- 后端：llama-server 动态端口（实测 64380），命令行 `--port` / `--api-key`（key 长 43），`--parallel 4` 四槽。
- 聚合示例：4 槽，1 活跃；`prompt=63501, cached=50050, processed=13451, cacheRatio≈78.8%`。
- 模型刚加载/新请求时 cached=0 属正常，前缀重复后命中率才上涨。

---

## 七、变更留痕（接手先看这里）

| 版本 | 日期 | 改动 | 是否需重启 |
|---|---|---|---|
| 0.1.0 | 2026-12-18 | `shell.overlay` 右下角浮窗版；host 发现后端 + `/status` 路由 | 是（首次挂载） |
| 0.2.0 | 2026-12-21 | 删掉浮窗，改为登记 `conversation.composer.dock` 第三个药丸（`cache-meter`，order 2），视觉照抄宿主 `StatsPills` | 否（只改 client） |
| 0.3.0 | 2026-12-21 | 会话级门控：只有「本会话模型由回环 `baseURL` 路由提供」才显示；非本地会话不渲染、不轮询；修 hook 顺序早退 bug；降级策略分「读不到配置」与「全云端配置」两种 | 否（只改 client + 文档） |
| 0.3.0-fix | 2026-12-21 | 门控读法从 `remote.settings.describe()` 改为 `ctx.configForms`（4.2.2 / 4.2.3）；`exports.inject` 补全（4.2.1）；provider + model 双命中 | 否（只改 client + 文档） |

**0.3.0-fix 本机实测结论（2026-12-21 02:4x，全部通过探针取证，探针已删除）：**

| 观测点 | 实测值 |
|---|---|
| `ctx.configForms` 命名空间 | 46 个，全部有解析值 |
| 回环路由（扫出来的） | 3 条：`yidongfree` → `127.0.0.1:8787`、`qwen35ba3b` → `localhost:1235`、`llm-deepseek` → `localhost:1235` |
| 本地 model 白名单 | `qwen3.8-max`、`mai_replier-9b-v3`、`qwen4-35b-a3b-ud-abliterated` |
| 本地会话 | `deepseek-official` / `qwen4-35b-a3b-ud-abliterated` → `status:'ready'`、`localSession:true` |
| 云端会话 | `all-savorheart` / `deepseek-v4.1-flash-1214` → `status:'ready'`、`localSession:false` |

只要这两个观测点一个 true 一个 false，门控就是对的；若两个都 true，说明还没读到配置（`status='error'`），
按 4.2.1 先查 `inject`，再按 4.2.2 查返回形状，别退回去加重试或白名单。
