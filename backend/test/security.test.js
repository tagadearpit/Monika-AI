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

const serverExports = require('../server');
const { app, deliverReminder } = serverExports;
const models = require('../models');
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
} = models;
const utils = require('../utils');
const { isValidPushEndpoint, dateKeyForTimeZone } = utils;
const validators = require('../validation');

function createAccessToken(userId, sessionId) {
    return jwt.sign(
        { sub: userId, sid: String(sessionId), type: 'access' },
        process.env.JWT_SECRET,
        { algorithm: 'HS256', expiresIn: 900, issuer: 'monika-ai', audience: 'monika-web' }
    );
}

// Minimal atomic in-memory Mongo-like store for QuotaUsage & UsageDaily without a DB server
function createInMemoryQuotaStore(keyField = 'userKey', readDelayMs = 0) {
    const docs = new Map();
    const keyFor = (id, dateKey) => `${id}::${dateKey}`;

    return {
        docs,
        async updateOne(filter, update, options = {}) {
            const id = filter[keyField];
            const k = keyFor(id, filter.dateKey);
            let doc = docs.get(k);
            if (!doc) {
                if (!options.upsert) return { acknowledged: true, modifiedCount: 0, upsertedCount: 0 };
                doc = { ...(update.$setOnInsert || {}), [keyField]: id, dateKey: filter.dateKey };
                docs.set(k, doc);
            }
            if (doc && (
                (filter.messageCount?.$gt !== undefined && !(doc.messageCount > filter.messageCount.$gt))
                || (filter.imageCount?.$gte !== undefined && !(doc.imageCount >= filter.imageCount.$gte))
                || (filter.utilityCount?.$gt !== undefined && !(doc.utilityCount > filter.utilityCount.$gt))
                || (filter.ttsCount?.$gt !== undefined && !(doc.ttsCount > filter.ttsCount.$gt))
            )) {
                return { acknowledged: true, modifiedCount: 0, upsertedCount: 0 };
            }
            if (update.$set) Object.assign(doc, update.$set);
            if (update.$inc) {
                for (const [field, delta] of Object.entries(update.$inc)) {
                    doc[field] = (doc[field] || 0) + delta;
                }
            }
            return { acknowledged: true, modifiedCount: 1, upsertedCount: doc ? 1 : 0 };
        },
        async findOneAndUpdate(filter, update) {
            const id = filter[keyField];
            const k = keyFor(id, filter.dateKey);
            const doc = docs.get(k);
            if (!doc) return null;
            if (filter.messageCount?.$lt !== undefined && !((doc.messageCount || 0) < filter.messageCount.$lt)) return null;
            if (filter.imageCount?.$lte !== undefined && !((doc.imageCount || 0) <= filter.imageCount.$lte)) return null;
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
        findOne(filter) {
            const read = async () => {
                if (readDelayMs > 0) await new Promise((r) => setTimeout(r, readDelayMs));
                const id = filter[keyField];
                const doc = docs.get(keyFor(id, filter.dateKey));
                return doc ? { ...doc } : null;
            };
            const promise = read();
            return {
                lean: () => promise,
                then: (resolve, reject) => promise.then(resolve, reject)
            };
        },
        async deleteMany(filter = {}) {
            const target = filter[keyField];
            let deleted = 0;
            for (const [k, v] of docs.entries()) {
                if (!target || v[keyField] === target) {
                    docs.delete(k);
                    deleted += 1;
                }
            }
            return { deletedCount: deleted };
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
            findOne(filter) {
                const doc = otps.get(filter.email);
                const val = doc ? { ...doc } : null;
                return {
                    select: async () => val,
                    lean: async () => val,
                    then: (resolve, reject) => Promise.resolve(val).then(resolve, reject)
                };
            },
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
    const mailModule = require('nodemailer/lib/mailer');
    const originals = {
        userFindOne: User.findOne,
        userFindOneAndUpdate: User.findOneAndUpdate,
        sessionCreate: Session.create,
        sessionFind: Session.find,
        auditCreate: AuditEvent.create,
        sendMail: mailModule.prototype.sendMail
    };
    User.findOne = () => ({ select: () => ({ lean: async () => ({ suspendedAt: null }) }) });
    User.findOneAndUpdate = () => ({ lean: async () => ({ settings: {} }) });
    Session.create = async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc });
    Session.find = () => ({ sort: () => ({ skip: () => ({ select: () => ({ lean: async () => [] }) }) }) });
    AuditEvent.create = async (doc) => doc;
    mailModule.prototype.sendMail = async () => ({ messageId: 'stub-id' });

    try {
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

        const serverSource = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
        assert.doesNotMatch(serverSource, /\bauthenticateLegacyToken\b/);
    } finally {
        User.findOne = originals.userFindOne;
        User.findOneAndUpdate = originals.userFindOneAndUpdate;
        Session.create = originals.sessionCreate;
        Session.find = originals.sessionFind;
        AuditEvent.create = originals.auditCreate;
        mailModule.prototype.sendMail = originals.sendMail;
    }
});

