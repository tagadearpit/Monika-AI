'use strict';

process.env.NODE_ENV = 'test';
process.env.GEMINI_API_KEY = 'test-key';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/monika-test';
process.env.JWT_SECRET = '0123456789abcdef0123456789abcdef';
process.env.OTP_SECRET = 'abcdef0123456789abcdef0123456789';
process.env.ALLOWED_ORIGINS = 'http://localhost:10000';
process.env.APP_URL = 'http://localhost:10000';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const webPush = require('web-push');
const request = require('supertest');

// Force deterministic SMTP & VAPID test creds before server.js loads (isolated per test file in node:test)
process.env.SMTP_USER = process.env.SMTP_USER || 'test-smtp-user';
process.env.SMTP_PASS = process.env.SMTP_PASS || 'test-smtp-pass';
if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY || !process.env.VAPID_SUBJECT) {
    const vapidKeys = webPush.generateVAPIDKeys();
    process.env.VAPID_PUBLIC_KEY = vapidKeys.publicKey;
    process.env.VAPID_PRIVATE_KEY = vapidKeys.privateKey;
    process.env.VAPID_SUBJECT = 'mailto:security-test@example.com';
}

const { app, deliverReminder } = require('../server');
const {
    Otp,
    OtpRateLimit,
    QuotaUsage,
    UsageDaily,
    User,
    Session,
    Conversation,
    Message,
    Fact,
    Reminder,
    PushSubscription,
    AuditEvent,
    LegacyChat,
    WelcomeTrack
} = require('../models');
const { isValidPushEndpoint, dateKeyForTimeZone } = require('../utils');
const validators = require('../validation');

function createAccessToken(userId, sessionId) {
    return jwt.sign(
        { sub: userId, sid: String(sessionId), type: 'access' },
        process.env.JWT_SECRET,
        { algorithm: 'HS256', expiresIn: 900, issuer: 'monika-ai', audience: 'monika-web' }
    );
}

// Minimal atomic in-memory Mongo-like store for QuotaUsage & OtpRateLimit tests without a DB server
function createInMemoryQuotaStore() {
    const docs = new Map();
    const keyFor = (userKey, dateKey) => `${userKey}::${dateKey}`;

    return {
        docs,
        async updateOne(filter, update, options = {}) {
            const k = keyFor(filter.userKey, filter.dateKey);
            let doc = docs.get(k);
            if (!doc) {
                if (!options.upsert) return { acknowledged: true, modifiedCount: 0, upsertedCount: 0 };
                doc = { ...(update.$setOnInsert || {}), userKey: filter.userKey, dateKey: filter.dateKey };
                docs.set(k, doc);
                return { acknowledged: true, modifiedCount: 0, upsertedCount: 1 };
            }
            if (filter.messageCount?.$gt !== undefined && !(doc.messageCount > filter.messageCount.$gt)) {
                return { acknowledged: true, modifiedCount: 0, upsertedCount: 0 };
            }
            if (filter.imageCount?.$gte !== undefined && !(doc.imageCount >= filter.imageCount.$gte)) {
                return { acknowledged: true, modifiedCount: 0, upsertedCount: 0 };
            }
            for (const field of ['utilityCount', 'ttsCount']) {
                if (filter[field]?.$gt !== undefined && !(doc[field] > filter[field].$gt)) {
                    return { acknowledged: true, modifiedCount: 0, upsertedCount: 0 };
                }
            }
            if (update.$inc) {
                for (const [field, delta] of Object.entries(update.$inc)) {
                    doc[field] = (doc[field] || 0) + delta;
                }
            }
            return { acknowledged: true, modifiedCount: 1, upsertedCount: 0 };
        },
        async findOneAndUpdate(filter, update) {
            const k = keyFor(filter.userKey, filter.dateKey);
            const doc = docs.get(k);
            if (!doc) return null;
            if (filter.messageCount?.$lt !== undefined && !(doc.messageCount < filter.messageCount.$lt)) return null;
            if (filter.imageCount?.$lte !== undefined && !(doc.imageCount <= filter.imageCount.$lte)) return null;
            for (const field of ['utilityCount', 'ttsCount']) {
                if (filter[field]?.$lt !== undefined && !((doc[field] || 0) < filter[field].$lt)) return null;
            }
            if (update.$inc) {
                for (const [field, delta] of Object.entries(update.$inc)) {
                    doc[field] = (doc[field] || 0) + delta;
                }
            }
            return { ...doc };
        },
        async findOne(filter) {
            const doc = docs.get(keyFor(filter.userKey, filter.dateKey));
            return doc ? { ...doc } : null;
        }
    };
}

function createInMemoryOtpStores() {
    const otps = new Map();
    const rateLimits = new Map();

    return {
        otps,
        rateLimits,
        OtpModel: {
            async findOneAndUpdate(filter, update, options = {}) {
                const email = filter.email;
                let doc = otps.get(email);
                if (filter.attempts?.$lt !== undefined) {
                    if (!doc || !(doc.attempts < filter.attempts.$lt)) return null;
                }
                if (!doc) {
                    if (!options.upsert) return null;
                    doc = { _id: new mongoose.Types.ObjectId(), email, attempts: 0 };
                    otps.set(email, doc);
                }
                const before = { ...doc };
                if (update.$set) Object.assign(doc, update.$set);
                if (update.$inc) {
                    for (const [k, v] of Object.entries(update.$inc)) doc[k] = (doc[k] || 0) + v;
                }
                return options.returnDocument === 'before' ? before : { ...doc };
            },
            async deleteOne(filter) {
                if (filter._id) {
                    for (const [k, v] of otps.entries()) {
                        if (String(v._id) === String(filter._id)) {
                            otps.delete(k);
                            return { deletedCount: 1 };
                        }
                    }
                    return { deletedCount: 0 };
                }
                return { deletedCount: otps.delete(filter.email) ? 1 : 0 };
            },
            async findOneAndDelete(filter) {
                for (const [k, v] of otps.entries()) {
                    if (String(v._id) === String(filter._id)) {
                        otps.delete(k);
                        return { ...v };
                    }
                }
                return null;
            }
        },
        OtpRateLimitModel: {
            async deleteOne(filter) {
                const doc = rateLimits.get(filter.key);
                if (!doc) return { deletedCount: 0 };
                if (filter.expiresAt?.$lte && !(doc.expiresAt <= filter.expiresAt.$lte)) {
                    return { deletedCount: 0 };
                }
                rateLimits.delete(filter.key);
                return { deletedCount: 1 };
            },
            async findOneAndUpdate(filter, update, options = {}) {
                let doc = rateLimits.get(filter.key);
                if (!doc) {
                    if (!options.upsert) return null;
                    doc = { ...(update.$setOnInsert || {}), key: filter.key, count: 0 };
                    rateLimits.set(filter.key, doc);
                }
                if (update.$inc) {
                    for (const [k, v] of Object.entries(update.$inc)) doc[k] = (doc[k] || 0) + v;
                }
                return { ...doc };
            }
        }
    };
}

