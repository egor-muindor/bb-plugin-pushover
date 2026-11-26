import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

test("BB settings, event listeners, CLI, and RPC share configured recipients and diagnostics", async (t) => {
  const sent: URLSearchParams[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    sent.push(new URLSearchParams(init.body as URLSearchParams));
    return Response.json({ status: 1, request: "fixture-request" });
  });
  const token = "A".repeat(30);
  const key = "B".repeat(30);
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
