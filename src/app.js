import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CronError, nextCronDate, parseCron, validateCron } from './cron.js';
import { Scheduler, SchedulerError } from './scheduler.js';
import { Store } from './store.js';

const PUBLIC_DIR = path.resolve(fileURLToPath(new URL('../public', import.meta.url)));
const MAX_BODY_BYTES = 256 * 1024;
const TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const MAX_DESCRIPTION_LENGTH = 400;
const MAX_COMMAND_LENGTH = 8000;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

class HttpError extends Error {
  constructor(message, status = 400, field = null) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.field = field;
  }
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function baseHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = payload === undefined ? '' : JSON.stringify(payload);
  res.writeHead(status, {
    ...baseHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function sendNoContent(res) {
  res.writeHead(204, {
    ...baseHeaders(),
    'Cache-Control': 'no-store',
  });
  res.end();
}

async function readJsonBody(req) {
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    throw new HttpError('请求必须使用 application/json', 415);
  }

  const chunks = [];
  let size = 0;

  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError('请求内容过大', 413);
    }
    chunks.push(chunk);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) throw new HttpError('请求内容不能为空', 400);

  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new HttpError('请求内容不是有效的 JSON', 400);
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError('请求内容必须是 JSON 对象', 400);
  }
  return body;
}

function requiredText(value, field, label, maxLength) {
  if (typeof value !== 'string') {
    throw new HttpError(`${label}不能为空`, 400, field);
  }
  const text = value.trim();
  if (!text) throw new HttpError(`${label}不能为空`, 400, field);
  if (text.length > maxLength) {
    throw new HttpError(`${label}不能超过 ${maxLength} 个字符`, 400, field);
  }
  return text;
}

function optionalText(value, field, label, maxLength) {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string') {
    throw new HttpError(`${label}必须是文本`, 400, field);
  }
  const text = value.trim();
  if (text.length > maxLength) {
    throw new HttpError(`${label}不能超过 ${maxLength} 个字符`, 400, field);
  }
  return text;
}

function normalizeCwd(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw new HttpError('工作目录必须是文本路径', 400, 'cwd');
  }
  let raw = value.trim();
  if (!raw) return null;
  if (raw.length > 500) {
    throw new HttpError('工作目录不能超过 500 个字符', 400, 'cwd');
  }
  if (raw === '~') raw = os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    raw = path.join(os.homedir(), raw.slice(2));
  }
  const resolved = path.resolve(raw);

  let stats;
  try {
    stats = fs.statSync(resolved);
  } catch {
    throw new HttpError(`工作目录不存在：${resolved}`, 400, 'cwd');
  }
  if (!stats.isDirectory()) {
    throw new HttpError(`工作目录不是文件夹：${resolved}`, 400, 'cwd');
  }
  return resolved;
}

function normalizeTimeout(value) {
  if (value === null || value === undefined || value === '') return 300;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > 86400) {
    throw new HttpError('超时时间必须是 1 到 86400 之间的整数秒', 400, 'timeoutSec');
  }
  return number;
}

function normalizeEnabled(value) {
  if (typeof value !== 'boolean') {
    throw new HttpError('启用状态必须是布尔值', 400, 'enabled');
  }
  return value;
}

function normalizeCronExpression(value, now) {
  if (typeof value !== 'string') {
    throw new HttpError('Cron 表达式不能为空', 400, 'cronExpression');
  }
  const expression = value.trim().replace(/\s+/g, ' ');
  if (!expression) {
    throw new HttpError('Cron 表达式不能为空', 400, 'cronExpression');
  }

  let parsed;
  try {
    parsed = parseCron(expression);
  } catch (error) {
    if (error instanceof CronError) {
      throw new HttpError(error.message, 400, 'cronExpression');
    }
    throw error;
  }

  const next = nextCronDate(parsed, now);
  if (!next) {
    throw new HttpError('该 Cron 表达式在未来五年内不会触发', 400, 'cronExpression');
  }
  return { expression: parsed.expression, next: next.toISOString() };
}

