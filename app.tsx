import { definePluginApp, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useState } from "react";
import { Button } from "./components/ui/button";
import type { rpcContract, Status } from "./contract";
import { resultLabels, statusChannel } from "./delivery";

function DeliverySettings() {
  const rpc = useRpc<typeof rpcContract>();
  const [status, setStatus] = useState<Status>();
  const [loadError, setLoadError] = useState(false);
  const [recipient, setRecipient] = useState(1);
  const [sending, setSending] = useState(false);
  const [testResult, setTestResult] = useState<{ success: boolean; label: string }>();
  const refresh = useCallback(async () => {
    try {
      setStatus(await rpc.call("status"));
      setLoadError(false);
    } catch {
      setLoadError(true);
    }
  }, [rpc]);

  useEffect(() => { void refresh(); }, [refresh]);
  useRealtime(statusChannel, refresh);

  const available = status?.recipients ?? [];
  const selected = available.find((slot) => slot === recipient) ?? available[0];
  async function sendTest() {
    if (!selected || sending) return;
    setSending(true);
    setTestResult(undefined);
    try {
      const batch = await rpc.call("test", { recipient: selected });
      const code = batch.deliveries[0].code;
      setTestResult({ success: code === "accepted", label: resultLabels[code] });
    } catch {
      setTestResult({ success: false, label: "Could not send a test. Check the plugin status and try again." });
    } finally {
      setSending(false);
      void refresh();
    }
  }

  const last = status?.lastDelivery;
  const configured = status?.hasToken && selected !== undefined;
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
      {testResult && (
        <p role="status" className={testResult.success ? "text-foreground" : "text-destructive"}>
          {testResult.label}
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
            <dd>Match questions, approvals, failures, or completed turns by project ID and root or child thread.</dd>
          </div>
          <div>
            <dt className="font-mono text-foreground">recipients, priority, sound, quietHours</dt>
            <dd>Choose recipient slots and device names, and control when notifications make a sound.</dd>
          </div>
          <div>
            <dt className="font-mono text-foreground">title, message</dt>
            <dd>Use event, project, thread, and excerpt placeholders in double braces. Enable project, thread, link, or excerpt in each rule.</dd>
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
