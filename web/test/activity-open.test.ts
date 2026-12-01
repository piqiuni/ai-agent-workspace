import assert from "node:assert/strict";
import test from "node:test";

import { attachActivityOpen } from "../src/lib/activityOpen";

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

class FakeActivitySource {
  pending = false;
  consumed = 0;
  handler: (() => void) | null = null;
  resolveSubscription: ((unlisten: () => void) => void) | null = null;
  unsubscribed = 0;

  serveActivityOpen(handler: () => void): Promise<() => void> {
    this.handler = handler;
    return new Promise((resolve) => {
      this.resolveSubscription = resolve;
    });
  }

  async consumeActivityOpen(): Promise<boolean> {
    const pending = this.pending;
    this.pending = false;
    if (pending) this.consumed += 1;
    return pending;
  }

  resolve() {
    const resolve = this.resolveSubscription;
    this.resolveSubscription = null;
    resolve?.(() => {
      this.unsubscribed += 1;
    });
  }
}

test("a torn-down view never drains pending Activity navigation", async () => {
  const source = new FakeActivitySource();
  source.pending = true;
  let oldClosed = false;
  let opened = 0;

  const oldBinding = attachActivityOpen(source, () => opened += 1, () => oldClosed);
  oldClosed = true;
  source.resolve();
  const oldUnlisten = await oldBinding;
  oldUnlisten();
  await flush();

  assert.equal(source.consumed, 0);
  assert.equal(source.unsubscribed, 1);
  assert.equal(opened, 0);
  assert.equal(source.pending, true);

  let nextClosed = false;
  const nextBinding = attachActivityOpen(source, () => opened += 1, () => nextClosed);
  source.resolve();
  const nextUnlisten = await nextBinding;
  await flush();

  assert.equal(source.consumed, 1);
  assert.equal(opened, 1);
  assert.equal(source.pending, false);
  nextUnlisten();
});

test("a closed listener event leaves the request for the next view", async () => {
  const source = new FakeActivitySource();
  let closed = false;
  let opened = 0;

  const binding = attachActivityOpen(source, () => opened += 1, () => closed);
  source.resolve();
  await binding;
  await flush();
  assert.equal(source.consumed, 0);

  closed = true;
  source.pending = true;
  source.handler?.();
  await flush();
  assert.equal(source.consumed, 0);
  assert.equal(opened, 0);
  assert.equal(source.pending, true);

  let nextClosed = false;
  const nextBinding = attachActivityOpen(source, () => opened += 1, () => nextClosed);
  source.resolve();
  await nextBinding;
  await flush();
  assert.equal(source.consumed, 1);
  assert.equal(opened, 1);
});

test("event callback and post-subscribe recovery never double-open", async () => {
  const source = new FakeActivitySource();
  source.pending = true;
  let opened = 0;

  const binding = attachActivityOpen(source, () => opened += 1, () => false);
  source.resolve();
  const unlisten = await binding;
  await flush();
  assert.equal(opened, 1);

  source.handler?.();
  await flush();
  assert.equal(opened, 1);
  unlisten();
});

test("a consume resolving after teardown is handed to the live view", async () => {
  const source = new FakeActivitySource();
  source.pending = true;
  let resolveConsume: (() => void) | null = null;
  let calls = 0;
  source.consumeActivityOpen = () => {
    calls += 1;
    if (calls > 1) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      resolveConsume = () => {
        source.pending = false;
        source.consumed += 1;
        resolve(true);
      };
    });
  };

  let oldClosed = false;
  let oldOpened = 0;
  const oldBinding = attachActivityOpen(source, () => oldOpened += 1, () => oldClosed);
  source.resolve();
  const oldUnlisten = await oldBinding;
  oldClosed = true;
  oldUnlisten();

  let newClosed = false;
  let newOpened = 0;
  const newBinding = attachActivityOpen(source, () => newOpened += 1, () => newClosed);
  source.resolve();
  const newUnlisten = await newBinding;
  await flush();

  resolveConsume?.();
  await flush();
  assert.equal(oldOpened, 0);
  assert.equal(newOpened, 1);
  assert.equal(source.pending, false);
  newUnlisten();
});

test("a request consumed with no live owner is held for the next view", async () => {
  const source = new FakeActivitySource();
  source.pending = true;
  let resolveConsume: (() => void) | null = null;
  let calls = 0;
  source.consumeActivityOpen = () => {
    calls += 1;
    if (calls > 1) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      resolveConsume = () => {
        source.pending = false;
        source.consumed += 1;
        resolve(true);
      };
    });
  };

  let closed = false;
  let opened = 0;
  const binding = attachActivityOpen(source, () => opened += 1, () => closed);
  source.resolve();
  const unlisten = await binding;
  closed = true;
  unlisten();

  resolveConsume?.();
  await flush();
  assert.equal(opened, 0);

  let nextClosed = false;
  const nextBinding = attachActivityOpen(source, () => opened += 1, () => nextClosed);
  source.resolve();
  const nextUnlisten = await nextBinding;
  await flush();
  assert.equal(opened, 1);
  assert.equal(source.pending, false);
  nextUnlisten();
});
