import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';

async function startTestApp(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrono-api-'));
  const app = createApp({ dataDir });
  app.scheduler.start();
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  t.after(async () => {
    const deadline = Date.now() + 5000;
    while (app.scheduler.activeRuns.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  async function call(method, pathname, body) {
    const headers = {};
    const init = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const response = await fetch(`${baseUrl}${pathname}`, init);
    const contentType = response.headers.get('content-type') || '';
    const payload = contentType.includes('application/json') ? await response.json() : await response.text();
    return { response, payload };
  }

  return { app, baseUrl, call, dataDir };
}

async function waitFor(check, { timeoutMs = 6000, intervalMs = 80 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastValue;
  while (Date.now() < deadline) {
    lastValue = await check();
    if (lastValue) return lastValue;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`等待条件超时（最后结果：${JSON.stringify(lastValue)}）`);
}

test('serves the app and exposes configuration', async (t) => {
  const { baseUrl, call } = await startTestApp(t);

  const page = await fetch(`${baseUrl}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') || '', /text\/html/);
  assert.match(page.headers.get('content-security-policy') || '', /script-src 'self'/);
  assert.match(await page.text(), /时序 · 定时任务管理/);

  const favicon = await fetch(`${baseUrl}/favicon.svg`);
  assert.equal(favicon.status, 200);
  assert.match(favicon.headers.get('content-type') || '', /image\/svg\+xml/);

  const config = await call('GET', '/api/config');
  assert.equal(config.response.status, 200);
  assert.equal(config.payload.schedulerRunning, true);
  assert.equal(typeof config.payload.timezone, 'string');
  assert.equal(config.payload.limits.outputBytes, 65536);
});

test('creates, edits, runs, toggles and deletes a cron task', async (t) => {
  const { call } = await startTestApp(t);

  const preview = await call('POST', '/api/cron/preview', { expression: '*/5 * * * *' });
  assert.equal(preview.response.status, 200);
  assert.equal(preview.payload.valid, true);
  assert.equal(preview.payload.description, '每 5 分钟');
  assert.equal(preview.payload.nextRuns.length, 3);

  const invalidPreview = await call('POST', '/api/cron/preview', { expression: '61 * * * *' });
  assert.equal(invalidPreview.response.status, 200);
  assert.equal(invalidPreview.payload.valid, false);

  const created = await call('POST', '/api/tasks', {
    name: '打印问候',
    description: 'API 集成测试',
    command: 'printf "hello world"',
    scheduleType: 'cron',
    cronExpression: '*/5 * * * *',
    timeoutSec: 10,
  });
  assert.equal(created.response.status, 201);
  assert.equal(created.payload.task.name, '打印问候');
  assert.equal(created.payload.task.enabled, true);
  assert.equal(created.payload.task.effectiveStatus, 'active');
  assert.equal(created.payload.task.scheduleLabel, '每 5 分钟');
  assert.ok(created.payload.task.nextRunAt);
  const taskId = created.payload.task.id;

  const renamed = await call('PATCH', `/api/tasks/${taskId}`, {
    name: '打印问候（已改名）',
    description: 'API 集成测试',
    command: 'printf "hello world"',
    cwd: '',
    timeoutSec: 10,
    enabled: true,
    scheduleType: 'cron',
    cronExpression: '*/5 * * * *',
  });
  assert.equal(renamed.response.status, 200);
  assert.equal(renamed.payload.task.name, '打印问候（已改名）');
  assert.equal(renamed.payload.task.nextRunAt, created.payload.task.nextRunAt);

  const run = await call('POST', `/api/tasks/${taskId}/run`);
  assert.equal(run.response.status, 202);
  assert.equal(run.payload.run.trigger, 'manual');

  const finished = await waitFor(async () => {
    const result = await call('GET', `/api/runs?taskId=${taskId}`);
    const match = result.payload.runs.find((entry) => entry.id === run.payload.run.runId);
    return match && match.status !== 'running' ? match : null;
  });
  assert.equal(finished.status, 'success');
  assert.equal(finished.exitCode, 0);
  assert.equal(finished.stdout, 'hello world');
  assert.equal(finished.trigger, 'manual');

  const afterRun = await call('GET', '/api/tasks');
  const updatedTask = afterRun.payload.tasks.find((task) => task.id === taskId);
  assert.equal(updatedTask.runCount, 1);
  assert.equal(updatedTask.lastStatus, 'success');
  assert.ok(updatedTask.lastRunAt);

  const paused = await call('POST', `/api/tasks/${taskId}/toggle`);
  assert.equal(paused.response.status, 200);
  assert.equal(paused.payload.task.enabled, false);
  assert.equal(paused.payload.task.nextRunAt, null);
  assert.equal(paused.payload.task.effectiveStatus, 'paused');

  const resumed = await call('POST', `/api/tasks/${taskId}/toggle`);
  assert.equal(resumed.response.status, 200);
  assert.equal(resumed.payload.task.enabled, true);
  assert.ok(resumed.payload.task.nextRunAt);

  const deleted = await call('DELETE', `/api/tasks/${taskId}`);
  assert.equal(deleted.response.status, 204);

  const listed = await call('GET', '/api/tasks');
  assert.equal(listed.payload.tasks.length, 0);

  const runs = await call('GET', '/api/runs');
  assert.equal(runs.payload.runs.length, 1);
});

test('guards against overlapping runs and invalid input', async (t) => {
  const { call } = await startTestApp(t);

  const badTask = await call('POST', '/api/tasks', {
    name: '坏计划',
    command: 'true',
    scheduleType: 'cron',
    cronExpression: 'not a cron',
  });
  assert.equal(badTask.response.status, 400);
  assert.equal(badTask.payload.field, 'cronExpression');

  const missingName = await call('POST', '/api/tasks', {
    name: '',
    command: 'true',
    scheduleType: 'cron',
    cronExpression: '*/5 * * * *',
  });
  assert.equal(missingName.response.status, 400);
  assert.equal(missingName.payload.field, 'name');

  const created = await call('POST', '/api/tasks', {
    name: '慢任务',
    command: 'sleep 0.7; printf done',
    scheduleType: 'cron',
    cronExpression: '*/5 * * * *',
    timeoutSec: 10,
  });
  const taskId = created.payload.task.id;

  const first = await call('POST', `/api/tasks/${taskId}/run`);
  assert.equal(first.response.status, 202);
  const overlap = await call('POST', `/api/tasks/${taskId}/run`);
  assert.equal(overlap.response.status, 409);

  const blockedDelete = await call('DELETE', `/api/tasks/${taskId}`);
  assert.equal(blockedDelete.response.status, 409);

  await waitFor(async () => {
    const result = await call('GET', `/api/runs?taskId=${taskId}`);
    return result.payload.runs.some((entry) => entry.status === 'success');
  });

  const missing = await call('PATCH', '/api/tasks/does-not-exist', { name: 'x' });
  assert.equal(missing.response.status, 404);
});

test('runs a one-time task automatically and disables it afterwards', async (t) => {
  const { call } = await startTestApp(t);
  const runAt = new Date(Date.now() + 1500).toISOString();

  const created = await call('POST', '/api/tasks', {
    name: '一次性任务',
    command: 'printf once-ok',
    scheduleType: 'once',
    runAt,
    timeoutSec: 10,
  });
  assert.equal(created.response.status, 201);
  const taskId = created.payload.task.id;
  assert.equal(created.payload.task.scheduleLabel, '单次执行');

  const run = await waitFor(async () => {
    const result = await call('GET', `/api/runs?taskId=${taskId}`);
    return (
      result.payload.runs.find(
        (entry) => entry.trigger === 'scheduled' && entry.status !== 'running',
      ) || null
    );
  }, { timeoutMs: 8000 });
  assert.equal(run.status, 'success');
  assert.equal(run.stdout, 'once-ok');

  const listed = await call('GET', '/api/tasks');
  const task = listed.payload.tasks.find((item) => item.id === taskId);
  assert.equal(task.enabled, false);
  assert.equal(task.effectiveStatus, 'completed');
  assert.equal(task.nextRunAt, null);
  assert.ok(task.completedAt);
});

test('allows editing a completed one-time task without rescheduling it', async (t) => {
  const { app, call } = await startTestApp(t);

  const created = await call('POST', '/api/tasks', {
    name: '已完成的任务',
    command: 'printf finished',
    scheduleType: 'once',
    runAt: new Date(Date.now() + 60000).toISOString(),
    enabled: false,
  });
  const taskId = created.payload.task.id;

  app.store.updateTask(taskId, {
    enabled: false,
    runAt: new Date(Date.now() - 60000).toISOString(),
    nextRunAt: null,
    completedAt: new Date().toISOString(),
    lastRunAt: new Date().toISOString(),
    lastStatus: 'success',
    runCount: 1,
  });

  const edited = await call('PATCH', `/api/tasks/${taskId}`, {
    name: '已完成的任务（改名）',
    description: '',
    command: 'printf finished',
    cwd: '',
    timeoutSec: 300,
    enabled: false,
    scheduleType: 'once',
    runAt: app.store.getTask(taskId).runAt,
  });
  assert.equal(edited.response.status, 200);
  assert.equal(edited.payload.task.name, '已完成的任务（改名）');
  assert.ok(edited.payload.task.completedAt);
  assert.equal(edited.payload.task.effectiveStatus, 'completed');

  const reEnable = await call('POST', `/api/tasks/${taskId}/toggle`);
  assert.equal(reEnable.response.status, 400);
  assert.equal(reEnable.payload.field, 'runAt');
});

test('streams task change events over Server-Sent Events', async (t) => {
  const { baseUrl, call } = await startTestApp(t);
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/api/events`, { signal: controller.signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /text\/event-stream/);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buffer = '';

  const readLoop = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf('\n\n');
          const dataLine = frame
            .split('\n')
            .find((line) => line.startsWith('data: '));
          if (dataLine) {
            try {
              events.push(JSON.parse(dataLine.slice(6)));
            } catch {
              // Ignore malformed frames; the test only cares about JSON events.
            }
          }
        }
      }
    } catch {
      // Aborting the fetch ends the stream with an error.
    }
  })();

  try {
    await waitFor(() => events.some((event) => event.type === 'connected'), {
      timeoutMs: 4000,
    });

    const created = await call('POST', '/api/tasks', {
      name: 'SSE 测试',
      command: 'true',
      scheduleType: 'cron',
      cronExpression: '*/5 * * * *',
    });
    assert.equal(created.response.status, 201);

    await waitFor(
      () =>
        events.some(
          (event) => event.type === 'task-created' && event.detail?.taskId === created.payload.task.id,
        ),
      { timeoutMs: 4000 },
    );
  } finally {
    controller.abort();
    await readLoop;
  }
});