// ---------------------------------------------------------------------------
// Issue 2 (send): Per-email 5/hr send limit holds across distinct IPs & bursts
// ---------------------------------------------------------------------------
test('Issue 2 (send): POST /api/auth/send-otp enforces 5/hr per normalized email across distinct IPs and parallel requests with OTP_SEND_RATE_LIMITED', async () => {
    const stores = createInMemoryOtpStores();
    const sentCodes = [];

    const originals = {
        userFindOne: User.findOne,
        otpFindOne: Otp.findOne,
        otpFindOneAndUpdate: Otp.findOneAndUpdate,
        rateDeleteOne: OtpRateLimit?.deleteOne,
        rateFindOneAndUpdate: OtpRateLimit?.findOneAndUpdate,
        auditCreate: AuditEvent.create
    };

    const mailModule = require('nodemailer/lib/mailer');
    const origSendMail = mailModule.prototype.sendMail;
    mailModule.prototype.sendMail = async (opts) => {
        const m = String(opts.text || '').match(/\b(\d{6})\b/);
        if (m) sentCodes.push(m[1]);
        return { messageId: 'stub-id' };
    };

    User.findOne = () => ({ select: () => ({ lean: async () => ({ suspendedAt: null }) }) });
    Otp.findOne = stores.OtpModel.findOne;
    Otp.findOneAndUpdate = stores.OtpModel.findOneAndUpdate;
    AuditEvent.create = async (doc) => doc;
    if (OtpRateLimit) {
        OtpRateLimit.deleteOne = stores.OtpRateLimitModel.deleteOne;
        OtpRateLimit.findOneAndUpdate = stores.OtpRateLimitModel.findOneAndUpdate;
    }

    try {
        const agent = request.agent(app);
        const config = await agent.get('/api/config').expect(200);

        // 8 concurrent sends from 8 DIFFERENT IPs for the same normalized email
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
        assert.equal(sentCodes.length, 5);
    } finally {
        mailModule.prototype.sendMail = origSendMail;
        User.findOne = originals.userFindOne;
        Otp.findOne = originals.otpFindOne;
        Otp.findOneAndUpdate = originals.otpFindOneAndUpdate;
        AuditEvent.create = originals.auditCreate;
        if (OtpRateLimit) {
            OtpRateLimit.deleteOne = originals.rateDeleteOne;
            OtpRateLimit.findOneAndUpdate = originals.rateFindOneAndUpdate;
        }
    }
});

// ---------------------------------------------------------------------------
// Issue 2 (verify): Per-email 10/24h verify limit persists across resends & distinct IPs
// ---------------------------------------------------------------------------
test('Issue 2 (verify): POST /api/auth/verify-otp enforces 10/24h per email across resends, parallel bursts, and distinct IPs with OTP_VERIFY_RATE_LIMITED', async () => {
    const stores = createInMemoryOtpStores();
    const sentCodes = [];

    const originals = {
        userFindOne: User.findOne,
        userFindOneAndUpdate: User.findOneAndUpdate,
        otpFindOne: Otp.findOne,
        otpFindOneAndUpdate: Otp.findOneAndUpdate,
        otpDeleteOne: Otp.deleteOne,
        otpFindOneAndDelete: Otp.findOneAndDelete,
        rateDeleteOne: OtpRateLimit?.deleteOne,
        rateFindOneAndUpdate: OtpRateLimit?.findOneAndUpdate,
        sessionCreate: Session.create,
        sessionFind: Session.find,
        auditCreate: AuditEvent.create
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
    Otp.findOne = stores.OtpModel.findOne;
    Otp.findOneAndUpdate = stores.OtpModel.findOneAndUpdate;
    Otp.deleteOne = stores.OtpModel.deleteOne;
    Otp.findOneAndDelete = stores.OtpModel.findOneAndDelete;
    Session.create = async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc });
    Session.find = () => ({ sort: () => ({ skip: () => ({ select: () => ({ lean: async () => [] }) }) }) });
    AuditEvent.create = async (doc) => doc;
    if (OtpRateLimit) {
        OtpRateLimit.deleteOne = stores.OtpRateLimitModel.deleteOne;
        OtpRateLimit.findOneAndUpdate = stores.OtpRateLimitModel.findOneAndUpdate;
    }

    try {
        const agent = request.agent(app);
        const config = await agent.get('/api/config').expect(200);

        await agent
            .post('/api/auth/send-otp')
            .set('Origin', 'http://localhost:10000')
            .set('X-CSRF-Token', config.body.csrfToken)
            .set('X-Forwarded-For', '198.51.100.60')
            .send({ email: 'verify-limit@example.com' })
            .expect(200);
        const firstCode = sentCodes[sentCodes.length - 1];
        const wrongCode = firstCode === '000000' ? '111111' : '000000';

        // 4 wrong attempts, each from a different IP
        for (let i = 0; i < 4; i++) {
            await agent
                .post('/api/auth/verify-otp')
                .set('Origin', 'http://localhost:10000')
                .set('X-CSRF-Token', config.body.csrfToken)
                .set('X-Forwarded-For', `198.51.100.${70 + i}`)
                .send({ email: 'verify-limit@example.com', code: wrongCode })
                .expect(400);
        }

        // Resend from another distinct IP; must NOT reset the 24h verify attempt counter
        await agent
            .post('/api/auth/send-otp')
            .set('Origin', 'http://localhost:10000')
            .set('X-CSRF-Token', config.body.csrfToken)
            .set('X-Forwarded-For', '198.51.100.80')
            .send({ email: 'verify-limit@example.com' })
            .expect(200);
        const secondCode = sentCodes[sentCodes.length - 1];
        const wrongCode2 = secondCode === '000000' ? '111111' : '000000';

        // 8 parallel wrong guesses from 8 distinct IPs -> 6 reach 400 (total 10), 2 hit 429 OTP_VERIFY_RATE_LIMITED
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

        // Even the exact valid code from another new IP is blocked BEFORE comparison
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
        Otp.findOne = originals.otpFindOne;
        Otp.findOneAndUpdate = originals.otpFindOneAndUpdate;
        Otp.deleteOne = originals.otpDeleteOne;
        Otp.findOneAndDelete = originals.otpFindOneAndDelete;
        Session.create = originals.sessionCreate;
        Session.find = originals.sessionFind;
        AuditEvent.create = originals.auditCreate;
        if (OtpRateLimit) {
            OtpRateLimit.deleteOne = originals.rateDeleteOne;
            OtpRateLimit.findOneAndUpdate = originals.rateFindOneAndUpdate;
        }
    }
});

