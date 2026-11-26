import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

function mockPushover(t: TestContext, beforeResponse?: (init: RequestInit, number: number) => Promise<void>) {
  const sent: URLSearchParams[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init: RequestInit) => {
    assert.equal(url, "https://api.pushover.net/1/messages.json");
    assert.equal(init.method, "POST");
    sent.push(new URLSearchParams(init.body as URLSearchParams));
    await beforeResponse?.(init, sent.length);
    return Response.json({ status: 1, request: "fixture-request" });
  });
  return sent;
}

function pauseFirstDelivery(t: TestContext) {
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const paused = new Promise<void>((resolve) => { release = resolve; });
  const sent = mockPushover(t, async (_init, number) => {
    if (number !== 1) return;
    entered();
    await paused;
  });
  t.after(release);
  return { sent, started, release };
}

const token = "A".repeat(30);
const key = "B".repeat(30);

test("BB settings, event listeners, CLI, and RPC share configured recipients and diagnostics", async (t) => {
  const sent = mockPushover(t);
  const { bb, harness } = createFakePluginHost({ pluginId: "pushover", settings: { token, recipient1: key } });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);

  const first = await harness.behavior.callRpc("status", null);
  assert.equal(JSON.stringify(first).includes(token), false);
  assert.equal(JSON.stringify(first).includes(key), false);

  const thread = makeThreadResponse({ id: "thr_main", visibility: "visible", parentThreadId: null, title: "Private project" });
  const child = makeThreadResponse({ id: "thr_child", visibility: "visible", parentThreadId: thread.id });
  await harness.behavior.emitThreadEvent("thread.failed", { thread, error: "Private error text" });
  assert.equal(sent.length, 0);
  await harness.behavior.setSettings({ automatic: true });
  await harness.behavior.emitThreadEvent("thread.failed", { thread: child, error: "Private error text" });
  for (const overrides of [{ visibility: "hidden" }, { archivedAt: 0 }, { deletedAt: 0 }] as const) {
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: { ...thread, ...overrides }, error: null,
    });
  }
  await harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: "Private final text" });
  assert.equal(sent.length, 0);
  await harness.behavior.emitThreadEvent("thread.failed", { thread, error: "Private error text" });
  await harness.behavior.emitThreadEvent("thread.failed", { thread, error: "Private error text" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].get("message"), "Thread failed");
  assert.equal(sent[0].get("url"), null);

  const cli = await harness.behavior.runCli([
    "send", "--message", "Manual push", "--url", "https://ci.example.net/build/42", "--json",
  ]);
  assert.equal(cli.exitCode, 0);
  assert.equal(sent[1].get("message"), "Manual push");
  assert.equal(sent[1].get("url"), "https://ci.example.net/build/42");
  assert.equal(sent[1].get("url_title"), null);
  const rpc = await harness.behavior.callRpc("test", { recipient: 1 });
  assert.match(JSON.stringify(rpc), /accepted/);
  assert.equal(sent[2].get("message"), "Test notification from BB.");
  assert.match(JSON.stringify(await harness.behavior.callRpc("status", null)), /fixture-request/);

  await harness.behavior.setSettings({
    baseUrl: "https://bb.example.net",
    recipient2: "C".repeat(30),
    rules: JSON.stringify([{
      events: ["completed"],
      recipients: [{ recipient: 2, devices: ["phone"] }],
      includeThread: true,
      includeExcerpt: true,
      includeLink: true,
    }]),
  });
  await harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: "Completed safely" });
  assert.equal(sent.length, 4);
  assert.equal(sent[3].get("user"), "C".repeat(30));
  assert.equal(sent[3].get("device"), "phone");
  assert.equal(sent[3].get("message"), "Turn finished\n\nPrivate project\nCompleted safely");
  assert.equal(sent[3].get("url"), "https://bb.example.net/threads/thr_main");
  assert.equal(sent[3].get("url_title"), "Open in BB");
});

