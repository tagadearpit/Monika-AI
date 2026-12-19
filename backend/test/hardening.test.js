'use strict';

process.env.NODE_ENV = 'test';
process.env.GEMINI_API_KEY = 'test-key';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/monika-test';
process.env.JWT_SECRET = '0123456789abcdef0123456789abcdef';
process.env.OTP_SECRET = 'abcdef0123456789abcdef0123456789';
process.env.ALLOWED_ORIGINS = 'http://localhost:10000';
process.env.APP_URL = 'http://localhost:10000';
process.env.SMTP_USER = process.env.SMTP_USER || 'test-smtp-user';
process.env.SMTP_PASS = process.env.SMTP_PASS || 'test-smtp-pass';

const webPush = require('web-push');
if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY || !process.env.VAPID_SUBJECT) {
    const vapidKeys = webPush.generateVAPIDKeys();
    process.env.VAPID_PUBLIC_KEY = vapidKeys.publicKey;
    process.env.VAPID_PRIVATE_KEY = vapidKeys.privateKey;
    process.env.VAPID_SUBJECT = 'mailto:hardening-test@example.com';
}

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const request = require('supertest');
const { GoogleGenAI } = require('@google/genai');

const serverExports = require('../server');
const { app, deliverReminder, runReminderWorker } = serverExports;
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
    AuditEvent
} = require('../models');
const { isValidPushEndpoint } = require('../utils');

function createAccessToken(userId, sessionId) {
    return jwt.sign(
        { sub: userId, sid: String(sessionId), type: 'access' },
        process.env.JWT_SECRET,
        { algorithm: 'HS256', expiresIn: 900, issuer: 'monika-ai', audience: 'monika-web' }
    );
}