// ---------------------------------------------------------------------------
// Issue 9: OTP is never stored in plain text & each send generates/hashes new code
// ---------------------------------------------------------------------------
test('Issue 9: otpSchema has no plainCode field and every send-otp generates and hashes a new OTP', async () => {
    const stores = createInMemoryOtpStores();
    const sentCodes = [];
    const originals = {
        userFindOne: User.findOne,
        userFindOneAndUpdate: User.findOneAndUpdate,
        otpFindOne: Otp.findOne,
        otpFindOneAndUpdate: Otp.findOneAndUpdate,
        otpDeleteOne: Otp.deleteOne,
        otpFindOneAndDelete: Otp.findOneAndDelete,
        rateDeleteOne: OtpRateLimit?.deleteOne,
        rateFindOneAndUpdate: OtpRateLimit?.findOneAndUpdate,
        sessionCreate: Session.create,
        sessionFind: Session.find,
        auditCreate: AuditEvent.create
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
    Otp.findOne = stores.OtpModel.findOne;
    Otp.findOneAndUpdate = stores.OtpModel.findOneAndUpdate;
    Otp.deleteOne = stores.OtpModel.deleteOne;
    Otp.findOneAndDelete = stores.OtpModel.findOneAndDelete;
    Session.create = async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc });
    Session.find = () => ({ sort: () => ({ skip: () => ({ select: () => ({ lean: async () => [] }) }) }) });
    AuditEvent.create = async (doc) => doc;
    if (OtpRateLimit) {
        OtpRateLimit.deleteOne = stores.OtpRateLimitModel.deleteOne;
        OtpRateLimit.findOneAndUpdate = stores.OtpRateLimitModel.findOneAndUpdate;
    }

    try {
        assert.equal(Otp.schema.path('plainCode'), undefined, 'otpSchema must not have a plainCode field');

        const agent = request.agent(app);
        const config = await agent.get('/api/config').expect(200);

        await agent
            .post('/api/auth/send-otp')
            .set('Origin', 'http://localhost:10000')
            .set('X-CSRF-Token', config.body.csrfToken)
            .set('X-Forwarded-For', '198.51.100.120')
            .send({ email: 'hash-check@example.com' })
            .expect(200);
        await agent
            .post('/api/auth/send-otp')
            .set('Origin', 'http://localhost:10000')
            .set('X-CSRF-Token', config.body.csrfToken)
            .set('X-Forwarded-For', '198.51.100.121')
            .send({ email: 'hash-check@example.com' })
            .expect(200);

        const storedOtp = stores.otps.get('hash-check@example.com');
        assert.ok(storedOtp);
        assert.equal(storedOtp.plainCode, undefined, 'Stored OTP record must never contain plainCode');
        assert.match(storedOtp.code, /^[a-f0-9]{64}$/);
        assert.equal(sentCodes.length, 2);

        // Old code must no longer verify; only the newest code succeeds
        if (sentCodes[0] !== sentCodes[1]) {
            await agent
                .post('/api/auth/verify-otp')
                .set('Origin', 'http://localhost:10000')
                .set('X-CSRF-Token', config.body.csrfToken)
                .set('X-Forwarded-For', '198.51.100.122')
                .send({ email: 'hash-check@example.com', code: sentCodes[0] })
                .expect(400);
        } else {
            // 1-in-900k random collision guard: send one more so we still verify old-code invalidation
            await agent
                .post('/api/auth/send-otp')
                .set('Origin', 'http://localhost:10000')
                .set('X-CSRF-Token', config.body.csrfToken)
                .set('X-Forwarded-For', '198.51.100.123')
                .send({ email: 'hash-check@example.com' })
                .expect(200);
            assert.notEqual(sentCodes[sentCodes.length - 1], sentCodes[0], 'Repeated sends must generate fresh OTP codes');
        }
        await agent
            .post('/api/auth/verify-otp')
            .set('Origin', 'http://localhost:10000')
            .set('X-CSRF-Token', config.body.csrfToken)
            .set('X-Forwarded-For', '198.51.100.124')
            .send({ email: 'hash-check@example.com', code: sentCodes[sentCodes.length - 1] })
            .expect(200);
    } finally {
        mailModule.prototype.sendMail = origSendMail;
        User.findOne = originals.userFindOne;
        User.findOneAndUpdate = originals.userFindOneAndUpdate;
        Otp.findOne = originals.otpFindOne;
        Otp.findOneAndUpdate = originals.otpFindOneAndUpdate;
        Otp.deleteOne = originals.otpDeleteOne;
        Otp.findOneAndDelete = originals.otpFindOneAndDelete;
        Session.create = originals.sessionCreate;
        Session.find = originals.sessionFind;
        AuditEvent.create = originals.auditCreate;
        if (OtpRateLimit) {
            OtpRateLimit.deleteOne = originals.rateDeleteOne;
            OtpRateLimit.findOneAndUpdate = originals.rateFindOneAndUpdate;
        }
    }
});