test("routes questions and approvals separately without exposing their contents", async (t) => {
  const sent = mockPushover(t);
  const thread = makeThreadResponse({ id: "thr_main", visibility: "visible", parentThreadId: null });
  const base = {
    createdAt: 1,
    providerId: thread.providerId,
    providerRequestId: "request-1",
    providerThreadId: "provider-thread-1",
    resolution: null,
    resolvedAt: null,
    status: "pending",
    statusReason: null,
    threadId: thread.id,
    turnId: "turn-1",
  } as const;
  const { bb, harness } = createFakePluginHost({
    pluginId: "pushover",
    settings: {
      token,
      recipient1: key,
      recipient2: "C".repeat(30),
      automatic: true,
      rules: JSON.stringify([
        { events: ["question"], recipients: [{ recipient: 1 }] },
        { events: ["approval"], recipients: [{ recipient: 2 }] },
      ]),
    },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);

  const question = {
    ...base,
    id: "interaction-question",
    payload: {
      kind: "user_question",
      questions: [{
        id: "q1",
        prompt: "Private question",
        required: true,
        allowFreeText: true,
        multiSelect: false,
      }],
    },
  } satisfies PluginThreadEventPayloads["interaction.pending"]["interaction"];

  const first = await harness.behavior.emitThreadEvent("interaction.pending", { thread, interaction: question });
  const duplicate = await harness.behavior.emitThreadEvent("interaction.pending", { thread, interaction: question });
  const approval = await harness.behavior.emitThreadEvent("interaction.pending", {
    thread,
    interaction: {
      ...base,
      id: "interaction-approval",
      providerRequestId: "request-2",
      payload: {
        kind: "approval",
        availableDecisions: ["allow_once", "deny"],
        reason: "Private reason",
        subject: { kind: "plan", plan: "Private plan", itemId: "plan-1", planFilePath: null },
      },
    },
  });

  assert.deepEqual([...first.errors, ...duplicate.errors, ...approval.errors], []);
  assert.deepEqual(sent.map((body) => [body.get("user"), body.get("message")]), [
    [key, "Agent needs an answer"],
    ["C".repeat(30), "Approval requested"],
  ]);
});

test("quiet hours suppress or silence an emergency route and leave subsequent events routable", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-26T21:00:00Z") });
  const sent = mockPushover(t);
  const { bb, harness } = createFakePluginHost({
    pluginId: "pushover", settings: { token, recipient1: key, automatic: true },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const thread = makeThreadResponse({ id: "thr_main", visibility: "visible" });

  const rules = (behavior: "skip" | "silent") => JSON.stringify([{
    events: ["failed"],
    recipients: [{ recipient: 1 }],
    priority: 2,
    emergency: { retry: 60, expire: 900 },
    quietHours: { start: "22:00", end: "08:00", timeZone: "Europe/Moscow", behavior },
  }]);
  async function emitFailure(updatedAt: number) {
    const result = await harness.behavior.emitThreadEvent("thread.failed", {
      thread: { ...thread, updatedAt }, error: null,
    });
    assert.deepEqual(result.errors, []);
  }

  await harness.behavior.setSettings({ rules: rules("skip") });
  await emitFailure(1);
  assert.equal(sent.length, 0);

  await harness.behavior.setSettings({ rules: rules("silent") });
  await emitFailure(2);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].get("priority"), "-1");
  assert.equal(sent[0].has("retry"), false);

  t.mock.timers.setTime(Date.parse("2026-11-27T05:00:00Z"));
  await emitFailure(3);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].get("priority"), "2");
  assert.equal(sent[1].get("retry"), "60");
});

