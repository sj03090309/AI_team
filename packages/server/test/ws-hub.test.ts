import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { WebSocket } from 'ws';
import type { WsEvent } from '@aiteam/shared';
import { broadcast, clientCount, registerClient } from '../src/ws/hub.js';

/** ws.WebSocket 중 hub가 쓰는 부분만 흉내낸 가짜 소켓. */
class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  sent: string[] = [];
  send(data: string): void {
    this.sent.push(data);
  }
}

const asWs = (s: FakeSocket) => s as unknown as WebSocket;
const event = { type: 'run:started', runId: 'r1' } as unknown as WsEvent;

test('등록한 열린 소켓 모두에게 같은 JSON을 한 번씩 보낸다', () => {
  const a = new FakeSocket();
  const b = new FakeSocket();
  const before = clientCount();
  registerClient(asWs(a));
  registerClient(asWs(b));
  assert.equal(clientCount(), before + 2);

  broadcast(event);
  assert.deepEqual(a.sent, [JSON.stringify(event)]);
  assert.deepEqual(b.sent, [JSON.stringify(event)]);

  a.emit('close');
  b.emit('close');
});

test('아직 열리지 않았거나 닫히는 중인 소켓에는 보내지 않는다', () => {
  const closing = new FakeSocket();
  closing.readyState = 2; // CLOSING
  registerClient(asWs(closing));
  broadcast(event);
  assert.deepEqual(closing.sent, []);
  closing.emit('close');
});

test('close나 error가 오면 목록에서 빠지고 이후 방송을 받지 않는다', () => {
  const closed = new FakeSocket();
  const broken = new FakeSocket();
  const before = clientCount();
  registerClient(asWs(closed));
  registerClient(asWs(broken));

  closed.emit('close');
  broken.emit('error', new Error('reset'));
  assert.equal(clientCount(), before);

  broadcast(event);
  assert.deepEqual(closed.sent, []);
  assert.deepEqual(broken.sent, []);
});

test('같은 소켓을 두 번 등록해도 한 번만 받는다', () => {
  const s = new FakeSocket();
  const before = clientCount();
  registerClient(asWs(s));
  registerClient(asWs(s));
  assert.equal(clientCount(), before + 1);
  broadcast(event);
  assert.equal(s.sent.length, 1);
  s.emit('close');
  assert.equal(clientCount(), before);
});

test('받는 사람이 없어도 방송은 조용히 끝난다', () => {
  assert.equal(clientCount(), 0);
  assert.doesNotThrow(() => broadcast(event));
});