function createInMemoryQuotaStore(keyField = 'userKey') {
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
            if (filter.messageCount?.$gt !== undefined && !(doc.messageCount > filter.messageCount.$gt)) {
                return { acknowledged: true, modifiedCount: 0, upsertedCount: 0 };
            }
            if (filter.utilityCount?.$gt !== undefined && !(doc.utilityCount > filter.utilityCount.$gt)) {
                return { acknowledged: true, modifiedCount: 0, upsertedCount: 0 };
            }
            if (update.$set) Object.assign(doc, update.$set);
            if (update.$inc) {
                for (const [field, delta] of Object.entries(update.$inc)) {
                    doc[field] = (doc[field] || 0) + delta;
                }
            }
            return { acknowledged: true, modifiedCount: 1, upsertedCount: 1 };
        },
        async findOneAndUpdate(filter, update) {
            const id = filter[keyField];
            const doc = docs.get(keyFor(id, filter.dateKey));
            if (!doc) return null;
            for (const field of ['messageCount', 'utilityCount', 'ttsCount']) {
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
            const p = Promise.resolve(docs.get(keyFor(filter[keyField], filter.dateKey)) || null);
            return { lean: () => p, then: (res, rej) => p.then(res, rej) };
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
            findOneAndUpdate: async (filter, update, options = {}) => {
                let doc = otps.get(filter.email);
                if (filter.attempts?.$lt !== undefined && (!doc || !(doc.attempts < filter.attempts.$lt))) return null;
                if (!doc) {
                    if (!options.upsert) return null;
                    doc = { _id: new mongoose.Types.ObjectId(), email: filter.email, attempts: 0 };
                    otps.set(filter.email, doc);
                }
                const before = { ...doc };
                if (update.$set) Object.assign(doc, update.$set);
                if (update.$inc) {
                    for (const [k, v] of Object.entries(update.$inc)) doc[k] = (doc[k] || 0) + v;
                }
                return options.returnDocument === 'before' ? before : { ...doc };
            },
            deleteOne: async (filter) => {
                if (filter.email) otps.delete(filter.email);
                return { deletedCount: 1 };
            }
        },
        OtpRateLimitModel: {
            deleteOne: async (filter) => {
                const doc = rateLimits.get(filter.key);
                if (doc && filter.expiresAt?.$lte && doc.expiresAt <= filter.expiresAt.$lte) {
                    rateLimits.delete(filter.key);
                }
                return { deletedCount: 0 };
            },
            findOneAndUpdate: async (filter, update, options = {}) => {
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

function getChainableReadyState(targetReadyState) {
    const descriptor = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => targetReadyState });
    return () => {
        if (descriptor) Object.defineProperty(mongoose.connection, 'readyState', descriptor);
        else delete mongoose.connection.readyState;
    };
}

// ---------------------------------------------------------------------------
// Item 1: Email format validation and canonical rate-limit / quota keys
// ---------------------------------------------------------------------------
test('Item 1: rejects angle-bracket emails, shares limits/quotas for Gmail +tag/dot/googlemail aliases, and keeps phone quotas separate', async () => {
    const otpStores = createInMemoryOtpStores();
    const quotaStore = createInMemoryQuotaStore('userKey');
    const usageStore = createInMemoryQuotaStore('userId');
    const sentTo = [];
    const mailModule = require('nodemailer/lib/mailer');
    const originals = {
        sendMail: mailModule.prototype.sendMail,
        userFindOne: User.findOne,
        userFindOneAndUpdate: User.findOneAndUpdate,
        otpFindOneAndUpdate: Otp.findOneAndUpdate,
        otpDeleteOne: Otp.deleteOne,
        rateDeleteOne: OtpRateLimit.deleteOne,
        rateFindOneAndUpdate: OtpRateLimit.findOneAndUpdate,
        sessionFindOne: Session.collection.findOne,
        convFindOne: Conversation.findOne,
        convUpdateOne: Conversation.updateOne,
        msgCreate: Message.create,
        msgFind: Message.find,
        factFind: Fact.find,
        quotaUpdateOne: QuotaUsage.updateOne,
        quotaFindOneAndUpdate: QuotaUsage.findOneAndUpdate,
        quotaFindOne: QuotaUsage.findOne,
        usageUpdateOne: UsageDaily.updateOne,
        usageFindOne: UsageDaily.findOne,
        auditCreate: AuditEvent.create,
        fakeAi: process.env.FAKE_AI_RESPONSES,
        maxMsgs: process.env.MAX_DAILY_MESSAGES
    };

    const sessionMap = new Map();
    mailModule.prototype.sendMail = async (opts) => {
        sentTo.push(opts.to);
        return { messageId: 'item1-id' };
    };
    User.findOne = () => ({ select: () => ({ lean: async () => ({ suspendedAt: null }) }) });
    User.findOneAndUpdate = () => ({ lean: async () => ({ settings: { memoryEnabled: false } }) });
    Otp.findOneAndUpdate = otpStores.OtpModel.findOneAndUpdate;
    Otp.deleteOne = otpStores.OtpModel.deleteOne;
    OtpRateLimit.deleteOne = otpStores.OtpRateLimitModel.deleteOne;
    OtpRateLimit.findOneAndUpdate = otpStores.OtpRateLimitModel.findOneAndUpdate;
    Session.collection.findOne = async (filter) => (sessionMap.has(String(filter._id)) ? { _id: filter._id } : null);
    Conversation.findOne = async (filter) => ({ _id: filter._id || new mongoose.Types.ObjectId(), userId: filter.userId, title: 'Item 1' });
    Conversation.updateOne = async () => ({ acknowledged: true });
    Message.create = async (payload) => ({ _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...payload });
    Message.find = () => ({ sort: () => ({ limit: () => ({ select: () => ({ lean: async () => [] }) }) }) });
    Fact.find = () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) });
    QuotaUsage.updateOne = quotaStore.updateOne;
    QuotaUsage.findOneAndUpdate = quotaStore.findOneAndUpdate;
    QuotaUsage.findOne = quotaStore.findOne;
    UsageDaily.updateOne = usageStore.updateOne;
    UsageDaily.findOne = usageStore.findOne;
    AuditEvent.create = async (doc) => doc;
    process.env.FAKE_AI_RESPONSES = 'true';
    process.env.MAX_DAILY_MESSAGES = '1';

    try {
        const agent = request.agent(app);
        const cfg = await agent.get('/api/config').expect(200);

        // 1. Angle-bracket format gets 400 on send-otp & verify-otp and sends zero mail
        const badSend = await agent
            .post('/api/auth/send-otp')
            .set('Origin', 'http://localhost:10000')
            .set('X-CSRF-Token', cfg.body.csrfToken)
            .set('X-Forwarded-For', '198.51.100.1')
            .send({ email: 'a<x@y.com>' })
            .expect(400);
        assert.equal(badSend.body.code, 'INVALID_EMAIL');
        assert.equal(sentTo.length, 0);

        await agent
            .post('/api/auth/verify-otp')
            .set('Origin', 'http://localhost:10000')
            .set('X-CSRF-Token', cfg.body.csrfToken)
            .set('X-Forwarded-For', '198.51.100.2')
            .send({ email: 'a<x@y.com>', code: '123456' })
            .expect(400);

        // 2. me+1@gmail.com, m.e@gmail.com, and me+2@googlemail.com share 5/hr OTP send limit
        const aliases = [
            'me+1@gmail.com',
            'm.e@gmail.com',
            'me+2@googlemail.com',
            'm.e+3@gmail.com',
            'me@gmail.com'
        ];
        for (let i = 0; i < aliases.length; i++) {
            await agent
                .post('/api/auth/send-otp')
                .set('Origin', 'http://localhost:10000')
                .set('X-CSRF-Token', cfg.body.csrfToken)
                .set('X-Forwarded-For', `198.51.100.${10 + i}`)
                .send({ email: aliases[i] })
                .expect(200);
        }
        assert.equal(sentTo[0], 'me+1@gmail.com', 'Recipient email address must remain unchanged');
        assert.ok(otpStores.otps.has('me+1@gmail.com'), 'Account OTP identity must remain unchanged');

        const sixthAlias = await agent
            .post('/api/auth/send-otp')
            .set('Origin', 'http://localhost:10000')
            .set('X-CSRF-Token', cfg.body.csrfToken)
            .set('X-Forwarded-For', '198.51.100.20')
            .send({ email: 'm.e+final@googlemail.com' })
            .expect(429);
        assert.equal(sixthAlias.body.code, 'OTP_SEND_RATE_LIMITED');

        // 3. me+1@gmail.com and m.e@gmail.com share daily quota
        const convId = String(new mongoose.Types.ObjectId());
        const sid1 = new mongoose.Types.ObjectId();
        const sid2 = new mongoose.Types.ObjectId();
        sessionMap.set(String(sid1), true);
        sessionMap.set(String(sid2), true);
        await agent
            .post('/ask')
            .set('Origin', 'http://localhost:10000')
            .set('Authorization', `Bearer ${createAccessToken('me+1@gmail.com', sid1)}`)
            .set('X-CSRF-Token', cfg.body.csrfToken)
            .send({ conversationId: convId, question: 'Hi from alias 1', attachments: [] })
            .expect(200);
        const aliasQuotaBlocked = await agent
            .post('/ask')
            .set('Origin', 'http://localhost:10000')
            .set('Authorization', `Bearer ${createAccessToken('m.e@gmail.com', sid2)}`)
            .set('X-CSRF-Token', cfg.body.csrfToken)
            .send({ conversationId: convId, question: 'Hi from alias 2', attachments: [] })
            .expect(429);
        assert.equal(aliasQuotaBlocked.body.code, 'DAILY_MESSAGE_LIMIT');

        // 4. Two phone accounts keep separate quotas
        const phoneSid1 = new mongoose.Types.ObjectId();
        const phoneSid2 = new mongoose.Types.ObjectId();
        sessionMap.set(String(phoneSid1), true);
        sessionMap.set(String(phoneSid2), true);
        await agent
            .post('/ask')
            .set('Origin', 'http://localhost:10000')
            .set('Authorization', `Bearer ${createAccessToken('+919876543210', phoneSid1)}`)
            .set('X-CSRF-Token', cfg.body.csrfToken)
            .send({ conversationId: convId, question: 'Hi phone 1', attachments: [] })
            .expect(200);
        await agent
            .post('/ask')
            .set('Origin', 'http://localhost:10000')
            .set('Authorization', `Bearer ${createAccessToken('+919876543211', phoneSid2)}`)
            .set('X-CSRF-Token', cfg.body.csrfToken)
            .send({ conversationId: convId, question: 'Hi phone 2', attachments: [] })
            .expect(200);
    } finally {
        mailModule.prototype.sendMail = originals.sendMail;
        User.findOne = originals.userFindOne;
        User.findOneAndUpdate = originals.userFindOneAndUpdate;
        Otp.findOneAndUpdate = originals.otpFindOneAndUpdate;
        Otp.deleteOne = originals.otpDeleteOne;
        OtpRateLimit.deleteOne = originals.rateDeleteOne;
        OtpRateLimit.findOneAndUpdate = originals.rateFindOneAndUpdate;
        Session.collection.findOne = originals.sessionFindOne;
        Conversation.findOne = originals.convFindOne;
        Conversation.updateOne = originals.convUpdateOne;
        Message.create = originals.msgCreate;
        Message.find = originals.msgFind;
        Fact.find = originals.factFind;
        QuotaUsage.updateOne = originals.quotaUpdateOne;
        QuotaUsage.findOneAndUpdate = originals.quotaFindOneAndUpdate;
        QuotaUsage.findOne = originals.quotaFindOne;
        UsageDaily.updateOne = originals.usageUpdateOne;
        UsageDaily.findOne = originals.usageFindOne;
        AuditEvent.create = originals.auditCreate;
        if (originals.fakeAi === undefined) delete process.env.FAKE_AI_RESPONSES;
        else process.env.FAKE_AI_RESPONSES = originals.fakeAi;
        if (originals.maxMsgs === undefined) delete process.env.MAX_DAILY_MESSAGES;
        else process.env.MAX_DAILY_MESSAGES = originals.maxMsgs;
    }
});

