# Collection health alerts in Slack

This optional integration runs on the OMF server. Each signed-in OMF owner pairs their own Slack bot DM from the connection dashboard. It covers the bank and card registrations under that login, including new registrations. The initial pilot supports one configured Slack workspace. Pair a second real workspace through a separately scoped installation before offering the feature there.

## Configure the pilot installation

1. Configure a Slack app with a bot user, an App Home Messages tab that accepts DMs, the bot scopes `chat:write`, `im:read` and `im:history`, and the bot event `message.im`. Install it in the pilot workspace. A designated operator sets `OMF_HEALTH_SLACK_TEAM`, `OMF_HEALTH_SLACK_APP`, `OMF_HEALTH_SLACK_BOT_TOKEN`, `OMF_HEALTH_SLACK_SIGNING_SECRET` and `OMF_HEALTH_PUBLIC_ORIGIN` on the OMF host. The public origin is the canonical HTTPS OMF origin without a trailing slash. Keep tokens and signing secrets in the host's secret configuration.
2. With `OMF_HEALTH_SLACK_ENABLED=1`, point Slack Event Subscriptions at `/api/finance-health-slack/events` on that HTTPS origin. OMF verifies the timestamp and signature of the original request, responds to Slack's URL challenge, and accepts direct messages for the configured team and app.
3. In **銀行・カードの取得状況 → Slack通知**, select **Slackを接続**. Send the displayed ten-minute code in a DM to the linked OMF app. Return to OMF, verify the workspace and recipient, choose whether to include account display names, and confirm. Account names are hidden by default. The client can stop or change the recipient here.
4. During the owner pilot, verify the normal private message, a top-level red escalation, an acknowledgement in the active thread, its receipt and the recovery. Use labelled synthetic accounts and simulated outcomes for the fault sequence. Record observed delivery in OMF before enrolling more clients.

## Operation

The five-minute server sweep also runs at startup. Bank job history and the retained current or retired card job provide the inputs. Each enrolled account has separate statement and balance statuses. An expired deadline is evaluated even when the client PC is offline. The server retains change and delivery records under the authenticated owner. The client can inspect updated signals, recent jobs and Slack delivery state on the home dashboard. The exact reply **確認済み** acknowledges the current alert. A collector job or bank login cannot be triggered through the Slack endpoint.

If the app loses access to Slack, reauthorize the workspace installation and pair the DM again. Rate-limited events honor Slack's retry delay. If Slack may have accepted a message before a timeout, OMF reconciles the message's block identifier in the verified DM or thread and shows an unconfirmed status until there is a receipt. Disabling the feature stops the worker. Turning off one owner's subscription stops delivery to that owner.

Run the fixture against a disposable local MongoDB using `node --import tsx --test test/health-slack.test.ts test/collection-health.test.ts`. It uses a recording Slack transport; the fixture requires no Slack credentials.

Slack reference: [Signing requests](https://docs.slack.dev/authentication/verifying-requests-from-slack/), [DM events](https://docs.slack.dev/reference/events/message.im/), [Web API rate limits](https://docs.slack.dev/apis/web-api/rate-limits/).
