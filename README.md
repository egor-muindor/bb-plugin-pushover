# Pushover for BB

Send BB thread events to Pushover. Route notifications by project and event, choose recipients and devices, and set quiet hours per rule. The plugin requires BB 0.50.1 or newer and a Pushover account.

## Setup

Install **Pushover for BB** from BB Community, or use `bb plugin install pushover` once the listing is live.

1. [Register a Pushover application](https://pushover.net/apps/build) and copy its API token.
2. In **BB → Settings → Installed plugins → Pushover for BB**, save the token under **Application API token**. Save your Pushover user or group key under **Recipient 1 key**. Add more keys in slots 2–4 as needed.
3. Choose the recipient under **Delivery** and click **Send test**. Check the Pushover app for the push. BB reports when Pushover accepts the message.
4. Turn on **Automatic notifications**. The starter rule sends questions, approval requests, and errors from root threads to recipient 1.

## Routing rules

**Routing rules (JSON)** is an ordered array. Put specific rules above general ones. The first match controls delivery, including during quiet hours. Use `[]` to clear the rules.

```json
[
  {
    "events": ["failed", "approval"],
    "projectIds": ["proj_your_project_id"],
    "threads": "all",
    "recipients": [
      { "recipient": 2, "devices": ["phone"] },
      { "recipient": 3 }
    ],
    "priority": 1,
    "sound": "siren",
    "quietHours": {
      "start": "22:00",
      "end": "08:00",
      "timeZone": "Europe/Moscow",
      "behavior": "silent"
    },
    "title": "BB · {{event}}",
    "message": "{{event}}\n{{thread}}",
    "includeThread": true,
    "includeLink": true
  },
  {
    "events": ["question", "approval", "failed"],
    "threads": "root",
    "recipients": [{ "recipient": 1 }]
  }
]
```

| Field | Behavior |
| --- | --- |
| `events` | Required. Use `question`, `approval`, `failed`, or `completed`. Completion is sent when BB reports an idle thread with a final assistant reply. Hidden, archived, and deleted threads are skipped. |
| `projectIds` | Optional nonempty list of exact BB project IDs. Omit to match all projects. Find IDs with `bb project list`. |
| `threads` | `all` by default. Use `root` for threads without a parent or `child` for descendants. |
| `recipients` | Required. Recipient slots 1–4. Each recipient can have a list of Pushover device names. Omitting devices uses Pushover's default delivery. Pushover can fall back to all devices when a personal device name is stale. [Device and group behavior](https://pushover.net/api#identifiers). |
| `priority` | Pushover priority from `-2` to `2`, default `0`. Use `2` with an `emergency` object such as `{"retry":60,"expire":900}` (seconds). Pushover repeats until acknowledged or expired. |
| `sound` | [Pushover sound ID](https://pushover.net/api#sounds). Omit for the device's default. |
| `quietHours` | Optional start-inclusive, end-exclusive window in `HH:MM` with an IANA time zone. Windows can span midnight. `silent` lowers normal, high, and emergency priority to `-1`. `skip` drops the notification. |
| `title`, `message` | Plain-text templates with `{{event}}`, `{{project}}`, `{{thread}}`, and `{{excerpt}}`. The default puts the event and any enabled context in the body. |
| `includeProject`, `includeThread`, `includeLink`, `includeExcerpt` | Each defaults to false. The excerpt adds up to 400 characters of the final assistant reply for completion events. To open a thread from your device, use a reachable **BB base URL** or the app URL configured by your BB server. |

Each rule supports up to four recipient slots. Secret keys are stored by BB on the server. Automatic messages send the event type by default. The plugin sends messages to `api.pushover.net` for delivery and stores the last outcome in BB without its message content. It observes new BB events while loaded. The built-in BB notification channel has its own settings.

## Send from scripts or plugins

Manual sends and tests use normal priority, independently of automatic routing and quiet hours.

```sh
bb pushover status --json
bb pushover test --recipient 1
bb pushover send --recipient 2 --title "CI" --message "Release build completed" --json
```

Other BB plugins can use `bb.sdk.plugins.callRpc` with plugin ID `pushover`, method `send`, and input `{ message, title?, recipient?, url? }`. Use `bb plugin rpc inspect pushover send` to see the schemas. Check that the returned delivery code is `accepted`.

Pushover acceptance means the message was queued by the provider. The plugin retries a transient failure once with at least five seconds of backoff. A timeout can still produce a duplicate if the provider accepted the original request. Repeated BB events are suppressed in memory for five minutes. The queue is bounded. Manual and test sends can run between recipients of an automatic notification. Cancelling a waiting send frees its place in the queue. Active deliveries are interrupted when the plugin unloads.

## Development

```sh
npm ci
npm run check
npm test
npm run build
bb plugin install .
```

GitHub Actions runs type checks and tests on Node.js 22 and 24. The Node.js 24 job builds both plugin bundles with BB 0.50.1, installs the checked-out commit from Git with production dependencies in a fresh BB server, and checks the CLI and RPC. Delivery tests use simulated Pushover responses, so CI needs no Pushover credentials.

Run the build and installation smoke test locally with Node.js 24 and `jq`. The build reads the working tree. The Git install smoke test reads the current commit.

```sh
npm exec --yes --package=bb-app@0.50.1 -c 'npm run build && bash test/smoke.sh'
```

This is an independent integration. Pushover is a trademark of Pushover, LLC.
