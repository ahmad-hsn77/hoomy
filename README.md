# Hoomy Backend

Node.js + Express + Socket.IO backend for auth, houses, alerts, reminders, shortcuts, and family chat.

Data is persisted in MongoDB when `MONGODB_URI` is set. Without `MONGODB_URI`, the backend falls back to in-memory storage for local testing only.

## Run locally

```powershell
cd backend
npm install
copy .env.example .env
npm run dev
```

Server URL: `http://localhost:8080`

## Railway when this backend folder is the whole GitHub repo

If your GitHub repo contains `package.json`, `.env.example`, and `src/server.js` at the repo root, Railway can deploy it directly:

1. Build command: `npm install`
2. Start command: `npm start`
3. Add variables:
   - `NODE_ENV=production`
   - `JWT_SECRET=<long random string>`
   - `CORS_ORIGIN=*`
   - `MONGODB_URI=<MongoDB connection string>`
   - `MONGODB_DB=hoomy`
   - `MONGODB_COLLECTION=app_state`
   - `MONGODB_DOCUMENT_ID=main`
   - `FIREBASE_SERVICE_ACCOUNT_JSON=<Firebase service account JSON on one line>`
4. Generate a public domain from the Railway service Networking tab.
5. Test `/health` on the generated domain.

## MongoDB database setup

Recommended free option: MongoDB Atlas free cluster.

