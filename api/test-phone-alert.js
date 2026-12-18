// Device-only check. Never creates a report or contacts the incident broadcast endpoint.
import admin from "firebase-admin";

function initialize() {
    if (admin.apps.length) return;
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_KEY.trim();
    const credentials = JSON.parse(raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8"));
    admin.initializeApp({
        credential: admin.credential.cert(credentials),
        databaseURL: process.env.FIREBASE_DATABASE_URL
    });
}

export default async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    const fail = (code, error) => res.status(code).json({error});
    if (req.method !== "POST") return fail(405, "POST required.");
    const bearer = /^Bearer (\S+)$/i.exec(req.headers.authorization || "");
    if (!bearer) return fail(401, "Sign in again.");
    const token = req.body?.token;
    if (typeof token !== "string" || !/^[a-zA-Z0-9:_=-]{20,4096}$/.test(token)) {
        return fail(400, "Invalid device registration.");
    }
    try {
        initialize();
        const identity = await admin.auth().verifyIdToken(bearer[1], true).catch(() => null);
        if (!identity) return fail(401, "Sign in again.");
        const db = admin.database();
        if (!(await db.ref("admins/" + identity.uid).get()).exists()) {
            return fail(403, "Admin access required.");
        }
        const device = db.ref("fcmTokens/" + token);
        if (!(await device.get()).exists()) return fail(409, "Turn push off and on again.");
        const now = Date.now();
        const cooldown = await db.ref("phoneTestCooldown/" + identity.uid).transaction(
            last => last && now - last < 20000 ? undefined : now
        );
        if (!cooldown.committed) return fail(429, "Wait 20 seconds before testing again.");

        // The server waits so the phone can suspend the page immediately.
        await new Promise(resolve => setTimeout(resolve, 6000));
        if (!(await device.get()).exists()) return fail(409, "Push has been turned off.");
        await admin.messaging().send({
            token,
            data: {kind: "device-sound-check", test: "true"},
            webpush: {headers: {Urgency: "high", TTL: "60"}}
        });
        return res.status(200).json({accepted: true});
    } catch (error) {
        if (error.code === "messaging/registration-token-not-registered") {
            return fail(409, "Turn push off and on again.");
        }
        console.error("[phone-test]", error.code || "setup-or-delivery-error");
        return fail(503, "Test unavailable. Check the Vercel function logs.");
    }
}
