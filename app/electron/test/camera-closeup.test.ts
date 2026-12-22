// The conversation close-up's loop (src/main/camera/closeup.ts) over a fake link, a fake clock and fake timers.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { CameraCloseupDriver } from '../src/main/camera/closeup.ts';

function driverWith() {
  let clock = 0, reads = 0;
  mock.method(performance, 'now', () => clock * 1000);
  mock.timers.enable({ apis: ['setTimeout'] });
  const sent: boolean[] = [];
  const link = { connected: true, capabilities: ['camera_free'], sendCloseup: (on: boolean) => sent.push(on) > 0 };
  const driver = new CameraCloseupDriver({ setting: () => { reads += 1; return 'session'; }, link, avatarPid: () => 5 });
  return {
    driver, link, sent,
    get reads() { return reads; },
    seconds(n: number) {
      for (let i = 0; i < n * 10; i += 1) {
        clock += 0.1;
        mock.timers.tick(100);
      }
    },
    done() { driver.stop(); mock.timers.reset(); mock.restoreAll(); },
  };
}

test('closeup: with the link lost while a close-up is held nothing is read until the next hello, which ends it once the panel is hidden', () => {
  const t = driverWith();
  try {
    t.driver.panel(true);
    t.seconds(1);
    assert.deepEqual(t.sent, [true]);
    t.driver.panel(false);
    t.link.connected = false;
    t.driver.refresh();
    const before = t.reads;
    t.seconds(60);
    assert.equal(t.reads - before, 0);
    t.link.connected = true;
    t.driver.refresh();
    assert.deepEqual(t.sent, [true, false]);
  } finally {
    t.done();
  }
});

test('closeup: with the link up the panel shown and hidden is still followed after its delays', () => {
  const t = driverWith();
  try {
    t.driver.panel(true);
    t.seconds(1);
    t.driver.panel(false);
    t.seconds(4);
    assert.deepEqual(t.sent, [true, false]);
  } finally {
    t.done();
  }
});
