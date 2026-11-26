import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { Priority, Recipient, Rule } from "./routes.ts";

import type { DeliveryCode, DeliveryResult } from "./delivery.ts";

export type Message = {
  title?: string;
  message: string;
  url?: string;
  urlTitle?: string;
  priority: Priority;
  sound?: string;
  emergency?: Rule["emergency"];
};

type Destination = {
  recipient: Recipient;
  userKey?: string;
  devices?: string[];
};
export type Delivery = {
  token?: string;
  destination: Destination;
  message: Message;
};

const optionalResponseId = z.string().regex(/^[a-zA-Z0-9-]{1,80}$/).optional().catch(undefined);
const apiResponse = z.object({
  status: z.number(),
  request: optionalResponseId,
  receipt: optionalResponseId,
});

function truncate(value: string, length: number) {
  return Array.from(value).slice(0, length).join("");
}

export function messageParameters(token: string, destination: Destination, push: Message) {
  const params = new URLSearchParams({ token, user: destination.userKey ?? "", priority: String(push.priority) });
  params.set("message", truncate(push.message, 1024));
  if (push.title) params.set("title", truncate(push.title, 250));
  if (push.url && push.url.length <= 512) {
    params.set("url", push.url);
    if (push.urlTitle) params.set("url_title", push.urlTitle);
  }
  if (destination.devices?.length) params.set("device", destination.devices.join(","));
  if (push.sound) params.set("sound", push.sound);
  if (push.priority === 2 && push.emergency) {
    params.set("retry", String(push.emergency.retry));
    params.set("expire", String(push.emergency.expire));
  }
  return params;
}

export function createSender({
  request = fetch,
  wait = (ms: number, signal: AbortSignal) => delay(ms, undefined, { signal }),
  clock = Date.now,
} = {}) {
  let quotaReset = 0;
  let quotaToken: string | undefined;
  let nextRetryAt = 0;

  return async function send(delivery: Delivery, signal: AbortSignal): Promise<DeliveryResult> {
    const { token, destination, message } = delivery;
    const { recipient, userKey } = destination;
    const result = (code: DeliveryCode): DeliveryResult => ({ recipient, code });
    if (signal.aborted) return result("interrupted");
    if (!token || !userKey) return result("not_configured");
    if (token === quotaToken && clock() < quotaReset) return result("quota_exhausted");
    const body = messageParameters(token, destination, message);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const pause = nextRetryAt - clock();
        if (pause > 0) await wait(pause, signal);
        const response = await request("https://api.pushover.net/1/messages.json", {
          method: "POST",
          body,
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
        });
        if (response.status === 429) {
          const reset = Number(response.headers.get("x-limit-app-reset")) * 1000;
          quotaReset = Number.isFinite(reset) && reset > clock() ? reset : clock() + 60_000;
          quotaToken = token;
          await response.body?.cancel().catch(() => undefined);
          return result("quota_exhausted");
        }
        if (response.status >= 400 && response.status < 500) {
          await response.body?.cancel().catch(() => undefined);
          return result("rejected");
        }
        if (response.ok) {
          const payload = apiResponse.safeParse(await response.json());
          if (payload.success && payload.data.status === 1) {
            const { request: requestId, receipt } = payload.data;
            return { recipient, code: "accepted", ...(requestId && { requestId }), ...(receipt && { receipt }) };
          }
          if (payload.success) return result("rejected");
        } else {
          await response.body?.cancel().catch(() => undefined);
        }
      } catch {
        if (signal.aborted) return result("interrupted");
      }
      // Pushover requires at least five seconds between retries after a temporary failure.
      nextRetryAt = clock() + 5_000;
    }
    return result("unavailable");
  };
}