// ---------------------------------------------------------------------------
// Issue 1: Revoked sessions cannot be revived (/api/auth/upgrade removed)
// ---------------------------------------------------------------------------
test('Issue 1: POST /api/auth/upgrade and authenticateLegacyToken are removed', async () => {
    const serverSource = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
    assert.doesNotMatch(serverSource, /\bauthenticateLegacyToken\b/);

    const agent = request.agent(app);
    const config = await agent.get('/api/config').expect(200);
    const token = createAccessToken('revoked-user@example.com', new mongoose.Types.ObjectId());

    const response = await agent
        .post('/api/auth/upgrade')
        .set('Origin', 'http://localhost:10000')
        .set('X-CSRF-Token', config.body.csrfToken)
        .set('Authorization', `Bearer ${token}`)
        .send({})
        .expect(404);
    assert.equal(response.body.code, 'NOT_FOUND');
});

// ---------------------------------------------------------------------------
// Issue 2 & Issue 9: Per-email OTP send/verify limits (parallel) + no plainCode
// ---------------------------------------------------------------------------
test('Issue 2 & 9: OTP is never stored in plaintext, newer send invalidates old code, and per-email limits hold under parallel requests', async () => {
    assert.equal(Otp.schema.path('plainCode'), undefined, 'otpSchema must not have a plainCode field');

    const stores = createInMemoryOtpStores();
    const sentCodes = [];

    const originals = {
        userFindOne: User.findOne,
        userFindOneAndUpdate: User.findOneAndUpdate,
        otpFindOneAndUpdate: Otp.findOneAndUpdate,
        otpDeleteOne: Otp.deleteOne,
        otpFindOneAndDelete: Otp.findOneAndDelete,
        rateDeleteOne: OtpRateLimit.deleteOne,
        rateFindOneAndUpdate: OtpRateLimit.findOneAndUpdate,
        sessionCreate: Session.create,
        sessionFind: Session.find
    };

    const mailModule = require('nodemailer/lib/mailer');
    const origSendMail = mailModule.prototype.sendMail;
    mailModule.prototype.sendMail = async (opts) => {
        const m = String(opts.text || '').match(/\b(\d{6})\b/);
        if (m) sentCodes.push(m[1]);
        return { messageId: 'stub-id' };
    };

    User.findOne = () => ({ select: () => ({ lean: async () => ({ suspendedAt: null }) }) });
    User.findOneAndUpdate = () => ({ lean: async () => ({ settings: {} }) });
    Otp.findOneAndUpdate = stores.OtpModel.findOneAndUpdate;
    Otp.deleteOne = stores.OtpModel.deleteOne;
    Otp.findOneAndDelete = stores.OtpModel.findOneAndDelete;
    OtpRateLimit.deleteOne = stores.OtpRateLimitModel.deleteOne;
    OtpRateLimit.findOneAndUpdate = stores.OtpRateLimitModel.findOneAndUpdate;
    Session.create = async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc });
    Session.find = () => ({ sort: () => ({ skip: () => ({ select: () => ({ lean: async () => [] }) }) }) });

    try {
        const agent = request.agent(app);
        const config = await agent.get('/api/config').expect(200);

        // 1. Parallel send-otp test (8 concurrent sends from distinct IPs for same email) -> 5 allowed, 3 return 429
        const parallelSends = await Promise.all(
            Array.from({ length: 8 }, (_, i) => agent
                .post('/api/auth/send-otp')
                .set('Origin', 'http://localhost:10000')
                .set('X-CSRF-Token', config.body.csrfToken)
                .set('X-Forwarded-For', `198.51.100.${10 + i}`)
                .send({ email: i % 2 === 0 ? 'Brute@Example.com' : 'brute@example.com' }))
        );
        const sendOk = parallelSends.filter((r) => r.status === 200);
        const sendLimited = parallelSends.filter((r) => r.status === 429);
        assert.equal(sendOk.length, 5, 'At most 5 OTP sends per hour per email');
        assert.equal(sendLimited.length, 3, 'Remaining 3 parallel OTP sends must be rejected with 429');
        assert.ok(sendLimited.every((r) => r.body.code === 'OTP_SEND_RATE_LIMITED'));

        // Issue 9: verify stored OTP doc has no plainCode and old code no longer works
        const storedOtp = stores.otps.get('brute@example.com');
        assert.ok(storedOtp);
        assert.equal(storedOtp.plainCode, undefined);
        assert.ok(sentCodes.length === 5);

        // Find a code that is definitely not the newest stored one
        const oldCode = sentCodes.find((c) => c !== sentCodes[sentCodes.length - 1]);
        if (oldCode) {
            await agent
                .post('/api/auth/verify-otp')
                .set('Origin', 'http://localhost:10000')
                .set('X-CSRF-Token', config.body.csrfToken)
                .set('X-Forwarded-For', '198.51.100.50')
                .send({ email: 'brute@example.com', code: oldCode })
                .expect(400);
        }

        // 2. Parallel verify-otp test on a fresh email: 12 concurrent wrong attempts -> 10 reach 400 OTP_INVALID, 2 hit 429 OTP_VERIFY_RATE_LIMITED
        await agent
            .post('/api/auth/send-otp')
            .set('Origin', 'http://localhost:10000')
            .set('X-CSRF-Token', config.body.csrfToken)
            .set('X-Forwarded-For', '198.51.100.60')
            .send({ email: 'verify-limit@example.com' })
            .expect(200);
        const latestCode = sentCodes[sentCodes.length - 1];
        const wrongCode = latestCode === '000000' ? '111111' : '000000';

        // Do 4 wrong guesses, resend code, do 6 more wrong guesses -> 10 total, then 11th must 429 even with correct code!
        for (let i = 0; i < 4; i++) {
            await agent
                .post('/api/auth/verify-otp')
                .set('Origin', 'http://localhost:10000')
                .set('X-CSRF-Token', config.body.csrfToken)
                .set('X-Forwarded-For', `198.51.100.${70 + i}`)
                .send({ email: 'verify-limit@example.com', code: wrongCode })
                .expect(400);
        }
        // Resend code must NOT reset the 24h verification attempt counter
        await agent
            .post('/api/auth/send-otp')
            .set('Origin', 'http://localhost:10000')
            .set('X-CSRF-Token', config.body.csrfToken)
            .set('X-Forwarded-For', '198.51.100.80')
            .send({ email: 'verify-limit@example.com' })
            .expect(200);
        const secondCode = sentCodes[sentCodes.length - 1];
        const wrongCode2 = secondCode === '000000' ? '111111' : '000000';

        const remainingBatch = await Promise.all(
            Array.from({ length: 8 }, (_, i) => agent
                .post('/api/auth/verify-otp')
                .set('Origin', 'http://localhost:10000')
                .set('X-CSRF-Token', config.body.csrfToken)
                .set('X-Forwarded-For', `198.51.100.${90 + i}`)
                .send({ email: 'verify-limit@example.com', code: wrongCode2 }))
        );
        const invalid400 = remainingBatch.filter((r) => r.status === 400);
        const blocked429 = remainingBatch.filter((r) => r.status === 429);
        assert.equal(invalid400.length, 6, 'Only 6 of the remaining attempts (4 + 6 = 10 total in 24h) should compare the OTP');
        assert.equal(blocked429.length, 2, '11th and 12th attempts must fail with 429 OTP_VERIFY_RATE_LIMITED');
        assert.ok(blocked429.every((r) => r.body.code === 'OTP_VERIFY_RATE_LIMITED'));

        // Even sending the exact valid code now must be blocked with 429 BEFORE comparison
        const blockedValid = await agent
            .post('/api/auth/verify-otp')
            .set('Origin', 'http://localhost:10000')
            .set('X-CSRF-Token', config.body.csrfToken)
            .set('X-Forwarded-For', '198.51.100.99')
            .send({ email: 'verify-limit@example.com', code: secondCode })
            .expect(429);
        assert.equal(blockedValid.body.code, 'OTP_VERIFY_RATE_LIMITED');
    } finally {
        mailModule.prototype.sendMail = origSendMail;
        User.findOne = originals.userFindOne;
        User.findOneAndUpdate = originals.userFindOneAndUpdate;
        Otp.findOneAndUpdate = originals.otpFindOneAndUpdate;
        Otp.deleteOne = originals.otpDeleteOne;
        Otp.findOneAndDelete = originals.otpFindOneAndDelete;
        OtpRateLimit.deleteOne = originals.rateDeleteOne;
        OtpRateLimit.findOneAndUpdate = originals.rateFindOneAndUpdate;
        Session.create = originals.sessionCreate;
        Session.find = originals.sessionFind;
    }
});

