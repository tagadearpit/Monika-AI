'use strict';

process.env.NODE_ENV = 'test';
process.env.GEMINI_API_KEY = 'test-key';
process.env.JWT_SECRET = '0123456789abcdef0123456789abcdef';
process.env.OTP_SECRET = 'abcdef0123456789abcdef0123456789';
process.env.ALLOWED_ORIGINS = 'http://localhost:10000';
process.env.ADMIN_EMAILS = 'admin@example.com';
process.env.FAKE_AI_RESPONSES = 'true';
process.env.MAX_DAILY_MESSAGES = '1000';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/monika-test';
process.env.SMTP_USER = process.env.SMTP_USER || 'test-smtp-user';
process.env.SMTP_PASS = process.env.SMTP_PASS || 'test-smtp-pass';

const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const request = require('supertest');
const webPush = require('web-push');
const { MongoMemoryServer, MongoMemoryReplSet } = require('mongodb-memory-server');
if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY || !process.env.VAPID_SUBJECT) {
    const vapidKeys = webPush.generateVAPIDKeys();
    process.env.VAPID_PUBLIC_KEY = vapidKeys.publicKey;
    process.env.VAPID_PRIVATE_KEY = vapidKeys.privateKey;
    process.env.VAPID_SUBJECT = 'mailto:integration-test@example.com';
}
const { app, deliverReminder, runReminderWorker } = require('../server');
const {
    LegacyChat,
    Otp,
    OtpRateLimit,
    QuotaUsage,
    UsageDaily,
    WelcomeTrack,
    User,
    Session,
    Conversation,
    Message,
    Fact,
    Reminder,
    PushSubscription,
    AuditEvent
} = require('../models');
const { maskIdentifier, hmacSha256, dateKeyForTimeZone, hashAdminPassword } = require('../utils');

const enabled = process.env.RUN_DB_INTEGRATION_TESTS === 'true';

if (!enabled) {
    test('database integration suite', { skip: 'Set RUN_DB_INTEGRATION_TESTS=true and ensure the MongoDB test binary is available.' }, () => {});
} else {
test.describe('standalone MongoDB integration', () => {
let mongo;
let agent;
let csrfToken;
let accessToken;
const userId = 'admin@example.com';

const authHeaders = () => ({
    Authorization: `Bearer ${accessToken}`,
    'X-CSRF-Token': csrfToken,
    Origin: 'http://localhost:10000'
});
const adminHeaders = () => ({
    Cookie: `monika_admin=${jwt.sign(
        { role: 'admin-console', type: 'admin' },
        process.env.JWT_SECRET,
        { algorithm: 'HS256', expiresIn: 900, issuer: 'monika-ai', audience: 'monika-admin-console' }
    )}`
});

test.before(async () => {
    mongo = await MongoMemoryServer.create();
    process.env.MONGO_URI = mongo.getUri();
    await mongoose.connect(process.env.MONGO_URI);

    const session = await Session.create({
        userId,
        tokenHash: 'a'.repeat(64),
        deviceName: 'Test device',
        browser: 'Test browser',
        operatingSystem: 'Test OS',
        createdAt: new Date(),
        lastSeenAt: new Date(),
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
    });
    await User.create({ sessionId: userId });
    accessToken = jwt.sign(
        { sub: userId, sid: String(session._id), type: 'access' },
        process.env.JWT_SECRET,
        {
            algorithm: 'HS256',
            expiresIn: 900,
            issuer: 'monika-ai',
            audience: 'monika-web'
        }
    );

    agent = request.agent(app);
    const config = await agent.get('/api/config').expect(200);
    csrfToken = config.body.csrfToken;
});

test.after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
});

test('settings can be read and updated', async () => {
    const initial = await agent.get('/api/settings').set(authHeaders()).expect(200);
    assert.equal(initial.body.isAdmin, true);
    assert.deepEqual(initial.body.account, { type: 'email', identifier: userId });

    const updated = await agent
        .patch('/api/settings')
        .set(authHeaders())
        .send({ preferredName: 'Arpit', responseLength: 'balanced', memoryEnabled: true })
        .expect(200);
    assert.equal(updated.body.settings.preferredName, 'Arpit');
    assert.equal(updated.body.settings.responseLength, 'balanced');
});

test('conversation lifecycle and AI response persist messages', async () => {
    const created = await agent
        .post('/api/conversations')
        .set(authHeaders())
        .send({ title: 'Integration chat' })
        .expect(201);
    const conversationId = created.body._id;

    const answer = await agent
        .post('/ask')
        .set(authHeaders())
        .send({
            conversationId,
            question: 'What is the current date?',
            timeZone: 'Asia/Kolkata',
            attachments: []
        })
        .expect(200);
    assert.match(answer.body.reply, /Test response/);

    const messages = await agent
        .get(`/api/conversations/${conversationId}/messages`)
        .set(authHeaders())
        .expect(200);
    assert.equal(messages.body.messages.length, 2);
    assert.equal(messages.body.messages[0].role, 'user');
    assert.equal(messages.body.messages[1].role, 'model');

    const stream = await agent
        .post('/api/ask/stream')
        .set(authHeaders())
        .send({ conversationId, question: 'Stream this response.', attachments: [] })
        .expect(200);
    assert.match(stream.text, /event: delta/);
    assert.match(stream.text, /event: done/);

    const storedCount = await Message.countDocuments({ conversationId });
    assert.equal(storedCount, 4);
});

test('memory CRUD works', async () => {
    const created = await agent
        .post('/api/memories')
        .set(authHeaders())
        .send({ fact: 'Prefers concise technical answers', category: 'preference', confidence: 1 })
        .expect(201);

    await agent
        .patch(`/api/memories/${created.body._id}`)
        .set(authHeaders())
        .send({ fact: 'Prefers precise technical answers' })
        .expect(200);

    const list = await agent.get('/api/memories').set(authHeaders()).expect(200);
    assert.equal(list.body.length, 1);
    assert.equal(list.body[0].fact, 'Prefers precise technical answers');

    await agent.delete(`/api/memories/${created.body._id}`).set(authHeaders()).expect(204);
    assert.equal(await Fact.countDocuments({ sessionId: userId }), 0);
});

test('session management identifies the current session', async () => {
    const sessions = await agent.get('/api/sessions').set(authHeaders()).expect(200);
    assert.equal(sessions.body.length, 1);
    assert.equal(sessions.body[0].current, true);
});

test('reminders can be created, listed, and deleted', async () => {
    const created = await agent
        .post('/api/reminders')
        .set(authHeaders())
        .send({
            text: 'Review deployment logs',
            dueAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
            timeZone: 'Asia/Kolkata',
            recurrence: 'none'
        })
        .expect(201);

    const reminders = await agent.get('/api/reminders').set(authHeaders()).expect(200);
    assert.equal(reminders.body.length, 1);

    await agent.delete(`/api/reminders/${created.body._id}`).set(authHeaders()).expect(204);
    assert.equal(await Reminder.countDocuments({ userId }), 0);
});

test('conversation export supports text and PDF', async () => {
    const conversation = await Conversation.findOne({ userId }).sort({ createdAt: -1 }).lean();
    const txt = await agent
        .get(`/api/conversations/${conversation._id}/export?format=txt`)
        .set(authHeaders())
        .expect(200);
    assert.match(txt.headers['content-type'], /text\/plain/);
    assert.match(txt.text, /Integration chat/);

    const pdf = await agent
        .get(`/api/conversations/${conversation._id}/export?format=pdf`)
        .set(authHeaders())
        .buffer(true)
        .parse((res, callback) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => callback(null, Buffer.concat(chunks)));
        })
        .expect(200);
    assert.match(pdf.headers['content-type'], /application\/pdf/);
    assert.equal(pdf.body.subarray(0, 4).toString(), '%PDF');
});

