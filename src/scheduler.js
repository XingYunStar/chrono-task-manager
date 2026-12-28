import { randomUUID } from 'node:crypto';
import { describeCron, nextCronDate, parseCron } from './cron.js';
import { LiveLog } from './live-log.js';
import { runCommand } from './runner.js';

export class SchedulerError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'SchedulerError';
    this.status = status;
  }
}

function isFuture(value, now) {
  const time = new Date(value).getTime();
  return Number.isFinite(time) && time > now.getTime();
}

function scheduledOnceAlreadyHandled(task) {
  return Boolean(task.missedAt) || task.lastStatus === 'missed';
}

/**
 * Owns the in-memory scheduler loop, per-task concurrency guards and the
 * transition from a finished command to a persisted run record.
 */
export class Scheduler {
  constructor({
    store,
    onChange = () => {},
    now = () => new Date(),
    runner = runCommand,
    tickMs = 1000,
  }) {
    this.store = store;
    this.onChange = onChange;
    this.now = now;
    this.runner = runner;
    this.tickMs = tickMs;
    this.timer = null;
    this.running = false;
    this.activeRuns = new Map();
  }

  isRunning(taskId) {
    return this.activeRuns.has(taskId);
  }

  effectiveStatus(task) {
    if (this.activeRuns.has(task.id)) return 'running';
    if (task.enabled) return 'active';
    if (task.completedAt) return 'completed';
    if (task.missedAt) return 'missed';
    return 'paused';
  }

  serializeTask(task) {
    const active = this.activeRuns.get(task.id);
    let scheduleLabel = '单次执行';
    if (task.scheduleType === 'cron') {
      try {
        scheduleLabel = describeCron(task.cronExpression);
      } catch {
        scheduleLabel = '自定义 Cron 计划';
      }
    }
    return {
      ...task,
      scheduleLabel,
      isRunning: Boolean(active),
      activeRun: active
        ? {
            runId: active.runId,
            startedAt: active.startedAt,
            trigger: active.trigger,
            scheduledFor: active.scheduledFor,
          }
        : null,
      effectiveStatus: this.effectiveStatus(task),
    };
  }

  listSerializedTasks() {
    return this.store.listTasks().map((task) => this.serializeTask(task));
  }

  getActiveRunSnapshot(runId) {
    for (const [taskId, active] of this.activeRuns) {
      if (active.runId !== runId) continue;
      const durationMs = Math.max(0, this.now().getTime() - new Date(active.startedAt).getTime());
      return {
        id: active.runId,
        taskId,
        taskName: active.taskName,
        trigger: active.trigger,
        scheduledFor: active.scheduledFor,
        status: 'running',
        startedAt: active.startedAt,
        finishedAt: null,
        durationMs,
        exitCode: null,
        signal: null,
        stdout: active.stdout.snapshot(),
        stderr: active.stderr.snapshot(),
        active: true,
      };
    }
    return null;
  }

  listActiveRuns({ taskId: filterTaskId = null } = {}) {
    const runs = [];
    const now = this.now();
    for (const [taskId, active] of this.activeRuns) {
      if (filterTaskId !== null && taskId !== filterTaskId) continue;
      runs.push({
        id: active.runId,
        taskId,
        taskName: active.taskName,
        trigger: active.trigger,
        scheduledFor: active.scheduledFor,
        status: 'running',
        startedAt: active.startedAt,
        finishedAt: null,
        durationMs: Math.max(0, now.getTime() - new Date(active.startedAt).getTime()),
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        active: true,
      });
    }
    return runs.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  }

  emit(type, detail = null) {
    try {
      this.onChange({ type, detail, at: this.now().toISOString() });
    } catch (error) {
      console.error('[scheduler] onChange 回调失败:', error);
    }
  }

