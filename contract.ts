import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { deliveryBatch } from "./delivery.ts";
import { recipient, webUrl } from "./routes.ts";

export const sendInput = z.strictObject({
  message: z.string().trim().min(1).max(4096),
  title: z.string().trim().min(1).max(1000).optional(),
  recipient: recipient.default(1),
  url: webUrl.pipe(z.string().max(512)).optional(),
});
export type SendInput = z.output<typeof sendInput>;

export const statusSchema = z.object({
  automatic: z.boolean(),
  hasToken: z.boolean(),
  recipients: z.array(recipient),
  lastDelivery: deliveryBatch.nullable(),
});
export type Status = z.infer<typeof statusSchema>;

export const rpcContract = defineRpcContract({
  status: { input: z.null(), output: statusSchema },
  test: { input: z.object({ recipient: recipient.default(1) }), output: deliveryBatch },
  send: { input: sendInput, output: deliveryBatch },
});
