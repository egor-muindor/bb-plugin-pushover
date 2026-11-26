import {
  cliCommand, defineCli, experimental_PluginRpcRefusal, PluginCliError,
  type BbPluginApi, type PluginThreadEventPayloads,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { rpcContract, sendInput, type SendInput, type Status } from "./contract.ts";
import { deliveryBatch, resultLabels, statusChannel, type DeliveryBatch, type DeliveryResult } from "./delivery.ts";
import { createDeliveryQueue } from "./delivery-queue.ts";
import { createSender } from "./pushover.ts";
import {
  accountKey, defaultRules, isQuiet, linkBase, matchRule, parseRules, recipient, recipientSlots,
  renderMessage, rulesSetting, threadUrl, type EventType, type Recipient,
} from "./routes.ts";

type Thread = PluginThreadEventPayloads["thread.idle"]["thread"];
type Interaction = PluginThreadEventPayloads["interaction.pending"]["interaction"];

export function interactionEvent(interaction: Interaction): EventType {
  return interaction.payload.kind === "approval" ? "approval" : "question";
}

const diagnosticsKey = "last-delivery";
const maxQueued = 24;
const queueFullMessage = "Pushover delivery queue is full. Try again shortly.";
const duplicateWindowMs = 5 * 60_000;
const secret = (label: string, description: string) => (
  { type: "string", label, description, secret: true, experimental_schema: accountKey } as const
);

function makeBatch(source: DeliveryBatch["source"], deliveries: DeliveryResult[]): DeliveryBatch {
  return { at: new Date().toISOString(), source, deliveries };
}

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    token: secret("Application API token", "From your Pushover application."),
    recipient1: secret("Recipient 1 key", "Pushover user or group key. Used by the default rule and manual sends."),
    recipient2: secret("Recipient 2 key", "Optional Pushover user or group key."),
    recipient3: secret("Recipient 3 key", "Optional Pushover user or group key."),
    recipient4: secret("Recipient 4 key", "Optional Pushover user or group key."),
    automatic: {
      type: "boolean", label: "Automatic notifications", default: false,
      description: "Deliver new BB events using the rules below.",
    },
    rules: {
      type: "string", label: "Routing rules (JSON)", default: defaultRules,
      description: "First matching rule wins. Refer to recipients by number and use [] to clear the rules.",
      experimental_multiline: true, experimental_schema: rulesSetting,
    },
    baseUrl: {
      type: "string", label: "BB base URL", default: "",
      description: "Optional URL reachable from your device. If empty, use the server's configured app URL.",
      experimental_schema: z.union([z.literal(""), linkBase]),
    },
  });
  type Settings = Awaited<ReturnType<typeof settings.get>>;

  const lifetime = new AbortController();
  const send = createSender();
  const enqueue = createDeliveryQueue(maxQueued);
  const seen = new Map<string, number>();
  let cachedRules: { input: string; parsed: ReturnType<typeof parseRules> } | undefined;
  bb.onDispose(() => lifetime.abort());

  function keyFor(config: Settings, recipient: Recipient) {
    return config[`recipient${recipient}`];
  }

  function recentlySeen(key: string, now = Date.now()) {
    const last = seen.get(key);
    if (last !== undefined && now - last < duplicateWindowMs) return true;
    seen.delete(key);
    seen.set(key, now);
    if (seen.size > 1024) seen.delete(seen.keys().next().value!);
    return false;
  }

  function findRoute(config: Settings, event: EventType, thread: Thread) {
    if (!config.automatic) return undefined;
    if (cachedRules?.input !== config.rules) {
      const parsed = parseRules(config.rules);
      cachedRules = { input: config.rules, parsed };
      if (parsed.error) bb.log.warn("Automatic delivery skipped because the routing rules are invalid.");
    }
    return cachedRules.parsed.rules && matchRule(cachedRules.parsed.rules, event, thread.projectId, !!thread.parentThreadId);
  }

  async function finish(batch: DeliveryBatch, signal: AbortSignal) {
    if (!signal.aborted) {
      try {
        await bb.storage.kv.set(diagnosticsKey, batch);
        bb.realtime.publish(statusChannel, null);
      } catch {
        bb.log.warn("Could not save Pushover delivery status.");
      }
    }
    return batch;
  }

  async function status(): Promise<Status> {
    const config = await settings.get();
    const last = deliveryBatch.safeParse(await bb.storage.kv.get(diagnosticsKey));
    return {
      automatic: config.automatic,
      hasToken: Boolean(config.token),
      recipients: recipientSlots.filter((slot) => Boolean(keyFor(config, slot))),
      lastDelivery: last.success ? last.data : null,
    };
  }

  settings.onChange(() => { bb.realtime.publish(statusChannel, null); });

  async function notify(event: EventType, thread: Thread, key: string, excerpt?: string | null) {
    if (lifetime.signal.aborted || thread.visibility === "hidden" || thread.archivedAt != null || thread.deletedAt != null) return;
    const initial = await settings.get();
    if (!findRoute(initial, event, thread) || recentlySeen(key)) return;

    async function* deliver(): AsyncGenerator<void, void, void> {
      const config = await settings.get();
      const rule = findRoute(config, event, thread);
      if (!rule) return;
      const quiet = rule.quietHours && isQuiet(rule.quietHours, new Date());
      if (quiet && rule.quietHours?.behavior === "skip") return;

      let project: string | undefined;
      if (rule.includeProject) {
        project = await bb.sdk.projects.get({ projectId: thread.projectId, signal: lifetime.signal })
          .then((value) => value.name, () => thread.projectId);
      }

      const content = renderMessage(rule, {
        event, project, thread: thread.title || thread.titleFallback || undefined, excerpt: excerpt ?? undefined,
      });
      const message = {
        ...content,
        priority: quiet ? (rule.priority === -2 ? -2 : -1) : rule.priority,
        sound: rule.sound,
        emergency: rule.emergency,
        url: rule.includeLink ? threadUrl(config.baseUrl || bb.server.experimental_appUrl, thread.id) : undefined,
        urlTitle: "Open in BB",
      } as const;

      const deliveries: DeliveryResult[] = [];
      for (const target of rule.recipients) {
        if (deliveries.length > 0) yield;
        const slot = target.recipient;
        deliveries.push(await send({
          token: config.token,
          destination: { recipient: slot, userKey: keyFor(config, slot), devices: target.devices },
          message,
        }, lifetime.signal));
      }
      await finish(makeBatch("automatic", deliveries), lifetime.signal);
    }

    const job = enqueue(deliver(), lifetime.signal, () => undefined);
    if (!job) {
      seen.delete(key);
      bb.log.warn("Pushover delivery queue is full. A thread notification was skipped.");
      return;
    }
    await job;
  }

  bb.events.on("interaction.pending", ({ thread, interaction }) => (
    notify(interactionEvent(interaction), thread, interaction.id)
  ));
  bb.events.on("thread.failed", ({ thread }) => notify("failed", thread, `failed:${thread.id}:${thread.updatedAt}`));
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => (
    lastAssistantText ? notify("completed", thread, `completed:${thread.id}:${thread.updatedAt}`, lastAssistantText) : undefined
  ));

  async function manual(
    input: SendInput, source: "manual" | "test", callerSignal?: AbortSignal,
  ): Promise<DeliveryBatch | undefined> {
    const signal = callerSignal ? AbortSignal.any([lifetime.signal, callerSignal]) : lifetime.signal;
    const slot = input.recipient;
    const interrupted = () => makeBatch(source, [{ recipient: slot, code: "interrupted" }]);
    async function* deliver(): AsyncGenerator<void, DeliveryBatch, void> {
      const config = await settings.get();
      const result = await send({
        token: config.token,
        destination: { recipient: slot, userKey: keyFor(config, slot) },
        message: { title: input.title, message: input.message, url: input.url, priority: 0 },
      }, signal);
      return finish(makeBatch(source, [result]), signal);
    }
    return enqueue(deliver(), signal, interrupted, true);
  }

  const testInput = (slot: number): SendInput => ({
    recipient: recipient.parse(slot), title: "Pushover for BB", message: "Test notification from BB.",
  });

  async function manualRpc(input: SendInput, source: "manual" | "test", signal: AbortSignal) {
    const batch = await manual(input, source, signal);
    if (!batch) throw new experimental_PluginRpcRefusal({ code: "conflict", message: queueFullMessage });
    return batch;
  }

  bb.rpc.register(rpcContract, {
    status,
    test: ({ recipient }, ctx) => manualRpc(testInput(recipient), "test", ctx.experimental_signal),
    send: (input, ctx) => manualRpc(input, "manual", ctx.experimental_signal),
  }, {
    experimental_discoverable: true,
    experimental_description: "Send a Pushover notification through a configured recipient slot.",
  });

  function cliDelivery(batch: DeliveryBatch | undefined, json?: boolean) {
    if (!batch) throw new PluginCliError(queueFullMessage, { code: "queue_full" });
    const [result] = batch.deliveries;
    const message = resultLabels[result.code];
    if (result.code !== "accepted") throw new PluginCliError(message, { code: result.code });
    return { exitCode: 0, stdout: json ? JSON.stringify({ ok: true, ...batch }) : message };
  }

  const recipientOption = { type: "integer", description: "Recipient slot (1–4)", min: 1, max: 4, default: 1 } as const;
  const jsonOption = { type: "boolean", description: "Emit JSON" } as const;
  bb.cli.register(defineCli({
    name: "pushover",
    summary: "Send and diagnose BB notifications through Pushover",
    commands: {
      status: cliCommand({
        summary: "Show configured slots and the last delivery",
        options: { json: jsonOption },
        async run({ options }) {
          const state = await status();
          const last = state.lastDelivery;
          const lines = [
            `Automatic delivery: ${state.automatic ? "on" : "off"}`,
            `Application token: ${state.hasToken ? "configured" : "missing"}`,
            `Configured recipient slots: ${state.recipients.join(", ") || "none"}`,
            last ? `Last delivery: ${last.at} (${last.source})` : "No delivery recorded.",
            ...(last?.deliveries.map(({ recipient, code }) => `  Recipient ${recipient}: ${resultLabels[code]}`) ?? []),
          ];
          return { exitCode: 0, stdout: options.json ? JSON.stringify({ ok: true, ...state }) : lines.join("\n") };
        },
      }),
      test: cliCommand({
        summary: "Send a test notification",
        options: { recipient: recipientOption, json: jsonOption },
        async run({ options }, ctx) {
          return cliDelivery(await manual(testInput(options.recipient), "test", ctx.signal), options.json);
        },
      }),
      send: cliCommand({
        summary: "Send a plain-text notification to one configured recipient",
        options: {
          recipient: recipientOption, json: jsonOption,
          message: { type: "string", required: true, description: "Notification text" },
          title: { type: "string", description: "Notification title" },
          url: { type: "string", description: "Optional HTTP or HTTPS link" },
        },
        async run({ options }, ctx) {
          const { recipient, message, title, url } = options;
          const input = sendInput.safeParse({ recipient, message, title, url });
          if (!input.success) throw new PluginCliError(input.error.issues[0].message, { code: "invalid_input" });
          return cliDelivery(await manual(input.data, "manual", ctx.signal), options.json);
        },
      }),
    },
  }));
}