// ---------------------------------------------------------------------------
// Item 2: Reminder worker avoids starvation & PATCH rejects past dueAt
// ---------------------------------------------------------------------------
test('Item 2: runReminderWorker skips non-deliverable users, delivers past 60 failing reminders within 2 runs, and PATCH rejects past dueAt', async () => {
    assert.equal(typeof runReminderWorker, 'function', 'runReminderWorker must be exported');

    const restoreReadyState = getChainableReadyState(1);
    const reminders = [];
    const subscriptions = [];
    const sessions = [];
    const sentEndpoints = [];

    const makeReminderDoc = (data) => {
        const doc = {
            ...data,
            save: async function save() {
                const idx = reminders.findIndex((r) => String(r._id) === String(doc._id));
                if (idx >= 0) reminders[idx] = doc;
                return doc;
            }
        };
        return doc;
    };

    const originals = {
        sessionCollDeleteMany: Session.collection.deleteMany,
        sessionCollFindOne: Session.collection.findOne,
        userFindOne: User.findOne,
        sessionFind: Session.find,
        remUpdateMany: Reminder.updateMany,
        remDistinct: Reminder.distinct,
        remFind: Reminder.find,
        remFindOneAndUpdate: Reminder.findOneAndUpdate,
        pushFind: PushSubscription.find,
        pushUpdateOne: PushSubscription.updateOne,
        pushDeleteOne: PushSubscription.deleteOne,
        sendNotification: webPush.sendNotification
    };

    Session.collection.deleteMany = async () => ({ deletedCount: 0 });
    Session.collection.findOne = async () => ({ _id: new mongoose.Types.ObjectId() });
    User.findOne = () => ({ select: () => ({ lean: async () => ({ suspendedAt: null }) }) });
    Reminder.updateMany = async () => ({ modifiedCount: 0 });
    Reminder.distinct = async (field, filter) => {
        const now = filter.dueAt?.$lte ?? filter.dueAt;
        return [...new Set(
            reminders
                .filter((r) => r.status === filter.status && r.dueAt <= now)
                .map((r) => r[field])
        )];
    };
    Reminder.find = (filter) => {
        let rows = reminders.filter((r) => {
            if (filter.status && r.status !== filter.status) return false;
            if (filter.dueAt) {
                const maxDue = filter.dueAt.$lte ?? filter.dueAt;
                if (!(r.dueAt <= maxDue)) return false;
            }
            if (filter.userId?.$in && !filter.userId.$in.includes(r.userId)) return false;
            return true;
        });
        return {
            sort(spec) {
                const [[field, dir]] = Object.entries(spec);
                rows = [...rows].sort((a, b) => (a[field] - b[field]) * dir);
                return this;
            },
            limit(n) {
                rows = rows.slice(0, n);
                return this;
            },
            select() { return this; },
            lean: async () => rows.map((r) => ({ ...r }))
        };
    };
    Reminder.findOneAndUpdate = async (filter, update) => {
        const target = reminders.find((r) => String(r._id) === String(filter._id) && (!filter.status || r.status === filter.status));
        if (!target) return null;
        if (update.$set) Object.assign(target, update.$set);
        return target;
    };
    PushSubscription.find = (filter) => ({
        select() { return this; },
        lean: async () => subscriptions.filter((s) => {
            if (filter.userId && typeof filter.userId === 'string' && s.userId !== filter.userId) return false;
            if (filter.userId?.$in && !filter.userId.$in.includes(s.userId)) return false;
            if (filter.authSessionId?.$ne === null && !s.authSessionId) return false;
            return true;
        })
    });
    PushSubscription.updateOne = async () => ({ modifiedCount: 1 });
    PushSubscription.deleteOne = async () => ({ deletedCount: 1 });
    Session.find = (filter) => ({
        select() { return this; },
        lean: async () => sessions.filter((s) => {
            if (filter.userId && s.userId !== filter.userId) return false;
            if (filter._id?.$in && !filter._id.$in.some((id) => String(id) === String(s._id))) return false;
            if (filter.revokedAt === null && s.revokedAt !== null) return false;
            if (filter.expiresAt?.$gt && !(s.expiresAt > filter.expiresAt.$gt)) return false;
            return true;
        })
    });
    webPush.sendNotification = async (sub) => {
        sentEndpoints.push(sub.endpoint);
        if (sub.endpoint.includes('fail-forever')) {
            const err = new Error('Temporary push error');
            err.statusCode = 500;
            throw err;
        }
    };

    try {
        const baseTime = Date.now() - 3 * 60 * 60 * 1000;
        const okSessionId = new mongoose.Types.ObjectId();
        const failSessionId = new mongoose.Types.ObjectId();
        sessions.push(
            { _id: okSessionId, userId: 'ok-user@example.com', revokedAt: null, expiresAt: new Date(Date.now() + 60_000) },
            { _id: failSessionId, userId: 'fail-user@example.com', revokedAt: null, expiresAt: new Date(Date.now() + 60_000) }
        );
        subscriptions.push(
            { _id: new mongoose.Types.ObjectId(), userId: 'ok-user@example.com', authSessionId: okSessionId, endpoint: 'https://fcm.googleapis.com/fcm/send/ok-user', keys: { p256dh: 'k', auth: 'a' } }
        );

        // Scenario A: 60 older due reminders from users without push do not delay ok-user
        for (let i = 0; i < 60; i++) {
            reminders.push(makeReminderDoc({
                _id: new mongoose.Types.ObjectId(),
                userId: 'no-push@example.com',
                text: `Skipped ${i}`,
                status: 'pending',
                recurrence: 'none',
                dueAt: new Date(baseTime + i * 1000),
                updatedAt: new Date(baseTime + i * 1000),
                deliveryAttempts: 0
            }));
        }
        const okReminderA = makeReminderDoc({
            _id: new mongoose.Types.ObjectId(),
            userId: 'ok-user@example.com',
            text: 'Deliver me now',
            status: 'pending',
            recurrence: 'none',
            dueAt: new Date(baseTime + 90_000),
            updatedAt: new Date(baseTime + 90_000),
            deliveryAttempts: 0
        });
        reminders.push(okReminderA);

        await runReminderWorker();
        assert.equal(okReminderA.status, 'delivered', 'ok-user reminder must not be starved by 60 users without push');
        assert.ok(reminders.filter((r) => r.userId === 'no-push@example.com').every((r) => r.status === 'pending' && r.deliveryAttempts === 0));

        // Scenario B: 60 permanently failing reminders older than ok-user's new reminder -> delivered within 2 runs
        reminders.length = 0;
        sentEndpoints.length = 0;
        subscriptions.push(
            { _id: new mongoose.Types.ObjectId(), userId: 'fail-user@example.com', authSessionId: failSessionId, endpoint: 'https://fcm.googleapis.com/fcm/send/fail-forever', keys: { p256dh: 'k', auth: 'a' } }
        );
        for (let i = 0; i < 60; i++) {
            reminders.push(makeReminderDoc({
                _id: new mongoose.Types.ObjectId(),
                userId: 'fail-user@example.com',
                text: `Failing ${i}`,
                status: 'pending',
                recurrence: 'none',
                dueAt: new Date(baseTime + i * 1000),
                updatedAt: new Date(baseTime + i * 1000),
                deliveryAttempts: 0
            }));
        }
        const okReminderB = makeReminderDoc({
            _id: new mongoose.Types.ObjectId(),
            userId: 'ok-user@example.com',
            text: 'Deliver within 2 runs',
            status: 'pending',
            recurrence: 'none',
            dueAt: new Date(baseTime + 90_000),
            updatedAt: new Date(baseTime + 90_000),
            deliveryAttempts: 0
        });
        reminders.push(okReminderB);

        await runReminderWorker();
        await runReminderWorker();
        assert.equal(okReminderB.status, 'delivered', 'ok-user reminder must be delivered within 2 worker runs despite 60 failing reminders');

        // Scenario C: PATCH /api/reminders/:id rejects past dueAt with 400 REMINDER_IN_PAST
        const agent = request.agent(app);
        const cfg = await agent.get('/api/config').expect(200);
        const token = createAccessToken('patch-past@example.com', new mongoose.Types.ObjectId());
        const pastRes = await agent
            .patch(`/api/reminders/${new mongoose.Types.ObjectId()}`)
            .set('Origin', 'http://localhost:10000')
            .set('Authorization', `Bearer ${token}`)
            .set('X-CSRF-Token', cfg.body.csrfToken)
            .send({ dueAt: new Date(Date.now() - 10 * 60_000).toISOString() })
            .expect(400);
        assert.equal(pastRes.body.code, 'REMINDER_IN_PAST');
    } finally {
        restoreReadyState();
        Session.collection.deleteMany = originals.sessionCollDeleteMany;
        Session.collection.findOne = originals.sessionCollFindOne;
        User.findOne = originals.userFindOne;
        Session.find = originals.sessionFind;
        Reminder.updateMany = originals.remUpdateMany;
        Reminder.distinct = originals.remDistinct;
        Reminder.find = originals.remFind;
        Reminder.findOneAndUpdate = originals.remFindOneAndUpdate;
        PushSubscription.find = originals.pushFind;
        PushSubscription.updateOne = originals.pushUpdateOne;
        PushSubscription.deleteOne = originals.pushDeleteOne;
        webPush.sendNotification = originals.sendNotification;
    }
});

