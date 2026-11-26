import assert from "node:assert/strict";
import { test } from "node:test";
import { createSender, messageParameters, type Delivery } from "../pushover.ts";

const delivery = {
  token: "fixture-token",
  destination: { recipient: 1, userKey: "fixture-user", devices: ["phone", "tablet"] },
  message: { title: "BB", message: "Done", priority: 0 },
} satisfies Delivery;
const signal = () => new AbortController().signal;

test("serializes device names, links and emergency settings and preserves Unicode characters at the limit", () => {
  const params = messageParameters("test", delivery.destination, {
    title: "😀".repeat(251),
    message: "😀".repeat(1025),
    priority: 2,
    emergency: { retry: 60, expire: 900 },
    url: "https://bb.example.net/threads/thr_1",
    urlTitle: "Open in BB",
  });
  assert.equal(params.get("title"), "😀".repeat(250));
  assert.equal(params.get("message"), "😀".repeat(1024));
  assert.equal(params.get("device"), "phone,tablet");
  assert.equal(params.get("retry"), "60");
  assert.equal(params.get("expire"), "900");
  assert.equal(params.get("url_title"), "Open in BB");
  const manual = messageParameters("test", delivery.destination, {
    ...delivery.message, url: "https://ci.example.net/build/42",
  });
  assert.equal(manual.get("url"), "https://ci.example.net/build/42");
  assert.equal(manual.get("url_title"), null);
  assert.equal(messageParameters("test", delivery.destination, {
    ...delivery.message, priority: -1, emergency: { retry: 60, expire: 900 },
  }).get("retry"), null);
});

test("a success stays accepted when optional response IDs have an unexpected format", async () => {
  let calls = 0;
  const send = createSender({
    request: async () => {
      calls++;
      return Response.json({ status: 1, request: "unexpected_id", receipt: "valid-receipt" });
    },
    wait: async () => { assert.fail("An accepted delivery should not be retried"); },
  });
  assert.deepEqual(await send(delivery, signal()), {
    recipient: 1, code: "accepted", receipt: "valid-receipt",
  });
  assert.equal(calls, 1);
});

test("a 200 response with status 0 reports rejection without a retry", async () => {
  const send = createSender({
    request: async () => Response.json({ status: 0, request: null }),
    wait: async () => { assert.fail("A rejected delivery should not be retried"); },
  });
  assert.deepEqual(await send(delivery, signal()), { recipient: 1, code: "rejected" });
});

test("retries transient failures once after at least five seconds", async () => {
  let attempts = 0;
  let now = 1000;
  const waits: number[] = [];
  const send = createSender({
    request: async (_url, input) => {
      assert.equal(input?.method, "POST");
      assert.equal(input.redirect, "error");
      assert.equal((input.body as URLSearchParams).get("user"), "fixture-user");
      return ++attempts === 1 ? new Response(null, { status: 503 }) : Response.json({ status: 1, request: "abc-123" });
    },
    clock: () => now,
    wait: async (ms) => { waits.push(ms); now += ms; },
  });
  assert.deepEqual(await send(delivery, signal()), { recipient: 1, code: "accepted", requestId: "abc-123" });
  assert.deepEqual(waits, [5000]);
});

test("stops on invalid credentials and suppresses more requests during a quota window", async () => {
  let calls = 0;
  let now = 1_000;
  const send = createSender({
    request: async () => {
      calls++;
      return calls === 1
        ? new Response("secret provider error", { status: 400 })
        : new Response(null, { status: 429, headers: { "X-Limit-App-Reset": "4" } });
    },
    clock: () => now,
  });
  assert.equal((await send(delivery, signal())).code, "rejected");
  assert.equal(calls, 1);
  assert.equal((await send(delivery, signal())).code, "quota_exhausted");
  assert.equal((await send(delivery, signal())).code, "quota_exhausted");
  assert.equal(calls, 2);
  now = 4100;
  assert.equal((await send(delivery, signal())).code, "quota_exhausted");
  assert.equal(calls, 3);
  assert.equal((await send({ ...delivery, token: undefined }, signal())).code, "not_configured");
  assert.equal((await send(delivery, AbortSignal.abort())).code, "interrupted");
});

test("cancellation during backoff interrupts delivery without a second HTTP request", async () => {
  const controller = new AbortController();
  let attempts = 0;
  let waiting: () => void;
  const startedWaiting = new Promise<void>((resolve) => { waiting = resolve; });
  const send = createSender({
    request: async () => {
      attempts++;
      return new Response(null, { status: 503 });
    },
    wait: async (_, retrySignal) => {
      waiting();
      await new Promise<void>((_, reject) => {
        retrySignal.addEventListener("abort", () => reject(retrySignal.reason), { once: true });
      });
    },
  });

  const result = send(delivery, controller.signal);
  await startedWaiting;
  controller.abort();
  assert.deepEqual(await result, { recipient: 1, code: "interrupted" });
  assert.equal(attempts, 1);
});