  nextRunFor(task, from = this.now()) {
    if (!task.enabled) return null;

    if (task.scheduleType === 'cron') {
      try {
        const next = nextCronDate(task.cronExpression, from);
        return next ? next.toISOString() : null;
      } catch {
        return null;
      }
    }

    if (task.scheduleType === 'once') {
      return isFuture(task.runAt, from) ? new Date(task.runAt).toISOString() : null;
    }

    return null;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.recover();
    this.tick();
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (error) {
        console.error('[scheduler] 调度巡检失败:', error);
      }
    }, this.tickMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.running = false;
  }

  /**
   * Normalize persisted schedules when the process starts. Cron tasks skip
   * occurrences that elapsed while the app was down. One-time tasks that were
   * missed are recorded once and then disarmed, so restarting never silently
   * runs stale commands.
   */
  recover() {
    const now = this.now();
    let tasksChanged = false;
    let runsChanged = false;

    for (const task of this.store.listTasks()) {
      if (!task.enabled) {
        if (task.nextRunAt !== null) {
          task.nextRunAt = null;
          tasksChanged = true;
        }
        continue;
      }

      if (task.scheduleType === 'cron') {
        let next = null;
        try {
          const parsed = parseCron(task.cronExpression);
          const occurrence = nextCronDate(parsed, now);
          next = occurrence ? occurrence.toISOString() : null;
        } catch (error) {
          console.error(`[scheduler] 任务「${task.name}」的 Cron 表达式无效，已暂停:`, error.message);
          task.enabled = false;
          task.lastStatus = 'error';
          task.nextRunAt = null;
          tasksChanged = true;
          continue;
        }

        if (!next) {
          task.enabled = false;
          task.nextRunAt = null;
          task.lastStatus = 'error';
          tasksChanged = true;
          continue;
        }

        if (task.nextRunAt !== next) {
          task.nextRunAt = next;
          tasksChanged = true;
        }
        continue;
      }

      if (task.scheduleType === 'once') {
        if (scheduledOnceAlreadyHandled(task)) {
          if (task.enabled || task.nextRunAt !== null) {
            task.enabled = false;
            task.nextRunAt = null;
            tasksChanged = true;
          }
          continue;
        }

        const runAtMs = new Date(task.runAt).getTime();
        const attempted = task.lastRunAt && new Date(task.lastRunAt).getTime() >= runAtMs;

        if (attempted) {
          task.enabled = false;
          task.completedAt = task.completedAt || task.lastRunAt;
          task.nextRunAt = null;
          tasksChanged = true;
          continue;
        }

        if (isFuture(task.runAt, now)) {
          const next = new Date(task.runAt).toISOString();
          if (task.nextRunAt !== next) {
            task.nextRunAt = next;
            tasksChanged = true;
          }
          continue;
        }

        // The one-time schedule elapsed while the app was not running.
        task.enabled = false;
        task.nextRunAt = null;
        task.missedAt = now.toISOString();
        task.lastRunAt = task.runAt;
        task.lastStatus = 'missed';
        task.lastDurationMs = 0;
        task.lastExitCode = null;
        tasksChanged = true;

        this.store.addRun({
          id: randomUUID(),
          taskId: task.id,
          taskName: task.name,
          trigger: 'scheduled',
          scheduledFor: task.runAt,
          status: 'missed',
          startedAt: now.toISOString(),
          finishedAt: now.toISOString(),
          durationMs: 0,
          exitCode: null,
          signal: null,
          stdout: '',
          stderr: '任务计划执行时服务未运行，本次已标记为错过。',
        });
        runsChanged = true;
      }
    }

    if (tasksChanged) this.store.persistTasks();
    if (tasksChanged || runsChanged) this.emit('recovered');
  }

  tick() {
    if (!this.running) return;
    const now = this.now();

    for (const task of [...this.store.listTasks()]) {
      if (!task.enabled || !task.nextRunAt) continue;
      const dueAt = new Date(task.nextRunAt).getTime();
      if (!Number.isFinite(dueAt) || dueAt > now.getTime()) continue;

      if (this.activeRuns.has(task.id)) {
        // A long manual run overlaps a cron occurrence. Move to the next
        // occurrence instead of queueing a burst of catch-up runs.
        if (task.scheduleType === 'cron') {
          const next = this.nextRunFor(task, now);
          this.store.updateTask(task.id, { nextRunAt: next });
          this.emit('schedule-advanced', { taskId: task.id });
        }
        continue;
      }

      try {
        this.startRun(task.id, 'scheduled', { scheduledFor: task.nextRunAt });
      } catch (error) {
        if (error.status !== 409) {
          console.error(`[scheduler] 无法启动任务「${task.name}」:`, error);
        }
      }
    }
  }

  startRun(taskId, trigger = 'manual', { scheduledFor = null } = {}) {
    if (!['manual', 'scheduled'].includes(trigger)) {
      throw new SchedulerError('未知的执行触发方式', 400);
    }

    const task = this.store.getTask(taskId);
    if (!task) throw new SchedulerError('任务不存在', 404);
    if (this.activeRuns.has(taskId)) {
      throw new SchedulerError('任务正在运行，请等待本次执行结束', 409);
    }

    const active = {
      runId: randomUUID(),
      startedAt: this.now().toISOString(),
      trigger,
      scheduledFor,
      taskName: task.name,
      stdout: new LiveLog(),
      stderr: new LiveLog(),
    };
    this.activeRuns.set(taskId, active);

    if (trigger === 'scheduled') {
      if (task.scheduleType === 'cron') {
        const next = this.nextRunFor(task, this.now());
        this.store.updateTask(taskId, { nextRunAt: next });
      } else if (task.scheduleType === 'once') {
        this.store.updateTask(taskId, { nextRunAt: null });
      }
    }

    this.emit('task-started', { taskId, runId: active.runId, trigger });

    void this.executeTask(task, active)
      .catch((error) => {
        console.error(`[scheduler] 任务「${task.name}」执行处理失败:`, error);
      })
      .finally(() => {
        this.activeRuns.delete(taskId);
        this.emit('task-finished', { taskId });
      });

    return {
      runId: active.runId,
      startedAt: active.startedAt,
      trigger: active.trigger,
      scheduledFor: active.scheduledFor,
      taskId,
      taskName: task.name,
    };
  }

  handleOutput(active, taskId, stream, chunk) {
    const target = stream === 'stderr' ? active.stderr : active.stdout;
    const result = target.push(chunk);
    if (result.chunk) {
      this.emit('run-output', {
        runId: active.runId,
        taskId,
        stream,
        chunk: result.chunk,
      });
    }
    if (result.truncatedNow) {
      this.emit('run-output', {
        runId: active.runId,
        taskId,
        stream,
        chunk: '\n[输出已截断]',
        truncated: true,
      });
    }
  }

  async executeTask(taskAtStart, active) {
    let result;

    try {
      result = await this.runner({
        command: taskAtStart.command,
        cwd: taskAtStart.cwd || undefined,
        timeoutSec: taskAtStart.timeoutSec,
        onOutput: (stream, chunk) => this.handleOutput(active, taskAtStart.id, stream, chunk),
        env: {
          TASK_ID: taskAtStart.id,
          TASK_NAME: taskAtStart.name,
          TASK_RUN_ID: active.runId,
          TASK_TRIGGER: active.trigger,
          TASK_SCHEDULED_FOR: active.scheduledFor || '',
        },
      });
    } catch (error) {
      result = {
        status: 'error',
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: `执行器异常：${error instanceof Error ? error.message : String(error)}`,
        durationMs: 0,
      };
    }

    const finishedAt = this.now().toISOString();
    const freshTask = this.store.getTask(taskAtStart.id);
    const run = {
      id: active.runId,
      taskId: taskAtStart.id,
      taskName: freshTask?.name || taskAtStart.name,
      trigger: active.trigger,
      scheduledFor: active.scheduledFor,
      status: result.status,
      startedAt: active.startedAt,
      finishedAt,
      durationMs: result.durationMs,
      exitCode: result.exitCode,
      signal: result.signal,
      stdout: result.stdout,
      stderr: result.stderr,
    };

    this.store.addRun(run);

    if (freshTask) {
      const patch = {
        lastRunAt: active.startedAt,
        lastStatus: result.status,
        lastDurationMs: result.durationMs,
        lastExitCode: result.exitCode,
        runCount: (freshTask.runCount || 0) + 1,
      };

      if (active.trigger === 'scheduled' && freshTask.scheduleType === 'once') {
        patch.enabled = false;
        patch.completedAt = finishedAt;
        patch.nextRunAt = null;
        patch.missedAt = null;
      }

      this.store.updateTask(freshTask.id, patch);
    }

    this.emit('run-finished', {
      taskId: taskAtStart.id,
      runId: run.id,
      status: run.status,
    });
  }
}
