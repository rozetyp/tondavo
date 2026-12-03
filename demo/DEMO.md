# Demo: the agent fixes a bug only your iPhone has

**The app:** "Meetups near you" (`demo/`), a small mobile page. It loads events from `/api/events` and shows each one's time, a countdown and an "Add to calendar" link.

**The planted bug (confirmed 2026-12-02 on an iPhone, iOS 18.7, Safari 27.2):** a "Remind me" feature reads `Notification.permission` when the page starts. `Notification` doesn't exist in iPhone Safari (a normal tab, not a Home Screen app), so the script dies on line 18. Desktop Chrome has it.
- **On a laptop, even at iPhone size in Chrome's device mode:** 4 events, each with a "Remind me" button.
- **On the iPhone:** the page is stuck on "Loading…" with no events, and nothing on screen says why.

(The first candidate, Safari rejecting `"2026-12-05 18:30"` dates, turned out to be fixed in current Safari, so it's not used.)

## Setup (once)

```bash
node demo/server.js            # the app on :8200
cd demo && node ../bin/tondavo.js 8200 --capture
```

Scan the QR code with the iPhone Camera. The app opens over HTTPS, with no install and no account.

## The recording (about 60 seconds, cut to 20)

1. **Laptop:** open http://127.0.0.1:8200 in Chrome's device mode. Everything works.
2. **iPhone:** the same page is broken.
3. **Say to the agent (Claude Code, in this repo):** *"The meetups page is broken on my iPhone. Fix it."* Say nothing else, and paste no screenshots.
4. **What the agent does, using only tondavo:**
   - `tondavo logs`: `ReferenceError: Can't find variable: Notification`, app.js line 18, from the phone.
   - `tondavo screen` / `tondavo shot`: the phone shows "Loading…" and no events.
   - `tondavo eval "typeof Notification"`: `undefined` on the phone.
   - **The fix in `app.js`:** `const canRemind = 'Notification' in window && Notification.permission !== 'denied';`
   - **The phone reloads by itself;** the agent runs `tondavo screen` and `shot` again: 4 events, no errors. "Remind me" is hidden on iPhone, where reminders can't work.
5. **End card:** *"Your AI agent can see and use your real phone. One command, no cable, no Mac."*

## Reset after a take

```bash
git checkout demo/app.js
```

## Without a human: `node demo/agent-run.js`

Headless Claude Code, with only the tondavo MCP, gets the same one-line request. Headless Chrome stands in for the iPhone (iPhone user agent and platform, no `Notification`). It runs on a temp copy of `demo/` and costs one agent run (about $0.30).
- **2026-12-02:** fixed in 40 s and 11 turns. The agent read the phone's `ReferenceError` in the logs, made the one-line fix, and confirmed 4 events and no errors on the phone.
- **It notices a fake phone:** in an earlier run the fake didn't reproduce the bug, and the agent reported that the "iPhone" had a Mac platform instead of claiming the fix was confirmed.