test('admin overview returns operational counts', async () => {
    const overview = await request(app).get('/api/admin/overview').set(adminHeaders()).expect(200);
    assert.ok(overview.body.users >= 1);
    assert.ok(overview.body.messages >= 4);
    assert.ok(overview.body.activeSessions >= 1);
});

test('admin people requires an admin session', async () => {
    await request(app).get('/api/admin/people').expect(401);
});

test('admin people returns recent users with masked identifiers only', async () => {
    const phoneId = '+919876543210';
    await User.create({ sessionId: phoneId, lastActive: new Date(), firstLogin: new Date() });
    await AuditEvent.create({ userId, action: 'session.created', metadata: { method: 'google' }, createdAt: new Date(Date.now() - 1000) });
    await AuditEvent.create({ userId: phoneId, action: 'session.created', metadata: { method: 'phone' }, createdAt: new Date(Date.now() - 1000) });
    await AuditEvent.create({ userId: phoneId, action: 'message.reported', createdAt: new Date() });

    const response = await request(app)
        .get('/api/admin/people')
        .set(adminHeaders())
        .expect(200);

    const emailUser = response.body.find(person => person.userIdMasked === maskIdentifier(userId));
    const phoneUser = response.body.find(person => person.userIdMasked === maskIdentifier(phoneId));
    assert.ok(emailUser);
    assert.equal(emailUser.loginMethod, 'Google');
    assert.equal(phoneUser.loginMethod, 'Phone');
    assert.equal(phoneUser.lastAction, 'message.reported');
    assert.equal(JSON.stringify(response.body).includes(userId), false);
    assert.equal(JSON.stringify(response.body).includes(phoneId), false);
});