1. Open [MongoDB Atlas](https://www.mongodb.com/atlas/database) and create a free M0 cluster.
2. Create a database user under Database Access. Save the username and password.
3. Open Network Access and allow Railway to connect. For simple testing, add `0.0.0.0/0`; for production, restrict this if your hosting provider gives stable outbound IPs.
4. Open your cluster, click Connect, choose Drivers, and copy the connection string.
5. Replace `<username>`, `<password>`, and database name in the string. Example:

```text
mongodb+srv://<username>:<password>@cluster0.xxxxx.mongodb.net/hoomy?retryWrites=true&w=majority
```

6. In Railway, add that string as `MONGODB_URI`.
7. Redeploy the Railway service.
8. Visit `/health`. It should show:

```json
{
  "databaseConfigured": true,
  "databaseReady": true
}
```

The backend stores all app data in one MongoDB document by default:

- Database: `hoomy`
- Collection: `app_state`
- Document ID: `main`

You can change those with `MONGODB_DB`, `MONGODB_COLLECTION`, and `MONGODB_DOCUMENT_ID`.

## Push notifications

Closed-app notifications require Firebase Cloud Messaging.

Backend setup:

1. Create a Firebase project.
2. Open Project settings -> Service accounts.
3. Generate a new private key.
4. Put the whole JSON content into Railway as `FIREBASE_SERVICE_ACCOUNT_JSON`.

Flutter Android setup:

1. Add an Android app in Firebase with package name `com.idea.hoomy.hoomy`.
2. Download `google-services.json`.
3. Place it at `android/app/google-services.json`.
4. Rebuild and reinstall the app so it can register its FCM token.

When a member creates an alert, the backend sends an FCM notification to other house members. Emergency alerts use the `hoomy_emergency_alerts` Android notification channel and `emergency_ring.wav`.

## Main endpoints

- `POST /auth/register` creates a user. Body accepts `name`, `email`, `phone`, `password`, `childMode`.
- `POST /auth/login` logs in by `email`, `phone`, or `childName`.
- `POST /auth/register/email-code` sends a verification code to the signup email. Adult registration requires that code.
- `POST /auth/forgot-password` requests a code for a verified recovery email. It returns the same accepted response for unknown addresses.
- `POST /auth/reset-password` accepts `email`, `code`, and `newPassword` and revokes previous sessions on success.
- Authenticated adults can verify a recovery email through `POST /auth/recovery-email/code` and `POST /auth/recovery-email`. Confirmation requires their current Hoomy password.

For production email delivery, verify a sender domain in Resend and set `RESEND_API_KEY` and `AUTH_EMAIL_FROM` in Railway. Deploy the backend before distributing the matching app build. Older app versions can still sign in with a password but cannot complete the new adult signup or recovery flow. The backend keeps email codes and send limits in memory. Use a single backend replica for these flows and request a fresh code after a restart.
- `GET /auth/me` validates the current token and returns the current user.
- `POST /devices/fcm-token` registers this device for closed-app push notifications.
- `POST /houses` creates a house.
- `POST /houses/:houseId/members` adds a family member.
- `GET /houses/:houseId/state` returns house members, alerts, reminders, shortcuts, and messages.
- `POST /houses/:houseId/alerts` creates a missing item alert.
- `POST /houses/:houseId/alerts/:alertId/bought` marks an alert as bought.
- `POST /houses/:houseId/reminders` creates a reminder.
- `PUT /houses/:houseId/reminders/:reminderId` updates a reminder.
- `DELETE /houses/:houseId/reminders/:reminderId` deletes a reminder.
- `POST /houses/:houseId/messages` sends a family chat message.
- `POST /houses/:houseId/shortcuts` creates a quick action shortcut.
- `PUT /houses/:houseId/shortcuts/:shortcutId` updates a shortcut.
- `DELETE /houses/:houseId/shortcuts/:shortcutId` deletes a shortcut.

All house endpoints require:

```text
Authorization: Bearer <token>
```

## Socket.IO events

Client connects with:

```js
io("http://localhost:8080", { auth: { token } })
```

Then emit:

```js
socket.emit("joinHouse", houseId)
```

Server broadcasts:

- `alertCreated`
- `alertBought`
- `reminderCreated`
- `reminderUpdated`
- `reminderDeleted`
- `messageCreated`
- `shortcutCreated`
- `shortcutUpdated`
- `shortcutDeleted`
- `memberAdded`

Members are matched by normalized phone or email. Child accounts are matched by unique child name.

Password reset is prototype-only: it does not send an email/SMS code yet. Connect an email/SMS provider before production.

## Free hosting recommendation

Best simple option for this project: Railway for the Node backend plus MongoDB Atlas for the database.

1. Push this repo to GitHub.
2. Create or update your Railway Web Service.
3. Build command: `npm install`
4. Start command: `npm start`
5. Add environment variables from `.env.example`.
6. Set `CORS_ORIGIN` to your Flutter web domain when deployed.
7. Add `MONGODB_URI` from MongoDB Atlas and redeploy.

Other good free options:

- [Railway](https://railway.app/) for simple Node deployments with database add-ons.
- [Fly.io](https://fly.io/) if you are comfortable with CLI deployments.

For production push notifications, use Firebase Cloud Messaging. Socket.IO is good for live in-app updates, but mobile OS notifications need FCM/APNs.
# Admin messages on Home

Dashboard notifications sent to all users or selected users are also stored in
an authenticated inbox, including recipients without push tokens. Push delivery
is independent: a push failure does not discard the saved message.

- `GET /users/me/admin-messages` returns up to 20 unread messages, oldest first.
- `POST /users/me/admin-messages/:messageId/read` acknowledges a message for its recipient only.
- The inbox retains the latest 500 announcements. Read receipts are per account.
- Existing dashboard notification logs with evidenced recipients are imported on startup;
  support-report notifications are excluded.

Home checks on entry, app resume and every 30 seconds while Home is visible and
the app is active. Messages appear one at a time; dismissals are saved locally
and retried on the server when offline. Deploy the updated backend and dashboard
alongside the app to enable this feature in production.


## Family announcements and replies

Family requests now support `type: "need"` (the default for older records/clients)
and `type: "announcement"`. This is a household feature and does not use the
admin announcement inbox.

- `POST /houses/:houseId/alerts` creates either type. Announcement creation clears
  quantity, note and selected recipients; all household members can see it.
- `POST /houses/:houseId/alerts/:alertId/replies` accepts a plain-text `text` reply
  only for a family announcement. Authentication and current house membership are
  required; the server supplies the reply author and timestamp.
- Replies are flat, limited to 1000 characters, 30 per member per hour and 1000 per
  announcement. Need requests reject replies; announcements reject bought actions.
- Replies persist with the announcement and broadcast through `alertUpdated` to
  the house room. Section/state reloads include them. The app caches the thread and
  merges late responses with newer realtime replies.
- The creator may delete an announcement and its replies through the existing
  creator-only alert deletion route. Other members cannot delete it.
- Announcement creation notifications use the recipient language and the existing
  family request notification preference. Replies appear in the inline thread.

Deploy the updated backend before distributing the updated app. An older backend
will not understand the announcement type or reply endpoint. Existing need
requests retain their quantity, note, targets, urgency and bought behavior.

Update announcements: set the dashboard's optional Update version field (for example
0.1.992). Sending excludes accounts reporting that version or newer, and accounts
with no reported version. Unread delivery checks the requesting app version again,
so an update notice queued before installation stops appearing after installation.
General announcements without a target version retain their normal audience.
Existing untyped general announcements are not guessed from their wording.
Deploy the backend and dashboard changes together to enable version targeting.

Emergency announcements: enable Emergency announcement in the dashboard composer
when an urgent admin notice is needed. The boolean emergency flag is stored with
the inbox item, passed in push metadata, and displayed in dashboard history and
supported app dialogs. Android uses the existing emergency channel and ring;
iOS requests the emergency sound asset. Device settings still apply. Deploy the
updated backend/dashboard; a new app build is needed for the in-app urgent label.

Dashboard announcement availability and push-only delivery: Each history item now
has Check availability, querying the server for eligible unread recipients. Active
means at least one recipient can still receive the inbox message; inactive means
none remain, and missing means the announcement is no longer retained. There is
no automatic expiry policy. GET /admin/announcements/:id/availability is admin-only.

The composer Delivery selector supports Announcement + notification and
Notification only. Send deliveryMode=notificationOnly for push-only delivery:
no inbox entry or Home dialog is created, and push errors remain errors instead
of reporting in-app success. Emergency and version targeting work with either
mode. Push-only delivery results are available under Notify logs. Deploy the
updated backend and dashboard together. No new APK is needed for these controls.

Emergency option correction: Emergency applies to family announcements created in the app New request composer. The Emergency ring switch remains available for both need requests and family announcements. Family announcement replies remain enabled. The dashboard Emergency control was removed. Deploy the backend and install a new app build to enable emergency family announcements.

## Support-assisted password recovery (manual saved-phone verification)

Dashboard Users includes Help reset password for operators with `users:recover`.
Super admins have access and may grant/revoke it for regular operators under
Admins. New operators can be explicitly granted recovery access during creation;
it is not a default support permission.

Support must call back the phone number already saved on the account, confirm
control using the support team's verification process, enter the full matching
number, record 20–1000 characters of verification evidence/ticket reference, and
attest to verification. Matching a name, household details or a phone number alone
is not proof. This is a manual process, not an automatic OTP check. Do not store
passwords, identification documents or verification secrets in the evidence field.

Eligible accounts are active adults with a saved phone, a password, and no
verified recovery email. Accounts without a saved phone cannot use this route.
Accounts with verified email should use the existing email recovery flow.

Issuance returns a 256-bit, single-use recovery link, valid for 10 minutes. Only a
SHA-256 digest is saved. A new issue invalidates the preceding link. Issuance is
limited to three per account per hour; public reset attempts are IP-rate-limited.
Verification evidence/operator/time and completion are persisted. Recovery fields
are excluded from normal user/family responses and are visible only through the
permission-protected recovery route.

Share the link only through the independently verified phone channel. The user
opens the backend's `/account-recovery` page and chooses/confirms their password;
support never chooses or sees it. The token travels in the URL fragment and is
removed from the address bar. The page disables caching/referrers/framing. On
success, the token is consumed, authVersion increments, sockets disconnect and
registered push tokens are removed. The old password and sessions stop working.

Routes: GET/POST `/admin/users/:userId/recovery`, PATCH
`/admin/admin-users/:id/recovery-permission`, GET `/account-recovery`, POST
`/auth/support-reset-password`. Deploy backend and dashboard together. No APK
change is needed. Browser testing used sample accounts and fake links only;
integration tests used isolated backend data. No live accounts were reset.
# Family request acknowledgements

`POST /houses/:houseId/alerts/:alertId/acknowledgement` accepts `{ "status": "seen" }` or `{ "status": "doing" }` from an authenticated house member. Each member has one current response; changing it updates the existing response. The server persists the response and broadcasts `alertUpdated` to the house. Announcements and completed requests reject acknowledgement actions. This does not mark a request bought or completed.

Deploy `src/server.js` and install a new app build to enable the response chips and named acknowledgements. Existing requests without acknowledgements remain compatible.

# Dashboard on the existing Railway service

The backend serves the admin dashboard at `/dashboard/`. For example:
`https://hoomy-production-b7f6.up.railway.app/dashboard/`.
Its `/api/*` requests run in the same process through the existing API authentication, HTTPS and permission checks. Existing mobile API paths stay available.

Deploy the backend including `public/dashboard`, `scripts/build-dashboard.js`, `package.json`, and `src/server.js`. `npm start` refreshes the browser bundle from `../hoomyDashboard` when deploying the full repository; backend-only deployments use the included bundle. No additional Railway service or environment variables are needed. Keep the existing database, secrets, start command, and HTTPS proxy settings. Do not start `hoomyDashboard/server.js` on Railway.

After deploying, open `/dashboard/`, sign in with an existing admin account, and check Overview, Users, Houses, Reports and Announcements. `/health` confirms backend availability. Hosting shares the existing service resources; dashboard traffic can still contribute to usage charges.

