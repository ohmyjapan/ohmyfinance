# Collection health alerts in Slack

This optional integration runs on the OMF server. Each signed-in OMF owner chooses a Slack channel for the bank and card registrations under that login, including new registrations. The initial pilot uses the OhMyJapan workspace. The owner selects the exact channel during setup. Channel members can see the alerts. The Slack user who paired the channel can acknowledge them.

## Configure the pilot installation

1. Install the Slack bot in OhMyJapan with `commands`, `chat:write`, `channels:read`, `groups:read`, `channels:history` and `groups:history`. Add the bot events `message.channels` and `message.groups` and the slash command `/omf-connect`. Configure `OMF_HEALTH_SLACK_TEAM`, `OMF_HEALTH_SLACK_APP`, `OMF_HEALTH_SLACK_BOT_TOKEN`, `OMF_HEALTH_SLACK_SIGNING_SECRET` and `OMF_HEALTH_PUBLIC_ORIGIN` on the OMF host. Use its canonical HTTPS origin without a trailing slash. Keep secrets in the host's secret configuration.
2. With `OMF_HEALTH_SLACK_ENABLED=1`, set both the command Request URL and the Events Request URL to `/api/finance-health-slack/events` on that origin. OMF verifies Slack's signature and timestamp for each request. Invite the bot to the selected internal public or private channel.
3. In **銀行・カードの取得状況 → Slack通知**, select **Slackを接続**. Run the displayed ten-minute slash command in the intended channel. Slack shows its response only to the person who ran it. Back in OMF, check the linked channel and the Slack user, choose whether to include account display names and confirm. Slack supplies a channel ID for private channels whose name it omits. OMF retains that ID for delivery. Account names are hidden by default. The owner can change the channel or stop alerts from the same settings.
4. During the pilot, verify the first channel post, a top-level red escalation, the paired user's `確認済み` reply in the active thread and the recovery. Use labelled synthetic accounts and simulated outcomes. Record the delivery in OMF before enrolling more clients.

## Operation

The five-minute server sweep also runs at startup. Bank job history and the retained current or retired card job provide the inputs. Each enrolled account has separate statement and balance statuses. An expired deadline is evaluated even when the client PC is offline. The server retains change and delivery records under the authenticated owner. The client can inspect updated signals, recent jobs and Slack delivery state on the home dashboard. The exact reply **確認済み** acknowledges the current alert. A collector job or bank login cannot be triggered through the Slack endpoint.

If the app loses access, restore its workspace installation or channel membership. OMF retries queued alerts for the existing destination and posts follow-ups in the original thread. Rate-limited events honor Slack's retry delay. After a lost send receipt, OMF accepts the verified bot's message event or searches the conversation for that alert. A resend requires two complete searches showing the message absent, at least ten minutes apart. When history access is unavailable, delivery stays unconfirmed. A thread reply of **確認済み** can arrive before the send receipt or be shared back to the channel. OMF records it once against the confirmed original thread.

Disabling the feature stops the worker. Turning off one owner's subscription stops delivery for that owner. An existing explicitly paired DM can continue to use its original app permissions until the owner selects a channel.

Run the fixture against a disposable local MongoDB using `node --import tsx --test test/health-slack-delivery.test.ts test/health-slack.test.ts test/collection-health.test.ts`. It uses a recording Slack transport and requires no Slack credentials.

Slack verifies command and event requests using the same signing mechanism. [Slash commands](https://docs.slack.dev/interactivity/implementing-slash-commands/) · [Signing requests](https://docs.slack.dev/authentication/verifying-requests-from-slack/) · [Conversation objects](https://docs.slack.dev/reference/objects/conversation-object/)