// ---------------------------------------------------------------------------
// Issue 3 & Issue 4: Timezone quota lock, atomic reservation, parallel requests,
// no refund on disconnect, refund on pre-output error, delete-account persistence
// ---------------------------------------------------------------------------
test('Issue 3 & 4: Quota enforces DEFAULT_TIME_ZONE, blocks parallel bursts, refunds only pre-output Gemini failures, and survives account deletion', async () => {
    const quotaStore = createInMemoryQuotaStore();
    const sessionId = new mongoose.Types.ObjectId();
    const conversationId = new mongoose.Types.ObjectId();
    const userId = 'quota-sec-test@example.com';
    const token = createAccessToken(userId, sessionId);

    const originals = {
        fakeAi: process.env.FAKE_AI_RESPONSES,
        maxMsgs: process.env.MAX_DAILY_MESSAGES,
        sessionFindOne: Session.collection.findOne,
        userFindOne: User.findOne,
        userFindOneAndUpdate: User.findOneAndUpdate,
        conversationFindOne: Conversation.findOne,
        conversationUpdateOne: Conversation.updateOne,
        messageCreate: Message.create,
        messageFind: Message.find,
        factFind: Fact.find,
        usageUpdateOne: UsageDaily.updateOne,
        quotaUpdateOne: QuotaUsage.updateOne,
        quotaFindOneAndUpdate: QuotaUsage.findOneAndUpdate,
        quotaFindOne: QuotaUsage.findOne,
        startSession: mongoose.startSession,
        msgDeleteMany: Message.deleteMany,
        convDeleteMany: Conversation.deleteMany,
        legacyDeleteMany: LegacyChat.deleteMany,
        factDeleteMany: Fact.deleteMany,
        remDeleteMany: Reminder.deleteMany,
        pushDeleteMany: PushSubscription.deleteMany,
        usageDeleteMany: UsageDaily.deleteMany,
        auditDeleteMany: AuditEvent.deleteMany,
        sessDeleteMany: Session.deleteMany,
        userDeleteOne: User.deleteOne,
        welcomeDeleteOne: WelcomeTrack.deleteOne,
        otpDeleteOne: Otp.deleteOne
    };

    process.env.FAKE_AI_RESPONSES = 'true';
    process.env.MAX_DAILY_MESSAGES = '3';
    Session.collection.findOne = async () => ({ _id: sessionId });
    User.findOne = () => ({ select: () => ({ lean: async () => ({ suspendedAt: null }) }) });
    User.findOneAndUpdate = () => ({ lean: async () => ({ settings: { memoryEnabled: false, persona: 'normal', responseLength: 'short', language: 'English' } }) });
    Conversation.findOne = async () => ({ _id: conversationId, userId, title: 'Quota test', isPinned: false });
    Conversation.updateOne = async () => ({ acknowledged: true });
    Message.create = async (payload) => ({ _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...payload });
    Message.find = () => ({ sort: () => ({ limit: () => ({ select: () => ({ lean: async () => [] }) }) }) });
    Fact.find = () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) });
    UsageDaily.updateOne = async () => ({ acknowledged: true });
    QuotaUsage.findOneAndUpdate = quotaStore.findOneAndUpdate;
    QuotaUsage.findOne = quotaStore.findOne;

    // Simulate duplicate-key race on the very first upsert
    let injectedDuplicateRace = false;
    QuotaUsage.updateOne = async (filter, update, options) => {
        if (!injectedDuplicateRace && options?.upsert) {
            injectedDuplicateRace = true;
            await quotaStore.updateOne(filter, update, options);
            const dup = new Error('E11000 duplicate key error');
            dup.code = 11000;
            throw dup;
        }
        return quotaStore.updateOne(filter, update, options);
    };

    try {
        const agent = request.agent(app);
        const config = await agent.get('/api/config').expect(200);
        const headers = {
            Origin: 'http://localhost:10000',
            Authorization: `Bearer ${token}`,
            'X-CSRF-Token': config.body.csrfToken
        };

        // 1. Pre-output Gemini failure (quota_error) refunds reservation
        process.env.FAKE_AI_RESPONSES = 'quota_error';
        await agent
            .post('/ask')
            .set(headers)
            .send({ conversationId: String(conversationId), question: 'Fail before output', attachments: [] })
            .expect(429);
        const afterFailureDoc = [...quotaStore.docs.values()][0];
        assert.equal(afterFailureDoc.messageCount, 0, 'Pre-output Gemini failure must refund quota');

        // 2. Parallel requests test: 6 parallel requests with MAX_DAILY_MESSAGES=3 -> exactly 3 succeed, 3 hit 429
        // Also alternates client timeZones to verify Issue 3 timezone bypass cannot grant extra quota
        process.env.FAKE_AI_RESPONSES = 'true';
        const timeZones = ['Pacific/Kiritimati', 'Etc/GMT+12', 'America/New_York', 'Pacific/Kiritimati', 'Etc/GMT+12', 'Asia/Kolkata'];
        const parallelResults = await Promise.all(
            timeZones.map((tz, i) => agent
                .post('/ask')
                .set(headers)
                .send({ conversationId: String(conversationId), question: `Burst ${i}`, timeZone: tz, attachments: [] }))
        );
        const okCount = parallelResults.filter((r) => r.status === 200).length;
        const limitCount = parallelResults.filter((r) => r.status === 429 && r.body.code === 'DAILY_MESSAGE_LIMIT').length;
        assert.equal(okCount, 3, 'Exactly MAX_DAILY_MESSAGES parallel requests should succeed');
        assert.equal(limitCount, 3, 'Excess parallel requests must be rejected with 429 DAILY_MESSAGE_LIMIT');

        // Issue 3: recorded dateKey must use server DEFAULT_TIME_ZONE (Asia/Kolkata), not client timezone,
        // and Issue 4: userKey must be HMAC (not raw email)
        const expectedDateKey = dateKeyForTimeZone(process.env.DEFAULT_TIME_ZONE || 'Asia/Kolkata');
        assert.equal(quotaStore.docs.size, 1);
        const [storedEntry] = [...quotaStore.docs.values()];
        assert.equal(storedEntry.dateKey, expectedDateKey);
        assert.notEqual(storedEntry.userKey, userId);
        assert.match(storedEntry.userKey, /^[a-f0-9]{64}$/);

        // 3. Account deletion must NOT reset QuotaUsage
        mongoose.startSession = async () => ({
            withTransaction: async (fn) => fn(),
            endSession: async () => {}
        });
        Message.deleteMany = async () => ({});
        Conversation.deleteMany = async () => ({});
        LegacyChat.deleteMany = async () => ({});
        Fact.deleteMany = async () => ({});
        Reminder.deleteMany = async () => ({});
        PushSubscription.deleteMany = async () => ({});
        UsageDaily.deleteMany = async () => ({});
        AuditEvent.deleteMany = async () => ({});
        Session.deleteMany = async () => ({});
        User.deleteOne = async () => ({});
        WelcomeTrack.deleteOne = async () => ({});
        Otp.deleteOne = async () => ({});

        await agent.post('/api/user/delete').set(headers).expect(200);
        const afterDelete = await agent
            .post('/ask')
            .set(headers)
            .send({ conversationId: String(conversationId), question: 'Post-delete bypass attempt', attachments: [] })
            .expect(429);
        assert.equal(afterDelete.body.code, 'DAILY_MESSAGE_LIMIT');
    } finally {
        if (originals.fakeAi === undefined) delete process.env.FAKE_AI_RESPONSES;
        else process.env.FAKE_AI_RESPONSES = originals.fakeAi;
        if (originals.maxMsgs === undefined) delete process.env.MAX_DAILY_MESSAGES;
        else process.env.MAX_DAILY_MESSAGES = originals.maxMsgs;
        Session.collection.findOne = originals.sessionFindOne;
        User.findOne = originals.userFindOne;
        User.findOneAndUpdate = originals.userFindOneAndUpdate;
        Conversation.findOne = originals.conversationFindOne;
        Conversation.updateOne = originals.conversationUpdateOne;
        Message.create = originals.messageCreate;
        Message.find = originals.messageFind;
        Fact.find = originals.factFind;
        UsageDaily.updateOne = originals.usageUpdateOne;
        QuotaUsage.updateOne = originals.quotaUpdateOne;
        QuotaUsage.findOneAndUpdate = originals.quotaFindOneAndUpdate;
        QuotaUsage.findOne = originals.quotaFindOne;
        mongoose.startSession = originals.startSession;
        Message.deleteMany = originals.msgDeleteMany;
        Conversation.deleteMany = originals.convDeleteMany;
        LegacyChat.deleteMany = originals.legacyDeleteMany;
        Fact.deleteMany = originals.factDeleteMany;
        Reminder.deleteMany = originals.remDeleteMany;
        PushSubscription.deleteMany = originals.pushDeleteMany;
        UsageDaily.deleteMany = originals.usageDeleteMany;
        AuditEvent.deleteMany = originals.auditDeleteMany;
        Session.deleteMany = originals.sessDeleteMany;
        User.deleteOne = originals.userDeleteOne;
        WelcomeTrack.deleteOne = originals.welcomeDeleteOne;
        Otp.deleteOne = originals.otpDeleteOne;
    }
});