// ---------------------------------------------------------------------------
// Issue 3: Quota date derives from server DEFAULT_TIME_ZONE (cannot bypass via client timeZone)
// ---------------------------------------------------------------------------
test('Issue 3: daily quota derives dateKey from server DEFAULT_TIME_ZONE and blocks client timezone switching', async () => {
    const quotaStore = createInMemoryQuotaStore('userKey');
    const usageStore = createInMemoryQuotaStore('userId');
    const sessionId = new mongoose.Types.ObjectId();
    const conversationId = new mongoose.Types.ObjectId();
    const userId = 'tz-bypass-test@example.com';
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
        usageFindOne: UsageDaily.findOne,
        usageUpdateOne: UsageDaily.updateOne,
        quotaUpdateOne: QuotaUsage?.updateOne,
        quotaFindOneAndUpdate: QuotaUsage?.findOneAndUpdate,
        quotaFindOne: QuotaUsage?.findOne,
        auditCreate: AuditEvent.create
    };

    process.env.FAKE_AI_RESPONSES = 'true';
    process.env.MAX_DAILY_MESSAGES = '1';
    Session.collection.findOne = async () => ({ _id: sessionId });
    User.findOne = () => ({ select: () => ({ lean: async () => ({ suspendedAt: null }) }) });
    User.findOneAndUpdate = () => ({ lean: async () => ({ settings: { memoryEnabled: false, persona: 'normal', responseLength: 'short', language: 'English' } }) });
    Conversation.findOne = async () => ({ _id: conversationId, userId, title: 'TZ test', isPinned: false });
    Conversation.updateOne = async () => ({ acknowledged: true });
    Message.create = async (payload) => ({ _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...payload });
    Message.find = () => ({ sort: () => ({ limit: () => ({ select: () => ({ lean: async () => [] }) }) }) });
    Fact.find = () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) });
    UsageDaily.findOne = usageStore.findOne;
    UsageDaily.updateOne = usageStore.updateOne;
    AuditEvent.create = async (doc) => doc;
    if (QuotaUsage) {
        QuotaUsage.updateOne = quotaStore.updateOne;
        QuotaUsage.findOneAndUpdate = quotaStore.findOneAndUpdate;
        QuotaUsage.findOne = quotaStore.findOne;
    }

    try {
        const agent = request.agent(app);
        const config = await agent.get('/api/config').expect(200);
        const headers = {
            Origin: 'http://localhost:10000',
            Authorization: `Bearer ${token}`,
            'X-CSRF-Token': config.body.csrfToken
        };

        // First request consumes the single daily message using extreme east timezone
        await agent
            .post('/ask')
            .set(headers)
            .send({ conversationId: String(conversationId), question: 'Msg 1', timeZone: 'Pacific/Kiritimati', attachments: [] })
            .expect(200);

        // Second request switches to extreme west timezone (26h behind, always another calendar date)
        const second = await agent
            .post('/ask')
            .set(headers)
            .send({ conversationId: String(conversationId), question: 'Msg 2', timeZone: 'Etc/GMT+12', attachments: [] })
            .expect(429);
        assert.equal(second.body.code, 'DAILY_MESSAGE_LIMIT');

        const expectedDateKey = dateKeyForTimeZone(process.env.DEFAULT_TIME_ZONE || 'Asia/Kolkata');
        const [usageEntry] = [...usageStore.docs.values()];
        assert.equal(usageEntry?.dateKey, expectedDateKey);
        if (QuotaUsage) {
            const [quotaEntry] = [...quotaStore.docs.values()];
            assert.equal(quotaEntry?.dateKey, expectedDateKey);
        }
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
        UsageDaily.findOne = originals.usageFindOne;
        UsageDaily.updateOne = originals.usageUpdateOne;
        AuditEvent.create = originals.auditCreate;
        if (QuotaUsage) {
            QuotaUsage.updateOne = originals.quotaUpdateOne;
            QuotaUsage.findOneAndUpdate = originals.quotaFindOneAndUpdate;
            QuotaUsage.findOne = originals.quotaFindOne;
        }
    }
});