// ---------------------------------------------------------------------------
// Item 3: Session-scoped push subscriptions, refresh, takeover, cap 10
// ---------------------------------------------------------------------------
test('Item 3: push subscriptions bind to authSessionId, enforce active session on send, handle refresh vs subscribe takeover, cap at 10, and silent client refresh', async () => {
    assert.ok(PushSubscription.schema.path('authSessionId'), 'PushSubscription schema must include authSessionId');

    const rows = [];
    const sessions = new Map();
    const sent = [];
    const originals = {
        sessionCollFindOne: Session.collection.findOne,
        userFindOne: User.findOne,
        sessionFind: Session.find,
        pushFind: PushSubscription.find,
        pushFindOneAndUpdate: PushSubscription.findOneAndUpdate,
        pushDeleteMany: PushSubscription.deleteMany,
        pushUpdateOne: PushSubscription.updateOne,
        pushDeleteOne: PushSubscription.deleteOne,
        sendNotification: webPush.sendNotification
    };

    Session.collection.findOne = async (filter) => {
        const s = sessions.get(String(filter._id));
        return s && s.userId === filter.userId && s.revokedAt === null && s.expiresAt > new Date() ? { _id: s._id } : null;
    };
    User.findOne = () => ({ select: () => ({ lean: async () => ({ suspendedAt: null }) }) });
    Session.find = (filter) => ({
        select() { return this; },
        lean: async () => [...sessions.values()].filter((s) => {
            if (filter.userId && s.userId !== filter.userId) return false;
            if (filter._id?.$in && !filter._id.$in.some((id) => String(id) === String(s._id))) return false;
            if (filter.revokedAt === null && s.revokedAt !== null) return false;
            if (filter.expiresAt?.$gt && !(s.expiresAt > filter.expiresAt.$gt)) return false;
            return true;
        })
    });
    PushSubscription.find = (filter) => {
        let filtered = rows.filter((r) => (!filter.userId || r.userId === filter.userId));
        return {
            sort(spec) {
                const entries = Object.entries(spec);
                filtered = [...filtered].sort((a, b) => {
                    for (const [k, dir] of entries) {
                        const va = a[k] instanceof Date ? a[k].getTime() : String(a[k]);
                        const vb = b[k] instanceof Date ? b[k].getTime() : String(b[k]);
                        if (va !== vb) return va < vb ? -dir : dir;
                    }
                    return 0;
                });
                return this;
            },
            skip(n) { filtered = filtered.slice(n); return this; },
            select() { return this; },
            lean: async () => filtered.map((r) => ({ ...r }))
        };
    };
    PushSubscription.findOneAndUpdate = async (filter, update, options = {}) => {
        let match = rows.find((r) => {
            if (filter.endpoint && r.endpoint !== filter.endpoint) return false;
            if (filter.userId && r.userId !== filter.userId) return false;
            return true;
        });
        if (!match) {
            if (!options.upsert) return null;
            match = { _id: new mongoose.Types.ObjectId(), ...(update.$setOnInsert || {}), ...filter };
            rows.push(match);
        }
        if (update.$set) Object.assign(match, update.$set);
        return match;
    };
    PushSubscription.deleteMany = async (filter) => {
        const ids = new Set((filter._id?.$in || []).map(String));
        for (let i = rows.length - 1; i >= 0; i--) {
            if (ids.has(String(rows[i]._id))) rows.splice(i, 1);
        }
        return { deletedCount: ids.size };
    };
    PushSubscription.updateOne = async () => ({ modifiedCount: 1 });
    PushSubscription.deleteOne = async (filter) => {
        const idx = rows.findIndex((r) => String(r._id) === String(filter._id));
        if (idx >= 0) rows.splice(idx, 1);
        return { deletedCount: idx >= 0 ? 1 : 0 };
    };
    webPush.sendNotification = async (sub) => {
        sent.push(sub.endpoint);
    };

    try {
        const agent = request.agent(app);
        const cfg = await agent.get('/api/config').expect(200);
        const sidA1 = new mongoose.Types.ObjectId();
        const sidA2 = new mongoose.Types.ObjectId();
        const sidB1 = new mongoose.Types.ObjectId();
        sessions.set(String(sidA1), { _id: sidA1, userId: 'alice@example.com', revokedAt: null, expiresAt: new Date(Date.now() + 60_000) });
        sessions.set(String(sidA2), { _id: sidA2, userId: 'alice@example.com', revokedAt: null, expiresAt: new Date(Date.now() + 60_000) });
        sessions.set(String(sidB1), { _id: sidB1, userId: 'bob@example.com', revokedAt: null, expiresAt: new Date(Date.now() + 60_000) });

        const sharedSub = {
            endpoint: 'https://fcm.googleapis.com/fcm/send/shared-device',
            keys: { p256dh: 'p256dh-key', auth: 'auth-key' }
        };

        // Seed 10 older subscriptions for Alice to verify cap of 10 on subscribe
        for (let i = 0; i < 10; i++) {
            rows.push({
                _id: new mongoose.Types.ObjectId(),
                userId: 'alice@example.com',
                authSessionId: sidA1,
                endpoint: `https://fcm.googleapis.com/fcm/send/old-${i}`,
                keys: { p256dh: 'k', auth: 'a' },
                createdAt: new Date(Date.now() - (100 - i) * 1000),
                lastUsedAt: new Date(Date.now() - (100 - i) * 1000)
            });
        }

        // Alice subscribes -> stores authSessionId = sidA1 and drops oldest (old-0), keeping 10
        await agent
            .post('/api/push/subscribe')
            .set('Origin', 'http://localhost:10000')
            .set('Authorization', `Bearer ${createAccessToken('alice@example.com', sidA1)}`)
            .set('X-CSRF-Token', cfg.body.csrfToken)
            .send(sharedSub)
            .expect(201);
        const aliceRows = rows.filter((r) => r.userId === 'alice@example.com');
        assert.equal(aliceRows.length, 10, 'Must retain at most 10 subscriptions per user');
        assert.equal(aliceRows.some((r) => r.endpoint.endsWith('/old-0')), false, 'Oldest subscription must be dropped');
        const sharedRow = rows.find((r) => r.endpoint === sharedSub.endpoint);
        assert.equal(String(sharedRow.authSessionId), String(sidA1));

        // Revoke sidA1 -> deliverReminder sends nothing to shared-device
        sessions.get(String(sidA1)).revokedAt = new Date();
        // Remove the extra old subs so only shared-device is tested for delivery
        rows.splice(0, rows.length, sharedRow);
        const remA = { _id: new mongoose.Types.ObjectId(), userId: 'alice@example.com', text: 'Hi', recurrence: 'none', deliveryAttempts: 0, save: async () => {} };
        await deliverReminder(remA);
        assert.equal(sent.length, 0, 'Nothing must be sent after session logout/revoke');
        assert.equal(remA.deliveryAttempts, 0, 'No delivery attempt should be counted when session is revoked');

        // Alice logs in on sidA2 and refreshes -> resumes sending
        await agent
            .post('/api/push/refresh')
            .set('Origin', 'http://localhost:10000')
            .set('Authorization', `Bearer ${createAccessToken('alice@example.com', sidA2)}`)
            .set('X-CSRF-Token', cfg.body.csrfToken)
            .send(sharedSub)
            .expect(200);
        assert.equal(String(sharedRow.authSessionId), String(sidA2));
        await deliverReminder(remA);
        assert.deepEqual(sent, [sharedSub.endpoint]);

        // Bob tries /api/push/refresh on Alice's endpoint -> 404, row stays Alice's
        await agent
            .post('/api/push/refresh')
            .set('Origin', 'http://localhost:10000')
            .set('Authorization', `Bearer ${createAccessToken('bob@example.com', sidB1)}`)
            .set('X-CSRF-Token', cfg.body.csrfToken)
            .send(sharedSub)
            .expect(404);
        assert.equal(sharedRow.userId, 'alice@example.com');

        // Bob tries /api/push/subscribe on Alice's endpoint -> 201 takeover
        await agent
            .post('/api/push/subscribe')
            .set('Origin', 'http://localhost:10000')
            .set('Authorization', `Bearer ${createAccessToken('bob@example.com', sidB1)}`)
            .set('X-CSRF-Token', cfg.body.csrfToken)
            .send(sharedSub)
            .expect(201);
        assert.equal(sharedRow.userId, 'bob@example.com');
        assert.equal(String(sharedRow.authSessionId), String(sidB1));

        // Silent client refresh exists in public/script.js and runs on enterApplication
        const scriptSource = fs.readFileSync(path.join(__dirname, '../../public/script.js'), 'utf8');
        assert.match(scriptSource, /async function refreshPushSubscriptionSilently\(\)/);
        assert.match(scriptSource, /\/api\/push\/refresh/);
        assert.match(scriptSource, /Notification\.permission !== 'granted'/);
    } finally {
        Session.collection.findOne = originals.sessionCollFindOne;
        User.findOne = originals.userFindOne;
        Session.find = originals.sessionFind;
        PushSubscription.find = originals.pushFind;
        PushSubscription.findOneAndUpdate = originals.pushFindOneAndUpdate;
        PushSubscription.deleteMany = originals.pushDeleteMany;
        PushSubscription.updateOne = originals.pushUpdateOne;
        PushSubscription.deleteOne = originals.pushDeleteOne;
        webPush.sendNotification = originals.sendNotification;
    }
});

