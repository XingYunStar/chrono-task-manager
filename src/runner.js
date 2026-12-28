import { spawn } from 'node:child_process';

export const MAX_OUTPUT_BYTES = 64 * 1024;

class OutputBuffer {
  constructor(maxBytes) {
    this.maxBytes = maxBytes;
    this.chunks = [];
    this.length = 0;
    this.truncated = false;
  }

  append(chunk) {
    if (this.length >= this.maxBytes) {
      this.truncated = true;
      return;
    }
    const remaining = this.maxBytes - this.length;
    const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
    this.chunks.push(slice);
    this.length += slice.length;
    if (chunk.length > remaining) this.truncated = true;
  }

  toString() {
    const text = Buffer.concat(this.chunks).toString('utf8');
    return this.truncated ? `${text}\n[输出已截断]` : text;
  }
}

function terminate(child, signal, detached) {
  if (!child || child.exitCode !== null) return;
  try {
    if (detached && child.pid) {
      process.kill(-child.pid, signal);
    } else {
      child.kill(signal);
    }
  } catch {
    // The process may have exited between the check and the signal.
  }
}

/**
 * Execute a shell command and capture its output.
 *
 * @returns {Promise<{
 *   status: 'success'|'failed'|'timeout'|'error',
 *   exitCode: number|null,
 *   signal: string|null,
 *   stdout: string,
 *   stderr: string,
 *   durationMs: number
 * }>}
 */
export function runCommand({
  command,
  cwd,
  timeoutSec = 300,
  env = {},
  maxOutputBytes = MAX_OUTPUT_BYTES,
  onOutput = null,
}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const stdout = new OutputBuffer(maxOutputBytes);
    const stderr = new OutputBuffer(maxOutputBytes);
    const detached = process.platform !== 'win32';
    let settled = false;
    let timedOut = false;
    let timeoutHandle = null;
    let killHandle = null;
    let child;

    const finish = (status, exitCode, signal, extraError = '') => {
      if (settled) return;
      settled = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (killHandle) clearTimeout(killHandle);
      if (extraError) stderr.append(Buffer.from(extraError, 'utf8'));
      resolve({
        status,
        exitCode,
        signal,
        stdout: stdout.toString(),
        stderr: stderr.toString(),
        durationMs: Date.now() - startedAt,
      });
    };

    try {
      child = spawn(command, {
        cwd,
        shell: true,
        env: { ...process.env, ...env },
        detached,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish('error', null, null, `无法启动命令：${error.message}`);
      return;
    }

    child.stdout.on('data', (chunk) => {
      stdout.append(chunk);
      if (onOutput) {
        try {
          onOutput('stdout', chunk);
        } catch {
          // A live-log subscriber must never break command execution.
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr.append(chunk);
      if (onOutput) {
        try {
          onOutput('stderr', chunk);
        } catch {
          // A live-log subscriber must never break command execution.
        }
      }
    });

    child.on('error', (error) => {
      finish('error', null, null, `无法启动命令：${error.message}`);
    });

    child.on('close', (code, signal) => {
      if (timedOut) {
        finish('timeout', code, signal, `\n命令超过 ${timeoutSec} 秒未结束，已终止。`);
      } else if (code === 0) {
        finish('success', code, signal);
      } else if (code === null) {
        finish('failed', code, signal, `\n命令被信号 ${signal ?? 'unknown'} 终止。`);
      } else {
        finish('failed', code, signal);
      }
    });

    const timeoutMs = Number(timeoutSec) > 0 ? Number(timeoutSec) * 1000 : 0;
    if (timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        terminate(child, 'SIGTERM', detached);
        killHandle = setTimeout(() => {
          terminate(child, 'SIGKILL', detached);
          // Extremely defensive fallback for a shell that ignores close.
          setTimeout(() => finish('timeout', null, null, `\n命令超过 ${timeoutSec} 秒未结束，已强制终止。`), 500);
        }, 1500);
      }, timeoutMs);
    }
  });
}
