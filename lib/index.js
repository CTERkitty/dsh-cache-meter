/**
 * dsh-cache-meter —— host 一半。
 *
 * 背景：DSH 自带 Token 用量面板把缓存命中读成 0%，是因为本地 Bionic 走
 * OpenAI-compatible 网关，响应 usage 里不带 cached_tokens 字段（实测
 * prompt_tokens / completion_tokens / completion_tokens_details，无缓存明细）。
 * 真正的前缀缓存命中率在 llama.cpp 原生 `GET /slots` 里：
 *   - n_prompt_tokens          该槽当前 prompt 总量（含缓存）
 *   - n_prompt_tokens_cache    命中前缀缓存的 token 数
 *   - n_prompt_tokens_processed 本次新处理（未命中）的 token 数
 *
 * 网关 1235 只代理 /v1，不透传 /slots；/slots 只在后端动态端口上、且需要
 * 命令行里的真实 api-key。后端端口动态、key 每次启动可能变，所以这里：
 *   1. spawn powershell 读 llama-server 进程命令行，解析 --port / --api-key；
 *   2. 解析结果缓存一段短时间（避免每个请求都拉起一次 PowerShell）；
 *   3. fetch 后端 /slots，按“有 prompt 的活跃槽位”聚合命中率，空槽位不摊薄；
 *   4. 挂一组只回环的只读路由，供同源前端拉取 JSON。
 *
 * 只读：不写后端配置、不读凭据库、不携带任何上游密钥外发。
 */
import { spawn } from 'node:child_process';

/** 路由前缀，与前端 client.js 的 BASE 保持一致。 */
export const ROUTE_BASE = '/plugins/dsh-cache-meter';

/** 后端端口/key 解析结果缓存时长（毫秒）。 */
const RESOLVE_TTL_MS = 30_000;
/** 单次后端请求超时（毫秒）。 */
const FETCH_TIMEOUT_MS = 6_000;

/** @type {{ port: string, key: string, at: number } | null} */
let resolved = null;

/**
 * 从进程命令行解析后端端口与 api-key。
 * 只认 llama-server.exe；解析不到返回 null。
 * @returns {Promise<{ port: string, key: string } | null>}
 */
function resolveBackend() {
  return new Promise((resolve) => {
    const ps =
      "Get-CimInstance Win32_Process -Filter \"Name='llama-server.exe'\" | " +
      "ForEach-Object { $_.CommandLine }";
    let child;
    let out = '';
    let err = '';
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
        windowsHide: true,
      });
    } catch {
      finish(null);
      return;
    }
    if (child.stdout && child.stdout.setEncoding) child.stdout.setEncoding('utf8');
    if (child.stderr && child.stderr.setEncoding) child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(null);
    }, FETCH_TIMEOUT_MS);
    child.on('error', () => {
      clearTimeout(timer);
      finish(null);
    });
    child.on('close', () => {
      clearTimeout(timer);
      const line = String(out || '').trim();
      if (!line) return finish(null);
      const port = (/--port\s+(\d+)/.exec(line) || [])[1];
      const key = (/--api-key\s+(\S+)/.exec(line) || [])[1];
      if (!port || !key) return finish(null);
      finish({ port, key });
    });
  });
}

/**
 * 取后端地址+key，命中缓存直接用。
 * @returns {Promise<{ port: string, key: string } | null>}
 */
async function getBackend() {
  const now = Date.now();
  if (resolved && now - resolved.at < RESOLVE_TTL_MS) return resolved;
  const next = await resolveBackend();
  if (next) resolved = { ...next, at: now };
  return next;
}

/** 回环判断：只允许本机来源（127.0.0.0/8、::1、localhost）。 */
function isLoopback(req) {
  const address = (req.socket && req.socket.remoteAddress) || '';
  return (
    address === '::1' ||
    address === '::ffff:127.0.0.1' ||
    address === '127.0.0.1' ||
    address.startsWith('127.') ||
    address === 'localhost'
  );
}

function json(res, code, value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  });
  res.end(body);
}

/**
 * 请求后端 /slots 并聚合前缀缓存命中率。
 * 口径：只统计 n_prompt_tokens > 0 的活跃槽位；空槽位不参与分母，避免被
 * 空闲槽位摊薄成 0%。聚合口径为全部活跃槽位的缓存 token 之和 / prompt 之和。
 * @returns {Promise<object>}
 */
async function collectSlots() {
  const backend = await getBackend();
  if (!backend) {
    return { ok: false, error: '未找到本地 llama-server 后端（端口/key 解析失败）', slots: [] };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(`http://127.0.0.1:${backend.port}/slots`, {
      headers: { authorization: `Bearer ${backend.key}` },
      signal: controller.signal,
    });
    if (!response.ok) {
      return { ok: false, error: `后端 /slots 返回 HTTP ${response.status}`, slots: [] };
    }
    const slots = await response.json();
    if (!Array.isArray(slots)) {
      return { ok: false, error: '后端 /slots 返回结构异常', slots: [] };
    }

    let totalPrompt = 0;
    let totalCached = 0;
    let totalProcessed = 0;
    const active = [];

    for (const slot of slots) {
      const prompt = Number(slot.n_prompt_tokens) || 0;
      const cached = Number(slot.n_prompt_tokens_cache) || 0;
      const processed = Number(slot.n_prompt_tokens_processed) || 0;
      if (prompt <= 0) continue; // 空槽位不摊薄命中率
      totalPrompt += prompt;
      totalCached += cached;
      totalProcessed += processed;
      active.push({
        id: slot.id,
        processing: !!slot.is_processing,
        prompt,
        cached,
        processed,
        cacheRatio: prompt > 0 ? cached / prompt : 0,
      });
    }

    const ratio = totalPrompt > 0 ? totalCached / totalPrompt : null;
    return {
      ok: true,
      backend: { port: Number(backend.port) },
      activeSlots: active.length,
      totalSlots: slots.length,
      totalPrompt,
      totalCached,
      totalProcessed,
      cacheRatio: ratio,
      slots: active,
      fetchedAt: Date.now(),
    };
  } catch (error) {
    const message = error && error.name === 'AbortError' ? '后端 /slots 请求超时' : String((error && error.message) || error);
    return { ok: false, error: message, slots: [] };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 注册宿主插件。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} [config]
 */
export function apply(ctx, config = {}) {
  const disposers = [];

  ctx.inject?.(['webServer'], (webCtx) => {
    const route = (path, handler) => {
      disposers.push(
        webCtx.effect(() => webCtx.webServer.register({ kind: 'exact', path, handler })),
      );
    };

    // 状态聚合：前端挂件定时拉取这份 JSON。
    route(ROUTE_BASE + '/status', async (req, res) => {
      if (!isLoopback(req)) return json(res, 403, { ok: false, error: '只允许本机访问' });
      try {
        const payload = await collectSlots();
        json(res, 200, payload);
      } catch (error) {
        json(res, 500, { ok: false, error: String((error && error.message) || error), slots: [] });
      }
    });

    webCtx.effect(() => () => {
      for (const dispose of disposers) {
        try { dispose(); } catch {}
      }
      disposers.length = 0;
    });
  });

  return () => {};
}