function collectSse(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buffer = '';
  const done = (async () => {
    try {
      while (true) {
        const { value, done: streamDone } = await reader.read();
        if (streamDone) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf('\n\n');
          const dataLine = frame.split('\n').find((line) => line.startsWith('data: '));
          if (dataLine) {
            try {
              events.push(JSON.parse(dataLine.slice(6)));
            } catch {
              // Ignore malformed frames; tests only inspect JSON events.
            }
          }
        }
      }
    } catch {
      // Closing the fetch reader aborts the read loop.
    }
  })();
  return { events, done };
}

test('lists a running task, serves partial logs and streams output until completion', async (t) => {
  const { baseUrl, call } = await startTestApp(t);

  const created = await call('POST', '/api/tasks', {
    name: '实时输出任务',
    command: 'printf first; sleep 0.7; printf " second"; sleep 0.7; printf " third"',
    scheduleType: 'cron',
    cronExpression: '*/5 * * * *',
    timeoutSec: 15,
  });
  assert.equal(created.response.status, 201);
  const taskId = created.payload.task.id;

  const started = await call('POST', `/api/tasks/${taskId}/run`);
  assert.equal(started.response.status, 202);
  const runId = started.payload.run.runId;

  const activeList = await waitFor(async () => {
    const result = await call('GET', '/api/runs');
    const run = result.payload.runs.find((entry) => entry.id === runId);
    return run?.status === 'running' ? run : null;
  });
  assert.equal(activeList.active, true);
  assert.equal(activeList.taskName, '实时输出任务');

  const snapshot = await call('GET', `/api/runs/${runId}`);
  assert.equal(snapshot.response.status, 200);
  assert.equal(snapshot.payload.run.status, 'running');
  assert.equal(typeof snapshot.payload.run.stdout, 'string');

  const controller = new AbortController();
  const stream = await fetch(`${baseUrl}/api/runs/${runId}/stream`, {
    signal: controller.signal,
  });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type') || '', /text\/event-stream/);
  const collected = collectSse(stream);

  try {
    await waitFor(() => collected.events.some((event) => event.type === 'final'), {
      timeoutMs: 6000,
    });
  } finally {
    controller.abort();
    await collected.done;
  }

  const snapshotEvent = collected.events.find((event) => event.type === 'snapshot');
  assert.ok(snapshotEvent);
  assert.equal(snapshotEvent.run.id, runId);
  assert.equal(snapshotEvent.run.status, 'running');

  const output = collected.events
    .filter((event) => event.type === 'output' && event.stream === 'stdout')
    .map((event) => event.chunk)
    .join('');
  assert.match(output, /second|third/);

  const finalEvent = collected.events.find((event) => event.type === 'final');
  assert.equal(finalEvent.run.status, 'success');
  assert.equal(finalEvent.run.stdout, 'first second third');
  assert.equal(finalEvent.run.finishedAt !== null, true);

  const finished = await call('GET', `/api/runs/${runId}`);
  assert.equal(finished.response.status, 200);
  assert.equal(finished.payload.run.status, 'success');

  const finishedStream = await fetch(`${baseUrl}/api/runs/${runId}/stream`);
  assert.equal(finishedStream.status, 200);
  const finishedCollected = collectSse(finishedStream);
  await finishedCollected.done;
  assert.equal(finishedCollected.events.some((event) => event.type === 'snapshot'), false);
  assert.equal(
    finishedCollected.events.find((event) => event.type === 'final')?.run.status,
    'success',
  );

  const listAfter = await call('GET', '/api/runs');
  assert.equal(listAfter.payload.runs.some((online) => online.id === runId && online.status === 'running'), false);
});
