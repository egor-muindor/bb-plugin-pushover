# Pushover for BB

Send BB thread notifications to your phone or desktop through Pushover. Use it to catch a question, approve work, or learn that a thread failed or finished.

## Route the events you care about

Choose events, project IDs, and root or child threads. Each rule can deliver to up to four Pushover user or group slots with optional device names. Set a priority, sound, and quiet hours for each rule. Emergency notifications can repeat until you acknowledge them.

Automatic delivery starts off. When enabled, the starter rule sends questions, approvals, and failures from root threads. Enable the project name, thread name, thread link, or a short reply excerpt per rule.

## Connect your account

Create a Pushover application, save its token and a user or group key in the plugin settings, and click **Send test**. Keys are stored in BB's secret settings. You can also send a message from a script with `bb pushover send` or call the plugin's RPC from another BB plugin.

Requires BB 0.50.1+ and a [Pushover account](https://pushover.net/).
