import test from 'node:test';
import assert from 'node:assert/strict';
import { LiveLog } from '../src/live-log.js';

test('keeps a bounded snapshot and appends the truncation marker once', () => {
  const log = new LiveLog(10);
  const first = log.push(Buffer.from('hello'));
  assert.deepEqual(first, { chunk: 'hello', truncatedNow: false });

  const second = log.push(Buffer.from(' world'));
  assert.equal(second.chunk, ' worl');
  assert.equal(second.truncatedNow, true);
  assert.equal(log.snapshot(), 'hello worl\n[输出已截断]');
  assert.deepEqual(log.push(Buffer.from('more')), { chunk: '', truncatedNow: false });
});

test('decodes multi-byte output split across chunks', () => {
  const log = new LiveLog(20);
  const bytes = Buffer.from('你好', 'utf8');
  log.push(bytes.subarray(0, 2));
  log.push(bytes.subarray(2, 4));
  const last = log.push(bytes.subarray(4));
  assert.equal(last.chunk, '好');
  assert.equal(log.snapshot(), '你好');
});
