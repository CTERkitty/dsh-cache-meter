/**
 * dsh-cache-meter —— 浏览器一半。
 *
 * 登记到 composer 统计行 `conversation.composer.dock`（宿主自带的 activity / usage
 * 药丸就在这一行），作为同排第三个药丸，样式/字号/圆角沿用宿主统计控件
 * （dsh-client-ui-chat/src/client/chat/StatsPills.tsx 与 StatsPills.module.css）。
 *
 * v0.3.0：会话级门控 —— 只有「当前会话选中的模型由本地（回环地址）路由提供」时才显示。
 *   判定链：ctx.modelDirectories 拿到本会话 current={provider, model}
 *         → ctx.configForms（宿主 loader 的活配置镜像，每项给 resolved value）
 *           遍历全部配置条目，挑出 baseURL 指向 127.0.0.1 / localhost 的路由，
 *           收集它们的 provider 键与 models[].id
 *         → provider 或 model 命中任一集合，才算本地模型会话。
 *   这不是猜：configForms 的 value 就是宿主解析后真正在用的配置，所以换模型、
 *   加/删本地路由都自动生效，本文件不用改。注意 ctx.configForms 必须在 inject 里
 *   声明（见文件末尾），否则 ctx.configForms 是 undefined，门控会退化成 always-on。
 *
 * 四条硬约束（改动时别破坏）：
 *   1. 只在识别到 llama.cpp 后端（host /status 返回 ok=true 且 totalSlots>0）**且**本会话
 *      用本地模型时才渲染；不满足就 return null，一个 DOM 节点都不留。
 *   2. 不占用宿主 usage 药丸的 id：OpenAI / Anthropic / Gemini 的 token 缓存口径原样保留。
 *   3. 只读 host 路由 `/plugins/dsh-cache-meter/status`，不直连后端、不碰密钥。
 *   4. 后端瞬时失败（503 Loading model 等）不卸载药丸：门控一旦成立就锁存，只把读数置为「—」。
 *
 * 热更新：宿主 @deepseek-ai/dsh-client-hmr 每 500ms stat 轮询各 client 产物，
 * 本文件改动会被推送重建，页面自动重载本模块、重跑 apply，无需重启 DSH、无需刷新页面。
 */