// ---------------------------------------------------------------------------
// Item 4: Data-route rate limiters, creation caps, duplicate memories
// ---------------------------------------------------------------------------
test('Item 4: enforces per-user limiters (write/search/export), creation caps (409 LIMIT_REACHED), and duplicate memory rejection (409 MEMORY_EXISTS)', async () => {
    const originals = {
        sessionCollFindOne: Session.collection.findOne,
        userFindOne: User.findOne,
        userFindOneAndUpdate: User.findOneAndUpdate,
        factFindOne: Fact.findOne,
        factCountDocuments: Fact.countDocuments,
        factCreate: Fact.create,
        convCountDocuments: Conversation.countDocuments,
        convCreate: Conversation.create,
        convFindOne: Conversation.findOne,
        msgFind: Message.find,
        remCountDocuments: Reminder.countDocuments,
        remFindOne: Reminder.findOne,
        remFindOneAndUpdate: Reminder.findOneAndUpdate,
        auditCreate: AuditEvent.create
    };

    const sessionId = new mongoose.Types.ObjectId();
    Session.collection.findOne = async () => ({ _id: sessionId });
    User.findOne = () => ({ select: () => ({ lean: async () => ({ suspendedAt: null }) }) });
    User.findOneAndUpdate = () => ({ lean: async () => ({ settings: { persona: 'normal' } }) });
    AuditEvent.create = async (doc) => doc;
    Conversation.findOne = async (filter) => ({ _id: filter._id || new mongoose.Types.ObjectId(), userId: filter.userId, title: 'Cap Test' });
    Message.find = () => ({
        sort: () => ({
            limit: () => ({
                select: () => ({ lean: async () => [] }),
                lean: async () => []
            })
        })
    });

    try {
        const agent = request.agent(app);
        const cfg = await agent.get('/api/config').expect(200);

        // 1. Duplicate memory -> 409 MEMORY_EXISTS, 100 memories -> 409 LIMIT_REACHED, no unique index on factSchema
        assert.ok(
            !Fact.schema.indexes().some(([fields, opts]) => fields.fact === 1 && opts?.unique === true),
            'factSchema must not add a unique index on fact'
        );
        const capUserToken = createAccessToken('caps-user@example.com', sessionId);
        const capHeaders = { Origin: 'http://localhost:10000', Authorization: `Bearer ${capUserToken}`, 'X-CSRF-Token': cfg.body.csrfToken };

        Fact.findOne = () => ({ select: () => ({ lean: async () => ({ _id: new mongoose.Types.ObjectId() }) }) });
        const dupMem = await agent.post('/api/memories').set(capHeaders).send({ fact: 'Already saved' }).expect(409);
        assert.equal(dupMem.body.code, 'MEMORY_EXISTS');

        Fact.findOne = () => ({ select: () => ({ lean: async () => null }) });
        Fact.countDocuments = async () => 100;
        const fullMem = await agent.post('/api/memories').set(capHeaders).send({ fact: '101st fact' }).expect(409);
        assert.equal(fullMem.body.code, 'LIMIT_REACHED');

        // 2. Conversations cap: 200 -> 409 LIMIT_REACHED
        Conversation.countDocuments = async () => 200;
        const fullConv = await agent.post('/api/conversations').set(capHeaders).send({ title: '201st chat' }).expect(409);
        assert.equal(fullConv.body.code, 'LIMIT_REACHED');

        // 3. Reminders cap: 100 active -> 409, 500 total -> 409, PATCH cancelled->pending when 100 active -> 409
        Reminder.countDocuments = async (filter) => (filter.status ? 100 : 100);
        const fullActiveRem = await agent.post('/api/reminders').set(capHeaders).send({
            text: '101st active reminder',
            dueAt: new Date(Date.now() + 60 * 60_000).toISOString(),
            timeZone: 'Asia/Kolkata'
        }).expect(409);
        assert.equal(fullActiveRem.body.code, 'LIMIT_REACHED');

        Reminder.countDocuments = async (filter) => (filter.status ? 10 : 500);
        const fullTotalRem = await agent.post('/api/reminders').set(capHeaders).send({
            text: '501st total reminder',
            dueAt: new Date(Date.now() + 60 * 60_000).toISOString(),
            timeZone: 'Asia/Kolkata'
        }).expect(409);
        assert.equal(fullTotalRem.body.code, 'LIMIT_REACHED');

        Reminder.findOne = () => ({ select: () => ({ lean: async () => ({ _id: new mongoose.Types.ObjectId(), status: 'cancelled' }) }) });
        Reminder.countDocuments = async () => 100;
        const reactivateRem = await agent
            .patch(`/api/reminders/${new mongoose.Types.ObjectId()}`)
            .set(capHeaders)
            .send({ status: 'pending' })
            .expect(409);
        assert.equal(reactivateRem.body.code, 'LIMIT_REACHED');

        // 4. Per-user write limiter (60/min)
        const writeHeaders = { Origin: 'http://localhost:10000', Authorization: `Bearer ${createAccessToken('write-limit@example.com', sessionId)}`, 'X-CSRF-Token': cfg.body.csrfToken };
        for (let i = 0; i < 60; i++) {
            await agent.patch('/api/settings').set(writeHeaders).send({ persona: 'normal' }).expect(200);
        }
        const writeBlocked = await agent.patch('/api/settings').set(writeHeaders).send({ persona: 'normal' }).expect(429);
        assert.equal(writeBlocked.body.code, 'RATE_LIMITED');

        // 5. Per-user search limiter (60/min)
        const searchHeaders = { Authorization: `Bearer ${createAccessToken('search-limit@example.com', sessionId)}` };
        for (let i = 0; i < 60; i++) {
            await agent.get('/api/search?q=a').set(searchHeaders).expect(200);
        }
        const searchBlocked = await agent.get('/api/search?q=a').set(searchHeaders).expect(429);
        assert.equal(searchBlocked.body.code, 'RATE_LIMITED');

        // 6. Per-user export limiter (10/15m)
        const exportConvId = String(new mongoose.Types.ObjectId());
        const exportHeaders = { Authorization: `Bearer ${createAccessToken('export-limit@example.com', sessionId)}` };
        for (let i = 0; i < 10; i++) {
            await agent.get(`/api/conversations/${exportConvId}/export?format=txt`).set(exportHeaders).expect(200);
        }
        const exportBlocked = await agent.get(`/api/conversations/${exportConvId}/export?format=txt`).set(exportHeaders).expect(429);
        assert.equal(exportBlocked.body.code, 'RATE_LIMITED');

        // 7. UI displays 409/429 server error messages cleanly
        const scriptSource = fs.readFileSync(path.join(__dirname, '../../public/script.js'), 'utf8');
        assert.match(scriptSource, /error\?\.code === 'LIMIT_REACHED'/);
        assert.match(scriptSource, /createRequestError\(response, data, 'Unable to create reminder\.'\)/);
        assert.match(scriptSource, /response\.status === 429/);
    } finally {
        Session.collection.findOne = originals.sessionCollFindOne;
        User.findOne = originals.userFindOne;
        User.findOneAndUpdate = originals.userFindOneAndUpdate;
        Fact.findOne = originals.factFindOne;
        Fact.countDocuments = originals.factCountDocuments;
        Fact.create = originals.factCreate;
        Conversation.countDocuments = originals.convCountDocuments;
        Conversation.create = originals.convCreate;
        Conversation.findOne = originals.convFindOne;
        Message.find = originals.msgFind;
        Reminder.countDocuments = originals.remCountDocuments;
        Reminder.findOne = originals.remFindOne;
        Reminder.findOneAndUpdate = originals.remFindOneAndUpdate;
        AuditEvent.create = originals.auditCreate;
    }
});