test('real DB parallel OTP send/verify limits enforce per-email caps across distinct IPs and survive duplicate-key race', async () => {
    await Promise.all([Otp.init(), OtpRateLimit.init()]);
    assert.equal(Otp.schema.path('plainCode'), undefined);

    const rateIndexes = await OtpRateLimit.collection.indexes();
    assert.ok(rateIndexes.some((idx) => idx.key?.key === 1 && idx.unique === true), 'OtpRateLimit must have unique key index');
    assert.ok(rateIndexes.some((idx) => idx.key?.expiresAt === 1 && idx.expireAfterSeconds === 0), 'OtpRateLimit must have TTL expiresAt index');

    const sentCodes = [];
    const mailModule = require('nodemailer/lib/mailer');
    const origSendMail = mailModule.prototype.sendMail;
    const origFindOneAndUpdate = OtpRateLimit.findOneAndUpdate.bind(OtpRateLimit);
    let injectedOtpDupKey = false;

    mailModule.prototype.sendMail = async (opts) => {
        const match = String(opts.text || '').match(/\b(\d{6})\b/);
        if (match) sentCodes.push(match[1]);
        return { messageId: 'integration-stub-id' };
    };

    // Exercise genuine MongoDB E11000 duplicate-key recovery in consumeOtpRateLimit
    OtpRateLimit.findOneAndUpdate = async (filter, update, options) => {
        if (!injectedOtpDupKey && options?.upsert) {
            injectedOtpDupKey = true;
            await OtpRateLimit.collection.insertOne({
                key: filter.key,
                count: 0,
                expiresAt: update.$setOnInsert?.expiresAt || new Date(Date.now() + 60 * 60 * 1000)
            });
            // Duplicate insert against real MongoDB unique index throws authentic MongoServerError E11000
            await OtpRateLimit.collection.insertOne({
                key: filter.key,
                count: 0,
                expiresAt: new Date(Date.now() + 60 * 60 * 1000)
            });
        }
        return origFindOneAndUpdate(filter, update, options);
    };

    try {
        const sendBurst = await Promise.all(
            Array.from({ length: 8 }, (_, i) => agent
                .post('/api/auth/send-otp')
                .set('Origin', 'http://localhost:10000')
                .set('X-CSRF-Token', csrfToken)
                .set('X-Forwarded-For', `198.51.100.${110 + i}`)
                .send({ email: i % 2 === 0 ? 'DbRace@Example.com' : 'dbrace@example.com' }))
        );
        const sendOk = sendBurst.filter((r) => r.status === 200);
        const sendLimited = sendBurst.filter((r) => r.status === 429);
        assert.equal(injectedOtpDupKey, true, 'Must exercise real MongoDB E11000 recovery path');
        assert.equal(sendOk.length, 5, 'At most 5 OTP sends allowed per hour per normalized email');
        assert.equal(sendLimited.length, 3, 'Excess parallel OTP sends must return 429');
        assert.ok(sendLimited.every((r) => r.body.code === 'OTP_SEND_RATE_LIMITED'));
        assert.equal(sentCodes.length, 5);

        const storedOtp = await Otp.findOne({ email: 'dbrace@example.com' }).lean();
        assert.ok(storedOtp);
        assert.equal(storedOtp.plainCode, undefined);
        assert.match(storedOtp.code, /^[a-f0-9]{64}$/);
        const sendKey = `send:${hmacSha256(process.env.OTP_SECRET, 'dbrace@example.com')}`;
        const sendLimitDoc = await OtpRateLimit.findOne({ key: sendKey }).lean();
        assert.equal(sendLimitDoc?.count, 8);

        // Verify limit persists across OTP resends & distinct IPs
        await agent
            .post('/api/auth/send-otp')
            .set('Origin', 'http://localhost:10000')
            .set('X-CSRF-Token', csrfToken)
            .set('X-Forwarded-For', '198.51.100.130')
            .send({ email: 'dbverify@example.com' })
            .expect(200);
        const code1 = sentCodes[sentCodes.length - 1];
        const wrong1 = code1 === '000000' ? '111111' : '000000';

        for (let i = 0; i < 4; i++) {
            await agent
                .post('/api/auth/verify-otp')
                .set('Origin', 'http://localhost:10000')
                .set('X-CSRF-Token', csrfToken)
                .set('X-Forwarded-For', `198.51.100.${131 + i}`)
                .send({ email: 'dbverify@example.com', code: wrong1 })
                .expect(400);
        }

        // Resend code: Otp.attempts resets to 0, but OtpRateLimit verify count stays 4
        await agent
            .post('/api/auth/send-otp')
            .set('Origin', 'http://localhost:10000')
            .set('X-CSRF-Token', csrfToken)
            .set('X-Forwarded-For', '198.51.100.135')
            .send({ email: 'dbverify@example.com' })
            .expect(200);
        const code2 = sentCodes[sentCodes.length - 1];
        const wrong2 = code2 === '000000' ? '111111' : '000000';

        const verifyKey = `verify:${hmacSha256(process.env.OTP_SECRET, 'dbverify@example.com')}`;
        assert.equal((await OtpRateLimit.findOne({ key: verifyKey }).lean())?.count, 4);

        const verifyBurst = await Promise.all(
            Array.from({ length: 8 }, (_, i) => agent
                .post('/api/auth/verify-otp')
                .set('Origin', 'http://localhost:10000')
                .set('X-CSRF-Token', csrfToken)
                .set('X-Forwarded-For', `198.51.100.${140 + i}`)
                .send({ email: 'dbverify@example.com', code: wrong2 }))
        );
        const verify400 = verifyBurst.filter((r) => r.status === 400);
        const verify429 = verifyBurst.filter((r) => r.status === 429);
        assert.equal(verify400.length, 6);
        assert.equal(verify429.length, 2);
        assert.ok(verify429.every((r) => r.body.code === 'OTP_VERIFY_RATE_LIMITED'));

        const validBlocked = await agent
            .post('/api/auth/verify-otp')
            .set('Origin', 'http://localhost:10000')
            .set('X-CSRF-Token', csrfToken)
            .set('X-Forwarded-For', '198.51.100.149')
            .send({ email: 'dbverify@example.com', code: code2 })
            .expect(429);
        assert.equal(validBlocked.body.code, 'OTP_VERIFY_RATE_LIMITED');
        assert.equal((await OtpRateLimit.findOne({ key: verifyKey }).lean())?.count, 13);
    } finally {
        mailModule.prototype.sendMail = origSendMail;
        OtpRateLimit.findOneAndUpdate = origFindOneAndUpdate;
    }
});