// ---------------------------------------------------------------------------
// Issue 4 (chat): Atomic reservation, parallel bursts, E11000 race, pre-output refund, delete persistence
// ---------------------------------------------------------------------------
test('Issue 4 (chat): QuotaUsage blocks parallel bursts atomically, handles E11000 upsert race, refunds only pre-output failures, hashes userKey, and survives account deletion', async () => {
    const quotaStore = createInMemoryQuotaStore('userKey');
    const usageStore = createInMemoryQuotaStore('userId', 15);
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
        usageFindOne: UsageDaily.findOne,
        usageUpdateOne: UsageDaily.updateOne,
        quotaUpdateOne: QuotaUsage?.updateOne,
        quotaFindOneAndUpdate: QuotaUsage?.findOneAndUpdate,
        quotaFindOne: QuotaUsage?.findOne,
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
        otpDeleteOne: Otp.deleteOne,
        auditCreate: AuditEvent.create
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
    UsageDaily.findOne = usageStore.findOne;
    UsageDaily.updateOne = usageStore.updateOne;
    UsageDaily.deleteMany = usageStore.deleteMany;
    AuditEvent.create = async (doc) => doc;

    if (QuotaUsage) {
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
    }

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
        if (QuotaUsage) {
            const afterFailureDoc = [...quotaStore.docs.values()][0];
            assert.equal(afterFailureDoc.messageCount, 0, 'Pre-output Gemini failure must refund quota');
        }

        // 2. Parallel burst: 6 concurrent requests with MAX_DAILY_MESSAGES=3 -> 3 succeed, 3 hit 429
        process.env.FAKE_AI_RESPONSES = 'true';
        const parallelResults = await Promise.all(
            Array.from({ length: 6 }, (_, i) => agent
                .post('/ask')
                .set(headers)
                .send({ conversationId: String(conversationId), question: `Burst ${i}`, timeZone: 'Asia/Kolkata', attachments: [] }))
        );
        const okCount = parallelResults.filter((r) => r.status === 200).length;
        const limitCount = parallelResults.filter((r) => r.status === 429 && r.body.code === 'DAILY_MESSAGE_LIMIT').length;
        assert.equal(okCount, 3, 'Exactly MAX_DAILY_MESSAGES parallel requests should succeed');
        assert.equal(limitCount, 3, 'Excess parallel requests must be rejected with 429 DAILY_MESSAGE_LIMIT');

        // 3. QuotaUsage key must be HMAC-hashed (not raw email)
        assert.ok(QuotaUsage, 'QuotaUsage model must exist');
        assert.equal(quotaStore.docs.size, 1);
        const [storedEntry] = [...quotaStore.docs.values()];
        assert.notEqual(storedEntry.userKey, userId);
        assert.match(storedEntry.userKey, /^[a-f0-9]{64}$/);

        // 4. Account deletion must NOT reset QuotaUsage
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
        UsageDaily.findOne = originals.usageFindOne;
        UsageDaily.updateOne = originals.usageUpdateOne;
        UsageDaily.deleteMany = originals.usageDeleteMany;
        AuditEvent.create = originals.auditCreate;
        if (QuotaUsage) {
            QuotaUsage.updateOne = originals.quotaUpdateOne;
            QuotaUsage.findOneAndUpdate = originals.quotaFindOneAndUpdate;
            QuotaUsage.findOne = originals.quotaFindOne;
        }
        mongoose.startSession = originals.startSession;
        Message.deleteMany = originals.msgDeleteMany;
        Conversation.deleteMany = originals.convDeleteMany;
        LegacyChat.deleteMany = originals.legacyDeleteMany;
        Fact.deleteMany = originals.factDeleteMany;
        Reminder.deleteMany = originals.remDeleteMany;
        PushSubscription.deleteMany = originals.pushDeleteMany;
        AuditEvent.deleteMany = originals.auditDeleteMany;
        Session.deleteMany = originals.sessDeleteMany;
        User.deleteOne = originals.userDeleteOne;
        WelcomeTrack.deleteOne = originals.welcomeDeleteOne;
        Otp.deleteOne = originals.otpDeleteOne;
    }
});