// ---------------------------------------------------------------------------
// Item 5: Internal provider error text never reaches users
// ---------------------------------------------------------------------------
test('Item 5: /api/journal/generate, /ask, and /api/ask/stream hide provider error text and never forward provider 401', async () => {
    const marker = 'INTERNAL_PROVIDER_MARKER_9F8E7D';
    const quotaStore = createInMemoryQuotaStore('userKey');
    const modelsProto = Object.getPrototypeOf(new GoogleGenAI({ apiKey: 'stub' }).models);
    const originals = {
        fakeAi: process.env.FAKE_AI_RESPONSES,
        genInternal: modelsProto.generateContentInternal,
        genStreamInternal: modelsProto.generateContentStreamInternal,
        sessionCollFindOne: Session.collection.findOne,
        userFindOne: User.findOne,
        userFindOneAndUpdate: User.findOneAndUpdate,
        convFindOne: Conversation.findOne,
        msgFind: Message.find,
        msgCreate: Message.create,
        factFind: Fact.find,
        quotaUpdateOne: QuotaUsage.updateOne,
        quotaFindOneAndUpdate: QuotaUsage.findOneAndUpdate,
        quotaFindOne: QuotaUsage.findOne,
        auditCreate: AuditEvent.create
    };

    let nextError = null;
    modelsProto.generateContentInternal = async () => { throw nextError; };
    modelsProto.generateContentStreamInternal = async () => { throw nextError; };

    const sessionId = new mongoose.Types.ObjectId();
    const convId = new mongoose.Types.ObjectId();
    delete process.env.FAKE_AI_RESPONSES;
    Session.collection.findOne = async () => ({ _id: sessionId });
    User.findOne = () => ({ select: () => ({ lean: async () => ({ suspendedAt: null }) }) });
    User.findOneAndUpdate = () => ({ lean: async () => ({ settings: { journalEnabled: true, memoryEnabled: false } }) });
    Conversation.findOne = async (filter) => (String(filter._id) === String(convId) ? { _id: convId, userId: filter.userId, title: 'Err test' } : null);
    Message.find = () => ({ sort: () => ({ limit: () => ({ select: () => ({ lean: async () => [{ role: 'user', content: 'Hello', createdAt: new Date() }] }) }) }) });
    Message.create = async (payload) => ({ _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...payload });
    Fact.find = () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) });
    QuotaUsage.updateOne = quotaStore.updateOne;
    QuotaUsage.findOneAndUpdate = quotaStore.findOneAndUpdate;
    QuotaUsage.findOne = quotaStore.findOne;
    AuditEvent.create = async (doc) => doc;

    try {
        const agent = request.agent(app);
        const cfg = await agent.get('/api/config').expect(200);
        const headers = {
            Origin: 'http://localhost:10000',
            Authorization: `Bearer ${createAccessToken('error-hide@example.com', sessionId)}`,
            'X-CSRF-Token': cfg.body.csrfToken
        };

        // Journal: provider 429 & 503 -> 503 AI_BUSY without marker
        for (const status of [429, 503]) {
            nextError = Object.assign(new Error(`Gemini failed: ${marker}`), { status });
            const res = await agent.post('/api/journal/generate').set(headers).send({ period: 'daily' }).expect(503);
            assert.equal(res.body.code, 'AI_BUSY');
            assert.equal(JSON.stringify(res.body).includes(marker), false);
        }

        // /ask: provider 429 -> 429, 503 -> 503, 401 -> 500 (never 401), generic code AI_PIPELINE_FAILED, marker absent
        for (const [providerStatus, expectedStatus] of [[429, 429], [503, 503], [401, 500], [500, 500]]) {
            nextError = Object.assign(new Error(`Upstream failure: ${marker}`), { status: providerStatus });
            const res = await agent
                .post('/ask')
                .set(headers)
                .send({ conversationId: String(convId), question: 'Test err', attachments: [] })
                .expect(expectedStatus);
            assert.equal(res.body.code, 'AI_PIPELINE_FAILED');
            assert.equal(JSON.stringify(res.body).includes(marker), false);
        }

        // /ask still passes app-raised error through (CONVERSATION_NOT_FOUND)
        const missingConv = await agent
            .post('/ask')
            .set(headers)
            .send({ conversationId: String(new mongoose.Types.ObjectId()), question: 'Missing conv', attachments: [] })
            .expect(404);
        assert.equal(missingConv.body.code, 'CONVERSATION_NOT_FOUND');

        // /api/ask/stream SSE error event hides marker and maps 401 -> 500
        for (const [providerStatus, expectedStatus] of [[429, 429], [503, 503], [401, 500]]) {
            nextError = Object.assign(new Error(`Stream failure: ${marker}`), { status: providerStatus });
            const res = await agent
                .post('/api/ask/stream')
                .set(headers)
                .send({ conversationId: String(convId), question: 'Stream err', attachments: [] })
                .expect(200);
            assert.match(res.text, /event: error/);
            assert.equal(res.text.includes(marker), false);
            const dataMatch = res.text.match(/event: error\ndata: (.*)\n/);
            assert.ok(dataMatch);
            const parsed = JSON.parse(dataMatch[1]);
            assert.equal(parsed.code, 'AI_PIPELINE_FAILED');
            assert.equal(parsed.status, expectedStatus);
        }
    } finally {
        if (originals.fakeAi === undefined) delete process.env.FAKE_AI_RESPONSES;
        else process.env.FAKE_AI_RESPONSES = originals.fakeAi;
        modelsProto.generateContentInternal = originals.genInternal;
        modelsProto.generateContentStreamInternal = originals.genStreamInternal;
        Session.collection.findOne = originals.sessionCollFindOne;
        User.findOne = originals.userFindOne;
        User.findOneAndUpdate = originals.userFindOneAndUpdate;
        Conversation.findOne = originals.convFindOne;
        Message.find = originals.msgFind;
        Message.create = originals.msgCreate;
        Fact.find = originals.factFind;
        QuotaUsage.updateOne = originals.quotaUpdateOne;
        QuotaUsage.findOneAndUpdate = originals.quotaFindOneAndUpdate;
        QuotaUsage.findOne = originals.quotaFindOne;
        AuditEvent.create = originals.auditCreate;
    }
});