test('Issue 4 (stream disconnect): aborted /api/ask/stream does not refund reserved quota', async () => {
    const quotaStore = createInMemoryQuotaStore();
    const sessionId = new mongoose.Types.ObjectId();
    const conversationId = new mongoose.Types.ObjectId();
    const userId = 'stream-abort-test@example.com';
    const token = createAccessToken(userId, sessionId);

    const originals = {
        fakeAi: process.env.FAKE_AI_RESPONSES,
        sessionFindOne: Session.collection.findOne,
        userFindOne: User.findOne,
        userFindOneAndUpdate: User.findOneAndUpdate,
        conversationFindOne: Conversation.findOne,
        conversationUpdateOne: Conversation.updateOne,
        messageFind: Message.find,
        messageCreate: Message.create,
        factFind: Fact.find,
        usageUpdateOne: UsageDaily.updateOne,
        quotaUpdateOne: QuotaUsage.updateOne,
        quotaFindOneAndUpdate: QuotaUsage.findOneAndUpdate,
        quotaFindOne: QuotaUsage.findOne
    };

    let usageIncremented = 0;
    process.env.FAKE_AI_RESPONSES = 'slow_stream';
    Session.collection.findOne = async () => ({ _id: sessionId });
    User.findOne = () => ({ select: () => ({ lean: async () => ({ suspendedAt: null }) }) });
    User.findOneAndUpdate = () => ({ lean: async () => ({ settings: { memoryEnabled: false } }) });
    Conversation.findOne = async () => ({ _id: conversationId, userId, title: 'Stream abort', isPinned: false });
    Conversation.updateOne = async () => ({ acknowledged: true });
    Message.create = async (payload) => ({ _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...payload });
    Message.find = () => ({ sort: () => ({ limit: () => ({ select: () => ({ lean: async () => [] }) }) }) });
    Fact.find = () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) });
    UsageDaily.updateOne = async () => { usageIncremented += 1; return { acknowledged: true }; };
    QuotaUsage.updateOne = quotaStore.updateOne;
    QuotaUsage.findOneAndUpdate = quotaStore.findOneAndUpdate;
    QuotaUsage.findOne = quotaStore.findOne;

    const http = require('node:http');
    const server = app.listen(0);
    try {
        const port = server.address().port;
        // Fetch CSRF cookie + token first
        const cfgRes = await new Promise((resolve, reject) => {
            http.get(`http://127.0.0.1:${port}/api/config`, (res) => {
                let raw = '';
                res.on('data', (c) => { raw += c; });
                res.on('end', () => resolve({ body: JSON.parse(raw), cookies: res.headers['set-cookie'] }));
            }).on('error', reject);
        });
        const cookieHeader = cfgRes.cookies.map((c) => c.split(';')[0]).join('; ');

        await new Promise((resolve) => {
            const payload = JSON.stringify({ conversationId: String(conversationId), question: 'Abort me mid-stream', attachments: [] });
            const req = http.request({
                hostname: '127.0.0.1',
                port,
                path: '/api/ask/stream',
                method: 'POST',
                headers: {
                    Origin: 'http://localhost:10000',
                    Cookie: cookieHeader,
                    Authorization: `Bearer ${token}`,
                    'X-CSRF-Token': cfgRes.body.csrfToken,
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(payload)
                }
            }, (res) => {
                res.once('data', () => {
                    req.destroy();
                    setTimeout(resolve, 200);
                });
            });
            req.on('error', () => {});
            req.write(payload);
            req.end();
        });

        const [storedEntry] = [...quotaStore.docs.values()];
        assert.equal(storedEntry?.messageCount, 1, 'Client disconnect must NOT refund reserved quota');
        assert.equal(usageIncremented, 0, 'Aborted stream must be cancelled before UsageDaily completion');

        // Also verify mid-stream Gemini failure AFTER producing partial output does NOT refund quota
        process.env.FAKE_AI_RESPONSES = 'mid_stream_error';
        const agent = request.agent(app);
        const cfg2 = await agent.get('/api/config').expect(200);
        const midErr = await agent
            .post('/api/ask/stream')
            .set('Origin', 'http://localhost:10000')
            .set('Authorization', `Bearer ${token}`)
            .set('X-CSRF-Token', cfg2.body.csrfToken)
            .send({ conversationId: String(conversationId), question: 'Fail mid-stream', attachments: [] })
            .expect(200);
        assert.match(midErr.text, /event: delta/);
        assert.match(midErr.text, /event: error/);
        const [afterMidErr] = [...quotaStore.docs.values()];
        assert.equal(afterMidErr?.messageCount, 2, 'Mid-stream failure after partial output must NOT refund quota');
    } finally {
        await new Promise((r) => server.close(r));
        if (originals.fakeAi === undefined) delete process.env.FAKE_AI_RESPONSES;
        else process.env.FAKE_AI_RESPONSES = originals.fakeAi;
        Session.collection.findOne = originals.sessionFindOne;
        User.findOne = originals.userFindOne;
        User.findOneAndUpdate = originals.userFindOneAndUpdate;
        Conversation.findOne = originals.conversationFindOne;
        Conversation.updateOne = originals.conversationUpdateOne;
        Message.find = originals.messageFind;
        Message.create = originals.messageCreate;
        Fact.find = originals.factFind;
        UsageDaily.updateOne = originals.usageUpdateOne;
        QuotaUsage.updateOne = originals.quotaUpdateOne;
        QuotaUsage.findOneAndUpdate = originals.quotaFindOneAndUpdate;
        QuotaUsage.findOne = originals.quotaFindOne;
    }
});

