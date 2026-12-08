# StepWise morning reminders

This branch holds only the sender for StepWise's morning reminders. The app
itself is published on the `gh-pages` branch; its code is in Arnold's CS 124
project repository, which puts this branch here with `npm run deploy:reminders`.

GitHub runs `send.ts` every hour (`.github/workflows/reminders.yml`). It needs
three repository secrets: `BOT_EMAIL` and `BOT_PASSWORD` (a Firebase account
the security rules let read `reminders/` and nothing else) and
`FCM_SERVICE_ACCOUNT` (a key that can only send notifications).

GitHub pauses hourly jobs in a repository with no changes for 60 days; turn it
back on from the Actions tab.