function normalizeRunAt(value, now, { mustBeFuture = true } = {}) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError('请选择一次性的执行时间', 400, 'runAt');
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new HttpError('执行时间格式无效', 400, 'runAt');
  }
  if (mustBeFuture && date.getTime() <= now.getTime()) {
    throw new HttpError('执行时间必须晚于当前时间', 400, 'runAt');
  }
  return date.toISOString();
}

function buildNextRun(task, now) {
  if (!task.enabled) return null;
  if (task.scheduleType === 'cron') {
    const next = nextCronDate(task.cronExpression, now);
    return next ? next.toISOString() : null;
  }
  return new Date(task.runAt).toISOString();
}

function createTaskFromBody(body, now) {
  const name = requiredText(body.name, 'name', '任务名称', 80);
  const description = optionalText(body.description, 'description', '任务描述', MAX_DESCRIPTION_LENGTH);
  const command = requiredText(body.command, 'command', '执行命令', MAX_COMMAND_LENGTH);
  const cwd = hasOwn(body, 'cwd') ? normalizeCwd(body.cwd) : null;
  const timeoutSec = hasOwn(body, 'timeoutSec') ? normalizeTimeout(body.timeoutSec) : 300;
  const enabled = hasOwn(body, 'enabled') ? normalizeEnabled(body.enabled) : true;

  if (body.scheduleType !== 'cron' && body.scheduleType !== 'once') {
    throw new HttpError('调度方式必须是 cron 或 once', 400, 'scheduleType');
  }

  let cronExpression = null;
  let runAt = null;
  let nextRunAt = null;

  if (body.scheduleType === 'cron') {
    const cron = normalizeCronExpression(body.cronExpression, now);
    cronExpression = cron.expression;
    nextRunAt = cron.next;
  } else {
    runAt = normalizeRunAt(body.runAt, now);
    nextRunAt = runAt;
  }

  const timestamp = now.toISOString();
  return {
    id: randomUUID(),
    name,
    description,
    command,
    cwd,
    scheduleType: body.scheduleType,
    cronExpression,
    runAt,
    timeoutSec,
    enabled,
    nextRunAt: enabled ? nextRunAt : null,
    createdAt: timestamp,
    updatedAt: timestamp,
    lastRunAt: null,
    lastStatus: null,
    lastDurationMs: null,
    lastExitCode: null,
    runCount: 0,
    completedAt: null,
    missedAt: null,
  };
}

function updateTaskFromBody(existing, body, now) {
  const next = { ...existing };
  let scheduleChanged = false;

  if (hasOwn(body, 'name')) {
    next.name = requiredText(body.name, 'name', '任务名称', 80);
  }
  if (hasOwn(body, 'description')) {
    next.description = optionalText(body.description, 'description', '任务描述', MAX_DESCRIPTION_LENGTH);
  }
  if (hasOwn(body, 'command')) {
    next.command = requiredText(body.command, 'command', '执行命令', MAX_COMMAND_LENGTH);
  }
  if (hasOwn(body, 'cwd')) {
    next.cwd = normalizeCwd(body.cwd);
  }
  if (hasOwn(body, 'timeoutSec')) {
    next.timeoutSec = normalizeTimeout(body.timeoutSec);
  }
  if (hasOwn(body, 'enabled')) {
    next.enabled = normalizeEnabled(body.enabled);
  }
  if (hasOwn(body, 'scheduleType')) {
    if (body.scheduleType !== 'cron' && body.scheduleType !== 'once') {
      throw new HttpError('调度方式必须是 cron 或 once', 400, 'scheduleType');
    }
    if (body.scheduleType !== next.scheduleType) {
      scheduleChanged = true;
      next.scheduleType = body.scheduleType;
    }
  }
  if (hasOwn(body, 'cronExpression')) {
    if (typeof body.cronExpression !== 'string') {
      throw new HttpError('Cron 表达式必须是文本', 400, 'cronExpression');
    }
    next.cronExpression = body.cronExpression;
  }
  if (hasOwn(body, 'runAt')) {
    if (body.runAt !== null && typeof body.runAt !== 'string') {
      throw new HttpError('执行时间格式无效', 400, 'runAt');
    }
    next.runAt = body.runAt;
  }

  const previousCron = existing.cronExpression;
  const previousRunAt = existing.runAt;

  if (next.scheduleType === 'cron') {
    const cron = normalizeCronExpression(next.cronExpression, now);
    next.cronExpression = cron.expression;
    if (previousCron !== cron.expression) scheduleChanged = true;
    if (existing.scheduleType !== 'cron') {
      scheduleChanged = true;
    }
    next.runAt = null;
  } else {
    const typeChanged = existing.scheduleType !== 'once';
    next.runAt = normalizeRunAt(next.runAt, now, { mustBeFuture: false });
    if (typeChanged) {
      scheduleChanged = true;
    } else if (previousRunAt !== next.runAt) {
      scheduleChanged = true;
    }
    if ((next.enabled || scheduleChanged) && new Date(next.runAt).getTime() <= now.getTime()) {
      throw new HttpError('执行时间必须晚于当前时间', 400, 'runAt');
    }
    next.cronExpression = null;
  }

  if (scheduleChanged) {
    next.completedAt = null;
    next.missedAt = null;
  }

  const enabling = !existing.enabled && next.enabled;
  if (!next.enabled) {
    next.nextRunAt = null;
  } else if (scheduleChanged || enabling) {
    next.nextRunAt = buildNextRun(next, now);
    if (!next.nextRunAt) {
      throw new HttpError('任务没有可执行的未来时间', 400, 'scheduleType');
    }
    next.completedAt = null;
    next.missedAt = null;
  }

  next.updatedAt = now.toISOString();
  return next;
}