// ---------------------------------------------------------------------------
// Issue 5: Daily quotas on /api/journal/generate, /api/reminders/parse, /api/tts + frontend 429
// ---------------------------------------------------------------------------
test('Issue 5: AI utility routes (30/day) and TTS (300/day) enforce separate configurable daily quotas and frontend handles DAILY_TTS_LIMIT', async () => {
    const quotaStore = createInMemoryQuotaStore();
    const sessionId = new mongoose.Types.ObjectId();
    const userId = 'utility-tts-test@example.com';
    const token = createAccessToken(userId, sessionId);

    const originals = {
        fakeAi: process.env.FAKE_AI_RESPONSES,
        maxUtil: process.env.MAX_DAILY_UTILITIES,
        maxTts: process.env.MAX_DAILY_TTS,
        sessionFindOne: Session.collection.findOne,
        userFindOne: User.findOne,
        userFindOneAndUpdate: User.findOneAndUpdate,
        messageFind: Message.find,
        quotaUpdateOne: QuotaUsage.updateOne,
        quotaFindOneAndUpdate: QuotaUsage.findOneAndUpdate,
        quotaFindOne: QuotaUsage.findOne
    };

    process.env.FAKE_AI_RESPONSES = 'true';
    process.env.MAX_DAILY_UTILITIES = '2';
    process.env.MAX_DAILY_TTS = '2';
    Session.collection.findOne = async () => ({ _id: sessionId });
    User.findOne = () => ({ select: () => ({ lean: async () => ({ suspendedAt: null }) }) });
    User.findOneAndUpdate = () => ({ lean: async () => ({ settings: { journalEnabled: true } }) });
    Message.find = () => ({ sort: () => ({ limit: () => ({ select: () => ({ lean: async () => [{ role: 'user', content: 'Hello', createdAt: new Date() }] }) }) }) });
    QuotaUsage.updateOne = quotaStore.updateOne;
    QuotaUsage.findOneAndUpdate = quotaStore.findOneAndUpdate;
    QuotaUsage.findOne = quotaStore.findOne;

    try {
        const agent = request.agent(app);
        const config = await agent.get('/api/config').expect(200);
        const headers = {
            Origin: 'http://localhost:10000',
            Authorization: `Bearer ${token}`,
            'X-CSRF-Token': config.body.csrfToken
        };

        // Pre-output Gemini error on TTS must refund its reserved slot
        process.env.FAKE_AI_RESPONSES = 'quota_error';
        await agent.post('/api/tts').set(headers).send({ text: 'Refund test.' }).expect(429);
        const [quotaAfterTtsErr] = [...quotaStore.docs.values()];
        assert.equal(quotaAfterTtsErr.ttsCount, 0, 'Pre-output TTS failure must refund ttsCount');

        // 1 journal + 1 reminder parse succeed (limit=2), 3rd utility request gets 429 DAILY_UTILITY_LIMIT
        process.env.FAKE_AI_RESPONSES = 'true';
        await agent.post('/api/journal/generate').set(headers).send({ period: 'daily' }).expect(200);
        await agent.post('/api/reminders/parse').set(headers).send({ text: 'Call mom tomorrow at 6pm' }).expect(200);
        const thirdUtil = await agent.post('/api/reminders/parse').set(headers).send({ text: 'Meeting Friday' }).expect(429);
        assert.equal(thirdUtil.body.code, 'DAILY_UTILITY_LIMIT');

        // TTS uses its own separate counter: 2 succeed, 3rd gets 429 DAILY_TTS_LIMIT
        await agent.post('/api/tts').set(headers).send({ text: 'One.' }).expect(200);
        await agent.post('/api/tts').set(headers).send({ text: 'Two.' }).expect(200);
        const thirdTts = await agent.post('/api/tts').set(headers).send({ text: 'Three.' }).expect(429);
        assert.equal(thirdTts.body.code, 'DAILY_TTS_LIMIT');

        // Frontend streaming TTS pipeline handles 429 DAILY_TTS_LIMIT cleanly (single toast, stops further requests)
        const vm = require('node:vm');
        const scriptSource = fs.readFileSync(path.join(__dirname, '../../public/script.js'), 'utf8');
        const extractFn = (name) => {
            let start = scriptSource.indexOf(`async function ${name}(`);
            if (start === -1) start = scriptSource.indexOf(`function ${name}(`);
            assert.notEqual(start, -1, `${name} must exist in script.js`);
            const bodyStart = scriptSource.indexOf('{', start);
            let depth = 0;
            for (let idx = bodyStart; idx < scriptSource.length; idx += 1) {
                if (scriptSource[idx] === '{') depth += 1;
                if (scriptSource[idx] === '}') depth -= 1;
                if (depth === 0) return scriptSource.slice(start, idx + 1);
            }
            throw new Error(`Unclosed ${name}`);
        };
        const toasts = [];
        let fetchCalls = 0;
        const ctx = {
            baseUrl: '',
            authToken: 'tok',
            speechSessionId: 1,
            ttsQuotaToastShown: false,
            ttsFailureToastShown: false,
            currentTtsAudio: null,
            userSettings: { handsFree: false },
            isListening: false,
            isMonikaBusy: false,
            Headers: globalThis.Headers,
            Promise,
            setTimeout,
            cleanMoodTags: (t) => String(t || '').trim(),
            mutationHeaders: (h) => h,
            parseJsonSafely: async (r) => r.json(),
            showToast: (msg, type) => toasts.push({ msg, type }),
            fetch: async () => {
                fetchCalls += 1;
                return {
                    ok: false,
                    status: 429,
                    json: async () => ({ error: 'Daily AI voice limit reached.', code: 'DAILY_TTS_LIMIT' })
                };
            }
        };
        vm.runInNewContext(`
            ${extractFn('splitIntoSpeechChunks')}
            ${extractFn('fetchTtsAudioUrl')}
            ${extractFn('notifyTtsRateLimit')}
            ${extractFn('createStreamingSpeechPipeline')}
            this.createPipeline = createStreamingSpeechPipeline;
        `, ctx);
        const pipeline = ctx.createPipeline();
        pipeline.feed('First sentence is long enough here. Second sentence is also long enough. Third sentence arrives.');
        await new Promise((r) => setTimeout(r, 30));
        await pipeline.flush('First sentence is long enough here. Second sentence is also long enough. Third sentence arrives. Final chunk.');
        assert.equal(toasts.length, 1, 'Must show only a single toast for DAILY_TTS_LIMIT');
        assert.match(toasts[0].msg, /Daily AI voice limit reached/);
        assert.equal(fetchCalls, 2, 'Must stop dispatching further TTS chunks after 429 quotaExhausted');
    } finally {
        if (originals.fakeAi === undefined) delete process.env.FAKE_AI_RESPONSES;
        else process.env.FAKE_AI_RESPONSES = originals.fakeAi;
        if (originals.maxUtil === undefined) delete process.env.MAX_DAILY_UTILITIES;
        else process.env.MAX_DAILY_UTILITIES = originals.maxUtil;
        if (originals.maxTts === undefined) delete process.env.MAX_DAILY_TTS;
        else process.env.MAX_DAILY_TTS = originals.maxTts;
        Session.collection.findOne = originals.sessionFindOne;
        User.findOne = originals.userFindOne;
        User.findOneAndUpdate = originals.userFindOneAndUpdate;
        Message.find = originals.messageFind;
        QuotaUsage.updateOne = originals.quotaUpdateOne;
        QuotaUsage.findOneAndUpdate = originals.quotaFindOneAndUpdate;
        QuotaUsage.findOne = originals.quotaFindOne;
    }
});