test('Issue 4 (stream): aborted /api/ask/stream and mid-stream partial failures do not refund reserved quota', async () => {
    const quotaStore = createInMemoryQuotaStore('userKey');
    const usageStore = createInMemoryQuotaStore('userId');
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
        usageFindOne: UsageDaily.findOne,
        usageUpdateOne: UsageDaily.updateOne,
        quotaUpdateOne: QuotaUsage?.updateOne,
        quotaFindOneAndUpdate: QuotaUsage?.findOneAndUpdate,
        quotaFindOne: QuotaUsage?.findOne,
        auditCreate: AuditEvent.create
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
    UsageDaily.findOne = usageStore.findOne;
    UsageDaily.updateOne = async (...args) => {
        usageIncremented += 1;
        return usageStore.updateOne(...args);
    };
    AuditEvent.create = async (doc) => doc;
    if (QuotaUsage) {
        QuotaUsage.updateOne = quotaStore.updateOne;
        QuotaUsage.findOneAndUpdate = quotaStore.findOneAndUpdate;
        QuotaUsage.findOne = quotaStore.findOne;
    }

    const http = require('node:http');
    const server = app.listen(0);
    try {
        const port = server.address().port;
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

        // Mid-stream Gemini failure AFTER producing partial output does NOT refund quota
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
        UsageDaily.findOne = originals.usageFindOne;
        UsageDaily.updateOne = originals.usageUpdateOne;
        AuditEvent.create = originals.auditCreate;
        if (QuotaUsage) {
            QuotaUsage.updateOne = originals.quotaUpdateOne;
            QuotaUsage.findOneAndUpdate = originals.quotaFindOneAndUpdate;
            QuotaUsage.findOne = originals.quotaFindOne;
        }
    }
});