window.__ModuleLoader__.load({
  id: 'dsh-cache-meter',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    var React = require('react');
    var ReactDOM = require('react-dom');
    var h = React.createElement;

    /** host 路由前缀，与 lib/index.js 的 ROUTE_BASE 保持一致。 */
    var BASE = '/plugins/dsh-cache-meter';
    /** 宿主底部统计行槽位。 */
    var DOCK_SLOT = 'conversation.composer.dock';
    /** 本插件在这个 list 槽位里的条目 id（不能叫 usage / activity，否则会顶掉宿主条目）。 */
    var ENTRY_ID = 'cache-meter';
    /** order 2：排在宿主 activity(0) / usage(1) 之后。 */
    var ENTRY_ORDER = 2;
    /** 轮询间隔；宿主侧后端端口解析有 30s TTL，5s 足够。 */
    var POLL_MS = 5000;
    /** 单次 /status 的最长等待：host 侧最坏 6s 解析 + 后端超时，必须小于轮询间隔。 */
    var FETCH_TIMEOUT_MS = 4000;
    /** 本地路由表缓存时间。 */
    var LOCAL_TTL_MS = 60000;

    // ---------------------------------------------------------------- 文案 ---
    // 本轮没有接 locale 服务（那要额外 locale 资源 + 重启才挂载），
    // 按页面语言做最小中英二选一，够用且不影响热更新。
    var STRINGS = {
      zh: {
        tag: 'llama.cpp',
        title: 'llama.cpp 前缀缓存',
        rowSlots: '活跃槽位',
        rowCached: '本槽缓存读取',
        rowUncached: '本槽未缓存',
        rowPrompt: '本槽 prompt 总量',
        rowBackend: '后端',
        rowUpdated: '更新',
        sectionSlots: '当前活跃槽位',
        slotName: '槽 {id}',
        processing: '处理中',
        idle: '空闲',
        noSlots: '后端暂无活跃槽位',
        ago: '{n} 秒前',
        now: '刚刚',
        stale: '后端未响应，下面是上次读数',
        tip: 'llama.cpp 前缀缓存命中 {pct} · 活跃槽 {active}/{total}',
        tipStale: 'llama.cpp 后端暂时未响应',
      },
      en: {
        tag: 'llama.cpp',
        title: 'llama.cpp prefix cache',
        rowSlots: 'Active slots',
        rowCached: 'Slot cache read',
        rowUncached: 'Slot uncached',
        rowPrompt: 'Slot prompt total',
        rowBackend: 'Backend',
        rowUpdated: 'Updated',
        sectionSlots: 'Active slots',
        slotName: 'Slot {id}',
        processing: 'processing',
        idle: 'idle',
        noSlots: 'No active slot on the backend',
        ago: '{n}s ago',
        now: 'just now',
        stale: 'Backend did not answer; showing the previous reading',
        tip: 'llama.cpp prefix cache hit {pct} · {active}/{total} slots active',
        tipStale: 'llama.cpp backend is not answering',
      },
    };

    function detectLang() {
      try {
        var lang = (document.documentElement && document.documentElement.getAttribute('lang')) || '';
        if (lang) return /^zh/i.test(lang) ? 'zh' : 'en';
        var nav = (navigator && (navigator.language || navigator.userLanguage)) || '';
        return /^zh/i.test(nav) ? 'zh' : 'en';
      } catch {
        return 'zh';
      }
    }

    function strings() {
      return STRINGS[detectLang()] || STRINGS.zh;
    }

    function fill(template, values) {
      return String(template).replace(/\{(\w+)\}/g, function (whole, key) {
        return Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : whole;
      });
    }

    // ---------------------------------------------------------------- 样式 ---
    // 全部使用宿主语义 token（--dsw-alias-* / --dsw-radius-* / --dsh-content-*），不写死深浅色。
    // 药丸尺寸照抄宿主 StatsPills.module.css，保证和 activity / usage 药丸同排一致；
    // 面板照抄 stat-dialog.module.css 的 token 组合（含 elevation stroke 与滚动条 token）。
    var CSS = [
      '.dcm-anchor{display:inline-flex;min-width:0;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px))}',
      '.dcm-pill{display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;max-width:100%;padding:1px 8px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-variant-numeric:tabular-nums;line-height:inherit;white-space:nowrap;cursor:pointer}',
      '.dcm-pill[data-stale="true"]{color:var(--dsw-alias-label-quaternary)}',
      '.dcm-pill svg{width:14px;height:14px;flex:none}',
      '@media (hover:hover){.dcm-pill:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}',
      '.dcm-pill[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}',
      '.dcm-label{min-width:0;overflow:hidden;text-overflow:ellipsis}',
      '.dcm-sep{color:var(--dsw-alias-separator-primary);margin:0 6px}',
      '.dcm-panel{position:fixed;z-index:1100;box-sizing:border-box;width:max-content;min-width:min(300px,calc(100vw - 24px));max-width:min(440px,calc(100vw - 24px));overflow-x:hidden;overflow-y:auto;padding:16px;border:0;outline:none;border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);backdrop-filter:var(--dsw-menu-backdrop-filter);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;cursor:default;scrollbar-color:var(--dsw-alias-scrollbar-thumb,var(--dsw-alias-border-l2)) transparent;scrollbar-width:thin}',
      '.dcm-head{display:flex;justify-content:space-between;gap:16px;margin-bottom:8px;color:var(--dsw-alias-label-primary);font-weight:500}',
      '.dcm-title{display:inline-flex;align-items:center;gap:6px;min-width:0}',
      '.dcm-title svg{width:14px;height:14px;flex:none}',
      '.dcm-headval{font-variant-numeric:tabular-nums}',
      '.dcm-rule{margin-bottom:10px;border-top:.5px solid var(--dsw-alias-border-l2)}',
      '.dcm-bar{height:4px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);overflow:hidden;margin:0 0 12px}',
      '.dcm-bar > i{display:block;height:100%;border-radius:999px;background:var(--dsw-alias-brand-primary)}',
      '.dcm-rows{display:grid;grid-template-columns:minmax(76px,auto) minmax(0,1fr);gap:6px 16px;margin:0;color:var(--dsw-alias-label-tertiary)}',
      '.dcm-rows dt,.dcm-rows dd{min-width:0;margin:0}',
      '.dcm-rows dd{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;text-align:right}',
      '.dcm-section{display:flex;align-items:center;gap:8px;margin:14px 0 8px;color:var(--dsw-alias-label-primary);font-weight:500}',
      '.dcm-section::after{content:"";flex:1;border-top:.5px solid var(--dsw-alias-border-l2)}',
      '.dcm-empty,.dcm-note{color:var(--dsw-alias-label-tertiary)}',
      '.dcm-note{margin:0 0 8px}',
    ].join('');

    function injectStyles() {
      if (typeof document === 'undefined') return;
      var style = document.getElementById('dcm-css');
      if (style === null) {
        style = document.createElement('style');
        style.id = 'dcm-css';
        (document.head || document.documentElement).appendChild(style);
      }
      // 每次都重写：client 模块热重载后样式必须跟着更新，否则改了 CSS 看不到变化。
      style.textContent = CSS;
    }

    // ---------------------------------------------------------------- 数据 ---
    function request(path) {
      var options = { headers: { accept: 'application/json' } };
      if (typeof AbortController === 'function') {
        var controller = new AbortController();
        options.signal = controller.signal;
        var timer = setTimeout(function () { controller.abort(); }, FETCH_TIMEOUT_MS);
      }
      return fetch(BASE + path, options)
        .then(function (response) {
          return response.text().then(function (text) {
            var data = null;
            try { data = JSON.parse(text); } catch { data = { ok: false, error: String(text).slice(0, 300) }; }
            if (!response.ok) throw new Error((data && (data.error || data.message)) || ('HTTP ' + response.status));
            return data;
          });
        })
        .then(function (data) {
          if (timer) clearTimeout(timer);
          return data;
        }, function (error) {
          if (timer) clearTimeout(timer);
          throw error;
        });
    }

    /**
     * 百分比读法：宿主 usage 药丸的原则是「部分命中永远不四舍五入成 100%」，
     * 这里照抄——只有真正 100% 才写 100，99.5% 以上退到 99.9 / 99.99。
     */
    function pctText(ratio) {
      if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—';
      if (ratio >= 1) return '100%';
      if (ratio >= 0.99995) return '99.99%';
      if (ratio >= 0.9995) return '99.9%';
      return String(Math.round(ratio * 100)) + '%';
    }

    function fmt(n) {
      if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
      return Number(n).toLocaleString();
    }

    /**
     * 判定是不是 llama.cpp：host 只在后端 /slots 真返回槽位数组时才给 ok=true。
     * 任何 ok !== true / totalSlots 缺失的情况一律当作“非 llama.cpp”。
     * 已识别但暂时没有带 prompt 的槽位（cacheRatio=null）仍然算 llama.cpp。
     */
    function isLlamaCpp(data) {
      return !!(data && data.ok === true && Number(data.totalSlots) > 0);
    }

    // --------------------------------------------------- 会话级门控：本地路由 ---
    // 真相来源是 ctx.configForms —— 宿主 loader 的活配置镜像（每个配置条目的已解析值），
    // 只认 baseURL 指向回环地址的路由；它们声明的 provider 键 / models[].id 就是本地模型集合。
    var LOOPBACK = /^(?:https?:\/\/)?(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)(?::|\/|$)/i;

    var local = {
      /** 'idle' | 'loading' | 'ready' | 'error' */
      status: 'idle',
      models: Object.create(null),
      providers: Object.create(null),
      /** 没保存过模型选择的会话（新会话）回退到部署默认选择。 */
      defaultSelection: null,
      defaultLoading: false,
      /** 每次状态变化自增，用来逼 React 重算门控。 */
      tick: 0,
      /** 至少成功读过一次配置：刷新期间沿用旧表，不留空窗。 */
      hasData: false,
      failedAt: 0,
      loadedAt: 0,
      listeners: [],
      warning: null,
    };

    function notifyLocal() {
      local.tick += 1;
      var list = local.listeners.slice();
      for (var i = 0; i < list.length; i += 1) {
        try { list[i](); } catch {}
      }
    }

    function subscribeLocal(listener) {
      local.listeners.push(listener);
      return function () {
        var index = local.listeners.indexOf(listener);
        if (index >= 0) local.listeners.splice(index, 1);
      };
    }

    function isLoopbackUrl(url) {
      return typeof url === 'string' && url.length > 0 && LOOPBACK.test(url.trim());
    }

    function scanLocalRoutes(node, models, providers, providerKey) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i += 1) scanLocalRoutes(node[i], models, providers, null);
        return;
      }
      if (node.providers && typeof node.providers === 'object' && !Array.isArray(node.providers)) {
        var keys = Object.keys(node.providers);
        for (var p = 0; p < keys.length; p += 1) {
          scanLocalRoutes(node.providers[keys[p]], models, providers, keys[p]);
        }
      }
      var url = node.baseURL || node.baseUrl || node.apiBase || node.endpoint;
      if (isLoopbackUrl(url)) {
        if (providerKey) providers[providerKey] = true;
        if (Array.isArray(node.models)) {
          for (var m = 0; m < node.models.length; m += 1) {
            var model = node.models[m];
            if (model && typeof model.id === 'string') models[model.id] = true;
          }
        }
        if (typeof node.model === 'string') models[node.model] = true;
      }
      var names = Object.keys(node);
      for (var n = 0; n < names.length; n += 1) {
        if (names[n] === 'providers') continue;
        var child = node[names[n]];
        if (child && typeof child === 'object') scanLocalRoutes(child, models, providers, providerKey);
      }
    }

    /**
     * 读出某个配置条目的「已解析值」（writable 视图里的 value）。
     * 入口是 ctx.configForms —— 宿主 loader 的活配置镜像，本体在页面里同步可读，
     * 所以换模型 / 加路由立刻生效，不需要刷新。
     */
    function readFormValue(ctx, id) {
      try {
        var ctrl = ctx.configForms.get(id);
        var store = ctrl && ctrl.store;
        var snap = store && typeof store.getSnapshot === 'function' ? store.getSnapshot() : null;
        return snap && typeof snap === 'object' ? snap.value : null;
      } catch (error) {
        return null;
      }
    }

    /**
     * 刷新本地路由表：遍历 configForms 里每个带 schema 的配置条目，
     * 收集 baseURL 指向回环地址的路由（provider 键 + 它声明的模型 id）。
     * 只用「宿主解析后的值」，不看任何 provider 名字白名单。
     */
    function loadLocalRoutes(ctx) {
      var namespaces = null;
      try {
        var obs = ctx && ctx.configForms && typeof ctx.configForms.describe === 'function'
          ? ctx.configForms.describe()
          : null;
        var snap = obs && obs.store && typeof obs.store.getSnapshot === 'function'
          ? obs.store.getSnapshot()
          : null;
        namespaces = snap && snap.view && Array.isArray(snap.view.namespaces) ? snap.view.namespaces : null;
      } catch (error) {
        local.warning = String((error && error.message) || error);
        namespaces = null;
      }
      if (!namespaces) {
        local.status = 'error';
        local.failedAt = Date.now();
        local.warning = local.warning || 'configForms unavailable';
        console.warn('[dsh-cache-meter] ' + local.warning + ', falling back to always-on');
        notifyLocal();
        return;
      }
      var models = Object.create(null);
      var providers = Object.create(null);
      var valued = 0;
      for (var i = 0; i < namespaces.length; i += 1) {
        var id = namespaces[i] && namespaces[i].ns;
        if (!id) continue;
        var value = readFormValue(ctx, String(id));
        if (!value || typeof value !== 'object') continue;
        valued += 1;
        scanLocalRoutes(value, models, providers, null);
      }
      if (!valued) {
        // 一个配置值都读不到：接口形状变了。退回旧行为（一直显示），不让药丸凭空消失。
        local.status = 'error';
        local.failedAt = Date.now();
        local.warning = 'configForms returned no values';
        console.warn('[dsh-cache-meter] ' + local.warning + ', falling back to always-on');
        notifyLocal();
        return;
      }
      local.models = models;
      local.providers = providers;
      local.hasData = true;
      local.status = 'ready';
      local.loadedAt = Date.now();
      local.warning = null;
      notifyLocal();
    }

    function ensureLocalRoutes(ctx) {
      if (local.status === 'loading') return;
      var at = local.status === 'error' ? local.failedAt : local.loadedAt;
      if (at > 0 && Date.now() - at < LOCAL_TTL_MS) return;
      loadLocalRoutes(ctx);
    }

    function isLocalSelection(selection) {
      if (local.status === 'error') return true;
      if (!local.hasData || !selection) return false;
      if (selection.model && local.models[selection.model]) return true;
      if (selection.provider && local.providers[selection.provider]) return true;
      return false;
    }

    /**
     * 新会话还没有保存过选择（directory.current === null），宿主会按部署默认选择跑。
     * 这里把同一份默认选择取回来，避免“空白会话里明明在跑本地模型却不显示”。
     */
    function ensureDefaultSelection(ctx) {
      if (local.defaultSelection || local.defaultLoading) return;
      local.defaultLoading = true;
      var call = null;
      try {
        call = ctx && ctx.remote && ctx.remote.models && typeof ctx.remote.models.catalog === 'function'
          ? ctx.remote.models.catalog()
          : null;
      } catch {
        call = null;
      }
      if (!call || typeof call.then !== 'function') {
        local.defaultLoading = false;
        return;
      }
      call.then(function (response) {
        local.defaultLoading = false;
        if (!response || response.ok !== true || !response.value || !response.value.default) return;
        var fallback = response.value.default;
        local.defaultSelection = { provider: String(fallback.provider), model: String(fallback.model) };
        notifyLocal();
      }).catch(function () {
        local.defaultLoading = false;
      });
    }

    var pluginCtx = null;

    /** 订阅本地路由表 / 默认选择的变化；返回值只是“重算信号”。 */
    function useLocalInfo() {
      var state = React.useState(local.tick);
      var setTick = state[1];
      React.useEffect(function () {
        var unsubscribe = subscribeLocal(function () { setTick(local.tick); });
        ensureLocalRoutes(pluginCtx);
        ensureDefaultSelection(pluginCtx);
        return unsubscribe;
      }, []);
      return state[0];
    }

    /** 读本会话当前选中的模型（ctx.modelDirectories → 每会话共享目录）。 */
    function useSelection(sessionId) {
      var state = React.useState(null);
      var selection = state[0];
      var setSelection = state[1];
      React.useEffect(function () {
        var ctx = pluginCtx;
        if (!ctx || !sessionId) return undefined;
        var directory = null;
        try {
          directory = ctx.modelDirectories ? ctx.modelDirectories.directoryFor(sessionId) : null;
        } catch {
          directory = null;
        }
        var store = directory && directory.store;
        if (!store) return undefined;
        function pick(snapshot) {
          var current = snapshot && snapshot.current;
          if (!current) return null;
          return { provider: String(current.provider), model: String(current.model) };
        }
        function read() {
          var next = null;
          try { next = pick(store.getSnapshot()); } catch { next = null; }
          setSelection(function (prev) {
            if (prev === next) return prev;
            if (prev && next && prev.provider === next.provider && prev.model === next.model) return prev;
            return next;
          });
        }
        read();
        var unsubscribe = typeof store.subscribe === 'function' ? store.subscribe(read) : null;
        return function () {
          try {
            if (typeof unsubscribe === 'function') unsubscribe();
            else if (unsubscribe && typeof unsubscribe.dispose === 'function') unsubscribe.dispose();
          } catch {}
        };
      }, [sessionId]);
      return selection;
    }

    /**
     * 5 秒轮询；页面隐藏时不打请求，重新可见时立刻补一次；同一时刻只允许一个请求在飞。
     * enabled=false（非本地模型会话）时连轮询都不开：不占后端 /slots，也不给 host 路由添流量。
     */
    function useStatus(enabled) {
      var state = React.useState({ data: null, error: null });
      var box = state[0];
      var setBox = state[1];
      var busy = React.useRef(false);

      React.useEffect(function () {
        if (!enabled) return undefined;
        var alive = true;
        function tick() {
          if (typeof document !== 'undefined' && document.hidden) return;
          if (busy.current) return;
          busy.current = true;
          request('/status')
            .then(function (result) {
              busy.current = false;
              if (alive) setBox({ data: result, error: null });
            })
            .catch(function (error) {
              busy.current = false;
              if (alive) setBox(function (prev) { return { data: prev.data, error: String((error && error.message) || error) }; });
            });
        }
        tick();
        var timer = setInterval(tick, POLL_MS);
        function onVisible() { if (!document.hidden) tick(); }
        document.addEventListener('visibilitychange', onVisible);
        return function () {
          alive = false;
          clearInterval(timer);
          document.removeEventListener('visibilitychange', onVisible);
        };
      }, [enabled]);

      return box;
    }

    // ---------------------------------------------------------------- 图标 ---
    /** 14px 线稿「层叠缓存」图标：与宿主 usage 药丸的数据库图标明确区分。 */
    function CacheIcon(key) {
      return h('svg', {
        key: key,
        viewBox: '0 0 14 14',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      }, [
        h('path', { key: 'a', d: 'M7 2.1 12 4.7 7 7.3 2 4.7 7 2.1Z' }),
        h('path', { key: 'b', d: 'M2 7.1 7 9.7 12 7.1' }),
        h('path', { key: 'c', d: 'M2 9.5 7 12.1 12 9.5' }),
      ]);
    }

    // ---------------------------------------------------------------- 面板 ---
    function Panel(props) {
      var S = strings();
      var data = props.data;
      var stale = props.stale;
      var anchorRect = props.anchorRect;
      var panelRef = props.panelRef;

      var port = data && data.backend && Number(data.backend.port) ? Number(data.backend.port) : null;
      var age = data && Number.isFinite(data.fetchedAt) ? Math.max(0, Math.round((Date.now() - data.fetchedAt) / 1000)) : null;
      var updated = age === null ? '—' : (age <= 1 ? S.now : fill(S.ago, { n: age }));
      var ratio = data && Number.isFinite(data.cacheRatio) ? data.cacheRatio : null;

      var style = {};
      var viewportWidth = (typeof window !== 'undefined' && window.innerWidth) || 1280;
      var viewportHeight = (typeof window !== 'undefined' && window.innerHeight) || 800;
      if (anchorRect) {
        var maxLeft = Math.max(12, viewportWidth - 452);
        style.left = Math.min(Math.max(anchorRect.left, 12), maxLeft) + 'px';
        style.bottom = Math.max(12, viewportHeight - anchorRect.top + 8) + 'px';
        // 面板顶端不许顶到标题栏：按药丸的实际高度收口。
        style.maxHeight = Math.max(160, anchorRect.top - 16) + 'px';
      }

      var rows = [
        [S.rowSlots, data ? (data.activeSlots + ' / ' + data.totalSlots) : '—'],
        [S.rowCached, data ? fmt(data.totalCached) + ' tok' : '—'],
        [S.rowUncached, data ? fmt(data.totalProcessed) + ' tok' : '—'],
        [S.rowPrompt, data ? fmt(data.totalPrompt) + ' tok' : '—'],
        [S.rowBackend, '127.0.0.1:' + (port === null ? '—' : port)],
        [S.rowUpdated, updated],
      ];

      var rowChildren = [];
      for (var i = 0; i < rows.length; i += 1) {
        rowChildren.push(h('dt', { key: 'k' + i }, rows[i][0]));
        rowChildren.push(h('dd', { key: 'v' + i }, rows[i][1]));
      }

      var slotChildren = [];
      var slots = data && Array.isArray(data.slots) ? data.slots : [];
      if (slots.length) {
        slotChildren.push(h('div', { className: 'dcm-section', key: 'sh' }, S.sectionSlots));
        var grid = [];
        for (var j = 0; j < slots.length; j += 1) {
          var slot = slots[j];
          var state = slot.processing ? S.processing : S.idle;
          grid.push(h('dt', { key: 's' + j }, fill(S.slotName, { id: slot.id }) + ' · ' + state));
          grid.push(h('dd', { key: 'd' + j }, fmt(slot.cached) + ' / ' + fmt(slot.prompt) + ' · ' + pctText(slot.cacheRatio)));
        }
        slotChildren.push(h('dl', { className: 'dcm-rows', key: 'sgrid' }, grid));
      } else {
        slotChildren.push(h('div', { className: 'dcm-empty', key: 'snone' }, S.noSlots));
      }

      return h('div', {
        className: 'dcm-panel',
        role: 'dialog',
        'aria-label': S.title,
        tabIndex: -1,
        ref: panelRef,
        style: style,
      }, [
        h('div', { className: 'dcm-head', key: 'head' }, [
          h('span', { className: 'dcm-title', key: 't' }, [CacheIcon('icon'), S.title]),
          h('span', { className: 'dcm-headval', key: 'v' }, pctText(ratio)),
        ]),
        h('div', { className: 'dcm-rule', key: 'rule' }),
        h('div', { className: 'dcm-bar', key: 'bar' }, [
          h('i', { key: 'fill', style: { width: ratio === null ? '0%' : Math.round(ratio * 100) + '%' } }),
        ]),
        stale ? h('p', { className: 'dcm-note', key: 'stale' }, S.stale) : null,
        h('dl', { className: 'dcm-rows', key: 'rows' }, rowChildren),
        slotChildren.length ? h('div', { key: 'slots' }, slotChildren) : null,
      ]);
    }

    // ------------------------------------------------------------ 药丸主体 ---
    function CacheMeterPillView(props) {
      var S = strings();
      useLocalInfo();
      var sessionId = props && props.sessionId ? props.sessionId : null;
      var selection = useSelection(sessionId);
      var effective = selection || local.defaultSelection;
      // 门控：本会话当前选中的模型是否由回环地址（本地）路由提供。
      // sessionId 拿不到时不做门控（退回 v0.2 的行为），绝不因为一个缺失的 prop 让药丸消失。
      var localSession = sessionId ? isLocalSelection(effective) : true;
      // 非本地会话连轮询都不开——隐藏时一行网络请求都不发。
      var box = useStatus(localSession);

      var openState = React.useState(false);
      var open = openState[0];
      var setOpen = openState[1];
      var anchorRef = React.useRef(null);
      var panelRef = React.useRef(null);
      var rectState = React.useState(null);
      var anchorRect = rectState[0];
      var setAnchorRect = rectState[1];

      // 门控看的是“本会话的模型是不是本地路由”，与后端当次是否 503 无关：
      // 后端瞬时失败只把读数置成「—」，药丸位置不动，统计行不会左右跳。
      // 切到云端模型（或切换会话）时把面板一起收掉。
      React.useEffect(function () {
        if (!localSession && open) setOpen(false);
      }, [localSession, open]);

      var live = isLlamaCpp(box.data);
      var data = box.data;
      var stale = !live;

      // 打开时测量药丸位置（面板 portal 到 body，fixed 定位在药丸正上方）；
      // 窗口缩放、页面滚动、侧栏开合、队列增长都会移动输入框，必须持续跟随。
      React.useEffect(function () {
        if (!open) { setAnchorRect(null); return undefined; }
        function place() {
          var node = anchorRef.current;
          if (!node) return;
          var bounds = node.getBoundingClientRect();
          setAnchorRect({ left: bounds.left, top: bounds.top, height: bounds.height });
        }
        place();
        window.addEventListener('resize', place);
        window.addEventListener('scroll', place, true);
        var observer = null;
        if (typeof ResizeObserver === 'function' && anchorRef.current) {
          observer = new ResizeObserver(place);
          observer.observe(anchorRef.current);
        }
        return function () {
          window.removeEventListener('resize', place);
          window.removeEventListener('scroll', place, true);
          if (observer) observer.disconnect();
        };
      }, [open]);

      // Escape / 面板外点击关闭；打开时把焦点交给面板，关闭时还给药丸。
      React.useEffect(function () {
        if (!open) return undefined;
        var panel = panelRef.current;
        if (panel && typeof panel.focus === 'function') panel.focus();
        function onPointer(event) {
          var node = panelRef.current;
          var anchor = anchorRef.current;
          if (node && node.contains(event.target)) return;
          if (anchor && anchor.contains(event.target)) return;
          setOpen(false);
        }
        function onKey(event) { if (event.key === 'Escape') setOpen(false); }
        document.addEventListener('pointerdown', onPointer, true);
        document.addEventListener('keydown', onKey, true);
        return function () {
          document.removeEventListener('pointerdown', onPointer, true);
          document.removeEventListener('keydown', onKey, true);
          var anchor = anchorRef.current;
          var button = anchor && anchor.querySelector ? anchor.querySelector('button') : null;
          if (button && typeof button.focus === 'function') button.focus();
        };
      }, [open]);

      var ratio = data && live && Number.isFinite(data.cacheRatio) ? data.cacheRatio : null;
      var reading;
      if (!live) reading = '—';
      else if (ratio === null) reading = S.idle;
      else reading = pctText(ratio);

      var tip = live
        ? fill(S.tip, { pct: pctText(ratio), active: data.activeSlots, total: data.totalSlots })
        : S.tipStale;

      var label = [
        S.tag,
        h('span', { className: 'dcm-sep', key: 'sep', 'aria-hidden': true }, '·'),
        reading,
      ];

      // 早退必须放在所有 hook 之后：hook 数量不能随 localSession 变化，
      // 否则从云端会话切回本地会话时 React 会报 hook 数量不一致。
      if (!localSession) return null;

      return h('span', {
        className: 'dcm-anchor',
        ref: anchorRef,
        'data-composer-stat': ENTRY_ID,
      }, [
        h('button', {
          key: 'pill',
          type: 'button',
          className: 'dcm-pill',
          'data-stale': stale ? 'true' : 'false',
          'aria-label': tip,
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          onClick: function () { setOpen(!open); },
        }, [CacheIcon('icon'), h('span', { className: 'dcm-label', key: 'label' }, label)]),
        open && anchorRect
          ? ReactDOM.createPortal(
              h(Panel, {
                data: data,
                stale: stale,
                anchorRect: anchorRect,
                panelRef: panelRef,
              }),
              document.body,
            )
          : null,
      ]);
    }

    var CacheMeterPill = React.memo(CacheMeterPillView);

    // ------------------------------------------------------------ 插件装配 ---
    function apply(ctx) {
      pluginCtx = ctx;
      try { injectStyles(); } catch (error) {
        console.error('[dsh-cache-meter] 样式注入失败：', error);
      }

      // 本地路由表：首帧加载 + 配置变化时刷新（settings/document-updated 由宿主广播）。
      try { ensureLocalRoutes(ctx); } catch (error) {
        console.warn('[dsh-cache-meter] 本地路由探测失败：', error);
      }
      // 配置镜像一变（换 providers / 改 baseURL / 存模型选择）就重算；
      // 1.5s 节流，避免宿主连续回放时把扫描打爆。
      try {
        var formsStore = ctx.configForms && typeof ctx.configForms.describe === 'function'
          ? ctx.configForms.describe().store
          : null;
        if (formsStore && typeof formsStore.subscribe === 'function') {
          var lastAt = 0;
          var stopForms = formsStore.subscribe(function () {
            var now = Date.now();
            if (now - lastAt < 1500) return;
            lastAt = now;
            local.loadedAt = 0;
            loadLocalRoutes(ctx);
            local.defaultSelection = null;
            ensureDefaultSelection(ctx);
          });
          ctx.effect(function () {
            return function () { try { stopForms(); } catch {} };
          }, 'dsh-cache-meter: config-forms');
        }
      } catch (error) {
        console.warn('[dsh-cache-meter] configForms 订阅失败：', error);
      }
      try {
        if (ctx.remote && typeof ctx.remote.$on === 'function') {
          ctx.remote.$on('settings/document-updated', function () {
            // 改了模型路由（新增/删除/改 baseURL）→ 本地路由表和默认选择都要重算。
            local.loadedAt = 0;
            local.status = 'idle';
            local.defaultSelection = null;
            ensureLocalRoutes(ctx);
            ensureDefaultSelection(ctx);
          });
          ctx.remote.$on('llm/models-updated', function () {
            local.defaultSelection = null;
            ensureDefaultSelection(ctx);
          });
        }
      } catch {}

      try {
        ctx.effect(function () {
          // 只登记一个 composer dock 条目；宿主 activity / usage 两个药丸原样保留。
          var dispose = ctx.slots.inject(DOCK_SLOT, function () {
            return ctx.slots.register({ name: DOCK_SLOT, id: ENTRY_ID, order: ENTRY_ORDER }, CacheMeterPill);
          });
          return function () {
            try { dispose(); } catch {}
          };
        }, 'dsh-cache-meter: dock');
      } catch (error) {
        console.error('[dsh-cache-meter] dock 注册失败：', error);
      }

      return function () {};
    }

    exports.apply = apply;
    // 插件能看到的服务必须在 inject 里声明：'slots' 给药丸座位，'configForms' 给宿主
    // 配置镜像（门控的唯一真相来源），'remote.models' 给部署默认模型，'modelDirectories'
    // 给本会话的模型选择。少声明一个，ctx.<name> 就是 undefined —— v0.2 只声明了
    // 'slots'，结果 ctx.configForms / ctx.remote.settings 全是 undefined，门控只能
    // 退化到 always-on（所有会话都显示药丸）。'remote' / 'remote.settings' 现在只剩
    // settings/document-updated 事件订阅在用。
    exports.inject = ['slots', 'remote', 'remote.settings', 'remote.models', 'modelDirectories', 'configForms'];
    exports.name = 'dsh-cache-meter';
    return module.exports;
  },
});