// ---------------------------------------------------------------------------
// Issue 6: Rate-limit AuditEvent written once per limiter/key/window; never on health
// ---------------------------------------------------------------------------
test('Issue 6: rate-limiter writes AuditEvent only on first blocked request per key/window and never on health endpoints', async () => {
    const auditEvents = [];
    const sessionId = new mongoose.Types.ObjectId();
    const userId = 'ratelimit-audit-test@example.com';
    const token = createAccessToken(userId, sessionId);

    const originals = {
        auditCreate: AuditEvent.create,
        sessionFindOne: Session.collection.findOne,
        userFindOne: User.findOne
    };

    AuditEvent.create = async (doc) => {
        auditEvents.push(doc);
        return doc;
    };
    Session.collection.findOne = async () => ({ _id: sessionId });
    User.findOne = () => ({ select: () => ({ lean: async () => ({ suspendedAt: null }) }) });

    try {
        // Flood health endpoint from dedicated IP (limit is 120/min) -> 5 blocked, 0 AuditEvents
        const healthIp = '203.0.113.200';
        for (let i = 0; i < 120; i++) {
            await request(app).get('/api/health').set('X-Forwarded-For', healthIp).expect(200);
        }
        for (let i = 0; i < 5; i++) {
            await request(app).get('/api/health').set('X-Forwarded-For', healthIp).expect(429);
        }
        assert.equal(auditEvents.filter((e) => e.action === 'rate_limit.health').length, 0, 'healthLimiter must never write AuditEvent');

        // Flood pushSubscribeLimiter (limit is 5/15m) -> requests 6..9 return 429, only ONE AuditEvent written
        const agent = request.agent(app);
        const config = await agent.get('/api/config').expect(200);
        for (let i = 0; i < 5; i++) {
            // Invalid body triggers 400 after limiter increments (which still counts toward limiter hits)
            await agent
                .post('/api/push/subscribe')
                .set('Origin', 'http://localhost:10000')
                .set('Authorization', `Bearer ${token}`)
                .set('X-CSRF-Token', config.body.csrfToken)
                .send({})
                .expect(400);
        }
        for (let i = 0; i < 4; i++) {
            await agent
                .post('/api/push/subscribe')
                .set('Origin', 'http://localhost:10000')
                .set('Authorization', `Bearer ${token}`)
                .set('X-CSRF-Token', config.body.csrfToken)
                .send({})
                .expect(429);
        }
        const pushBlockedAudits = auditEvents.filter((e) => e.action === 'rate_limit.push_subscribe');
        assert.equal(pushBlockedAudits.length, 1, 'Must log AuditEvent only on the first blocked request in the window');
    } finally {
        AuditEvent.create = originals.auditCreate;
        Session.collection.findOne = originals.sessionFindOne;
        User.findOne = originals.userFindOne;
    }
});