// ---------------------------------------------------------------------------
// Issue 5: Daily quotas on /api/journal/generate, /api/reminders/parse, /api/tts + frontend 429
// ---------------------------------------------------------------------------
test('Issue 5: AI utility routes (30/day) and TTS (300/day) enforce separate configurable daily quotas and frontend handles DAILY_TTS_LIMIT', async () => {
    const quotaStore = createInMemoryQuotaStore('userKey');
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
        quotaUpdateOne: QuotaUsage?.updateOne,
        quotaFindOneAndUpdate: QuotaUsage?.findOneAndUpdate,
        quotaFindOne: QuotaUsage?.findOne,
        auditCreate: AuditEvent.create
    };

    process.env.FAKE_AI_RESPONSES = 'true';
    process.env.MAX_DAILY_UTILITIES = '2';
    process.env.MAX_DAILY_TTS = '2';
    Session.collection.findOne = async () => ({ _id: sessionId });
    User.findOne = () => ({ select: () => ({ lean: async () => ({ suspendedAt: null }) }) });
    User.findOneAndUpdate = () => ({ lean: async () => ({ settings: { journalEnabled: true } }) });
    Message.find = () => ({ sort: () => ({ limit: () => ({ select: () => ({ lean: async () => [{ role: 'user', content: 'Hello', createdAt: new Date() }] }) }) }) });
    AuditEvent.create = async (doc) => doc;
    if (QuotaUsage) {
        QuotaUsage.updateOne = quotaStore.updateOne;
        QuotaUsage.findOneAndUpdate = quotaStore.findOneAndUpdate;
        QuotaUsage.findOne = quotaStore.findOne;
    }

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
        if (QuotaUsage) {
            const [quotaAfterTtsErr] = [...quotaStore.docs.values()];
            assert.equal(quotaAfterTtsErr?.ttsCount, 0, 'Pre-output TTS failure must refund ttsCount');
        }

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
        AuditEvent.create = originals.auditCreate;
        if (QuotaUsage) {
            QuotaUsage.updateOne = originals.quotaUpdateOne;
            QuotaUsage.findOneAndUpdate = originals.quotaFindOneAndUpdate;
            QuotaUsage.findOne = originals.quotaFindOne;
        }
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
        const over100kb = JSON.stringify({ fact: 'x'.repeat(150 * 1024) });
        const over24mb = `{"question":"${'x'.repeat(25 * 1024 * 1024)}"}`;

        // 1. Standard route rejects >100kb JSON with 413 both authenticated and unauthenticated
        const authStdRes = await agent
            .post('/api/memories')
            .set('Origin', 'http://localhost:10000')
            .set('Authorization', `Bearer ${token}`)
            .set('X-CSRF-Token', config.body.csrfToken)
            .set('Content-Type', 'application/json')
            .send(over100kb)
            .expect(413);
        assert.equal(authStdRes.body.code, 'PAYLOAD_TOO_LARGE');

        const unauthStdRes = await agent
            .post('/api/memories')
            .set('Origin', 'http://localhost:10000')
            .set('X-CSRF-Token', config.body.csrfToken)
            .set('Content-Type', 'application/json')
            .send(over100kb)
            .expect(413);
        assert.equal(unauthStdRes.body.code, 'PAYLOAD_TOO_LARGE');

        // 2. Unauthenticated >100kb and >24mb requests to /ask and /api/ask/stream variants hit 401 BEFORE any body parser runs
        for (const variant of ['/ask', '/ASK/', '/api/ask/stream', '/API/Ask/Stream/']) {
            await agent
                .post(variant)
                .set('Origin', 'http://localhost:10000')
                .set('X-CSRF-Token', config.body.csrfToken)
                .set('Content-Type', 'application/json')
                .send(over100kb)
                .expect(401);
        }
        const http = require('node:http');
        const tmpServer = app.listen(0);
        try {
            const port = tmpServer.address().port;
            const cfgRes = await new Promise((resolve, reject) => {
                http.get(`http://127.0.0.1:${port}/api/config`, (res) => {
                    let raw = '';
                    res.on('data', (c) => { raw += c; });
                    res.on('end', () => resolve({ body: JSON.parse(raw), cookies: res.headers['set-cookie'] }));
                }).on('error', reject);
            });
            const cookieHeader = cfgRes.cookies.map((c) => c.split(';')[0]).join('; ');
            const unauth25mbStatus = await new Promise((resolve, reject) => {
                let settled = false;
                const req = http.request({
                    hostname: '127.0.0.1',
                    port,
                    path: '/ask',
                    method: 'POST',
                    headers: {
                        Origin: 'http://localhost:10000',
                        Cookie: cookieHeader,
                        'X-CSRF-Token': cfgRes.body.csrfToken,
                        'Content-Type': 'application/json',
                        'Content-Length': Buffer.byteLength(over24mb)
                    }
                }, (res) => {
                    res.resume();
                    res.on('end', () => {
                        if (!settled) {
                            settled = true;
                            req.destroy();
                            resolve(res.statusCode);
                        }
                    });
                });
                req.on('error', (err) => {
                    if (!settled) {
                        settled = true;
                        reject(err);
                    }
                });
                const buf = Buffer.from(over24mb);
                let offset = 0;
                const writeNext = () => {
                    if (settled || req.destroyed) return;
                    while (offset < buf.length) {
                        const end = Math.min(offset + 256 * 1024, buf.length);
                        const ok = req.write(buf.subarray(offset, end));
                        offset = end;
                        if (!ok) {
                            req.once('drain', writeNext);
                            return;
                        }
                    }
                    req.end();
                };
                writeNext();
            });
            assert.equal(unauth25mbStatus, 401, 'Unauthenticated >24mb /ask must return 401 before body parsing');
        } finally {
            await new Promise((r) => tmpServer.close(r));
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
test('Issue 8: push subscriptions accept only allowlisted HTTPS services and skip invalid stored subscriptions without deleting them', async () => {
    const validEndpoints = [
        'https://fcm.googleapis.com/fcm/send/token123',
        'https://jmt17.google.com/fcm/send/token123',
        'https://updates.push.services.mozilla.com/wpush/v2/token123',
        'https://wns2-bl2p.notify.windows.com/w/?token=abc',
        'https://web.push.apple.com/QToken123'
    ];
    for (const endpoint of validEndpoints) {
        if (typeof isValidPushEndpoint === 'function') {
            assert.equal(isValidPushEndpoint(endpoint), true, `Must allow ${endpoint}`);
        }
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
        'https://sub.jmt17.google.com/fcm/send/token123',
        'https://other.google.com/fcm/send/token123',
        'https://push.services.mozilla.com/wpush/v2/token123',
        'https://evilpush.services.mozilla.com/wpush/v2/token123',
        'https://notify.windows.com/w/?token=abc',
        'https://sub.web.push.apple.com/token123',
        'https://evil.com%2ea.notify.windows.com/w/?token=abc',
        'https://\fcm.googleapis.com/fcm/send/token123',
        'https://x.evil.com%2ea.push.services.mozilla.com/wpush/v2/token123'
    ];
    for (const endpoint of invalidEndpoints) {
        if (typeof isValidPushEndpoint === 'function') {
            assert.equal(isValidPushEndpoint(endpoint), false, `Must reject ${endpoint}`);
        }
        assert.throws(() => validators.pushSubscription.parse({
            endpoint,
            keys: { p256dh: 'key', auth: 'auth' }
        }), `Validator must reject invalid push endpoint: ${endpoint}`);
    }

    // Delivery-time check skips invalid stored subscription (even with an active session) without calling webPush.sendNotification or deleting it
    const subId = new mongoose.Types.ObjectId();
    const activeSessionId = new mongoose.Types.ObjectId();
    const deletedIds = [];
    let sendNotificationCalls = 0;
    const originals = {
        pushFind: PushSubscription.find,
        pushFindOneAndUpdate: PushSubscription.findOneAndUpdate,
        pushDeleteOne: PushSubscription.deleteOne,
        sessionFind: Session.find,
        sendNotification: webPush.sendNotification,
        auditCreate: AuditEvent.create
    };

    PushSubscription.find = () => ({
        lean: async () => [{
            _id: subId,
            userId: 'victim@example.com',
            authSessionId: activeSessionId,
            endpoint: 'http://169.254.169.254/latest/meta-data',
            keys: { p256dh: 'k', auth: 'a' }
        }]
    });
    Session.find = () => ({
        select: () => ({
            lean: async () => [{ _id: activeSessionId, userId: 'victim@example.com' }]
        })
    });
    PushSubscription.findOneAndUpdate = async (filter, update) => ({ _id: new mongoose.Types.ObjectId(), ...filter, ...(update?.$set || {}) });
    PushSubscription.deleteOne = async (filter) => {
        deletedIds.push(String(filter._id));
        return { deletedCount: 1 };
    };
    AuditEvent.create = async (doc) => doc;
    webPush.sendNotification = async () => {
        sendNotificationCalls += 1;
    };

    try {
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

        assert.equal(typeof isValidPushEndpoint, 'function', 'isValidPushEndpoint helper must be exported');
        assert.equal(typeof deliverReminder, 'function', 'deliverReminder must be exported');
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
        assert.deepEqual(deletedIds, [], 'Must skip invalid stored subscription without deleting it');
        assert.equal(fakeReminder.deliveryAttempts, 0, 'Must not increment deliveryAttempts when nothing was sent');
    } finally {
        PushSubscription.find = originals.pushFind;
        PushSubscription.findOneAndUpdate = originals.pushFindOneAndUpdate;
        PushSubscription.deleteOne = originals.pushDeleteOne;
        Session.find = originals.sessionFind;
        AuditEvent.create = originals.auditCreate;
        webPush.sendNotification = originals.sendNotification;
    }
});

test('Push endpoint validator never accepts a URL whose host differs under the legacy url.parse() used by web-push', () => {
    const nodeUrl = require('node:url');
    const label = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?';
    const allowedHost = new RegExp(
        '^(?:fcm\\.googleapis\\.com|jmt17\\.google\\.com|web\\.push\\.apple\\.com'
        + `|(?:${label}\\.)+push\\.services\\.mozilla\\.com|(?:${label}\\.)+notify\\.windows\\.com)$`
    );

    // Real endpoint shapes must keep working and must resolve to the same allowlisted host in both parsers.
    const realEndpoints = [
        'https://fcm.googleapis.com/fcm/send/token123',
        'https://jmt17.google.com/fcm/send/token123',
        'https://updates.push.services.mozilla.com/wpush/v2/token123',
        'https://wns2-bl2p.notify.windows.com/w/?token=abc',
        'https://web.push.apple.com/QToken123'
    ];
    for (const endpoint of realEndpoints) {
        assert.equal(isValidPushEndpoint(endpoint), true, `Must allow ${endpoint}`);
        const legacyHost = String(nodeUrl.parse(endpoint).hostname || '').toLowerCase();
        assert.equal(legacyHost, new URL(endpoint).hostname.toLowerCase());
        assert.match(legacyHost, allowedHost);
    }

    // Deterministic fuzz (fixed seed, so a failure always reproduces): build URLs from risky fragments.
    let seed = 0x9e3779b9;
    const random = () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const fragments = [
        'fcm.googleapis.com', 'jmt17.google.com', 'web.push.apple.com', 'a.push.services.mozilla.com',
        'a.notify.windows.com', '.evil.com', 'evil.com', '\\', '/', '//', '?', '#', '%5c', '%2f', '%2e', '%40',
        ';', '"', '<', '>', '^', '`', '{', '|', '}', "'", '*', '!', '$', '&', '(', ')', '+', ',', '=', '~', '.',
        '-', '_', '[', ']', '\u3002', '\uff0e', '\uff0f', '\u00ad', '\u200b', '\u2024', '@', ':', 'x', '\f'
    ];
    let accepted = 0;
    for (let i = 0; i < 60000; i += 1) {
        let candidate = 'https://';
        for (let parts = 1 + Math.floor(random() * 6); parts > 0; parts -= 1) {
            candidate += fragments[Math.floor(random() * fragments.length)];
        }
        if (!isValidPushEndpoint(candidate)) continue;
        accepted += 1;
        const legacyHost = String(nodeUrl.parse(candidate).hostname || '').toLowerCase();
        assert.match(legacyHost, allowedHost, `web-push would connect to "${legacyHost}" for ${JSON.stringify(candidate)}`);
    }
    assert.ok(accepted > 100, `fuzz accepted only ${accepted} URLs, so it is not testing anything`);
});