test("an opted-in project name is resolved and falls back to its ID when unavailable", async (t) => {
  const sent = mockPushover(t);
  const { bb, harness } = createFakePluginHost({
    pluginId: "pushover",
    settings: { token, recipient1: key, automatic: true, rules: JSON.stringify([{
      events: ["failed"], recipients: [{ recipient: 1 }], includeProject: true,
    }]) },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);

  harness.sdk.stub("projects.get", async ({ projectId }) => {
    if (projectId === "proj_available") return { name: "Example project" };
    throw new Error("Project not found");
  });
  for (const projectId of ["proj_available", "proj_missing"]) {
    const thread = makeThreadResponse({ id: `thr_${projectId}`, projectId, visibility: "visible" });
    const result = await harness.behavior.emitThreadEvent("thread.failed", { thread, error: null });
    assert.deepEqual(result.errors, []);
  }
  assert.deepEqual(sent.map((body) => body.get("message")), [
    "Thread failed\nExample project", "Thread failed\nproj_missing",
  ]);
});

test("cancelling a queued RPC settles it before the active delivery and preserves its diagnostics", { timeout: 3000 }, async (t) => {
  const { sent, started, release } = pauseFirstDelivery(t);
  const { bb, harness } = createFakePluginHost({ pluginId: "pushover", settings: { token, recipient1: key } });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);

  const active = harness.behavior.callRpc("send", { message: "First notification" });
  await started;
  const caller = new AbortController();
  const pending = harness.behavior.callRpc("test", { recipient: 1 }, { signal: caller.signal });
  await setImmediate();
  caller.abort();
  assert.match(JSON.stringify(await pending), /interrupted/);
  assert.equal(sent.length, 1);

  release();
  await active;
  const state = await harness.behavior.callRpc("status", null);
  assert.match(JSON.stringify(state), /"source":"manual".*"code":"accepted"/);
});

test("queue capacity reports a conflict to RPC callers and skipped thread events can be retried", { timeout: 3000 }, async (t) => {
  const { sent, started, release } = pauseFirstDelivery(t);
  const { bb, harness } = createFakePluginHost({
    pluginId: "pushover", settings: { token, recipient1: key, automatic: true },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);

  const active = harness.behavior.callRpc("test", { recipient: 1 });
  await started;
  const caller = new AbortController();
  const cancellable = harness.behavior.callRpc("test", { recipient: 1 }, { signal: caller.signal });
  const waiting = Array.from({ length: 22 }, () => harness.behavior.callRpc("test", { recipient: 1 }));
  const thread = makeThreadResponse({ id: "thr_retried", visibility: "visible", parentThreadId: null });

  await assert.rejects(harness.behavior.callRpc("test", { recipient: 1 }), { code: "conflict" });
  const cli = await harness.behavior.runCli(["test", "--json"]);
  assert.equal(cli.exitCode, 1);
  assert.equal(JSON.parse(cli.stdout).error.code, "queue_full");
  await harness.behavior.emitThreadEvent("thread.failed", { thread, error: null });

  caller.abort();
  await cancellable;
  const retry = harness.behavior.emitThreadEvent("thread.failed", { thread, error: null });
  release();
  await Promise.all([active, ...waiting, retry]);
  assert.equal(sent.filter((body) => body.get("message") === "Thread failed").length, 1);
});

test("a waiting manual send runs between recipients of an automatic delivery", { timeout: 3000 }, async (t) => {
  const { sent, started, release } = pauseFirstDelivery(t);
  const { bb, harness } = createFakePluginHost({
    pluginId: "pushover",
    settings: { token, recipient1: key, recipient2: "C".repeat(30), automatic: true, rules: JSON.stringify([{
      events: ["failed"], recipients: [{ recipient: 1 }, { recipient: 2 }],
    }]) },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);

  const thread = makeThreadResponse({ id: "thr_main", visibility: "visible" });
  const automatic = harness.behavior.emitThreadEvent("thread.failed", { thread, error: null });
  await started;
  const manual = harness.behavior.callRpc("send", { message: "Manual push" });
  release();
  await Promise.all([automatic, manual]);
  assert.deepEqual(sent.map((body) => [body.get("message"), body.get("user")]), [
    ["Thread failed", key], ["Manual push", key], ["Thread failed", "C".repeat(30)],
  ]);
});

test("plugin disposal aborts an active delivery and discards waiting work", { timeout: 3000 }, async (t) => {
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const sent = mockPushover(t, async (init) => {
    entered();
    const signal = init.signal!;
    await new Promise<void>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const { bb, harness } = createFakePluginHost({ pluginId: "pushover", settings: { token, recipient1: key } });
  await plugin(bb);

  const active = harness.behavior.callRpc("test", { recipient: 1 });
  await started;
  const pending = harness.behavior.callRpc("test", { recipient: 1 });
  await harness.lifecycle.dispose();
  const results = await Promise.all([active, pending]);
  assert.ok(results.every((result) => JSON.stringify(result).includes("interrupted")));
  assert.equal(sent.length, 1);
});
