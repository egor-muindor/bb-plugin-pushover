---
name: pushover
description: Send or diagnose Pushover notifications in BB when the user requests delivery to a configured Pushover recipient.
---

Use `bb pushover status --json` to check configured slots and the latest delivery result. It returns no secret keys.

`bb pushover send --recipient 1 --title "Build" --message "Staging build passed" --json` sends one manual notification. Call it only when the user authorizes sending. It uses normal priority and takes an optional `--url` with an HTTP or HTTPS link. It returns a nonzero exit code when delivery failed or the recipient is missing.

`bb pushover test --recipient 1` sends a test message. A successful result means Pushover accepted the request. Check the receiving device for delivery.

The user configures the application token and recipient keys in BB's plugin settings. Routing rules are a JSON array, evaluated in order. Automatic delivery is off until enabled explicitly. The starter rule covers questions, approvals, and failures of root threads.
