import { z } from "zod";

export const eventTypes = ["question", "approval", "failed", "completed"] as const;
export const eventType = z.enum(eventTypes);
export type EventType = z.infer<typeof eventType>;

export const eventLabels: Record<EventType, string> = {
  question: "Agent needs an answer",
  approval: "Approval requested",
  failed: "Thread failed",
  completed: "Turn finished",
};

export const recipient = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]);
export type Recipient = z.infer<typeof recipient>;
export const recipientSlots: readonly Recipient[] = [1, 2, 3, 4];
export const accountKey = z.string().regex(/^[A-Za-z0-9]{30}$/, "Enter a 30-character Pushover key.");
const deviceName = z.string().regex(/^[A-Za-z0-9_-]{1,25}$/, "Enter a valid Pushover device name.");
const priority = z.union([z.literal(-2), z.literal(-1), z.literal(0), z.literal(1), z.literal(2)]);
export type Priority = z.infer<typeof priority>;

const variables = ["event", "project", "thread", "excerpt"] as const;
type Variable = (typeof variables)[number];
const placeholder = /\{\{\s*([^{}]+?)\s*\}\}/g;
const template = z.string().trim().min(1).max(1600).refine((value) => {
  const unknown = Array.from(value.matchAll(placeholder)).some((match) => !variables.includes(match[1] as Variable));
  return !unknown && !/\{\{|\}\}/.test(value.replace(placeholder, ""));
}, "Use only {{event}}, {{project}}, {{thread}}, and {{excerpt}}.");

const clockTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM in 24-hour time.");
const quietHours = z.strictObject({
  start: clockTime,
  end: clockTime,
  timeZone: z.string().max(80).refine((timeZone) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone });
      return timeZone === "UTC" || timeZone.includes("/");
    } catch {
      return false;
    }
  }, "Use an IANA time zone such as Europe/Moscow."),
  behavior: z.enum(["silent", "skip"]).default("silent"),
}).refine(({ start, end }) => start !== end, "Choose different start and end times.");

const destination = z.strictObject({
  recipient,
  devices: z.array(deviceName).max(10).optional(),
});
const ruleSchema = z.strictObject({
  events: z.array(eventType).min(1).max(eventTypes.length),
  projectIds: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
  threads: z.enum(["root", "child", "all"]).default("all"),
  recipients: z.array(destination).min(1).max(4).refine(
    (destinations) => new Set(destinations.map((item) => item.recipient)).size === destinations.length,
    "Use each recipient once per rule.",
  ),
  priority: priority.default(0),
  sound: z.string().regex(/^[a-z0-9_-]{1,50}$/).optional(),
  emergency: z.strictObject({
    retry: z.number().int().min(30).max(10799),
    expire: z.number().int().min(31).max(10800),
  }).refine(({ retry, expire }) => expire > retry, "Emergency expiry must exceed the retry interval.").optional(),
  quietHours: quietHours.optional(),
  title: template.default("BB"),
  message: template.default("{{event}}\n{{project}}\n{{thread}}\n{{excerpt}}"),
  includeProject: z.boolean().default(false),
  includeThread: z.boolean().default(false),
  includeLink: z.boolean().default(false),
  includeExcerpt: z.boolean().default(false),
}).superRefine((rule, ctx) => {
  if ((rule.priority === 2) === Boolean(rule.emergency)) return;
  ctx.addIssue({
    code: "custom",
    path: ["emergency"],
    message: rule.priority === 2
      ? "Priority 2 requires emergency retry and expiry settings."
      : "Emergency settings are only allowed with priority 2.",
  });
});

const rulesSchema = z.array(ruleSchema).max(30);
export type Rule = z.infer<typeof ruleSchema>;
export const defaultRules = JSON.stringify([
  { events: ["question", "approval", "failed"], threads: "root", recipients: [{ recipient: 1 }] },
], null, 2);

export function parseRules(value: string) {
  if (value.length > 48_000) return { error: "Rules must be at most 48,000 characters." } as const;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return { error: "Enter a valid JSON array of rules." } as const;
  }
  const result = rulesSchema.safeParse(parsed);
  if (result.success) return { rules: result.data } as const;
  const issue = result.error.issues[0];
  const path = issue.path.map(String).join(".");
  return { error: path ? `Rules [${path}]: ${issue.message}` : issue.message } as const;
}

export const rulesSetting = z.string().superRefine((value, ctx) => {
  const parsed = parseRules(value);
  if (!parsed.rules) {
    ctx.addIssue({ code: "custom", message: parsed.error });
    return;
  }
  // Existing stored empty filters still match no projects.
  const emptyFilter = parsed.rules.findIndex((rule) => rule.projectIds?.length === 0);
  if (emptyFilter >= 0) {
    ctx.addIssue({
      code: "custom",
      message: `Rules [${emptyFilter}.projectIds]: Add a project ID or omit projectIds to match all projects.`,
    });
  }
});

export const webUrl = z.url({ protocol: /^https?$/ }).refine((value) => {
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}, "Use an HTTP or HTTPS link without credentials.");

export const linkBase = webUrl.refine((value) => {
  try {
    const url = new URL(value);
    return !url.search && !url.hash;
  } catch {
    return false;
  }
}, "Use the BB base URL without a query or fragment.");

export function matchRule(rules: readonly Rule[], event: EventType, projectId: string, isChild: boolean) {
  const threadType = isChild ? "child" : "root";
  return rules.find((rule) => (
    rule.events.includes(event)
    && (!rule.projectIds || rule.projectIds.includes(projectId))
    && (rule.threads === "all" || rule.threads === threadType)
  ));
}

export function isQuiet(schedule: NonNullable<Rule["quietHours"]>, now: Date) {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone: schedule.timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const time = parts.filter(({ type }) => type === "hour" || type === "minute")
    .map(({ value }) => value).join(":");
  const { start, end } = schedule;
  return start < end ? time >= start && time < end : time >= start || time < end;
}

export function renderMessage(
  rule: Rule,
  data: { event: EventType; project?: string; thread?: string; excerpt?: string },
) {
  const values: Record<Variable, string> = {
    event: eventLabels[data.event],
    project: rule.includeProject ? data.project ?? "" : "",
    thread: rule.includeThread ? data.thread ?? "" : "",
    excerpt: rule.includeExcerpt ? Array.from((data.excerpt ?? "").trim()).slice(0, 400).join("") : "",
  };
  const render = (value: string) => value.replace(placeholder, (_, key: Variable) => values[key]).trim();
  return {
    title: render(rule.title) || "BB",
    message: render(rule.message).replace(/\n{3,}/g, "\n\n") || eventLabels[data.event],
  };
}

export function threadUrl(base: string | null | undefined, threadId: string) {
  if (!base || !linkBase.safeParse(base).success) return undefined;
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/threads/${encodeURIComponent(threadId)}`;
  return url.href;
}
