import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

function mockPushover(t: TestContext) {
  const sent: URLSearchParams[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init: RequestInit) => {
    assert.equal(url, "https://api.pushover.net/1/messages.json");
    assert.equal(init.method, "POST");
    sent.push(new URLSearchParams(init.body as URLSearchParams));
    return Response.json({ status: 1, request: "fixture-request" });
  });
  return sent;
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
  await harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: "Private final text" });
  assert.equal(sent.length, 0);
  await harness.behavior.emitThreadEvent("thread.failed", { thread, error: "Private error text" });
  await harness.behavior.emitThreadEvent("thread.failed", { thread, error: "Private error text" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].get("message"), "Thread failed");
  assert.equal(sent[0].get("url"), null);

  const cli = await harness.behavior.runCli(["send", "--message", "Manual push", "--json"]);
  assert.equal(cli.exitCode, 0);
  assert.equal(sent[1].get("message"), "Manual push");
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