// ---------------------------------------------------------------------------
// Issue 7: Default 100kb limit, 24mb only after auth+rate-limit on /ask and /api/ask/stream (incl. case/trailing slash), returns 413
// ---------------------------------------------------------------------------
test('Issue 7: 100kb default limit, 24mb only post-auth on /ask and /api/ask/stream variants with X-CSRF-Token, and 413 on oversized bodies', async () => {
    const sessionId = new mongoose.Types.ObjectId();
    const token = createAccessToken('body-limit@example.com', sessionId);
    const originals = {
        sessionFindOne: Session.collection.findOne,
        userFindOne: User.findOne
    };
    Session.collection.findOne = async () => ({ _id: sessionId });
    User.findOne = () => ({ select: () => ({ lean: async () => ({ suspendedAt: null }) }) });

    try {
        const agent = request.agent(app);
        const config = await agent.get('/api/config').expect(200);

        // 1. Standard route rejects >100kb JSON with 413 (not 500)
        const over100kb = JSON.stringify({ fact: 'x'.repeat(150 * 1024) });
        const stdRes = await agent
            .post('/api/memories')
            .set('Origin', 'http://localhost:10000')
            .set('X-CSRF-Token', config.body.csrfToken)
            .set('Content-Type', 'application/json')
            .send(over100kb)
            .expect(413);
        assert.equal(stdRes.body.code, 'PAYLOAD_TOO_LARGE');

        // 2. Unauthenticated >100kb requests to /ask and /api/ask/stream (case + trailing slash) bypass global 100kb parser and hit 401 before 24mb parser
        for (const variant of ['/ask', '/ASK/', '/api/ask/stream', '/API/Ask/Stream/']) {
            await agent
                .post(variant)
                .set('Origin', 'http://localhost:10000')
                .set('X-CSRF-Token', config.body.csrfToken)
                .set('Content-Type', 'application/json')
                .send(over100kb)
                .expect(401);
        }

        // 3. Authenticated >100kb (<24mb) requests to /ASK/ and /API/Ask/Stream/ pass CSRF via X-CSRF-Token and reach validation (400, not 413 or 403)
        for (const variant of ['/ASK/', '/API/Ask/Stream/']) {
            const parsedRes = await agent
                .post(variant)
                .set('Origin', 'http://localhost:10000')
                .set('Authorization', `Bearer ${token}`)
                .set('X-CSRF-Token', config.body.csrfToken)
                .set('Content-Type', 'application/json')
                .send(JSON.stringify({ question: '', extraPadding: 'x'.repeat(200 * 1024), attachments: [] }))
                .expect(400);
            assert.equal(parsedRes.body.code, 'INVALID_PAYLOAD');
        }

        // 4. Authenticated >24mb body on /ask returns 413 PAYLOAD_TOO_LARGE (not 500)
        const over24mb = `{"question":"${'x'.repeat(25 * 1024 * 1024)}"}`;
        const tooBig = await agent
            .post('/ask')
            .set('Origin', 'http://localhost:10000')
            .set('Authorization', `Bearer ${token}`)
            .set('X-CSRF-Token', config.body.csrfToken)
            .set('Content-Type', 'application/json')
            .send(over24mb)
            .expect(413);
        assert.equal(tooBig.body.code, 'PAYLOAD_TOO_LARGE');
    } finally {
        Session.collection.findOne = originals.sessionFindOne;
        User.findOne = originals.userFindOne;
    }
});

