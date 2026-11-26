import assert from "node:assert/strict";
import { test } from "node:test";
import { accountKey, defaultRules, isQuiet, matchRule, parseRules, renderMessage, rulesSetting, threadUrl } from "../routes.ts";

function ruleWith(overrides: Record<string, unknown> = {}) {
  const parsed = parseRules(JSON.stringify([{
    events: ["failed"], recipients: [{ recipient: 1 }], ...overrides,
  }]));
  if (!parsed.rules) throw new Error(parsed.error);
  return parsed.rules[0];
}

test("first matching route wins and the starter rule covers only root questions, approvals and failures", () => {
  const defaultRoute = parseRules(defaultRules).rules!;
  assert.ok(matchRule(defaultRoute, "approval", "proj_one", false));
  assert.equal(matchRule(defaultRoute, "approval", "proj_one", true), undefined);
  assert.equal(matchRule(defaultRoute, "completed", "proj_one", false), undefined);
  const team = ruleWith({ projectIds: ["proj_one"], threads: "child", recipients: [{ recipient: 2 }] });
  const fallback = ruleWith();
  assert.equal(matchRule([team, fallback], "failed", "proj_one", true), team);
  assert.equal(matchRule([team, fallback], "failed", "proj_one", false), fallback);
  assert.equal(matchRule([team, fallback], "failed", "proj_two", true), fallback);
});

test("rejects invalid rules, repeated recipient slots, and Emergency without settings", () => {
  assert.match(parseRules("[").error!, /valid JSON/);
  for (const overrides of [
    { priority: 2 },
    { priority: 2, emergency: { retry: 45, expire: 40 } },
    { quietHours: { start: "08:00", end: "22:00", timeZone: "Unknown/Zone" } },
    { recipients: [{ recipient: 1 }, { recipient: 1 }] },
    { title: "{{password}}" },
  ]) {
    assert.throws(() => ruleWith(overrides));
  }
  assert.equal(ruleWith({ priority: 2, emergency: { retry: 60, expire: 900 } }).priority, 2);
  assert.throws(
    () => ruleWith({ priority: 0, emergency: { retry: 60, expire: 900 } }),
    /Emergency settings are only allowed with priority 2/,
  );
});

test("the settings editor rejects empty project filters and legacy ones remain inactive", () => {
  const rule = { events: ["failed"], recipients: [{ recipient: 1 }] };
  const value = JSON.stringify([{ ...rule, projectIds: [] }, rule]);
  const saved = rulesSetting.safeParse(value);
  assert.equal(saved.success, false);
  assert.match(saved.error!.issues[0].message, /\[0\.projectIds\].*omit projectIds/);
  const parsed = parseRules(value);
  assert.ok(parsed.rules);
  assert.equal(matchRule(parsed.rules, "failed", "proj_one", false), parsed.rules[1]);
  assert.equal(rulesSetting.safeParse(JSON.stringify([rule])).success, true);
  assert.equal(rulesSetting.safeParse("[]").success, true);
  assert.equal(rulesSetting.safeParse("{").success, false);
});

test("identity settings accept Pushover keys and reject spaces, punctuation and wrong lengths", () => {
  assert.equal(accountKey.safeParse("Aa1".repeat(10)).success, true);
  for (const value of ["A".repeat(29), "A".repeat(31), "A".repeat(29) + " ", "A".repeat(29) + "-"]) {
    assert.equal(accountKey.safeParse(value).success, false);
  }
});

test("quiet hours cross midnight in the specified time zone and end at the configured minute", () => {
  const schedule = { start: "22:00", end: "08:00", timeZone: "Europe/Moscow", behavior: "silent" } as const;
  assert.equal(isQuiet(schedule, new Date("2026-11-26T19:00:00Z")), true);
  assert.equal(isQuiet(schedule, new Date("2026-11-26T21:00:00Z")), true);
  assert.equal(isQuiet(schedule, new Date("2026-11-27T04:59:59Z")), true);
  assert.equal(isQuiet(schedule, new Date("2026-11-27T05:00:00Z")), false);
  assert.equal(isQuiet({ ...schedule, start: "09:00", end: "17:00" }, new Date("2026-11-27T06:00:00Z")), true);
});

test("rendering honours each privacy switch and bounds excerpts", () => {
  const data = { event: "failed", project: "Internal project", thread: "Private title", excerpt: "x".repeat(900) } as const;
  assert.deepEqual(renderMessage(ruleWith(), data), { title: "BB", message: "Thread failed" });
  const full = ruleWith({ title: "{{project}}", message: "{{thread}}\n{{excerpt}}", includeProject: true, includeThread: true, includeExcerpt: true });
  assert.deepEqual(renderMessage(full, data), { title: data.project, message: data.thread + "\n" + "x".repeat(400) });
  const excerptOnly = ruleWith({ message: "{{excerpt}}", includeExcerpt: true });
  assert.equal(renderMessage(excerptOnly, { ...data, excerpt: "  " + "😀".repeat(401) }).message, "😀".repeat(400));
  assert.equal(threadUrl("https://bb.example.net/work/", "thr /1"), "https://bb.example.net/work/threads/thr%20%2F1");
  assert.equal(threadUrl("https://password@bb.example.net/", "thr_1"), undefined);
  assert.equal(threadUrl("https://bb.example.net/?token=secret", "thr_1"), undefined);
});
