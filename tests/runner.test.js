import test from 'node:test';
import assert from 'node:assert/strict';
import { runCommand } from '../src/runner.js';

test('captures stdout, stderr and a non-zero exit code', async () => {
  const result = await runCommand({
    command: 'printf "hello"; printf "oops" >&2; exit 3',
    timeoutSec: 5,
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.exitCode, 3);
  assert.equal(result.stdout, 'hello');
  assert.equal(result.stderr, 'oops');
  assert.ok(result.durationMs >= 0);
});

test('returns success for exit code zero and passes task environment variables', async () => {
  const result = await runCommand({
    command: 'printf "%s:%s" "$TASK_NAME" "$TASK_TRIGGER"',
    timeoutSec: 5,
    env: { TASK_NAME: 'nightly', TASK_TRIGGER: 'manual' },
  });
  assert.equal(result.status, 'success');
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'nightly:manual');
});

test('terminates a command that exceeds its timeout', async () => {
  const started = Date.now();
  const result = await runCommand({
    command: 'sleep 8',
    timeoutSec: 0.25,
  });
  assert.equal(result.status, 'timeout');
  assert.match(result.stderr, /超过/);
  assert.ok(Date.now() - started < 5000, 'timeout should terminate promptly');
});

test('truncates oversized output', async () => {
  const result = await runCommand({
    command: 'printf "abcdef"',
    timeoutSec: 5,
    maxOutputBytes: 3,
  });
  assert.equal(result.status, 'success');
  assert.equal(result.stdout, 'abc\n[输出已截断]');
});

test('streams captured chunks through onOutput', async () => {
  const received = [];
  const result = await runCommand({
    command: 'printf hello; printf error >&2',
    timeoutSec: 5,
    onOutput(stream, chunk) {
      received.push([stream, chunk.toString('utf8')]);
    },
  });
  assert.equal(result.status, 'success');
  assert.equal(received.filter(([stream]) => stream === 'stdout').map(([, text]) => text).join(''), 'hello');
  assert.equal(received.filter(([stream]) => stream === 'stderr').map(([, text]) => text).join(''), 'error');
});