test('real DB QuotaUsage enforces atomic parallel limits, handles duplicate-key upsert race, and persists across account deletion', async () => {
    await QuotaUsage.init();
    const quotaIndexes = await QuotaUsage.collection.indexes();
    assert.ok(
        quotaIndexes.some((idx) => idx.key?.userKey === 1 && idx.key?.dateKey === 1 && idx.unique === true),
        'QuotaUsage must have compound unique userKey+dateKey index'
    );
    assert.ok(
        quotaIndexes.some((idx) => idx.key?.expiresAt === 1 && idx.expireAfterSeconds === 0),
        'QuotaUsage must have TTL expiresAt index'
    );

    const quotaEmail = 'quota-db-race@example.com';
    const quotaSession = await Session.create({
        userId: quotaEmail,
        tokenHash: 'b'.repeat(64),
        deviceName: 'Quota test',
        browser: 'Node',
        operatingSystem: 'Test',
        createdAt: new Date(),
        lastSeenAt: new Date(),
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
    });
    await User.create({ sessionId: quotaEmail });
    const conv = await Conversation.create({ userId: quotaEmail, title: 'DB Quota Race' });
    const quotaToken = jwt.sign(
        { sub: quotaEmail, sid: String(quotaSession._id), type: 'access' },
        process.env.JWT_SECRET,
        { algorithm: 'HS256', expiresIn: 900, issuer: 'monika-ai', audience: 'monika-web' }
    );
    const quotaHeaders = () => ({
        Authorization: `Bearer ${quotaToken}`,
        'X-CSRF-Token': csrfToken,
        Origin: 'http://localhost:10000'
    });

    const origMaxMsgs = process.env.MAX_DAILY_MESSAGES;
    const origQuotaUpdateOne = QuotaUsage.updateOne.bind(QuotaUsage);
    let injectedQuotaDupKey = false;
    process.env.MAX_DAILY_MESSAGES = '3';

    // Exercise genuine MongoDB E11000 duplicate-key recovery in ensureQuotaRecord
    QuotaUsage.updateOne = async (filter, update, options) => {
        if (!injectedQuotaDupKey && options?.upsert) {
            injectedQuotaDupKey = true;
            await origQuotaUpdateOne(filter, update, options);
            await QuotaUsage.collection.insertOne({ userKey: filter.userKey, dateKey: filter.dateKey });
        }
        return origQuotaUpdateOne(filter, update, options);
    };

    try {
        const zones = ['Pacific/Kiritimati', 'Etc/GMT+12', 'America/New_York', 'Pacific/Kiritimati', 'Etc/GMT+12', 'Asia/Kolkata'];
        const results = await Promise.all(
            zones.map((tz, idx) => agent
                .post('/ask')
                .set(quotaHeaders())
                .send({ conversationId: String(conv._id), question: `DB parallel ${idx}`, timeZone: tz, attachments: [] }))
        );
        const okCount = results.filter((r) => r.status === 200).length;
        const limitCount = results.filter((r) => r.status === 429 && r.body.code === 'DAILY_MESSAGE_LIMIT').length;
        assert.equal(injectedQuotaDupKey, true, 'Must exercise real MongoDB E11000 recovery on QuotaUsage');
        assert.equal(okCount, 3);
        assert.equal(limitCount, 3);

        const expectedDateKey = dateKeyForTimeZone(process.env.DEFAULT_TIME_ZONE || 'Asia/Kolkata');
        const expectedUserKey = hmacSha256(process.env.JWT_SECRET, quotaEmail);
        const quotaDoc = await QuotaUsage.findOne({ userKey: expectedUserKey, dateKey: expectedDateKey }).lean();
        const usageDoc = await UsageDaily.findOne({ userId: quotaEmail, dateKey: expectedDateKey }).lean();
        assert.equal(quotaDoc?.messageCount, 3);
        assert.equal(usageDoc?.messageCount, 3);

        // Delete account and verify QuotaUsage survives in MongoDB
        await agent.post('/api/user/delete').set(quotaHeaders()).expect(200);
        assert.equal(await User.findOne({ sessionId: quotaEmail }).lean(), null);
        assert.equal(await UsageDaily.findOne({ userId: quotaEmail, dateKey: expectedDateKey }).lean(), null);
        const persistedQuota = await QuotaUsage.findOne({ userKey: expectedUserKey, dateKey: expectedDateKey }).lean();
        assert.equal(persistedQuota?.messageCount, 3);

        // Re-sign in with new session and confirm daily limit still blocks
        const rebornSession = await Session.create({
            userId: quotaEmail,
            tokenHash: 'c'.repeat(64),
            deviceName: 'Reborn',
            browser: 'Node',
            operatingSystem: 'Test',
            createdAt: new Date(),
            lastSeenAt: new Date(),
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
        });
        await User.create({ sessionId: quotaEmail });
        const rebornToken = jwt.sign(
            { sub: quotaEmail, sid: String(rebornSession._id), type: 'access' },
            process.env.JWT_SECRET,
            { algorithm: 'HS256', expiresIn: 900, issuer: 'monika-ai', audience: 'monika-web' }
        );
        const blockedReborn = await agent
            .post('/ask')
            .set({ Authorization: `Bearer ${rebornToken}`, 'X-CSRF-Token': csrfToken, Origin: 'http://localhost:10000' })
            .send({ question: 'After delete & re-login', attachments: [] })
            .expect(429);
        assert.equal(blockedReborn.body.code, 'DAILY_MESSAGE_LIMIT');
    } finally {
        QuotaUsage.updateOne = origQuotaUpdateOne;
        if (origMaxMsgs === undefined) delete process.env.MAX_DAILY_MESSAGES;
        else process.env.MAX_DAILY_MESSAGES = origMaxMsgs;
    }
});

