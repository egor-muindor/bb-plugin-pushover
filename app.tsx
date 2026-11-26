import { definePluginApp, useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "./components/ui/button";
import type { rpcContract, Status } from "./contract";
import { resultLabels, statusChannel } from "./delivery";
import type { Recipient } from "./routes";

function DeliverySettings() {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const [status, setStatus] = useState<Status>();
  const [loadError, setLoadError] = useState(false);
  const [recipient, setRecipient] = useState(1);
  const [sending, setSending] = useState(false);
  const [testResult, setTestResult] = useState<{ recipient: Recipient; success: boolean; label: string }>();
  const statusRequest = useRef(0);
  const testContext = useRef(0);
  const realtimeConnected = useRef(connection === "connected");
  const refresh = useCallback(async () => {
    const request = ++statusRequest.current;
    try {
      const nextStatus = await rpc.call("status");
      if (request !== statusRequest.current) return;
      setStatus(nextStatus);
      setLoadError(false);
    } catch {
      if (request === statusRequest.current) setLoadError(true);
    }
  }, [rpc]);

  useEffect(() => {
    void refresh();
    return () => { statusRequest.current++; };
  }, [refresh]);
  useEffect(() => {
    const connected = connection === "connected";
    if (connected && !realtimeConnected.current) void refresh();
    realtimeConnected.current = connected;
  }, [connection, refresh]);
  useRealtime(statusChannel, refresh);

  const available = status?.recipients ?? [];
  const selected = available.find((slot) => slot === recipient) ?? available[0];
  const configured = Boolean(status?.hasToken && selected !== undefined);
  const visibleResult = configured && testResult?.recipient === selected ? testResult : undefined;
  useEffect(() => {
    setTestResult(undefined);
    return () => { testContext.current++; };
  }, [configured, selected]);

  async function sendTest() {
    if (!configured || !selected || sending) return;
    const context = testContext.current;
    setSending(true);
    setTestResult(undefined);
    try {
      const batch = await rpc.call("test", { recipient: selected });
      const code = batch.deliveries[0].code;
      if (context === testContext.current) {
        setTestResult({ recipient: selected, success: code === "accepted", label: resultLabels[code] });
      }
    } catch (error) {
      if (context === testContext.current) {
        const busy = typeof error === "object" && error !== null && "code" in error && error.code === "conflict";
        setTestResult({
          recipient: selected,
          success: false,
          label: busy
            ? "Pushover delivery queue is full. Try again shortly."
            : "Could not send a test. Check the plugin status and try again.",
        });
      }
    } finally {
      setSending(false);
      if (!realtimeConnected.current) void refresh();
    }
  }

  const last = status?.lastDelivery;
  return (
    <div className="space-y-4 text-sm">
      {loadError && (
        <div className="flex items-center gap-2" role="alert">
          <span>Could not load delivery status.</span>
          <Button variant="outline" size="sm" onClick={() => void refresh()}>Refresh</Button>
        </div>
      )}
      {status && !configured && (
        <p className="text-muted-foreground">Save the application token and a recipient key above to send a test.</p>
      )}
      <div className="flex flex-wrap items-end gap-2">
        <label className="grid gap-1 font-medium">
          Test recipient
          <select
            className="h-9 min-w-28 rounded-md border border-input bg-background px-2 text-foreground"
            value={selected ?? ""}
            disabled={!configured || sending}
            onChange={(event) => setRecipient(Number(event.target.value))}
          >
            {available.length === 0 && <option value="">Select a recipient</option>}
            {available.map((slot) => <option key={slot} value={slot}>Recipient {slot}</option>)}
          </select>
        </label>
        <Button type="button" disabled={!configured || sending} onClick={() => void sendTest()}>
          {sending ? "Sending…" : "Send test"}
        </Button>
      </div>
      {visibleResult && (
        <p role="status" className={visibleResult.success ? "text-foreground" : "text-destructive"}>
          {visibleResult.label}
        </p>
      )}
      {last && (
        <div className="space-y-2 rounded-lg border border-border p-3">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <h3 className="font-medium">Last delivery</h3>
            <span className="text-xs text-muted-foreground">
              {last.source} · <time dateTime={last.at}>{new Date(last.at).toLocaleString()}</time>
            </span>
          </div>
          <ul className="space-y-1">
            {last.deliveries.map(({ recipient: slot, code }) => (
              <li key={slot} className="flex flex-wrap justify-between gap-x-3">
                <span>Recipient {slot}</span>
                <span className={code === "accepted" ? "text-muted-foreground" : "text-destructive"}>
                  {resultLabels[code]}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <details className="text-muted-foreground">
        <summary className="cursor-pointer font-medium text-foreground">Routing rule fields</summary>
        <dl className="my-2 space-y-2">
          <div>
            <dt className="font-mono text-foreground">events, projectIds, threads</dt>
            <dd>Match questions, approvals, failures, or completed turns by project ID and root or child thread. Omit projectIds to match all projects.</dd>
          </div>
          <div>
            <dt className="font-mono text-foreground">recipients, priority, sound, quietHours, emergency</dt>
            <dd>Choose recipients, devices, and delivery settings. Use emergency retry and expiry with priority 2.</dd>
          </div>
          <div>
            <dt className="font-mono text-foreground">title, message</dt>
            <dd>Use event, project, thread, and excerpt placeholders in double braces.</dd>
          </div>
          <div>
            <dt className="font-mono text-foreground">includeProject, includeThread, includeLink, includeExcerpt</dt>
            <dd>Choose which thread details to send to Pushover.</dd>
          </div>
        </dl>
      </details>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "pushover-delivery",
    title: "Delivery",
    component: DeliverySettings,
  });
});