function normalizeRunFilterLimit(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 1) return 100;
  return Math.min(Math.floor(number), 500);
}

/**
 * Build an isolated app instance. Tests use this with a temp data directory,
 * while server.js uses the default data directory and starts listening.
 */
export function createApp({ dataDir, now = () => new Date() } = {}) {
  const store = new Store({ dataDir });
  const sseClients = new Set();
  const runStreams = new Map();
  let heartbeat = null;

  function writeSse(client, payload) {
    try {
      client.write(`data: ${JSON.stringify(payload)}\n\n`);
      return true;
    } catch {
      return false;
    }
  }

  function broadcast(reason, detail = null) {
    const payload = JSON.stringify({
      type: reason,
      detail,
      at: now().toISOString(),
    });
    for (const client of sseClients) {
      try {
        client.write(`data: ${payload}\n\n`);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  function broadcastRunOutput(detail) {
    if (!detail?.runId) return;
    const clients = runStreams.get(detail.runId);
    if (!clients) return;

    const payload = {
      type: 'output',
      stream: detail.stream,
      chunk: detail.chunk,
    };
    for (const client of [...clients]) {
      if (!writeSse(client, payload)) clients.delete(client);
    }
    if (clients.size === 0) runStreams.delete(detail.runId);
  }

  function finishRunStreams(runId, run) {
    if (!runId) return;
    const clients = runStreams.get(runId);
    if (!clients) return;

    for (const client of [...clients]) {
      if (!client.writableEnded) {
        if (run) writeSse(client, { type: 'final', run });
        try {
          client.end();
        } catch {
          // The viewer may already be gone.
        }
      }
    }
    runStreams.delete(runId);
  }

  const scheduler = new Scheduler({
    store,
    now,
    onChange: ({ type, detail }) => {
      if (type === 'run-output') {
        broadcastRunOutput(detail);
        return;
      }
      if (type === 'run-finished') {
        finishRunStreams(detail?.runId, detail?.runId ? store.getRun(detail.runId) : null);
        broadcast(type, detail);
        return;
      }
      broadcast(type, detail);
    },
  });

  function requireTask(id) {
    const task = store.getTask(id);
    if (!task) throw new HttpError('任务不存在', 404);
    return task;
  }

  function previewCron(body, at = now()) {
    if (!body || typeof body.expression !== 'string' || !body.expression.trim()) {
      return { valid: false, error: '请输入 Cron 表达式' };
    }
    const result = validateCron(body.expression, { from: at, count: 3 });
    if (!result.valid) return { valid: false, error: result.error };
    return {
      valid: true,
      description: result.description,
      nextRuns: result.nextRuns,
    };
  }

  async function handleApi(req, res, url) {
    const { pathname } = url;
    const method = req.method || 'GET';

    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        schedulerRunning: scheduler.running,
        timezone: TIMEZONE,
        now: now().toISOString(),
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/config') {
      sendJson(res, 200, {
        name: '时序',
        version: '1.0.0',
        timezone: TIMEZONE,
        now: now().toISOString(),
        schedulerRunning: scheduler.running,
        limits: {
          outputBytes: 64 * 1024,
          runHistory: 500,
        },
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        ...baseHeaders(),
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(`retry: 3000\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'connected', at: now().toISOString() })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (method === 'GET' && pathname === '/api/tasks') {
      sendJson(res, 200, {
        tasks: scheduler.listSerializedTasks(),
        schedulerRunning: scheduler.running,
        timezone: TIMEZONE,
        now: now().toISOString(),
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/tasks') {
      const body = await readJsonBody(req);
      const task = createTaskFromBody(body, now());
      store.addTask(task);
      broadcast('task-created', { taskId: task.id });
      sendJson(res, 201, { task: scheduler.serializeTask(task) });
      return;
    }

    if (method === 'GET' && pathname === '/api/runs') {
      const limit = normalizeRunFilterLimit(url.searchParams.get('limit'));
      const taskId = url.searchParams.get('taskId') || null;
      const active = scheduler
        .listActiveRuns({ taskId })
        .filter((run) => !store.getRun(run.id));
      sendJson(res, 200, {
        runs: [
          ...active,
          ...store.listRuns({ limit, taskId }),
        ].slice(0, limit),
      });
      return;
    }

    const runStreamRoute = pathname.match(/^\/api\/runs\/([^/]+)\/stream$/);
    if (method === 'GET' && runStreamRoute) {
      const runId = runStreamRoute[1];
      const finished = store.getRun(runId);
      const active = finished ? null : scheduler.getActiveRunSnapshot(runId);
      if (!active && !finished) throw new HttpError('执行记录不存在', 404);

      res.writeHead(200, {
        ...baseHeaders(),
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 2000\n\n');

      if (!active) {
        writeSse(res, { type: 'final', run: finished });
        res.end();
        return;
      }

      writeSse(res, { type: 'snapshot', run: active });
      const clients = runStreams.get(runId) || new Set();
      clients.add(res);
      runStreams.set(runId, clients);

      const cleanup = () => {
        const current = runStreams.get(runId);
        if (!current) return;
        current.delete(res);
        if (current.size === 0) runStreams.delete(runId);
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
      return;
    }

    const runRoute = pathname.match(/^\/api\/runs\/([^/]+)$/);
    if (method === 'GET' && runRoute) {
      const runId = runRoute[1];
      const run = store.getRun(runId) || scheduler.getActiveRunSnapshot(runId);
      if (!run) throw new HttpError('执行记录不存在', 404);
      sendJson(res, 200, { run });
      return;
    }

    if (method === 'POST' && pathname === '/api/cron/preview') {
      const body = await readJsonBody(req);
      sendJson(res, 200, previewCron(body));
      return;
    }

    const taskRoute = pathname.match(/^\/api\/tasks\/([^/]+)$/);
    if (taskRoute) {
      const id = taskRoute[1];

      if (method === 'PATCH') {
        const existing = requireTask(id);
        const body = await readJsonBody(req);
        const next = updateTaskFromBody(existing, body, now());
        store.updateTask(id, next);
        broadcast('task-updated', { taskId: id });
        sendJson(res, 200, { task: scheduler.serializeTask(next) });
        return;
      }

      if (method === 'DELETE') {
        const task = requireTask(id);
        if (scheduler.isRunning(id)) {
          throw new HttpError('任务正在运行，请等待本次执行结束后再删除', 409);
        }
        store.deleteTask(id);
        broadcast('task-deleted', { taskId: id, taskName: task.name });
        sendNoContent(res);
        return;
      }
    }

    const actionRoute = pathname.match(/^\/api\/tasks\/([^/]+)\/(run|toggle)$/);
    if (actionRoute && method === 'POST') {
      const id = actionRoute[1];
      const action = actionRoute[2];
      const task = requireTask(id);

      if (action === 'run') {
        let active;
        try {
          active = scheduler.startRun(id, 'manual');
        } catch (error) {
          if (error instanceof SchedulerError) {
            throw new HttpError(error.message, error.status);
          }
          throw error;
        }
        sendJson(res, 202, {
          message: '任务已开始执行',
          run: active,
        });
        return;
      }

      if (action === 'toggle') {
        let next;
        if (task.enabled) {
          next = {
            ...task,
            enabled: false,
            nextRunAt: null,
            updatedAt: now().toISOString(),
          };
        } else {
          if (task.scheduleType === 'once' && new Date(task.runAt).getTime() <= now().getTime()) {
            throw new HttpError('执行时间已过，请先编辑任务并设置新的时间后再启用', 400, 'runAt');
          }
          next = {
            ...task,
            enabled: true,
            completedAt: null,
            missedAt: null,
            nextRunAt: buildNextRun({ ...task, enabled: true }, now()),
            updatedAt: now().toISOString(),
          };
          if (!next.nextRunAt) {
            throw new HttpError('任务没有可执行的未来时间', 400);
          }
        }
        store.updateTask(id, next);
        broadcast('task-toggled', { taskId: id, enabled: next.enabled });
        sendJson(res, 200, { task: scheduler.serializeTask(next) });
        return;
      }
    }

    throw new HttpError('接口不存在', 404);
  }

  function serveStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { error: '不支持的请求方法' });
      return;
    }

    let relativePath;
    try {
      relativePath = decodeURIComponent(url.pathname);
    } catch {
      sendJson(res, 400, { error: '请求路径无效' });
      return;
    }

    if (relativePath === '/') relativePath = '/index.html';
    const filePath = path.resolve(PUBLIC_DIR, `.${relativePath}`);
    if (filePath !== PUBLIC_DIR && !filePath.startsWith(`${PUBLIC_DIR}${path.sep}`)) {
      sendJson(res, 403, { error: '禁止访问' });
      return;
    }

    let stats;
    try {
      stats = fs.statSync(filePath);
    } catch {
      sendJson(res, 404, { error: '文件不存在' });
      return;
    }

    if (!stats.isFile()) {
      sendJson(res, 404, { error: '文件不存在' });
      return;
    }

    const contentType = MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    const body = fs.readFileSync(filePath);
    res.writeHead(200, {
      ...baseHeaders(),
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
      'Content-Length': body.length,
    });
    if (req.method === 'HEAD') {
      res.end();
    } else {
      res.end(body);
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      let url;
      try {
        url = new URL(req.url || '/', 'http://localhost');
      } catch {
        throw new HttpError('请求地址无效', 400);
      }

      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url);
      } else {
        serveStatic(req, res, url);
      }
    } catch (error) {
      if (res.writableEnded) return;

      if (error instanceof HttpError) {
        sendJson(res, error.status, error.field ? { error: error.message, field: error.field } : { error: error.message });
        return;
      }
      if (error instanceof SchedulerError) {
        sendJson(res, error.status, { error: error.message });
        return;
      }

      console.error('[http] 未处理的请求错误:', error);
      sendJson(res, 500, { error: '服务器内部错误' });
    }
  });

  heartbeat = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(': heartbeat\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
    for (const clients of runStreams.values()) {
      for (const client of [...clients]) {
        try {
          client.write(': heartbeat\n\n');
        } catch {
          clients.delete(client);
        }
      }
    }
  }, 20000);
  heartbeat.unref?.();

  return {
    server,
    store,
    scheduler,
    broadcast,
    async close() {
      scheduler.stop();
      if (heartbeat) clearInterval(heartbeat);
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // Already gone.
        }
      }
      sseClients.clear();
      for (const clients of runStreams.values()) {
        for (const client of clients) {
          try {
            client.end();
          } catch {
            // Already gone.
          }
        }
      }
      runStreams.clear();
      await new Promise((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