test('real DB reminder worker avoids starvation across no-push, invalid-endpoint, and failing reminders', async () => {
    await Promise.all([Reminder.init(), PushSubscription.init(), Session.init()]);

    const noPushUser = 'db-nopush@example.com';
    const invalidSubUser = 'db-invalidsub@example.com';
    const failUser = 'db-failuser@example.com';
    const okUser = 'db-okuser@example.com';

    const makeSession = async (uid, hashChar) => Session.create({
        userId: uid,
        tokenHash: hashChar.repeat(64),
        deviceName: 'Reminder DB test',
        browser: 'Node',
        operatingSystem: 'Test',
        createdAt: new Date(),
        lastSeenAt: new Date(),
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
    });

    const [invalidSession, failSession, okSession] = await Promise.all([
        makeSession(invalidSubUser, '1'),
        makeSession(failUser, '2'),
        makeSession(okUser, '3')
    ]);
    await PushSubscription.insertMany([
        {
            userId: invalidSubUser,
            authSessionId: invalidSession._id,
            endpoint: 'http://127.0.0.1:8080/invalid-push',
            keys: { p256dh: 'k', auth: 'a' }
        },
        {
            userId: failUser,
            authSessionId: failSession._id,
            endpoint: 'https://fcm.googleapis.com/fcm/send/db-fail-forever',
            keys: { p256dh: 'k', auth: 'a' }
        },
        {
            userId: okUser,
            authSessionId: okSession._id,
            endpoint: 'https://jmt17.google.com/fcm/send/db-ok-user',
            keys: { p256dh: 'k', auth: 'a' }
        }
    ]);

    const origSend = webPush.sendNotification;
    const sent = [];
    webPush.sendNotification = async (sub) => {
        sent.push(sub.endpoint);
        if (sub.endpoint.includes('db-fail-forever')) {
            const err = new Error('Upstream 500');
            err.statusCode = 500;
            throw err;
        }
    };

    try {
        const base = Date.now() - 2 * 60 * 60 * 1000;
        const noPushDocs = Array.from({ length: 60 }, (_, i) => ({
            userId: noPushUser,
            text: `No push ${i}`,
            dueAt: new Date(base + i * 1000),
            timeZone: 'Asia/Kolkata',
            updatedAt: new Date(base + i * 1000)
        }));
        await Reminder.insertMany([
            ...noPushDocs,
            {
                userId: invalidSubUser,
                text: 'Invalid endpoint reminder',
                dueAt: new Date(base),
                timeZone: 'Asia/Kolkata',
                updatedAt: new Date(base)
            }
        ]);
        const okRemA = await Reminder.create({
            userId: okUser,
            text: 'Deliver past no-push',
            dueAt: new Date(base + 120_000),
            timeZone: 'Asia/Kolkata',
            updatedAt: new Date(base + 120_000)
        });

        await runReminderWorker();
        assert.equal((await Reminder.findById(okRemA._id).lean())?.status, 'delivered');
        assert.equal(await Reminder.countDocuments({ userId: noPushUser, status: 'pending', deliveryAttempts: 0 }), 60);
        assert.equal(await PushSubscription.countDocuments({ userId: invalidSubUser }), 1, 'Invalid endpoint must not be deleted');
        assert.equal((await Reminder.findOne({ userId: invalidSubUser }).lean())?.deliveryAttempts, 0);

        // 60 permanently failing reminders older than okRemB -> okRemB delivered within 2 runs
        await Reminder.insertMany(Array.from({ length: 60 }, (_, i) => ({
            userId: failUser,
            text: `Fail ${i}`,
            dueAt: new Date(base + i * 1000),
            timeZone: 'Asia/Kolkata',
            updatedAt: new Date(base + i * 1000)
        })));
        const okRemB = await Reminder.create({
            userId: okUser,
            text: 'Deliver past 60 failing',
            dueAt: new Date(base + 120_000),
            timeZone: 'Asia/Kolkata',
            updatedAt: new Date(base + 120_000)
        });

        await runReminderWorker();
        await runReminderWorker();
        assert.equal((await Reminder.findById(okRemB._id).lean())?.status, 'delivered');
        assert.ok(sent.includes('https://jmt17.google.com/fcm/send/db-ok-user'));

        // PATCH /api/reminders/:id rejects past dueAt on real DB
        const patchToken = jwt.sign(
            { sub: okUser, sid: String(okSession._id), type: 'access' },
            process.env.JWT_SECRET,
            { algorithm: 'HS256', expiresIn: 900, issuer: 'monika-ai', audience: 'monika-web' }
        );
        const pastRes = await agent
            .patch(`/api/reminders/${okRemB._id}`)
            .set({ Authorization: `Bearer ${patchToken}`, 'X-CSRF-Token': csrfToken, Origin: 'http://localhost:10000' })
            .send({ dueAt: new Date(Date.now() - 10 * 60_000).toISOString() })
            .expect(400);
        assert.equal(pastRes.body.code, 'REMINDER_IN_PAST');
    } finally {
        webPush.sendNotification = origSend;
        await Reminder.deleteMany({ userId: mongoose.trusted({ $in: [noPushUser, invalidSubUser, failUser, okUser] }) });
        await PushSubscription.deleteMany({ userId: mongoose.trusted({ $in: [invalidSubUser, failUser, okUser] }) });
        await Session.deleteMany({ userId: mongoose.trusted({ $in: [invalidSubUser, failUser, okUser] }) });
    }
});