// ---------------------------------------------------------------------------
// Item 6: Exact jmt17.google.com allowlist & delete only on 404/410
// ---------------------------------------------------------------------------
test('Item 6: allows exact host jmt17.google.com and deletes subscriptions only on push 404/410', async () => {
    assert.equal(isValidPushEndpoint('https://jmt17.google.com/fcm/send/token-1'), true);
    assert.equal(isValidPushEndpoint('https://sub.jmt17.google.com/fcm/send/token-1'), false);
    assert.equal(isValidPushEndpoint('https://other.google.com/fcm/send/token-1'), false);

    const activeSessionId = new mongoose.Types.ObjectId();
    const goneSubId = new mongoose.Types.ObjectId();
    const deletedIds = [];
    const originals = {
        pushFind: PushSubscription.find,
        pushDeleteOne: PushSubscription.deleteOne,
        sessionFind: Session.find,
        sendNotification: webPush.sendNotification
    };

    PushSubscription.find = () => ({
        lean: async () => [{
            _id: goneSubId,
            userId: 'gone@example.com',
            authSessionId: activeSessionId,
            endpoint: 'https://jmt17.google.com/fcm/send/token-gone',
            keys: { p256dh: 'k', auth: 'a' }
        }]
    });
    Session.find = () => ({ select: () => ({ lean: async () => [{ _id: activeSessionId, userId: 'gone@example.com' }] }) });
    PushSubscription.deleteOne = async (filter) => {
        deletedIds.push(String(filter._id));
        return { deletedCount: 1 };
    };
    webPush.sendNotification = async () => {
        const err = new Error('Gone');
        err.statusCode = 410;
        throw err;
    };

    try {
        const reminder = { _id: new mongoose.Types.ObjectId(), userId: 'gone@example.com', text: 'Test', recurrence: 'none', deliveryAttempts: 0, save: async () => {} };
        await deliverReminder(reminder);
        assert.deepEqual(deletedIds, [String(goneSubId)]);
        assert.equal(reminder.deliveryAttempts, 1);
    } finally {
        PushSubscription.find = originals.pushFind;
        PushSubscription.deleteOne = originals.pushDeleteOne;
        Session.find = originals.sessionFind;
        webPush.sendNotification = originals.sendNotification;
    }
});