// ---------------------------------------------------------------------------
// Issue 8: Push subscription SSRF allowlist validation & delivery-time re-check
// ---------------------------------------------------------------------------
test('Issue 8: push subscriptions accept only allowlisted HTTPS services and delete invalid stored subscriptions before sending', async () => {
    const validEndpoints = [
        'https://fcm.googleapis.com/fcm/send/token123',
        'https://updates.push.services.mozilla.com/wpush/v2/token123',
        'https://wns2-bl2p.notify.windows.com/w/?token=abc',
        'https://web.push.apple.com/QToken123'
    ];
    for (const endpoint of validEndpoints) {
        assert.equal(isValidPushEndpoint(endpoint), true, `Must allow ${endpoint}`);
        assert.doesNotThrow(() => validators.pushSubscription.parse({
            endpoint,
            keys: { p256dh: 'key', auth: 'auth' }
        }));
    }

    const invalidEndpoints = [
        'http://fcm.googleapis.com/fcm/send/token123',
        'https://fcm.googleapis.com:8443/fcm/send/token123',
        'https://fcm.googleapis.com:443/fcm/send/token123',
        'https://user:pass@fcm.googleapis.com/fcm/send/token123',
        'https://@fcm.googleapis.com/fcm/send/token123',
        'https://127.0.0.1/fcm/send/token123',
        'https://169.254.169.254/latest/meta-data',
        'https://[::1]/token123',
        'https://fcm.googleapis.com.evil.com/token123',
        'https://evil-fcm.googleapis.com/token123',
        'https://push.services.mozilla.com/wpush/v2/token123',
        'https://evilpush.services.mozilla.com/wpush/v2/token123',
        'https://notify.windows.com/w/?token=abc',
        'https://sub.web.push.apple.com/token123'
    ];
    for (const endpoint of invalidEndpoints) {
        assert.equal(isValidPushEndpoint(endpoint), false, `Must reject ${endpoint}`);
        assert.throws(() => validators.pushSubscription.parse({
            endpoint,
            keys: { p256dh: 'key', auth: 'auth' }
        }));
    }

    // Delivery-time check deletes invalid stored subscription without calling webPush.sendNotification
    const subId = new mongoose.Types.ObjectId();
    const deletedIds = [];
    let sendNotificationCalls = 0;
    const originals = {
        pushFind: PushSubscription.find,
        pushDeleteOne: PushSubscription.deleteOne,
        sendNotification: webPush.sendNotification
    };

    PushSubscription.find = () => ({
        lean: async () => [{
            _id: subId,
            userId: 'victim@example.com',
            endpoint: 'http://169.254.169.254/latest/meta-data',
            keys: { p256dh: 'k', auth: 'a' }
        }]
    });
    PushSubscription.deleteOne = async (filter) => {
        deletedIds.push(String(filter._id));
        return { deletedCount: 1 };
    };
    webPush.sendNotification = async () => {
        sendNotificationCalls += 1;
    };

    try {
        const fakeReminder = {
            _id: new mongoose.Types.ObjectId(),
            userId: 'victim@example.com',
            text: 'Check security',
            deliveryAttempts: 0,
            recurrence: 'none',
            save: async () => {}
        };
        await deliverReminder(fakeReminder);
        assert.equal(sendNotificationCalls, 0, 'Must never send push notification to invalid endpoint');
        assert.deepEqual(deletedIds, [String(subId)], 'Must delete invalid stored subscription');

        // Also verify POST /api/push/subscribe rejects SSRF endpoints with 400
        const agent = request.agent(app);
        const config = await agent.get('/api/config').expect(200);
        const subToken = createAccessToken('push-sub@example.com', new mongoose.Types.ObjectId());
        const origSess = Session.collection.findOne;
        const origUser = User.findOne;
        Session.collection.findOne = async () => ({ _id: new mongoose.Types.ObjectId() });
        User.findOne = () => ({ select: () => ({ lean: async () => ({ suspendedAt: null }) }) });
        try {
            const badSub = await agent
                .post('/api/push/subscribe')
                .set('Origin', 'http://localhost:10000')
                .set('Authorization', `Bearer ${subToken}`)
                .set('X-CSRF-Token', config.body.csrfToken)
                .send({ endpoint: 'http://127.0.0.1:8080/hook', keys: { p256dh: 'k', auth: 'a' } })
                .expect(400);
            assert.equal(badSub.body.code, 'INVALID_PAYLOAD');
        } finally {
            Session.collection.findOne = origSess;
            User.findOne = origUser;
        }
    } finally {
        PushSubscription.find = originals.pushFind;
        PushSubscription.deleteOne = originals.pushDeleteOne;
        webPush.sendNotification = originals.sendNotification;
    }
});