test('real DB push subscriptions enforce session ownership, refresh vs takeover, and 10-subscription cap', async () => {
    await Promise.all([PushSubscription.init(), Session.init(), Reminder.init()]);

    const userA = 'db-push-a@example.com';
    const userB = 'db-push-b@example.com';
    const makeToken = (sub, sid) => jwt.sign(
        { sub, sid: String(sid), type: 'access' },
        process.env.JWT_SECRET,
        { algorithm: 'HS256', expiresIn: 900, issuer: 'monika-ai', audience: 'monika-web' }
    );
    const makeSess = (uid, ch) => Session.create({
        userId: uid,
        tokenHash: ch.repeat(64),
        deviceName: 'Push DB',
        browser: 'Node',
        operatingSystem: 'Test',
        createdAt: new Date(),
        lastSeenAt: new Date(),
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
    });

    const [sessA1, sessA2, sessB1] = await Promise.all([
        makeSess(userA, '4'),
        makeSess(userA, '5'),
        makeSess(userB, '6')
    ]);
    await Promise.all([
        User.create({ sessionId: userA }),
        User.create({ sessionId: userB })
    ]);

    const sharedEndpoint = 'https://fcm.googleapis.com/fcm/send/db-shared-endpoint';
    const sharedPayload = { endpoint: sharedEndpoint, keys: { p256dh: 'p256dh-v1', auth: 'auth-v1' } };
    const origSend = webPush.sendNotification;
    const sent = [];
    webPush.sendNotification = async (sub) => { sent.push(sub.endpoint); };

    try {
        // Seed 10 old subs for A so subscribing adds #11 and drops oldest
        const base = Date.now() - 100_000;
        await PushSubscription.insertMany(Array.from({ length: 10 }, (_, i) => ({
            userId: userA,
            authSessionId: sessA1._id,
            endpoint: `https://fcm.googleapis.com/fcm/send/db-old-${i}`,
            keys: { p256dh: 'k', auth: 'a' },
            createdAt: new Date(base + i * 1000),
            lastUsedAt: new Date(base + i * 1000)
        })));

        await agent
            .post('/api/push/subscribe')
            .set({ Authorization: `Bearer ${makeToken(userA, sessA1._id)}`, 'X-CSRF-Token': csrfToken, Origin: 'http://localhost:10000' })
            .send(sharedPayload)
            .expect(201);
        assert.equal(await PushSubscription.countDocuments({ userId: userA }), 10);
        assert.equal(await PushSubscription.findOne({ endpoint: 'https://fcm.googleapis.com/fcm/send/db-old-0' }).lean(), null);
        assert.equal(String((await PushSubscription.findOne({ endpoint: sharedEndpoint }).lean())?.authSessionId), String(sessA1._id));

        // Remove extra old subs so delivery checks target sharedEndpoint only
        await PushSubscription.deleteMany({ userId: userA, endpoint: mongoose.trusted({ $ne: sharedEndpoint }) });

        // Revoke sessA1 -> deliverReminder must send nothing
        await Session.updateOne({ _id: sessA1._id }, { $set: { revokedAt: new Date() } });
        const remA = await Reminder.create({
            userId: userA,
            text: 'After logout',
            dueAt: new Date(Date.now() - 1000),
            timeZone: 'Asia/Kolkata'
        });
        assert.equal(await deliverReminder(remA), false);
        assert.equal(sent.length, 0);

        // User A logs in on sessA2 and calls refresh -> sending resumes
        await agent
            .post('/api/push/refresh')
            .set({ Authorization: `Bearer ${makeToken(userA, sessA2._id)}`, 'X-CSRF-Token': csrfToken, Origin: 'http://localhost:10000' })
            .send(sharedPayload)
            .expect(200);
        assert.equal(await deliverReminder(remA), true);
        assert.deepEqual(sent, [sharedEndpoint]);

        // User B refresh on A's endpoint -> 404, A retains ownership
        await agent
            .post('/api/push/refresh')
            .set({ Authorization: `Bearer ${makeToken(userB, sessB1._id)}`, 'X-CSRF-Token': csrfToken, Origin: 'http://localhost:10000' })
            .send(sharedPayload)
            .expect(404);
        assert.equal((await PushSubscription.findOne({ endpoint: sharedEndpoint }).lean())?.userId, userA);

        // User B subscribe on A's endpoint -> 201 takeover without E11000
        await agent
            .post('/api/push/subscribe')
            .set({ Authorization: `Bearer ${makeToken(userB, sessB1._id)}`, 'X-CSRF-Token': csrfToken, Origin: 'http://localhost:10000' })
            .send(sharedPayload)
            .expect(201);
        const takenOver = await PushSubscription.findOne({ endpoint: sharedEndpoint }).lean();
        assert.equal(takenOver?.userId, userB);
        assert.equal(String(takenOver?.authSessionId), String(sessB1._id));
    } finally {
        webPush.sendNotification = origSend;
        await Reminder.deleteMany({ userId: mongoose.trusted({ $in: [userA, userB] }) });
        await PushSubscription.deleteMany({ userId: mongoose.trusted({ $in: [userA, userB] }) });
        await Session.deleteMany({ userId: mongoose.trusted({ $in: [userA, userB] }) });
        await User.deleteMany({ sessionId: mongoose.trusted({ $in: [userA, userB] }) });
    }
});

test('maintenance mode blocks POST /ask with 503 MAINTENANCE_MODE', async () => {
    let turnedOn = false;
    try {
        const enableRes = await agent
            .post('/api/admin/maintenance')
            .set({ Origin: 'http://localhost:10000', 'X-CSRF-Token': csrfToken, ...adminHeaders() })
            .expect(200);
        turnedOn = Boolean(enableRes.body.maintenanceMode);
        assert.equal(turnedOn, true);

        const blocked = await agent
            .post('/ask')
            .set(authHeaders())
            .send({ question: 'Blocked during maintenance', attachments: [] })
            .expect(503);
        assert.equal(blocked.body.code, 'MAINTENANCE_MODE');
    } finally {
        if (turnedOn) {
            const disableRes = await agent
                .post('/api/admin/maintenance')
                .set({ Origin: 'http://localhost:10000', 'X-CSRF-Token': csrfToken, ...adminHeaders() })
                .expect(200);
            assert.equal(disableRes.body.maintenanceMode, false);
        }
    }
});

