# RescuePriority phone rehearsal

Use a test Firebase project and test recipients, or coordinate a drill with everyone first. Simulation writes records and can email advisers and notify every registered device. No live alerts were sent during code verification.

## Deploy before testing

1. Deploy EMAIL-ADMIN-main as the root of the existing HTTPS Vercel project, including api/, manifest.webmanifest and firebase-messaging-sw.js. Deploy ambot-oy-main separately as the student site. Both notify-incident.js files target https://email-admin-alerts.vercel.app. Change both if the API host differs.
2. Confirm FIREBASE_SERVICE_ACCOUNT_KEY and FIREBASE_DATABASE_URL in Vercel match the Firebase project in script.js. Keep credentials server-side. Verify Cloud Messaging API and FCM Registration API are enabled and the public Web Push certificate key matches VAPID_KEY in push-notifications.js. See SETUP-NOTIFICATIONS.md for email setup. The supplied clients do not send a secret. If ALERT_API_SECRET is required, use an authenticated server relay. Never embed a private secret in browser code.
3. Confirm the deployed database rules support fcmTokens. Existing rules permit public token writes and the API may accept unauthenticated requests. Restrict enrollment and sending to authorized users before operational use. Only enroll trusted devices. Disable push before signing out, since registration persists independently of login.
4. Direct database writes from hardware do not invoke the API. Use a reporting flow that calls /api/incident-alert. A failed request can leave a saved incident without a push.

## Rehearse

- Android Chrome — open the admin site, optionally install it and launch from its icon.
- iOS 16.4 or newer — Safari → Share → Add to Home Screen. Open as a web app from the new icon.
- Sign in on each phone. Under System → Settings enable push and allow permission. Re-enable even if you used the old version. Check for “on for this device” and allow lock screen notifications and sounds in OS settings. Disable Focus or Do Not Disturb for the drill.
- Lock both online phones. From a third device simulate one incident in Facilities Test Mode. Expect a [TEST] notification on each. Tap to open the dashboard. Dismissing a notification does not acknowledge an incident.
- If missing, check the incident-alert response in the reporting browser's Network panel. HTTP 401 indicates authentication mismatch. Check push.successCount and push.failureCount separately from email. FCM acceptance does not prove delivery. Undelivered pushes expire after five minutes.
- Sign in and check for **Siren ready** beneath your name. If prompted, tap **Tap to enable siren**. Leave the dashboard open and keep the device awake. Test at low volume first without headphones. Use **Test siren locally** at the bottom of the sidebar and **Stop siren test** to end the sound. This sound check sends no reports or email.
- For an authorized drill, **Acknowledge Siren** quiets that incident in the current tab. **Notify Student — Help is Coming** quiets that report on dashboards receiving the update. That option appears only for student reports. The bottom acknowledgment button covers every currently pending report in this tab. Other active reports continue until handled. Acknowledgment does not resolve an incident. Close only your drill records.
- A locked or suspended web app cannot guarantee ongoing audio. Phone settings control notification sound, vibration and persistence. Keep a staffed dashboard and an independent emergency channel available.

## Verification

From EMAIL-ADMIN-main run `node scripts/check-alerts.mjs`. This checks simulated sending, display, click and alarm state. Physical devices and live Firebase delivery still need verification.