test('admin endpoints omit raw userId, sessionId, email, phone, and uid keys', async () => {
    const forbiddenKeys = new Set(['userId', 'sessionId', 'email', 'phone', 'uid', 'targetUserId']);
    const collectForbidden = (value, path = '$', found = []) => {
        if (!value || typeof value !== 'object') return found;
        if (Array.isArray(value)) {
            value.forEach((item, index) => collectForbidden(item, `${path}[${index}]`, found));
            return found;
        }
        for (const [key, nested] of Object.entries(value)) {
            if (forbiddenKeys.has(key)) found.push(`${path}.${key}`);
            collectForbidden(nested, `${path}.${key}`, found);
        }
        return found;
    };

    const suspendedUser = 'suspended-mask-test@example.com';
    const conv = await Conversation.create({ userId, title: 'Mask test' });
    const reportedMsg = await Message.create({
        conversationId: conv._id,
        userId,
        role: 'model',
        content: 'Report mask test',
        feedback: { reportType: 'other', comment: 'check', updatedAt: new Date() }
    });
    const audit = await AuditEvent.create({
        userId,
        action: 'auth.test_mask',
        metadata: { email: userId, phone: '+919876543210', uid: 'uid-123', targetUserId: userId, method: 'email' }
    });
    await User.create({
        sessionId: suspendedUser,
        suspendedAt: new Date(),
        suspensionReason: 'Test suspension'
    });

    try {
        for (const route of [
            '/api/admin/reports',
            '/api/admin/sessions',
            '/api/admin/audit',
            '/api/admin/users/suspended',
            '/api/admin/search?q=admin'
        ]) {
            const res = await request(app).get(route).set(adminHeaders()).expect(200);
            const leaks = collectForbidden(res.body);
            assert.deepEqual(leaks, [], `${route} returned unexpected raw identifier keys: ${leaks.join(', ')}`);
        }
    } finally {
        await Promise.all([
            Message.deleteOne({ _id: reportedMsg._id }),
            Conversation.deleteOne({ _id: conv._id }),
            AuditEvent.deleteOne({ _id: audit._id }),
            User.deleteOne({ sessionId: suspendedUser })
        ]);
    }
});

test('admin logout invalidates the previously issued admin session cookie', async () => {
    const origEmail = process.env.ADMIN_CONSOLE_EMAIL;
    const origHash = process.env.ADMIN_CONSOLE_PASSWORD_HASH;
    const adminEmail = 'logout-test-admin@example.com';
    const adminPassword = 'StrongAdminLogoutPassword123!';
    process.env.ADMIN_CONSOLE_EMAIL = adminEmail;
    process.env.ADMIN_CONSOLE_PASSWORD_HASH = hashAdminPassword(adminPassword);

    try {
        const loginAgent = request.agent(app);
        const cfg = await loginAgent.get('/api/config').expect(200);
        const loginRes = await loginAgent
            .post('/api/admin/login')
            .set('Origin', 'http://localhost:10000')
            .set('X-CSRF-Token', cfg.body.csrfToken)
            .send({ email: adminEmail, password: adminPassword })
            .expect(200);
        const adminCookie = (loginRes.headers['set-cookie'] || [])
            .find((c) => c.startsWith('monika_admin='));
        assert.ok(adminCookie, 'Login must issue monika_admin cookie');
        const cookieHeader = adminCookie.split(';')[0];

        await request(app)
            .get('/api/admin/session')
            .set('Cookie', cookieHeader)
            .expect(200);

        await loginAgent
            .post('/api/admin/logout')
            .set('Origin', 'http://localhost:10000')
            .set('X-CSRF-Token', cfg.body.csrfToken)
            .expect(200);

        await request(app)
            .get('/api/admin/session')
            .set('Cookie', cookieHeader)
            .expect(401);
    } finally {
        if (origEmail === undefined) delete process.env.ADMIN_CONSOLE_EMAIL;
        else process.env.ADMIN_CONSOLE_EMAIL = origEmail;
        if (origHash === undefined) delete process.env.ADMIN_CONSOLE_PASSWORD_HASH;
        else process.env.ADMIN_CONSOLE_PASSWORD_HASH = origHash;
    }
});
});

test.describe('replica set transaction integration', () => {
    let replSet;
    let txAgent;
    let txCsrfToken;
    let txToken;
    const txUser = 'tx-delete@example.com';

    const txHeaders = () => ({
        Authorization: `Bearer ${txToken}`,
        'X-CSRF-Token': txCsrfToken,
        Origin: 'http://localhost:10000'
    });

    test.before(async () => {
        replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
        process.env.MONGO_URI = replSet.getUri();
        await mongoose.connect(process.env.MONGO_URI);
        await Promise.all([
            LegacyChat.init(),
            Conversation.init(),
            Message.init(),
            Fact.init(),
            Otp.init(),
            OtpRateLimit.init(),
            WelcomeTrack.init(),
            User.init(),
            Session.init(),
            Reminder.init(),
            PushSubscription.init(),
            AuditEvent.init(),
            UsageDaily.init(),
            QuotaUsage.init()
        ]);

        const session = await Session.create({
            userId: txUser,
            tokenHash: 'd'.repeat(64),
            deviceName: 'ReplSet device',
            browser: 'Node',
            operatingSystem: 'Test',
            createdAt: new Date(),
            lastSeenAt: new Date(),
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
        });
        await User.create({ sessionId: txUser });
        txToken = jwt.sign(
            { sub: txUser, sid: String(session._id), type: 'access' },
            process.env.JWT_SECRET,
            { algorithm: 'HS256', expiresIn: 900, issuer: 'monika-ai', audience: 'monika-web' }
        );

        txAgent = request.agent(app);
        const config = await txAgent.get('/api/config').expect(200);
        txCsrfToken = config.body.csrfToken;
    });

    test.after(async () => {
        await mongoose.disconnect();
        if (replSet) await replSet.stop();
    });

    test('/api/user/delete executes deletes sequentially inside a MongoDB transaction, deletes all user data, and retains QuotaUsage', async () => {
        const hello = await mongoose.connection.db.admin().command({ hello: 1 });
        assert.ok(hello.setName, 'Connected MongoDB instance must be an active replica set');

        // Seed chat + QuotaUsage + UsageDaily via /ask
        await txAgent
            .post('/ask')
            .set(txHeaders())
            .send({ question: 'Transaction delete test', attachments: [] })
            .expect(200);

        // Seed all remaining user-owned collections + an unrelated user's data
        await Promise.all([
            LegacyChat.create({ sessionId: txUser, role: 'user', text: 'Legacy chat entry' }),
            Fact.create({ sessionId: txUser, fact: 'Prefers ACID transactions' }),
            Reminder.create({
                userId: txUser,
                text: 'Replset reminder',
                dueAt: new Date(Date.now() + 60 * 60 * 1000),
                timeZone: 'Asia/Kolkata'
            }),
            PushSubscription.create({
                userId: txUser,
                endpoint: 'https://fcm.googleapis.com/fcm/send/replset-token-1',
                keys: { p256dh: 'p256dh-key', auth: 'auth-key' }
            }),
            AuditEvent.create({ userId: txUser, action: 'test.seeded' }),
            WelcomeTrack.create({ email: txUser }),
            Otp.create({ email: txUser, code: 'e'.repeat(64) }),
            User.create({ sessionId: 'other-user@example.com' }),
            Fact.create({ sessionId: 'other-user@example.com', fact: 'Should remain untouched' })
        ]);

        const expectedDateKey = dateKeyForTimeZone(process.env.DEFAULT_TIME_ZONE || 'Asia/Kolkata');
        const expectedUserKey = hmacSha256(process.env.JWT_SECRET, txUser);
        assert.equal((await QuotaUsage.findOne({ userKey: expectedUserKey, dateKey: expectedDateKey }).lean())?.messageCount, 1);

        const origStartSession = mongoose.startSession.bind(mongoose);
        const origStdoutWrite = process.stdout.write.bind(process.stdout);
        const restores = [];
        let txSession = null;
        let withTransactionCalls = 0;
        let activeDeletes = 0;
        let maxConcurrentDeletes = 0;
        const deleteSessions = [];
        const deleteInTxFlags = [];
        let fallbackWarningLogged = false;

        mongoose.startSession = async (...args) => {
            const s = await origStartSession(...args);
            txSession = s;
            const origWithTx = s.withTransaction.bind(s);
            s.withTransaction = async (fn, ...rest) => {
                withTransactionCalls += 1;
                return origWithTx(fn, ...rest);
            };
            return s;
        };

        process.stdout.write = (chunk, encoding, callback) => {
            if (String(chunk).includes('account_delete_transaction_unavailable')) {
                fallbackWarningLogged = true;
            }
            return origStdoutWrite(chunk, encoding, callback);
        };

        const instrumentDelete = (model, method) => {
            const orig = model[method].bind(model);
            restores.push(() => { model[method] = orig; });
            model[method] = async (filter, options) => {
                activeDeletes += 1;
                maxConcurrentDeletes = Math.max(maxConcurrentDeletes, activeDeletes);
                deleteSessions.push(options?.session);
                deleteInTxFlags.push(Boolean(options?.session?.inTransaction?.()));
                await new Promise((r) => setTimeout(r, 2));
                try {
                    return await orig(filter, options);
                } finally {
                    activeDeletes -= 1;
                }
            };
        };

        instrumentDelete(Message, 'deleteMany');
        instrumentDelete(Conversation, 'deleteMany');
        instrumentDelete(LegacyChat, 'deleteMany');
        instrumentDelete(Fact, 'deleteMany');
        instrumentDelete(Reminder, 'deleteMany');
        instrumentDelete(PushSubscription, 'deleteMany');
        instrumentDelete(UsageDaily, 'deleteMany');
        instrumentDelete(AuditEvent, 'deleteMany');
        instrumentDelete(Session, 'deleteMany');
        instrumentDelete(User, 'deleteOne');
        instrumentDelete(WelcomeTrack, 'deleteOne');
        instrumentDelete(Otp, 'deleteOne');

        try {
            await txAgent.post('/api/user/delete').set(txHeaders()).expect(200);
        } finally {
            mongoose.startSession = origStartSession;
            process.stdout.write = origStdoutWrite;
            for (const restore of restores) restore();
        }

        // Prove the real transaction path ran without fallback and deletes were strictly sequential
        assert.equal(fallbackWarningLogged, false, 'Transaction must succeed on replica set without standalone fallback');
        assert.equal(withTransactionCalls, 1, 'withTransaction must be invoked once');
        assert.equal(deleteSessions.length, 12, 'All 12 collection deletes must run for an email user');
        assert.equal(maxConcurrentDeletes, 1, 'Deletes inside transaction must run one at a time, not via Promise.all');
        assert.ok(deleteSessions.every((s) => s && s === txSession), 'Every delete must use the transaction session');
        assert.ok(deleteInTxFlags.every(Boolean), 'Every delete must execute while transaction is active');

        // Prove all user data is deleted
        assert.equal(await Message.countDocuments({ userId: txUser }), 0);
        assert.equal(await Conversation.countDocuments({ userId: txUser }), 0);
        assert.equal(await LegacyChat.countDocuments({ sessionId: txUser }), 0);
        assert.equal(await Fact.countDocuments({ sessionId: txUser }), 0);
        assert.equal(await Reminder.countDocuments({ userId: txUser }), 0);
        assert.equal(await PushSubscription.countDocuments({ userId: txUser }), 0);
        assert.equal(await UsageDaily.countDocuments({ userId: txUser }), 0);
        assert.equal(await AuditEvent.countDocuments({ userId: txUser }), 0);
        assert.equal(await Session.countDocuments({ userId: txUser }), 0);
        assert.equal(await User.countDocuments({ sessionId: txUser }), 0);
        assert.equal(await WelcomeTrack.countDocuments({ email: txUser }), 0);
        assert.equal(await Otp.countDocuments({ email: txUser }), 0);

        // Unrelated user data remains intact
        assert.equal(await User.countDocuments({ sessionId: 'other-user@example.com' }), 1);
        assert.equal(await Fact.countDocuments({ sessionId: 'other-user@example.com' }), 1);

        // Prove QuotaUsage counter remains
        const remainingQuota = await QuotaUsage.findOne({ userKey: expectedUserKey, dateKey: expectedDateKey }).lean();
        assert.equal(remainingQuota?.messageCount, 1);
    });
});
}
