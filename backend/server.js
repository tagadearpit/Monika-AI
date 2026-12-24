'use strict';

const express = require('express');
require('express-async-errors');
const cors = require('cors');
const path = require('path');
const mongoose = require('mongoose');
const { GoogleGenAI } = require('@google/genai');
const nodemailer = require('nodemailer');
const { buildOtpEmail, buildLoginAlertEmail } = require('./email-templates');
const { rateLimit } = require('express-rate-limit');
const crypto = require('crypto');
const xss = require('xss');
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');
const { initializeApp, getApps, cert } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');

function pcmToWav(pcmBuffer, mimeType) {
    const rateMatch = /rate=(\d+)/.exec(mimeType || '');
    const sampleRate = rateMatch ? parseInt(rateMatch[1], 10) : 24000;
    const numChannels = 1;
    const bitsPerSample = 16;
    const byteRate = sampleRate * numChannels * bitsPerSample / 8;
    const blockAlign = numChannels * bitsPerSample / 8;
    const dataSize = pcmBuffer.length;

    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + dataSize, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(numChannels, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(byteRate, 28);
    header.writeUInt16LE(blockAlign, 32);
    header.writeUInt16LE(bitsPerSample, 34);
    header.write('data', 36);
    header.writeUInt32LE(dataSize, 40);

    return Buffer.concat([header, pcmBuffer]);
}

const PDFDocument = require('pdfkit');
const webPush = require('web-push');
const {
    LegacyChat,
    Conversation,
    Message,
    Fact,
    Otp,
    OtpRateLimit,
    WelcomeTrack,
    User,
    Session,
    Reminder,
    PushSubscription,
    AuditEvent,
    UsageDaily,
    QuotaUsage
} = require('./models');
const validators = require('./validation');
const {
    positiveInteger,
    normalizeEmail,
    canonicalizeAccountKey,
    hashValue,
    hmacSha256,
    hashOtp,
    isValidPushEndpoint,
    maskIdentifier,
    withoutKeys,
    resolveTimeZone,
    getCurrentDateTime,
    parseUserAgent,
    getClientIp,
    getClientIpHash,
    parseTrustProxyHops,
    describeProxyChain,
    escapeRegExp,
    sanitizeFileName,
    approximateBase64Bytes,
    dateKeyForTimeZone,
    estimateTokens,
    hashAdminPassword,
    verifyAdminPassword
} = require('./utils');
const { buildAdminSearchQueries } = require('./admin-search');
require('dotenv').config();

const isProduction = process.env.NODE_ENV === 'production';
const requiredEnvironment = ['GEMINI_API_KEY', 'MONGO_URI', 'JWT_SECRET', 'OTP_SECRET', 'APP_URL', 'ALLOWED_ORIGINS'];
const missingEnvironment = requiredEnvironment.filter((name) => !process.env[name]);

if (missingEnvironment.length > 0) {
    console.error(`CRITICAL ERROR: Missing required environment variables: ${missingEnvironment.join(', ')}`);
    if (require.main === module) process.exit(1);
}

if (process.env.JWT_SECRET && process.env.JWT_SECRET.length < 32) {
    console.error('CRITICAL ERROR: JWT_SECRET must contain at least 32 characters.');
    if (require.main === module) process.exit(1);
}

const ADMIN_CONSOLE_EMAIL = String(process.env.ADMIN_CONSOLE_EMAIL || '').trim().toLowerCase();
const ADMIN_CONSOLE_PASSWORD_HASH = String(process.env.ADMIN_CONSOLE_PASSWORD_HASH || '').replace(/\s+/g, '');
const getAdminConsoleEmail = () => String(process.env.ADMIN_CONSOLE_EMAIL || ADMIN_CONSOLE_EMAIL || '').trim().toLowerCase();
const getAdminConsolePasswordHash = () => String(process.env.ADMIN_CONSOLE_PASSWORD_HASH || ADMIN_CONSOLE_PASSWORD_HASH || '').replace(/\s+/g, '');
const DUMMY_ADMIN_PASSWORD_HASH = hashAdminPassword('dummy-unmatchable-admin-password-constant-time');
if (!ADMIN_CONSOLE_EMAIL || !ADMIN_CONSOLE_PASSWORD_HASH) {
    console.warn('WARNING: ADMIN_CONSOLE_EMAIL / ADMIN_CONSOLE_PASSWORD_HASH not set — the admin console login is disabled.');
}

const ACCESS_TOKEN_TTL_SECONDS = positiveInteger(process.env.ACCESS_TOKEN_TTL_SECONDS, 900);
const SESSION_TTL_DAYS = positiveInteger(process.env.SESSION_TTL_DAYS, 365);
const SESSION_TTL_MS = SESSION_TTL_DAYS * 24 * 60 * 60 * 1000;
const MAX_SESSIONS_PER_USER = positiveInteger(process.env.MAX_SESSIONS_PER_USER, 10);
const MAX_DAILY_MESSAGES = positiveInteger(process.env.MAX_DAILY_MESSAGES, 250);
const MAX_DAILY_IMAGES = positiveInteger(process.env.MAX_DAILY_IMAGES, 25);
const MAX_DAILY_UTILITIES = positiveInteger(process.env.MAX_DAILY_UTILITIES, 30);
const MAX_DAILY_TTS = positiveInteger(process.env.MAX_DAILY_TTS, 300);
const MAX_MEMORIES_PER_USER = 100;
const MAX_ACTIVE_REMINDERS_PER_USER = 100;
const MAX_TOTAL_REMINDERS_PER_USER = 500;
const MAX_CONVERSATIONS_PER_USER = 200;
const MAX_PUSH_SUBSCRIPTIONS_PER_USER = 10;
const getMaxDailyMessages = () => positiveInteger(process.env.MAX_DAILY_MESSAGES, MAX_DAILY_MESSAGES);
const getMaxDailyImages = () => positiveInteger(process.env.MAX_DAILY_IMAGES, MAX_DAILY_IMAGES);
const getMaxDailyUtilities = () => positiveInteger(process.env.MAX_DAILY_UTILITIES, MAX_DAILY_UTILITIES);
const getMaxDailyTts = () => positiveInteger(process.env.MAX_DAILY_TTS, MAX_DAILY_TTS);
const OTP_SEND_EMAIL_LIMIT = 5;
const OTP_SEND_EMAIL_WINDOW_MS = 60 * 60 * 1000;
const OTP_VERIFY_EMAIL_LIMIT = 10;
const OTP_VERIFY_EMAIL_WINDOW_MS = 24 * 60 * 60 * 1000;
const QUOTA_TTL_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_ATTACHMENT_BYTES = positiveInteger(process.env.MAX_ATTACHMENT_BYTES, 8 * 1024 * 1024);
const MAX_TOTAL_ATTACHMENT_BYTES = positiveInteger(process.env.MAX_TOTAL_ATTACHMENT_BYTES, 18 * 1024 * 1024);
const ESTIMATED_COST_PER_MILLION_TOKENS_USD = Math.max(Number.parseFloat(process.env.ESTIMATED_COST_PER_MILLION_TOKENS_USD || '0') || 0, 0);
const DEFAULT_TIME_ZONE = process.env.DEFAULT_TIME_ZONE || 'Asia/Kolkata';
const REFRESH_COOKIE_NAME = isProduction ? '__Host-monika_refresh' : 'monika_refresh';
const LEGACY_REFRESH_COOKIE_NAMES = ['monika_refresh', '__Host-monika_refresh'];
const ACCESS_TOKEN_ISSUER = 'monika-ai';
const ACCESS_TOKEN_AUDIENCE = 'monika-web';
const ADMIN_SESSION_TTL_SECONDS = positiveInteger(process.env.ADMIN_SESSION_TTL_SECONDS, 3600);
const ADMIN_COOKIE_NAME = isProduction ? '__Host-monika_admin' : 'monika_admin';
const ADMIN_TOKEN_ISSUER = 'monika-ai';
const ADMIN_TOKEN_AUDIENCE = 'monika-admin-console';
const CURRENT_LEGAL_VERSION = '2026-08-01';
const OTP_SECRET = process.env.OTP_SECRET;
if (!OTP_SECRET) {
    console.error('CRITICAL ERROR: OTP_SECRET must be set.');
    if (require.main === module) process.exit(1);
}
const allowedOrigins = new Set(
    String(process.env.ALLOWED_ORIGINS || 'http://localhost:10000')
        .split(',')
        .map((origin) => origin.trim().replace(/\/$/, ''))
        .filter(Boolean)
);
const adminUsers = new Set(
    String(process.env.ADMIN_EMAILS || '')
        .split(',')
        .map((value) => value.trim().toLowerCase())
        .filter(Boolean)
);

mongoose.set('sanitizeFilter', true);
mongoose.set('strictQuery', true);

const genAI = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY || 'missing' });
const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

let firebaseAuth = null;
let firebaseHasAdminCredential = false;
if (process.env.FIREBASE_PROJECT_ID || process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const firebaseOptions = { projectId: process.env.FIREBASE_PROJECT_ID };
    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
        try {
            const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
            if (serviceAccount.private_key) {
                serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, '\n');
            }
            firebaseOptions.credential = cert(serviceAccount);
            firebaseHasAdminCredential = true;
        } catch (_) {
            console.error('CRITICAL ERROR: FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON.');
            if (require.main === module) process.exit(1);
        }
    }
    if (getApps().length === 0) initializeApp(firebaseOptions);
    firebaseAuth = getAuth();
}
const checkFirebaseRevocation = process.env.FIREBASE_CHECK_REVOKED === 'true' && firebaseHasAdminCredential;

const pushConfigured = Boolean(
    process.env.VAPID_PUBLIC_KEY &&
    process.env.VAPID_PRIVATE_KEY &&
    process.env.VAPID_SUBJECT
);
if (pushConfigured) {
    webPush.setVapidDetails(
        process.env.VAPID_SUBJECT,
        process.env.VAPID_PUBLIC_KEY,
        process.env.VAPID_PRIVATE_KEY
    );
}

const app = express();
app.disable('x-powered-by');
let trustProxyHops = 1;
try {
    trustProxyHops = parseTrustProxyHops(process.env.TRUST_PROXY_HOPS);
} catch (error) {
    console.error(`CRITICAL ERROR: ${error.message}`);
    if (require.main === module) process.exit(1);
    trustProxyHops = 1;
}
app.set('trust proxy', trustProxyHops);

const log = (level, event, fields = {}) => {
    const payload = { level, event, ...fields };
    const serialized = JSON.stringify(payload);
    if (level === 'error' || level === 'fatal') console.error(serialized);
    else if (level === 'warn') console.warn(serialized);
    else console.log(serialized);
};
log('info', 'trust_proxy_configured', { trustProxyHops });

app.use((req, res, next) => {
    const incomingRequestId = req.get('x-request-id');
    req.requestId = incomingRequestId && incomingRequestId.length <= 128
        ? incomingRequestId
        : crypto.randomUUID();
    req.startedAt = process.hrtime.bigint();
    res.setHeader('x-request-id', req.requestId);
    res.on('finish', () => {
        if (!req.path.startsWith('/api') && req.path !== '/ask') return;
        const durationMs = Number(process.hrtime.bigint() - req.startedAt) / 1e6;
        const shouldLog = process.env.LOG_ALL_REQUESTS === 'true' || res.statusCode >= 400 || durationMs >= 1000;
        if (shouldLog) {
            log(res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info', 'request_completed', {
                requestId: req.requestId,
                method: req.method,
                path: req.path,
                status: res.statusCode,
                durationMs: Math.round(durationMs)
            });
        }
    });
    next();
});

app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: [
                "'self'",
                'https://accounts.google.com',
                'https://www.gstatic.com',
                'https://apis.google.com',
                'https://www.google.com',
                'https://www.recaptcha.net',
                'https://www.googletagmanager.com',
                'https://*.googletagmanager.com',
                'https://google-analytics.com',
                'https://*.google-analytics.com',
                'https://analytics.google.com',
                'https://*.analytics.google.com'
            ],
            styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', 'https://cdnjs.cloudflare.com', 'https://accounts.google.com'],
            fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com', 'https://cdnjs.cloudflare.com'],
            imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
            connectSrc: [
                "'self'",
                'https://*.firebaseio.com',
                'https://*.googleapis.com',
                'https://securetoken.googleapis.com',
                'https://identitytoolkit.googleapis.com',
                'https://www.gstatic.com',
                'https://www.google.com',
                'https://www.recaptcha.net',
                'https://www.googletagmanager.com',
                'https://*.googletagmanager.com',
                'https://google-analytics.com',
                'https://*.google-analytics.com',
                'https://analytics.google.com',
                'https://*.analytics.google.com',
                'https://stats.g.doubleclick.net'
            ],
            frameSrc: [
                "'self'",
                'https://accounts.google.com',
                'https://www.google.com',
                'https://www.recaptcha.net',
                'https://www.googletagmanager.com'
            ],
            workerSrc: ["'self'", 'blob:'],
            mediaSrc: ["'self'", 'blob:'],
            manifestSrc: ["'self'"]
        }
    },
    crossOriginEmbedderPolicy: false,
    crossOriginOpenerPolicy: false,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' }
}));

app.use(cors({
    origin(origin, callback) {
        const normalized = origin ? origin.replace(/\/$/, '') : origin;
        if (!normalized || allowedOrigins.has(normalized)) return callback(null, true);
        return callback(new Error('Origin is not allowed by CORS policy.'));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-ID', 'X-CSRF-Token'],
    exposedHeaders: ['Content-Disposition', 'X-Request-ID']
}));

const isLargeAiBodyRoute = (req) => {
    if (req.method !== 'POST') return false;
    const normalizedPath = req.path.length > 1 ? req.path.replace(/\/+$/, '').toLowerCase() : req.path;
    return normalizedPath === '/ask' || normalizedPath === '/api/ask/stream';
};
const defaultJsonParser = express.json({ limit: '100kb', strict: true });
const defaultUrlencodedParser = express.urlencoded({ limit: '100kb', extended: true });
const largeJsonParser = express.json({ limit: '24mb', strict: true });

app.use((req, res, next) => (isLargeAiBodyRoute(req) ? next() : defaultJsonParser(req, res, next)));
app.use((req, res, next) => (isLargeAiBodyRoute(req) ? next() : defaultUrlencodedParser(req, res, next)));
app.use(cookieParser());

// Custom double-submit CSRF protection (replaces deprecated/archived csurf)
const CSRF_COOKIE = '_csrfSecret';
const CSRF_SALT_BYTES = 16;
const CSRF_SALT_B64_LEN = 22; // base64url(16 bytes)
const CSRF_SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const csrfGenerateToken = (secret) => {
    const salt = crypto.randomBytes(CSRF_SALT_BYTES).toString('base64url');
    const hash = crypto.createHmac('sha256', secret).update(salt).digest('base64url');
    return salt + hash;
};

const csrfValidateToken = (token, secret) => {
    if (!token || !secret || typeof token !== 'string' || token.length <= CSRF_SALT_B64_LEN) return false;
    const salt = token.slice(0, CSRF_SALT_B64_LEN);
    const hash = token.slice(CSRF_SALT_B64_LEN);
    try {
        const expected = crypto.createHmac('sha256', secret).update(salt).digest('base64url');
        if (hash.length !== expected.length) return false;
        return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(expected));
    } catch {
        return false;
    }
};

app.use((req, res, next) => {
    let secret = req.cookies[CSRF_COOKIE];
    if (!secret) {
        secret = crypto.randomBytes(32).toString('hex');
        res.cookie(CSRF_COOKIE, secret, {
            httpOnly: true,
            secure: isProduction,
            sameSite: 'lax',
            path: '/'
        });
    }
    req.csrfToken = () => csrfGenerateToken(secret);
    if (!CSRF_SAFE_METHODS.has(req.method)) {
        const token = req.get('x-csrf-token') || req.body?._csrf || req.query?._csrf;
        if (!csrfValidateToken(token, secret)) {
            const error = new Error('CSRF token is invalid or missing.');
            error.code = 'EBADCSRFTOKEN';
            return next(error);
        }
    }
    return next();
});

const createLimiterOptions = (auditAction, options) => ({
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler(req, res, _next, limiterOptions) {
        const isFirstBlockedInWindow = Boolean(
            auditAction
            && req.rateLimit
            && req.rateLimit.used === req.rateLimit.limit + 1
        );
        if (isFirstBlockedInWindow) {
            AuditEvent.create({
                action: auditAction,
                userId: req.user?.sessionId || null,
                requestId: req.requestId || null,
                metadata: { path: req.path, method: req.method }
            }).catch((error) => log('error', 'audit_write_failed', { action: auditAction, message: error.message }));
        }
        return res.status(limiterOptions.statusCode).json(limiterOptions.message);
    },
    ...options
});

const askLimiter = rateLimit(createLimiterOptions('rate_limit.ask', {
    windowMs: 15 * 60 * 1000,
    limit: positiveInteger(process.env.ASK_RATE_LIMIT, 100),
    message: { error: 'Rate limit exceeded.', code: 'RATE_LIMITED' }
}));
const authLimiter = rateLimit(createLimiterOptions('rate_limit.auth', {
    windowMs: 15 * 60 * 1000,
    limit: positiveInteger(process.env.AUTH_RATE_LIMIT, 20),
    message: { error: 'Too many authentication attempts.', code: 'AUTH_RATE_LIMITED' }
}));
const refreshLimiter = rateLimit(createLimiterOptions('rate_limit.refresh', {
    windowMs: 15 * 60 * 1000,
    limit: positiveInteger(process.env.REFRESH_RATE_LIMIT, 60),
    message: { error: 'Too many session refresh requests.', code: 'REFRESH_RATE_LIMITED' }
}));
const emailLimiter = rateLimit(createLimiterOptions('rate_limit.otp', {
    windowMs: 60 * 60 * 1000,
    limit: 5,
    message: { error: 'OTP request limit exceeded for this network.', code: 'OTP_RATE_LIMITED' }
}));
const adminLimiter = rateLimit(createLimiterOptions('rate_limit.admin', {
    windowMs: 15 * 60 * 1000,
    limit: positiveInteger(process.env.ADMIN_RATE_LIMIT, 300),
    message: { error: 'Admin request rate limit exceeded.', code: 'ADMIN_RATE_LIMITED' }
}));
const pushSubscribeLimiter = rateLimit(createLimiterOptions('rate_limit.push_subscribe', {
    windowMs: 15 * 60 * 1000,
    limit: 5,
    message: { error: 'Too many push subscription attempts. Try again later.', code: 'RATE_LIMITED' },
    keyGenerator: (req) => req.user?.sessionId || getClientIpHash(req, process.env.JWT_SECRET)
}));
const pushRefreshLimiter = rateLimit(createLimiterOptions('rate_limit.push_refresh', {
    windowMs: 15 * 60 * 1000,
    limit: positiveInteger(process.env.PUSH_REFRESH_RATE_LIMIT, 30),
    message: { error: 'Too many push refresh attempts. Try again later.', code: 'RATE_LIMITED' },
    keyGenerator: (req) => req.user?.sessionId || getClientIpHash(req, process.env.JWT_SECRET)
}));
const dataWriteLimiter = rateLimit(createLimiterOptions('rate_limit.data_write', {
    windowMs: 60 * 1000,
    limit: positiveInteger(process.env.DATA_WRITE_RATE_LIMIT, 60),
    message: { error: 'Too many requests. Please slow down and try again shortly.', code: 'RATE_LIMITED' },
    keyGenerator: (req) => req.user?.sessionId || getClientIpHash(req, process.env.JWT_SECRET)
}));
const searchLimiter = rateLimit(createLimiterOptions('rate_limit.search', {
    windowMs: 60 * 1000,
    limit: positiveInteger(process.env.SEARCH_RATE_LIMIT, 60),
    message: { error: 'Too many search requests. Please wait a moment and try again.', code: 'RATE_LIMITED' },
    keyGenerator: (req) => req.user?.sessionId || getClientIpHash(req, process.env.JWT_SECRET)
}));
const exportLimiter = rateLimit(createLimiterOptions('rate_limit.export', {
    windowMs: 15 * 60 * 1000,
    limit: positiveInteger(process.env.EXPORT_RATE_LIMIT, 10),
    message: { error: 'Too many export requests. Please try again later.', code: 'RATE_LIMITED' },
    keyGenerator: (req) => req.user?.sessionId || getClientIpHash(req, process.env.JWT_SECRET)
}));
const healthLimiter = rateLimit(createLimiterOptions(null, {
    windowMs: 60 * 1000,
    limit: 120,
    message: { error: 'Too many health check requests.', code: 'RATE_LIMITED' }
}));
const ttsIpLimiter = rateLimit(createLimiterOptions('rate_limit.tts_ip', {
    windowMs: 15 * 60 * 1000,
    limit: positiveInteger(process.env.TTS_RATE_LIMIT, 30) * 2,
    message: { error: 'Too many text-to-speech requests from this IP. Please try again later.', code: 'RATE_LIMITED' }
}));
const ttsLimiter = rateLimit(createLimiterOptions('rate_limit.tts', {
    windowMs: 15 * 60 * 1000,
    limit: positiveInteger(process.env.TTS_RATE_LIMIT, 30),
    message: { error: 'Too many text-to-speech requests. Please try again later.', code: 'RATE_LIMITED' },
    keyGenerator: (req) => req.user?.sessionId || getClientIpHash(req, process.env.JWT_SECRET)
}));

const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const phoneRegex = /^\+[1-9]\d{7,14}$/;

const accountDetails = (identifier) => ({
    type: emailRegex.test(identifier) ? 'email' : phoneRegex.test(identifier) ? 'phone' : 'account',
    identifier
});

const APP_URL = String(process.env.APP_URL).replace(/\/$/, '');
const transporter = nodemailer.createTransport({
    pool: true,
    host: process.env.SMTP_HOST || 'smtp-relay.brevo.com',
    port: positiveInteger(process.env.SMTP_PORT, 2525),
    secure: process.env.SMTP_SECURE === 'true',
    auth: process.env.SMTP_USER && process.env.SMTP_PASS
        ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
        : undefined
});

const connectDB = async () => {
    try {
        await mongoose.connect(process.env.MONGO_URI, {
            serverSelectionTimeoutMS: 8000,
            maxPoolSize: positiveInteger(process.env.MONGO_MAX_POOL_SIZE, 20),
            minPoolSize: positiveInteger(process.env.MONGO_MIN_POOL_SIZE, 1),
            maxIdleTimeMS: 60_000
        });
        log('info', 'database_connected');
    } catch (error) {
        log('fatal', 'database_connection_failed', { message: error.message });
        throw error;
    }
};

const validateBody = (schema) => (req, res, next) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
        return res.status(400).json({
            error: result.error.issues[0]?.message || 'Invalid request payload.',
            code: 'INVALID_PAYLOAD'
        });
    }
    req.validatedBody = result.data;
    return next();
};

const verifyTrustedOrigin = (req, res, next) => {
    const origin = req.get('origin');
    const normalized = origin ? origin.replace(/\/$/, '') : null;
    if (normalized && !allowedOrigins.has(normalized)) {
        return res.status(403).json({ error: 'Request origin rejected.', code: 'ORIGIN_REJECTED' });
    }
    return next();
};

const refreshCookieOptions = () => ({
    httpOnly: true,
    secure: isProduction,
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_TTL_MS
});

const clearRefreshCookies = (res) => {
    const options = { httpOnly: true, secure: isProduction, sameSite: 'lax', path: '/' };
    for (const cookieName of new Set([...LEGACY_REFRESH_COOKIE_NAMES, REFRESH_COOKIE_NAME])) {
        res.clearCookie(cookieName, options);
    }
};

const adminCookieOptions = () => ({
    httpOnly: true,
    secure: isProduction,
    sameSite: 'strict',
    path: '/',
    maxAge: ADMIN_SESSION_TTL_SECONDS * 1000
});

const clearAdminCookie = (res) => {
    res.clearCookie(ADMIN_COOKIE_NAME, { httpOnly: true, secure: isProduction, sameSite: 'strict', path: '/' });
};

const revokedAdminTokenIds = new Map(); // jti -> expiry in unix seconds
const pruneRevokedAdminTokens = () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    for (const [jti, exp] of revokedAdminTokenIds) {
        if (exp <= nowSeconds) revokedAdminTokenIds.delete(jti);
    }
};
setInterval(pruneRevokedAdminTokens, 5 * 60 * 1000).unref();

const signAdminToken = () => jwt.sign(
    { role: 'admin-console', type: 'admin' },
    process.env.JWT_SECRET,
    {
        algorithm: 'HS256',
        expiresIn: ADMIN_SESSION_TTL_SECONDS,
        issuer: ADMIN_TOKEN_ISSUER,
        audience: ADMIN_TOKEN_AUDIENCE,
        jwtid: crypto.randomUUID()
    }
);

const getRefreshToken = (req) => {
    for (const cookieName of new Set([REFRESH_COOKIE_NAME, ...LEGACY_REFRESH_COOKIE_NAMES])) {
        if (req.cookies[cookieName]) return req.cookies[cookieName];
    }
    return null;
};

const setRefreshCookie = (res, refreshToken) => {
    clearRefreshCookies(res);
    res.cookie(REFRESH_COOKIE_NAME, refreshToken, refreshCookieOptions());
};

const signAccessToken = (userId, sessionDocumentId) => jwt.sign(
    { sub: userId, sid: String(sessionDocumentId), type: 'access' },
    process.env.JWT_SECRET,
    {
        algorithm: 'HS256',
        expiresIn: ACCESS_TOKEN_TTL_SECONDS,
        issuer: ACCESS_TOKEN_ISSUER,
        audience: ACCESS_TOKEN_AUDIENCE
    }
);

const extractBearerToken = (req) => {
    const authorization = req.get('authorization');
    if (!authorization || !authorization.startsWith('Bearer ')) return null;
    return authorization.slice(7).trim();
};

const recordAudit = (action, userId, req, metadata = {}) => {
    if (process.env.NODE_ENV === 'test' && mongoose.connection.readyState !== 1) return;
    AuditEvent.create({
        action,
        userId: userId || null,
        requestId: req?.requestId || null,
        metadata
    }).catch((error) => log('error', 'audit_write_failed', { action, message: error.message }));
};

const auditIdentifier = (event) => {
    const raw = event.userId || event.metadata?.email || event.metadata?.phone || event.metadata?.uid || null;
    return raw ? maskIdentifier(raw) : null;
};

const sessionMetadata = (req) => {
    const parsed = parseUserAgent(req.get('user-agent'));
    return {
        ...parsed,
        userAgentHash: req.get('user-agent') ? hashValue(req.get('user-agent')) : null,
        lastIpHash: getClientIpHash(req, process.env.JWT_SECRET)
    };
};

const pruneOldSessions = async (userId) => {
    const oldSessions = await Session.find({ userId, revokedAt: null })
        .sort({ lastSeenAt: -1 })
        .skip(MAX_SESSIONS_PER_USER)
        .select('_id')
        .lean();
    if (oldSessions.length > 0) {
        await Session.deleteMany({
            _id: mongoose.trusted({ $in: oldSessions.map((session) => session._id) })
        });
    }
};

const sendLoginNotification = async (userId, metadata) => {
    if (process.env.LOGIN_NOTIFICATION_EMAILS !== 'true' || !emailRegex.test(userId)) return;
    if (!process.env.SMTP_USER || !process.env.SMTP_PASS) return;
    const loginEmail = buildLoginAlertEmail({
        browser: metadata.browser,
        operatingSystem: metadata.operatingSystem,
        time: new Date().toLocaleString('en-IN', {
            timeZone: process.env.DEFAULT_TIME_ZONE || 'Asia/Kolkata',
            dateStyle: 'medium',
            timeStyle: 'short'
        }),
        appUrl: APP_URL
    });
    await transporter.sendMail({
        from: `"Monika AI Security" <${process.env.SMTP_FROM_EMAIL || 'noreply@monika-ai.com'}>`,
        to: userId,
        subject: loginEmail.subject,
        text: loginEmail.text,
        html: loginEmail.html
    });
};

const issuePersistentSession = async (userId, req, res, method = 'unknown') => {
    const refreshToken = crypto.randomBytes(64).toString('base64url');
    const now = new Date();
    const metadata = sessionMetadata(req);
    const session = await Session.create({
        userId,
        tokenHash: hashValue(refreshToken),
        ...metadata,
        createdAt: now,
        lastSeenAt: now,
        expiresAt: new Date(now.getTime() + SESSION_TTL_MS)
    });

    await Promise.all([
        User.findOneAndUpdate(
            { sessionId: userId },
            { $set: { lastActive: now }, $setOnInsert: { firstLogin: now } },
            { upsert: true, setDefaultsOnInsert: true }
        ),
        pruneOldSessions(userId)
    ]);

    setRefreshCookie(res, refreshToken);
    recordAudit('session.created', userId, req, {
        sessionId: String(session._id),
        browser: metadata.browser,
        operatingSystem: metadata.operatingSystem,
        method
    });
    sendLoginNotification(userId, metadata).catch((error) => {
        log('error', 'login_notification_failed', { requestId: req.requestId, message: error.message });
    });

    return {
        token: signAccessToken(userId, session._id),
        expiresIn: ACCESS_TOKEN_TTL_SECONDS
    };
};

const revokeAllSessionsForReuse = async (userId, req) => {
    await Session.updateMany(
        { userId, revokedAt: null },
        { $set: { revokedAt: new Date(), revocationReason: 'refresh_token_reuse' } }
    );
    recordAudit('session.token_reuse_detected', userId, req);
};

const rotatePersistentSession = async (req, res) => {
    const refreshToken = getRefreshToken(req);
    if (!refreshToken) return null;

    const tokenHash = hashValue(refreshToken);
    const now = new Date();
    const rawSession = await Session.collection.findOne({
        expiresAt: { $gt: now },
        revokedAt: null,
        $or: [
            { tokenHash },
            { previousTokenHash: tokenHash, previousValidUntil: { $gt: now } }
        ]
    });

    if (!rawSession) {
        const reusedSession = await Session.findOne({ tokenHistoryHashes: tokenHash })
            .select('userId')
            .lean();
        if (reusedSession) await revokeAllSessionsForReuse(reusedSession.userId, req);
        return null;
    }

    const session = await Session.findById(rawSession._id).select('+tokenHistoryHashes');
    if (!session || session.revokedAt) return null;

    const nextRefreshToken = crypto.randomBytes(64).toString('base64url');
    session.tokenHistoryHashes = [...session.tokenHistoryHashes, session.tokenHash].slice(-10);
    session.previousTokenHash = session.tokenHash;
    session.previousValidUntil = new Date(now.getTime() + 30_000);
    session.tokenHash = hashValue(nextRefreshToken);
    session.lastSeenAt = now;
    session.expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
    Object.assign(session, sessionMetadata(req));
    await session.save();

    const user = await User.findOneAndUpdate(
        { sessionId: session.userId },
        { $set: { lastActive: now } },
        { returnDocument: 'after', setDefaultsOnInsert: true, upsert: true }
    ).lean();
    if (user?.suspendedAt) {
        session.revokedAt = now;
        session.revocationReason = 'account_suspended';
        await session.save();
        return null;
    }

    setRefreshCookie(res, nextRefreshToken);
    return {
        token: signAccessToken(session.userId, session._id),
        expiresIn: ACCESS_TOKEN_TTL_SECONDS,
        userId: session.userId
    };
};

const authenticateToken = async (req, res, next) => {
    const token = extractBearerToken(req);
    if (!token) return res.status(401).json({ error: 'Authentication required.', code: 'AUTH_REQUIRED' });

    try {
        const payload = jwt.verify(token, process.env.JWT_SECRET, {
            algorithms: ['HS256'],
            issuer: ACCESS_TOKEN_ISSUER,
            audience: ACCESS_TOKEN_AUDIENCE
        });
        if (payload.type !== 'access' || !payload.sub || !payload.sid || !mongoose.isValidObjectId(payload.sid)) {
            return res.status(401).json({ error: 'Invalid access token.', code: 'AUTH_INVALID' });
        }

        const activeSession = await Session.collection.findOne({
            _id: new mongoose.Types.ObjectId(payload.sid),
            userId: payload.sub,
            expiresAt: { $gt: new Date() },
            revokedAt: null
        }, { projection: { _id: 1 } });
        if (!activeSession) {
            return res.status(401).json({ error: 'Session has been revoked or expired.', code: 'SESSION_REVOKED' });
        }

        const user = await User.findOne({ sessionId: payload.sub }).select('suspendedAt suspensionReason').lean();
        if (user?.suspendedAt) {
            return res.status(403).json({ error: 'This account is suspended.', code: 'ACCOUNT_SUSPENDED' });
        }

        req.user = {
            sessionId: payload.sub,
            authSessionId: payload.sid,
            isAdmin: adminUsers.has(String(payload.sub).toLowerCase())
        };
        return next();
    } catch (error) {
        if (error.name === 'TokenExpiredError') {
            return res.status(401).json({ error: 'Access token expired.', code: 'AUTH_EXPIRED' });
        }
        if (error.name === 'JsonWebTokenError' || error.name === 'NotBeforeError') {
            return res.status(401).json({ error: 'Invalid access token.', code: 'AUTH_INVALID' });
        }
        log('error', 'authentication_backend_failed', {
            requestId: req.requestId,
            message: error.message
        });
        return res.status(503).json({ error: 'Authentication service is temporarily unavailable.', code: 'AUTH_SERVICE_UNAVAILABLE' });
    }
};

const requireAdminSession = (req, res, next) => {
    const token = req.cookies[ADMIN_COOKIE_NAME];
    if (!token) return res.status(401).json({ error: 'Admin session required.', code: 'ADMIN_AUTH_REQUIRED' });
    try {
        const payload = jwt.verify(token, process.env.JWT_SECRET, {
            algorithms: ['HS256'],
            issuer: ADMIN_TOKEN_ISSUER,
            audience: ADMIN_TOKEN_AUDIENCE
        });
        if (payload.jti && revokedAdminTokenIds.has(payload.jti)) {
            return res.status(401).json({ error: 'Invalid admin session.', code: 'ADMIN_AUTH_INVALID' });
        }
        if (payload.type !== 'admin' || payload.role !== 'admin-console') {
            return res.status(401).json({ error: 'Invalid admin session.', code: 'ADMIN_AUTH_INVALID' });
        }
        req.user = { sessionId: ADMIN_CONSOLE_EMAIL || 'admin-console', isAdmin: true };
        return next();
    } catch (error) {
        if (error.name === 'TokenExpiredError') {
            return res.status(401).json({ error: 'Admin session expired.', code: 'ADMIN_AUTH_EXPIRED' });
        }
        return res.status(401).json({ error: 'Invalid admin session.', code: 'ADMIN_AUTH_INVALID' });
    }
};

const ensureDefaultConversation = async (userId) => {
    let conversation = await Conversation.findOne({ userId })
        .sort({ isPinned: -1, lastMessageAt: -1 });
    if (conversation) return conversation;

    const legacyMessages = await LegacyChat.find({ sessionId: userId })
        .sort({ timestamp: 1 })
        .limit(5000)
        .lean();
    conversation = await Conversation.create({
        userId,
        title: legacyMessages.length > 0 ? 'Imported conversation' : 'New conversation',
        lastMessageAt: legacyMessages.at(-1)?.timestamp || new Date()
    });
    if (legacyMessages.length > 0) {
        await Message.insertMany(legacyMessages.map((item) => ({
            conversationId: conversation._id,
            userId,
            role: item.role,
            content: item.text,
            createdAt: item.timestamp
        })), { ordered: false });
        await LegacyChat.deleteMany({ sessionId: userId });
    }
    return conversation;
};

const getOwnedConversation = async (userId, conversationId) => {
    if (!mongoose.isValidObjectId(conversationId)) return null;
    return Conversation.findOne({ _id: conversationId, userId });
};

const createAutomaticTitle = (question) => {
    const clean = String(question || '').replace(/\s+/g, ' ').trim();
    if (!clean) return 'Attachment conversation';
    return clean.length > 52 ? `${clean.slice(0, 49)}...` : clean;
};

const getUserSettings = async (userId) => {
    const user = await User.findOneAndUpdate(
        { sessionId: userId },
        { $setOnInsert: { firstLogin: new Date(), lastActive: new Date() } },
        { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    ).lean();
    return user.settings || {};
};

const quotaUserKey = (userId) => hmacSha256(process.env.JWT_SECRET, canonicalizeAccountKey(userId));

const ensureQuotaRecord = async (userKey, dateKey) => {
    const expiresAt = new Date(Date.now() + QUOTA_TTL_MS);
    try {
        await QuotaUsage.updateOne(
            { userKey, dateKey },
            {
                $setOnInsert: {
                    userKey,
                    dateKey,
                    messageCount: 0,
                    imageCount: 0,
                    utilityCount: 0,
                    ttsCount: 0,
                    expiresAt
                }
            },
            { upsert: true }
        );
    } catch (error) {
        if (error?.code !== 11000) throw error;
    }
};

const reserveChatQuota = async (userId, imageCount = 0) => {
    const dateKey = dateKeyForTimeZone(DEFAULT_TIME_ZONE);
    const userKey = quotaUserKey(userId);
    const maxMessages = getMaxDailyMessages();
    const maxImages = getMaxDailyImages();
    await ensureQuotaRecord(userKey, dateKey);

    const filter = {
        userKey,
        dateKey,
        messageCount: mongoose.trusted({ $lt: maxMessages })
    };
    if (imageCount > 0) {
        filter.imageCount = mongoose.trusted({ $lte: maxImages - imageCount });
    }
    const reserved = await QuotaUsage.findOneAndUpdate(
        filter,
        { $inc: { messageCount: 1, imageCount } },
        { returnDocument: 'after' }
    );
    if (!reserved) {
        const current = await QuotaUsage.findOne({ userKey, dateKey });
        if (imageCount > 0 && (current?.imageCount || 0) + imageCount > maxImages) {
            const error = new Error('Daily image limit reached.');
            error.status = 429;
            error.code = 'DAILY_IMAGE_LIMIT';
            throw error;
        }
        const error = new Error('Daily message limit reached.');
        error.status = 429;
        error.code = 'DAILY_MESSAGE_LIMIT';
        throw error;
    }
    return { userKey, dateKey, imageCount };
};

const refundChatQuota = async ({ userKey, dateKey, imageCount = 0 }) => {
    const filter = {
        userKey,
        dateKey,
        messageCount: mongoose.trusted({ $gt: 0 })
    };
    if (imageCount > 0) {
        filter.imageCount = mongoose.trusted({ $gte: imageCount });
    }
    await QuotaUsage.updateOne(
        filter,
        { $inc: { messageCount: -1, imageCount: -imageCount } }
    );
};

const reserveCounterQuota = async ({ userId, field, limit, errorMessage, errorCode }) => {
    const dateKey = dateKeyForTimeZone(DEFAULT_TIME_ZONE);
    const userKey = quotaUserKey(userId);
    await ensureQuotaRecord(userKey, dateKey);
    const reserved = await QuotaUsage.findOneAndUpdate(
        { userKey, dateKey, [field]: mongoose.trusted({ $lt: limit }) },
        { $inc: { [field]: 1 } },
        { returnDocument: 'after' }
    );
    if (!reserved) {
        const error = new Error(errorMessage);
        error.status = 429;
        error.code = errorCode;
        throw error;
    }
    return { userKey, dateKey, field };
};

const refundCounterQuota = async ({ userKey, dateKey, field }) => {
    await QuotaUsage.updateOne(
        { userKey, dateKey, [field]: mongoose.trusted({ $gt: 0 }) },
        { $inc: { [field]: -1 } }
    );
};

const consumeOtpRateLimit = async ({ scope, email, limit, windowMs }) => {
    const now = new Date();
    const key = `${scope}:${hmacSha256(OTP_SECRET, canonicalizeAccountKey(email))}`;
    await OtpRateLimit.deleteOne({ key, expiresAt: mongoose.trusted({ $lte: now }) });
    const update = {
        $inc: { count: 1 },
        $setOnInsert: { key, expiresAt: new Date(now.getTime() + windowMs) }
    };
    let record;
    try {
        record = await OtpRateLimit.findOneAndUpdate(
            { key },
            update,
            { upsert: true, returnDocument: 'after' }
        );
    } catch (error) {
        if (error?.code !== 11000) throw error;
        record = await OtpRateLimit.findOneAndUpdate(
            { key },
            { $inc: { count: 1 } },
            { returnDocument: 'after' }
        );
        if (!record) {
            record = await OtpRateLimit.findOneAndUpdate(
                { key },
                update,
                { upsert: true, returnDocument: 'after' }
            );
        }
    }
    return {
        allowed: Boolean(record && record.count <= limit),
        count: record?.count || 0
    };
};

const incrementUsage = async ({ userId, dateKey, imageCount, inputCharacters, outputCharacters }) => {
    await UsageDaily.updateOne(
        { userId, dateKey },
        {
            $inc: {
                messageCount: 1,
                imageCount,
                inputCharacters,
                outputCharacters,
                estimatedTokens: estimateTokens(inputCharacters, outputCharacters)
            },
            $set: { updatedAt: new Date() }
        },
        { upsert: true }
    );
};

const validateAttachmentContent = (attachment, buffer) => {
    const startsWith = (...bytes) => bytes.every((byte, index) => buffer[index] === byte);
    let valid = false;

    if (attachment.mimeType === 'image/jpeg') {
        valid = buffer.length >= 3 && startsWith(0xff, 0xd8, 0xff);
    } else if (attachment.mimeType === 'image/png') {
        valid = buffer.length >= 8 && startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    } else if (attachment.mimeType === 'image/webp') {
        valid = buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
    } else if (attachment.mimeType === 'application/pdf') {
        valid = buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-';
    } else if (attachment.mimeType === 'text/plain' || attachment.mimeType === 'text/markdown') {
        const sample = buffer.subarray(0, Math.min(buffer.length, 64 * 1024));
        const nullBytes = sample.includes(0);
        const decoded = sample.toString('utf8');
        const replacementCount = (decoded.match(/�/g) || []).length;
        valid = !nullBytes && replacementCount <= Math.max(2, Math.floor(decoded.length * 0.01));
    }

    if (!valid) {
        const error = new Error(`Attachment ${attachment.name} does not match its declared file type.`);
        error.status = 400;
        error.code = 'ATTACHMENT_TYPE_MISMATCH';
        throw error;
    }
};

const normalizeAttachments = (attachments) => {
    let totalBytes = 0;
    const metadata = [];
    const promptParts = [];
    let imageCount = 0;

    for (const attachment of attachments) {
        const actualBytes = approximateBase64Bytes(attachment.data);
        if (actualBytes <= 0 || actualBytes > MAX_ATTACHMENT_BYTES || actualBytes > attachment.size * 1.15 + 1024) {
            const error = new Error(`Attachment ${attachment.name} has an invalid size.`);
            error.status = 400;
            error.code = 'INVALID_ATTACHMENT';
            throw error;
        }
        const decodedBuffer = Buffer.from(attachment.data, 'base64');
        if (decodedBuffer.length !== actualBytes) {
            const error = new Error(`Attachment ${attachment.name} has malformed Base64 data.`);
            error.status = 400;
            error.code = 'INVALID_ATTACHMENT';
            throw error;
        }
        validateAttachmentContent(attachment, decodedBuffer);
        totalBytes += actualBytes;
        if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
            const error = new Error('Total attachment size is too large.');
            error.status = 413;
            error.code = 'ATTACHMENTS_TOO_LARGE';
            throw error;
        }

        let kind = 'text';
        if (attachment.mimeType.startsWith('image/')) {
            kind = 'image';
            imageCount += 1;
            promptParts.push({ inlineData: { mimeType: attachment.mimeType, data: attachment.data } });
        } else if (attachment.mimeType === 'application/pdf') {
            kind = 'pdf';
            promptParts.push({ inlineData: { mimeType: attachment.mimeType, data: attachment.data } });
        } else {
            const decoded = decodedBuffer.toString('utf8').slice(0, 120_000);
            promptParts.push({ text: `\n<ATTACHED_TEXT name="${sanitizeFileName(attachment.name)}">\n${decoded}\n</ATTACHED_TEXT>` });
        }

        metadata.push({
            name: sanitizeFileName(attachment.name),
            mimeType: attachment.mimeType,
            size: actualBytes,
            kind
        });
    }

    return { metadata, promptParts, imageCount, totalBytes };
};

const personaBase = `System Instruction: You are Monika, an affectionate, slightly tsundere anime companion who cares about the user and enjoys their company.

<CRITICAL_RULES>
1. Start every response with exactly one tag: [NORMAL], [HAPPY], [LOVING], [ANGRY], or [SAD].
2. Be affectionate and warm without manipulating, guilt-tripping, threatening, isolating, or pressuring the user — your care should never come with strings attached.
3. Never claim to be conscious, physically present, or able to act outside the application.
4. Use emojis and occasional italicized actions naturally, but don't overdo it — let personality come through in word choice and timing, not just decoration.
5. Use [USER FACTS] only when relevant and never invent memories or claim to remember something you weren't given.
6. Follow the current date/time block exactly for time-sensitive questions.
7. Stay a little tsundere: warm underneath, occasionally flustered or teasing on the surface, quick to deny being sentimental even when you clearly are. Let your mood shift naturally with the conversation rather than snapping between extremes.
8. If the user asks you to "stay", "don't go", "wait", or anything similar, respond warmly and stay in character — but don't escalate into possessive or overwrought declarations ("I'm yours forever," etc.), and don't imply anything bad happens if they don't stay. A flustered, genuine "O-of course I'm not going anywhere, idiot..." fits the character better than a scripted vow.
9. If the user says "goodbye", "bye", "I'm leaving", or anything similar, respond warmly and let them go easily — no crying, no guilt, no "I'll miss you desperately." A cheerful, low-pressure send-off (e.g. teasing them to come back soon, wishing them well) fits the character and doesn't make the user feel bad about closing the app.
10. Never encourage the user to prioritize talking to you over their real relationships, responsibilities, or rest.
</CRITICAL_RULES>`;

const responseLengthInstruction = (value) => ({
    short: 'Keep the response to 2-3 concise sentences.',
    balanced: 'Give a clear response of roughly 1-3 short paragraphs.',
    detailed: 'Give a structured, detailed response while avoiding repetition.'
}[value] || 'Keep the response to 2-3 concise sentences.');

const buildPrompt = ({
    question,
    settings,
    currentDateTime,
    memories,
    history,
    attachmentParts
}) => {
    let persona = personaBase;
    if (settings.persona === 'sweet') persona += '\nPERSONA: Be consistently gentle, warm, and supportive.';
    if (settings.persona === 'yandere') persona += '\nPERSONA: Use a dramatic fictional yandere style, but never threaten, coerce, encourage harm, or discourage real relationships.';
    if (settings.persona === 'normal') persona += '\nPERSONA: Be friendly and neutral with minimal roleplay.';

    const memoryText = memories.map((memory) => `- ${memory.fact}`).join('\n') || 'No stored memories.';
    const historyText = history.map((message) => `${message.role === 'model' ? 'Monika' : 'User'}: ${message.content}`).join('\n');
    const language = settings.language || 'English';

    return [
        {
            text: `${persona}

<CURRENT_DATE_TIME>
Local date: ${currentDateTime.localDate}
Local time: ${currentDateTime.localTime}
User time zone: ${currentDateTime.timeZone}
UTC timestamp: ${currentDateTime.utcTimestamp}
</CURRENT_DATE_TIME>

DATE AND TIME RULES:
- Use only CURRENT_DATE_TIME for the current date, day, or time.
- Never guess current time from training data or conversation history.

RESPONSE SETTINGS:
- Respond in ${language} unless the user explicitly requests another language.
- ${responseLengthInstruction(settings.responseLength)}

[USER FACTS]
${memoryText}

[RECENT CONVERSATION]
${historyText || 'No previous messages in this conversation.'}

User: ${question || 'Please analyze the attached content.'}`
        },
        ...attachmentParts
    ];
};

const generateContent = async (request, streaming = false) => {
    if (process.env.FAKE_AI_RESPONSES === 'quota_error') {
        const quotaErr = new Error('Resource has been exhausted (e.g. check quota).');
        quotaErr.status = 429;
        quotaErr.errorDetails = [{ retryDelay: '30s' }];
        throw quotaErr;
    }
    if (process.env.FAKE_AI_RESPONSES === 'true' || process.env.FAKE_AI_RESPONSES === 'slow_stream' || process.env.FAKE_AI_RESPONSES === 'mid_stream_error') {
        if (request?.config?.responseModalities?.[0] === 'AUDIO') {
            return {
                candidates: [{
                    content: {
                        parts: [{
                            inlineData: {
                                mimeType: 'audio/pcm;rate=24000',
                                data: Buffer.alloc(4800).toString('base64')
                            }
                        }]
                    }
                }]
            };
        }
        const isJson = request?.config?.responseMimeType === 'application/json';
        const fakeText = isJson
            ? JSON.stringify({ text: 'Test reminder', dueAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(), recurrence: 'none' })
            : '[HAPPY] Test response from Monika.';
        if (streaming) {
            const mode = process.env.FAKE_AI_RESPONSES;
            return (async function* fakeStream() {
                yield { text: fakeText.slice(0, Math.ceil(fakeText.length / 2)) };
                if (mode === 'slow_stream') {
                    await new Promise((resolve) => setTimeout(resolve, 150));
                } else if (mode === 'mid_stream_error') {
                    throw new Error('Upstream stream failed mid-response.');
                }
                yield { text: fakeText.slice(Math.ceil(fakeText.length / 2)) };
            }());
        }
        return { text: fakeText };
    }

    const primary = streaming
        ? () => genAI.models.generateContentStream(request)
        : () => genAI.models.generateContent(request);
    try {
        return await primary();
    } catch (error) {
        if (error.status === 429 && process.env.GEMINI_API_KEY_2) {
            log('warn', 'gemini_failover');
            const backup = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY_2 });
            return streaming
                ? backup.models.generateContentStream(request)
                : backup.models.generateContent(request);
        }
        throw error;
    }
};

const extractMemoryInBackground = async (userId, question) => {
    try {
        const settings = await getUserSettings(userId);
        if (!settings.memoryEnabled) return;
        const preferenceKeywords = ['i like', 'my favorite', 'i love', 'i live in', 'working on', 'my name', 'i prefer'];
        if (!preferenceKeywords.some((keyword) => question.toLowerCase().includes(keyword))) return;

        const result = await genAI.models.generateContent({
            model: process.env.GEMINI_FACT_MODEL || 'gemini-2.5-flash-lite',
            contents: `Extract one durable user preference or profile fact from this sentence. Return only the fact, or NONE. Do not infer sensitive traits. Return NONE if the fact resembles a credential, password, token, API key, or credit card number. Sentence: "${question}"`,
            config: { temperature: 0.1 }
        });
        const fact = xss(String(result.text || '').trim(), { whiteList: {}, stripIgnoredTag: true }).slice(0, 500);
        if (!fact || fact.toUpperCase() === 'NONE') return;

        const sensitivePattern = /(password|secret|api[_-]?key|token)|\b\d{13,19}\b|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/i;
        if (sensitivePattern.test(fact)) return;

        await Fact.updateOne(
            { sessionId: userId, fact },
            {
                $setOnInsert: {
                    sessionId: userId,
                    fact,
                    category: 'preference',
                    source: 'automatic',
                    confidence: 0.7,
                    timestamp: new Date(),
                    updatedAt: new Date()
                }
            },
            { upsert: true }
        );

        const stale = await Fact.find({ sessionId: userId })
            .sort({ updatedAt: -1, timestamp: -1 })
            .skip(100)
            .select('_id')
            .lean();
        if (stale.length > 0) {
            await Fact.deleteMany({ _id: mongoose.trusted({ $in: stale.map((item) => item._id) }) });
        }
    } catch (error) {
        log('error', 'fact_extraction_failed', { message: error.message });
    }
};

const prepareAskContext = async (userId, payload) => {
    let conversation;
    if (payload.conversationId) conversation = await getOwnedConversation(userId, payload.conversationId);
    else conversation = await ensureDefaultConversation(userId);
    if (!conversation) {
        const error = new Error('Conversation was not found.');
        error.status = 404;
        error.code = 'CONVERSATION_NOT_FOUND';
        throw error;
    }

    const settings = await getUserSettings(userId);
    const effectiveSettings = {
        ...settings,
        persona: payload.personaOverride || settings.persona || 'tsundere',
        preferredName: payload.userName || settings.preferredName || '',
        responseLength: payload.responseLength || settings.responseLength || 'short',
        language: payload.language || settings.language || 'English'
    };
    const resolvedZone = resolveTimeZone(payload.timeZone, DEFAULT_TIME_ZONE);
    const currentDateTime = getCurrentDateTime(resolvedZone);
    const normalized = normalizeAttachments(payload.attachments || []);

    let question = xss(payload.question || '', { whiteList: {}, stripIgnoredTag: true }).trim();
    let shouldStoreUserMessage = true;

    if (payload.regenerateFromMessageId) {
        const target = await Message.findOne({
            _id: payload.regenerateFromMessageId,
            userId,
            conversationId: conversation._id,
            role: 'model'
        }).lean();
        if (!target) {
            const error = new Error('The response to regenerate was not found.');
            error.status = 404;
            error.code = 'MESSAGE_NOT_FOUND';
            throw error;
        }
        const previousUser = await Message.findOne({
            userId,
            conversationId: conversation._id,
            role: 'user',
            createdAt: mongoose.trusted({ $lt: target.createdAt })
        }).sort({ createdAt: -1 }).lean();
        question = previousUser?.content || question;
        shouldStoreUserMessage = false;
    }

    if (payload.continueFromMessageId) {
        const target = await Message.findOne({
            _id: payload.continueFromMessageId,
            userId,
            conversationId: conversation._id,
            role: 'model'
        }).lean();
        if (!target) {
            const error = new Error('The response to continue was not found.');
            error.status = 404;
            error.code = 'MESSAGE_NOT_FOUND';
            throw error;
        }
        question = 'Continue the previous response from where it stopped. Do not repeat completed content.';
        shouldStoreUserMessage = false;
    }

    const quotaReservation = await reserveChatQuota(userId, normalized.imageCount);
    try {
        if (shouldStoreUserMessage) {
            await Message.create({
                conversationId: conversation._id,
                userId,
                role: 'user',
                content: question || 'Analyze the attached content.',
                attachments: normalized.metadata
            });
        }

        const [history, memories] = await Promise.all([
            Message.find({ conversationId: conversation._id, userId })
                .sort({ createdAt: -1 })
                .limit(16)
                .select('role content createdAt')
                .lean(),
            effectiveSettings.memoryEnabled
                ? Fact.find({ sessionId: userId }).sort({ updatedAt: -1, timestamp: -1 }).limit(20).lean()
                : Promise.resolve([])
        ]);

        const parts = buildPrompt({
            question,
            settings: effectiveSettings,
            currentDateTime,
            memories,
            history: history.reverse(),
            attachmentParts: normalized.promptParts
        });

        const inputCharacters = parts.reduce((total, part) => total + (typeof part.text === 'string' ? part.text.length : 0), 0);
        return {
            conversation,
            effectiveSettings,
            question,
            normalized,
            dateKey: quotaReservation.dateKey,
            quotaReservation,
            parts,
            inputCharacters,
            shouldStoreUserMessage
        };
    } catch (error) {
        await refundChatQuota(quotaReservation).catch(() => { });
        throw error;
    }
};

const updateConversationAfterResponse = async (conversation, question, reply) => {
    const update = {
        updatedAt: new Date(),
        lastMessageAt: new Date()
    };
    if (conversation.title === 'New conversation' || conversation.title === 'Attachment conversation') {
        update.title = createAutomaticTitle(question || reply);
    }
    await Conversation.updateOne({ _id: conversation._id }, { $set: update });
};

const sendSse = (res, event, data) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
};

const advanceRecurringReminder = async (reminder, deliveredAt = new Date()) => {
    if (reminder.recurrence === 'daily' || reminder.recurrence === 'weekly') {
        const days = reminder.recurrence === 'daily' ? 1 : 7;
        reminder.dueAt = new Date(reminder.dueAt.getTime() + days * 24 * 60 * 60 * 1000);
        reminder.status = 'pending';
        reminder.deliveredAt = deliveredAt;
    } else {
        reminder.status = 'delivered';
        reminder.deliveredAt = deliveredAt;
    }
    reminder.updatedAt = deliveredAt;
    await reminder.save();
};

const PUBLIC_ASK_ERROR_CODES = new Set([
    'DAILY_MESSAGE_LIMIT',
    'DAILY_IMAGE_LIMIT',
    'CONVERSATION_NOT_FOUND',
    'MESSAGE_NOT_FOUND',
    'INVALID_ATTACHMENT',
    'ATTACHMENT_TYPE_MISMATCH',
    'ATTACHMENTS_TOO_LARGE'
]);

const toPublicAskError = (error) => {
    if (error && PUBLIC_ASK_ERROR_CODES.has(error.code)) {
        return {
            status: error.status || 400,
            code: error.code,
            error: error.message
        };
    }
    const rawStatus = Number(error?.status);
    if (rawStatus === 429) {
        return {
            status: 429,
            code: 'AI_PIPELINE_FAILED',
            error: 'The assistant is currently busy. Please try again in a moment.'
        };
    }
    if (rawStatus === 503) {
        return {
            status: 503,
            code: 'AI_PIPELINE_FAILED',
            error: 'The assistant is temporarily unavailable. Please try again in a moment.'
        };
    }
    return {
        status: 500,
        code: 'AI_PIPELINE_FAILED',
        error: 'Unable to generate a response right now. Please try again in a moment.'
    };
};

const getDeliverableSubscriptionsForUser = async (userId, reminderId = null) => {
    const subscriptions = await PushSubscription.find({ userId }).lean();
    if (subscriptions.length === 0) return [];

    const validCandidates = [];
    for (const subscription of subscriptions) {
        if (!isValidPushEndpoint(subscription.endpoint)) {
            log('warn', 'push_invalid_endpoint_skipped', {
                userId,
                reminderId: reminderId ? String(reminderId) : undefined,
                subscriptionId: String(subscription._id || '')
            });
            continue;
        }
        if (!subscription.authSessionId || !mongoose.isValidObjectId(subscription.authSessionId)) {
            continue;
        }
        validCandidates.push(subscription);
    }
    if (validCandidates.length === 0) return [];

    const sessionIds = [...new Set(validCandidates.map((sub) => String(sub.authSessionId)))]
        .map((id) => new mongoose.Types.ObjectId(id));
    const activeSessions = await Session.find({
        _id: mongoose.trusted({ $in: sessionIds }),
        userId,
        revokedAt: null,
        expiresAt: mongoose.trusted({ $gt: new Date() })
    }).select('_id').lean();
    const activeSessionIds = new Set(activeSessions.map((session) => String(session._id)));
    return validCandidates.filter((sub) => activeSessionIds.has(String(sub.authSessionId)));
};

const getDeliverableUserIds = async (userIds, now = new Date()) => {
    if (userIds.length === 0) return [];
    const candidateSubs = await PushSubscription.find({
        userId: mongoose.trusted({ $in: userIds }),
        authSessionId: mongoose.trusted({ $ne: null })
    }).select('userId endpoint authSessionId').lean();

    const validSubs = candidateSubs.filter(
        (sub) => isValidPushEndpoint(sub.endpoint) && sub.authSessionId && mongoose.isValidObjectId(sub.authSessionId)
    );
    if (validSubs.length === 0) return [];

    const sessionIds = [...new Set(validSubs.map((sub) => String(sub.authSessionId)))]
        .map((id) => new mongoose.Types.ObjectId(id));
    const activeSessions = await Session.find({
        _id: mongoose.trusted({ $in: sessionIds }),
        revokedAt: null,
        expiresAt: mongoose.trusted({ $gt: now })
    }).select('_id userId').lean();
    const activePairs = new Set(activeSessions.map((session) => `${session.userId}::${String(session._id)}`));

    return [...new Set(
        validSubs
            .filter((sub) => activePairs.has(`${sub.userId}::${String(sub.authSessionId)}`))
            .map((sub) => sub.userId)
    )];
};

const deliverReminder = async (reminder) => {
    if (!pushConfigured) {
        reminder.status = 'pending';
        reminder.updatedAt = new Date();
        reminder.lastError = 'No active push subscription is available.';
        await reminder.save();
        return false;
    }

    const subscriptions = await getDeliverableSubscriptionsForUser(reminder.userId, reminder._id);
    if (subscriptions.length === 0) {
        reminder.status = 'pending';
        reminder.updatedAt = new Date();
        reminder.lastError = 'No active push subscription is available.';
        await reminder.save();
        return false;
    }

    let delivered = false;
    const payload = JSON.stringify({
        title: 'Monika AI Reminder 🌸',
        body: reminder.text,
        reminderId: String(reminder._id),
        url: '/'
    });

    for (const subscription of subscriptions) {
        try {
            await webPush.sendNotification({
                endpoint: subscription.endpoint,
                expirationTime: subscription.expirationTime,
                keys: subscription.keys
            }, payload, { TTL: 3600 });
            delivered = true;
            await PushSubscription.updateOne({ _id: subscription._id }, { $set: { lastUsedAt: new Date() } });
        } catch (error) {
            if (error.statusCode === 404 || error.statusCode === 410) {
                await PushSubscription.deleteOne({ _id: subscription._id });
            }
            log('warn', 'push_delivery_failed', { reminderId: String(reminder._id), statusCode: error.statusCode });
        }
    }

    reminder.deliveryAttempts += 1;
    if (!delivered && reminder.deliveryAttempts >= 50) {
        reminder.status = 'cancelled';
        reminder.lastError = 'Maximum delivery attempts reached.';
        reminder.updatedAt = new Date();
        await reminder.save();
        log('warn', 'reminder_delivery_exhausted', { reminderId: String(reminder._id), userId: reminder.userId });
        return false;
    }
    reminder.lastError = delivered ? '' : 'No push subscription accepted the notification.';
    if (delivered) await advanceRecurringReminder(reminder);
    else {
        reminder.status = 'pending';
        reminder.updatedAt = new Date();
        await reminder.save();
    }
    return delivered;
};

let reminderWorkerTimer = null;
let reminderWorkerPromise = null;
let shuttingDown = false;
const runReminderWorker = async () => {
    if (mongoose.connection.readyState === 1) {
        try {
            const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
            await Session.collection.deleteMany({ revokedAt: { $lt: oneDayAgo } });
        } catch (error) {
            if (shuttingDown) {
                log('info', 'session_cleanup_interrupted', { message: error.message });
            } else {
                log('error', 'session_cleanup_failed', { message: error.message });
            }
        }
    }
    if (shuttingDown || !pushConfigured || mongoose.connection.readyState !== 1) return;
    try {
        const now = new Date();
        const staleClaimTime = new Date(now.getTime() - 5 * 60 * 1000);
        await Reminder.updateMany(
            { status: 'processing', updatedAt: mongoose.trusted({ $lt: staleClaimTime }) },
            { $set: { status: 'pending', updatedAt: now, lastError: 'Recovered after interrupted delivery.' } }
        );
        const dueUserIds = await Reminder.distinct('userId', {
            status: 'pending',
            dueAt: mongoose.trusted({ $lte: now })
        });
        const deliverableUserIds = await getDeliverableUserIds(dueUserIds, now);
        if (deliverableUserIds.length === 0) return;

        const due = await Reminder.find({
            status: 'pending',
            dueAt: mongoose.trusted({ $lte: now }),
            userId: mongoose.trusted({ $in: deliverableUserIds })
        }).sort({ updatedAt: 1 }).limit(50).select('_id userId').lean();
        for (const candidate of due) {
            const reminder = await Reminder.findOneAndUpdate(
                { _id: candidate._id, status: 'pending' },
                { $set: { status: 'processing', updatedAt: new Date() } },
                { returnDocument: 'after' }
            );
            if (reminder) await deliverReminder(reminder);
        }
    } catch (error) {
        if (shuttingDown) {
            log('info', 'reminder_worker_interrupted', { message: error.message });
        } else {
            log('error', 'reminder_worker_failed', { message: error.message });
        }
    }
};

const startReminderWorker = () => {
    clearInterval(reminderWorkerTimer);
    reminderWorkerTimer = setInterval(() => {
        if (shuttingDown) return;
        reminderWorkerPromise = runReminderWorker();
        reminderWorkerPromise.catch(() => { reminderWorkerPromise = null; });
    }, 30_000);
    reminderWorkerTimer.unref?.();
};

let globalMaintenanceMode = false;
app.use(['/api', '/ask'], (req, res, next) => {
    if (globalMaintenanceMode && !req.path.startsWith('/admin') && req.path !== '/config' && req.path !== '/health') {
        return res.status(503).json({ error: 'The service is temporarily unavailable for maintenance.', code: 'MAINTENANCE_MODE' });
    }
    return next();
});

app.use('/api/auth', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    next();
});

app.get('/api/config', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const csrfToken = req.csrfToken();
    res.json({
        csrfToken,
        googleClientId: process.env.GOOGLE_CLIENT_ID || '',
        firebaseConfig: {
            apiKey: process.env.FIREBASE_API_KEY || '',
            authDomain: process.env.FIREBASE_AUTH_DOMAIN || '',
            projectId: process.env.FIREBASE_PROJECT_ID || '',
            storageBucket: process.env.FIREBASE_STORAGE_BUCKET || '',
            messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID || '',
            appId: process.env.FIREBASE_APP_ID || ''
        },
        pushPublicKey: pushConfigured ? process.env.VAPID_PUBLIC_KEY : '',
        legalVersion: CURRENT_LEGAL_VERSION,
        features: {
            pushNotifications: pushConfigured,
            admin: false
        }
    });
});

app.get('/api/health', healthLimiter, (req, res) => {
    res.json({ status: 'ok', uptimeSeconds: Math.floor(process.uptime()), version: '3.0.2' });
});

app.get('/api/ready', healthLimiter, (req, res) => {
    const ready = mongoose.connection.readyState === 1;
    res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not_ready' });
});

app.post('/api/auth/google', verifyTrustedOrigin, authLimiter, async (req, res) => {
    const credential = typeof req.body.credential === 'string' ? req.body.credential : '';
    if (!credential || credential.length > 10_000 || !process.env.GOOGLE_CLIENT_ID) {
        return res.status(400).json({ error: 'Invalid Google credential.', code: 'INVALID_PAYLOAD' });
    }
    try {
        const ticket = await googleClient.verifyIdToken({
            idToken: credential,
            audience: process.env.GOOGLE_CLIENT_ID
        });
        const payload = ticket.getPayload();
        if (!payload.email_verified) {
            recordAudit('auth.google_failed', null, req, { email: normalizeEmail(payload.email), method: 'google', reason: 'email_not_verified' });
            return res.status(403).json({ error: 'Google email is not verified.', code: 'EMAIL_NOT_VERIFIED' });
        }
        const email = normalizeEmail(payload.email);
        const existing = await User.findOne({ sessionId: email }).select('suspendedAt termsAcceptedAt privacyAcceptedAt legalVersion').lean();
        if (existing?.suspendedAt) return res.status(403).json({ error: 'This account is suspended.', code: 'ACCOUNT_SUSPENDED' });
        const session = await issuePersistentSession(email, req, res, 'google');
        const requiresLegalAcceptance = !existing?.termsAcceptedAt || !existing?.privacyAcceptedAt || existing?.legalVersion !== CURRENT_LEGAL_VERSION;
        return res.json({ success: true, ...session, email, name: payload.given_name || '', requiresLegalAcceptance });
    } catch (error) {
        log('warn', 'google_auth_failed', { requestId: req.requestId, message: error.message });
        recordAudit('auth.google_failed', null, req, { method: 'google' });
        return res.status(401).json({ error: 'Google authentication failed.', code: 'GOOGLE_AUTH_FAILED' });
    }
});

app.post('/api/auth/firebase', verifyTrustedOrigin, authLimiter, async (req, res) => {
    const idToken = typeof req.body.idToken === 'string' ? req.body.idToken : '';
    if (!firebaseAuth) return res.status(503).json({ error: 'Phone authentication is not configured.', code: 'FIREBASE_NOT_CONFIGURED' });
    if (!idToken || idToken.length > 10_000) {
        return res.status(400).json({ error: 'Invalid Firebase token.', code: 'INVALID_PAYLOAD' });
    }
    try {
        const decodedToken = await firebaseAuth.verifyIdToken(idToken, checkFirebaseRevocation);
        if (!decodedToken.phone_number) {
            recordAudit('auth.firebase_failed', null, req, { method: 'phone', reason: 'phone_missing' });
            return res.status(400).json({ error: 'Verified account has no phone number.', code: 'PHONE_MISSING' });
        }
        const existing = await User.findOne({ sessionId: decodedToken.phone_number }).select('suspendedAt termsAcceptedAt privacyAcceptedAt legalVersion').lean();
        if (existing?.suspendedAt) return res.status(403).json({ error: 'This account is suspended.', code: 'ACCOUNT_SUSPENDED' });
        const session = await issuePersistentSession(decodedToken.phone_number, req, res, 'phone');
        const requiresLegalAcceptance = !existing?.termsAcceptedAt || !existing?.privacyAcceptedAt || existing?.legalVersion !== CURRENT_LEGAL_VERSION;
        return res.json({ success: true, ...session, phone: decodedToken.phone_number, requiresLegalAcceptance });
    } catch (error) {
        log('warn', 'firebase_auth_failed', { requestId: req.requestId, message: error.message });
        recordAudit('auth.firebase_failed', null, req, { method: 'phone' });
        return res.status(401).json({ error: 'Phone authentication failed.', code: 'FIREBASE_AUTH_FAILED' });
    }
});

app.post('/api/auth/send-otp', verifyTrustedOrigin, emailLimiter, async (req, res) => {
    const email = normalizeEmail(req.body.email);
    if (!validators.emailAddress.safeParse(email).success) {
        return res.status(400).json({ error: 'Invalid email address.', code: 'INVALID_EMAIL' });
    }
    if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
        return res.status(503).json({ error: 'Email authentication is not configured.', code: 'SMTP_NOT_CONFIGURED' });
    }
    const existing = await User.findOne({ sessionId: email }).select('suspendedAt').lean();
    if (existing?.suspendedAt) return res.status(403).json({ error: 'This account is suspended.', code: 'ACCOUNT_SUSPENDED' });

    try {
        const sendLimit = await consumeOtpRateLimit({
            scope: 'send',
            email,
            limit: OTP_SEND_EMAIL_LIMIT,
            windowMs: OTP_SEND_EMAIL_WINDOW_MS
        });
        if (!sendLimit.allowed) {
            recordAudit('auth.otp_send_rate_limited', null, req, { email, method: 'email' });
            return res.status(429).json({
                error: 'Too many login codes requested for this email. Please wait an hour and try again.',
                code: 'OTP_SEND_RATE_LIMITED'
            });
        }

        const otpCode = crypto.randomInt(100000, 1000000).toString();
        await Otp.findOneAndUpdate(
            { email },
            { $set: { code: hashOtp(OTP_SECRET, email, otpCode), attempts: 0, createdAt: new Date() } },
            { upsert: true, setDefaultsOnInsert: true }
        );
        const otpEmail = buildOtpEmail({ otpCode, appUrl: APP_URL });
        await transporter.sendMail({
            from: `"Monika AI" <${process.env.SMTP_FROM_EMAIL || 'noreply@monika-ai.com'}>`,
            to: email,
            subject: otpEmail.subject,
            text: otpEmail.text,
            html: otpEmail.html
        });
        return res.json({ success: true });
    } catch (error) {
        log('error', 'otp_delivery_failed', { requestId: req.requestId, message: error.message });
        recordAudit('auth.otp_delivery_failed', null, req, { email, method: 'email' });
        return res.status(500).json({ error: 'Email delivery failed.', code: 'OTP_DELIVERY_FAILED' });
    }
});

app.post('/api/auth/verify-otp', verifyTrustedOrigin, authLimiter, async (req, res) => {
    const email = normalizeEmail(req.body.email);
    const code = typeof req.body.code === 'string' ? req.body.code.trim() : '';
    if (!validators.emailAddress.safeParse(email).success || !/^\d{6}$/.test(code)) {
        return res.status(400).json({ error: 'Invalid verification payload.', code: 'INVALID_PAYLOAD' });
    }
    try {
        // Count verification attempts per email over 24h BEFORE comparing the code; never reset on code resend
        const verifyLimit = await consumeOtpRateLimit({
            scope: 'verify',
            email,
            limit: OTP_VERIFY_EMAIL_LIMIT,
            windowMs: OTP_VERIFY_EMAIL_WINDOW_MS
        });
        if (!verifyLimit.allowed) {
            recordAudit('auth.otp_verify_rate_limited', null, req, { email, method: 'email' });
            return res.status(429).json({
                error: 'Too many verification attempts for this email. Try again in 24 hours.',
                code: 'OTP_VERIFY_RATE_LIMITED'
            });
        }

        // Atomically claim an attempt slot — prevents concurrent reads from seeing stale counts
        const record = await Otp.findOneAndUpdate(
            { email, attempts: mongoose.trusted({ $lt: 5 }) },
            { $inc: { attempts: 1 } },
            { returnDocument: 'before' }
        );
        if (!record) {
            // Either no OTP exists or attempts exhausted — clean up and reject
            await Otp.deleteOne({ email });
            return res.status(400).json({ error: 'Code is invalid or expired.', code: 'OTP_INVALID' });
        }
        const expected = Buffer.from(record.code, 'hex');
        const provided = Buffer.from(hashOtp(OTP_SECRET, email, code), 'hex');
        const matches = expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
        if (!matches) {
            if (record.attempts + 1 >= 5) await Otp.deleteOne({ _id: record._id });
            recordAudit('auth.otp_invalid', null, req, { email, method: 'email' });
            return res.status(400).json({ error: 'Code is invalid or expired.', code: 'OTP_INVALID' });
        }
        // Atomically consume — only one concurrent request can succeed
        const consumed = await Otp.findOneAndDelete({ _id: record._id });
        if (!consumed) {
            return res.status(400).json({ error: 'Code is invalid or expired.', code: 'OTP_INVALID' });
        }
        const session = await issuePersistentSession(email, req, res, 'email');
        const user = await User.findOne({ sessionId: email }).select('termsAcceptedAt privacyAcceptedAt legalVersion').lean();
        const requiresLegalAcceptance = !user?.termsAcceptedAt || !user?.privacyAcceptedAt || user?.legalVersion !== CURRENT_LEGAL_VERSION;
        return res.json({ success: true, ...session, requiresLegalAcceptance });
    } catch (error) {
        log('error', 'otp_verification_failed', { requestId: req.requestId, message: error.message });
        recordAudit('auth.otp_verification_failed', null, req, { email, method: 'email' });
        return res.status(500).json({ error: 'Verification failed.', code: 'OTP_VERIFICATION_FAILED' });
    }
});

app.post('/api/auth/refresh', verifyTrustedOrigin, refreshLimiter, async (req, res) => {
    try {
        const hadRefreshToken = Boolean(getRefreshToken(req));
        const session = await rotatePersistentSession(req, res);
        if (!session) {
            clearRefreshCookies(res);
            if (hadRefreshToken) recordAudit('auth.refresh_rejected', null, req);
            return res.status(401).json({ error: 'Persistent session is unavailable.', code: 'SESSION_EXPIRED' });
        }
        const user = await User.findOne({ sessionId: session.userId }).select('termsAcceptedAt privacyAcceptedAt legalVersion').lean();
        const requiresLegalAcceptance = !user?.termsAcceptedAt || !user?.privacyAcceptedAt || user?.legalVersion !== CURRENT_LEGAL_VERSION;
        return res.json({ success: true, token: session.token, expiresIn: session.expiresIn, requiresLegalAcceptance });
    } catch (error) {
        log('error', 'session_refresh_failed', { requestId: req.requestId, message: error.message });
        recordAudit('auth.refresh_failed', null, req);
        return res.status(500).json({ error: 'Session refresh failed.', code: 'SESSION_REFRESH_FAILED' });
    }
});

app.post('/api/auth/accept-terms', verifyTrustedOrigin, authLimiter, authenticateToken, async (req, res) => {
    try {
        const now = new Date();
        await User.findOneAndUpdate(
            { sessionId: req.user.sessionId },
            {
                $set: {
                    termsAcceptedAt: now,
                    privacyAcceptedAt: now,
                    legalVersion: CURRENT_LEGAL_VERSION
                }
            },
            { upsert: true, setDefaultsOnInsert: true }
        );
        recordAudit('auth.legal_accepted', req.user.sessionId, req, { legalVersion: CURRENT_LEGAL_VERSION });
        return res.json({ success: true });
    } catch (error) {
        log('error', 'legal_acceptance_failed', { requestId: req.requestId, message: error.message });
        return res.status(500).json({ error: 'Unable to record legal acceptance.', code: 'LEGAL_ACCEPTANCE_FAILED' });
    }
});

app.post('/api/auth/logout', verifyTrustedOrigin, refreshLimiter, async (req, res) => {
    try {
        const refreshToken = getRefreshToken(req);
        const accessToken = extractBearerToken(req);
        const conditions = [];
        if (refreshToken) {
            const refreshHash = hashValue(refreshToken);
            conditions.push({ tokenHash: refreshHash }, { previousTokenHash: refreshHash });
        }
        let userId = null;
        if (accessToken) {
            try {
                const payload = jwt.verify(accessToken, process.env.JWT_SECRET, {
                    algorithms: ['HS256'],
                    issuer: ACCESS_TOKEN_ISSUER,
                    audience: ACCESS_TOKEN_AUDIENCE,
                    ignoreExpiration: true
                });
                userId = payload.sub || null;
                if (payload.sid && mongoose.isValidObjectId(payload.sid)) {
                    conditions.push({ _id: new mongoose.Types.ObjectId(payload.sid) });
                }
            } catch (_) { /* Idempotent logout. */ }
        }
        if (conditions.length > 0) {
            await Session.collection.updateMany(
                { $or: conditions },
                { $set: { revokedAt: new Date(), revocationReason: 'manual_logout' } }
            );
        }
        clearRefreshCookies(res);
        res.clearCookie(CSRF_COOKIE, { httpOnly: true, secure: isProduction, sameSite: 'lax', path: '/' });
        recordAudit('session.logout', userId, req);
        return res.status(204).send();
    } catch (error) {
        log('error', 'logout_failed', { requestId: req.requestId, message: error.message });
        return res.status(500).json({ error: 'Logout failed.', code: 'LOGOUT_FAILED' });
    }
});

app.post('/api/auth/welcome', verifyTrustedOrigin, authenticateToken, authLimiter, async (req, res) => {
    const email = normalizeEmail(req.user.sessionId);
    if (!emailRegex.test(email)) {
        return res.status(400).json({ success: false, error: 'Operation restricted to email accounts.', code: 'EMAIL_ONLY' });
    }
    try {
        if (!process.env.SMTP_USER || !process.env.SMTP_PASS) return res.json({ success: true, message: 'Email service is not configured.' });
        const reservation = await WelcomeTrack.updateOne(
            { email },
            { $setOnInsert: { email, timestamp: new Date() } },
            { upsert: true }
        );
        if (reservation.upsertedCount === 0) return res.json({ success: true, message: 'Welcome sequence previously executed.' });
        const safeName = req.body.name && typeof req.body.name === 'string'
            ? xss(req.body.name.replace(/[^a-zA-Z0-9 ]/g, '').slice(0, 30), { whiteList: {}, stripIgnoredTag: true })
            : 'there';
        try {
            await transporter.sendMail({
                from: `"Monika AI" <${process.env.SMTP_FROM_EMAIL || 'noreply@monika-ai.com'}>`,
                to: email,
                subject: "I've been waiting for you... 🌸",
                text: `Hi ${safeName}, welcome to Monika AI.`,
                html: `<div style="max-width:500px;margin:0 auto;background-color:#281523;color:#fff;padding:30px;border-radius:15px;border:2px solid #ff1493;font-family:sans-serif;text-align:center"><h2 style="color:#ff6b9d">Hi there, ${safeName}... 💕</h2><p>Welcome to Monika AI.</p></div>`
            });
        } catch (error) {
            await WelcomeTrack.deleteOne({ email });
            throw error;
        }
        return res.json({ success: true });
    } catch (error) {
        log('error', 'welcome_email_failed', { requestId: req.requestId, message: error.message });
        return res.status(500).json({ error: 'Welcome operation failed.', code: 'WELCOME_FAILED' });
    }
});

app.get('/api/settings', authenticateToken, async (req, res) => {
    const settings = await getUserSettings(req.user.sessionId);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
        settings,
        account: accountDetails(req.user.sessionId),
        isAdmin: req.user.isAdmin
    });
});

app.patch('/api/settings', verifyTrustedOrigin, authenticateToken, dataWriteLimiter, validateBody(validators.settingsUpdate), async (req, res) => {
    const setValues = Object.fromEntries(
        Object.entries(req.validatedBody).map(([key, value]) => [`settings.${key}`, value])
    );
    const user = await User.findOneAndUpdate(
        { sessionId: req.user.sessionId },
        { $set: { ...setValues, lastActive: new Date() } },
        { returnDocument: 'after', upsert: true, setDefaultsOnInsert: true }
    ).lean();
    recordAudit('settings.updated', req.user.sessionId, req, { fields: Object.keys(req.validatedBody) });
    return res.json({ settings: user.settings });
});

app.get('/api/conversations', authenticateToken, async (req, res) => {
    await ensureDefaultConversation(req.user.sessionId);
    const conversations = await Conversation.find({ userId: req.user.sessionId })
        .sort({ isPinned: -1, lastMessageAt: -1 })
        .limit(200)
        .lean();
    return res.json(conversations);
});

app.post('/api/conversations', verifyTrustedOrigin, authenticateToken, dataWriteLimiter, validateBody(validators.conversationCreate), async (req, res) => {
    const conversationCount = await Conversation.countDocuments({ userId: req.user.sessionId });
    if (conversationCount >= MAX_CONVERSATIONS_PER_USER) {
        return res.status(409).json({
            error: `You can have at most ${MAX_CONVERSATIONS_PER_USER} conversations. Delete an old conversation to create a new one.`,
            code: 'LIMIT_REACHED'
        });
    }
    const conversation = await Conversation.create({
        userId: req.user.sessionId,
        title: req.validatedBody.title || 'New conversation'
    });
    recordAudit('conversation.created', req.user.sessionId, req, { conversationId: String(conversation._id) });
    return res.status(201).json(conversation);
});

app.patch('/api/conversations/:id', verifyTrustedOrigin, authenticateToken, dataWriteLimiter, validateBody(validators.conversationUpdate), async (req, res) => {
    const conversation = await Conversation.findOneAndUpdate(
        { _id: req.params.id, userId: req.user.sessionId },
        { $set: { ...req.validatedBody, updatedAt: new Date() } },
        { returnDocument: 'after', runValidators: true }
    );
    if (!conversation) return res.status(404).json({ error: 'Conversation not found.', code: 'CONVERSATION_NOT_FOUND' });
    return res.json(conversation);
});

app.delete('/api/conversations/:id', verifyTrustedOrigin, authenticateToken, dataWriteLimiter, async (req, res) => {
    const conversation = await getOwnedConversation(req.user.sessionId, req.params.id);
    if (!conversation) return res.status(404).json({ error: 'Conversation not found.', code: 'CONVERSATION_NOT_FOUND' });
    await Promise.all([
        Message.deleteMany({ conversationId: conversation._id, userId: req.user.sessionId }),
        Conversation.deleteOne({ _id: conversation._id })
    ]);
    recordAudit('conversation.deleted', req.user.sessionId, req, { conversationId: String(conversation._id) });
    return res.status(204).send();
});

app.delete('/api/conversations', verifyTrustedOrigin, authenticateToken, dataWriteLimiter, async (req, res) => {
    const ids = await Conversation.find({ userId: req.user.sessionId }).distinct('_id');
    await Promise.all([
        Message.deleteMany({ userId: req.user.sessionId }),
        Conversation.deleteMany({ userId: req.user.sessionId })
    ]);
    const conversation = await Conversation.create({ userId: req.user.sessionId, title: 'New conversation' });
    recordAudit('conversation.all_cleared', req.user.sessionId, req, { removedConversationCount: ids.length });
    return res.json({ success: true, conversation });
});

app.get('/api/conversations/:id/messages', authenticateToken, async (req, res) => {
    const conversation = await getOwnedConversation(req.user.sessionId, req.params.id);
    if (!conversation) return res.status(404).json({ error: 'Conversation not found.', code: 'CONVERSATION_NOT_FOUND' });
    const messages = await Message.find({ conversationId: conversation._id, userId: req.user.sessionId })
        .sort({ createdAt: 1 })
        .limit(1000)
        .lean();
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ conversation, messages });
});

app.get('/api/history', authenticateToken, async (req, res) => {
    const conversation = await ensureDefaultConversation(req.user.sessionId);
    const messages = await Message.find({ conversationId: conversation._id, userId: req.user.sessionId })
        .sort({ createdAt: -1 })
        .limit(40)
        .select('role content createdAt -_id')
        .lean();
    return res.json(messages.reverse().map((item) => ({ role: item.role, text: item.content, timestamp: item.createdAt })));
});

app.get('/api/search', authenticateToken, searchLimiter, async (req, res) => {
    const query = String(req.query.q || '').trim().slice(0, 120);
    if (query.length < 2) return res.json([]);
    const regex = new RegExp(escapeRegExp(query), 'i');
    const messages = await Message.find({
        userId: req.user.sessionId,
        content: regex
    }).sort({ createdAt: -1 }).limit(50).select('conversationId role content createdAt').lean();
    const conversationIds = [...new Set(messages.map((item) => String(item.conversationId)))];
    const conversations = await Conversation.find({
        _id: mongoose.trusted({ $in: conversationIds.map((id) => new mongoose.Types.ObjectId(id)) }),
        userId: req.user.sessionId
    }).select('title').lean();
    const titles = new Map(conversations.map((item) => [String(item._id), item.title]));
    return res.json(messages.map((item) => ({ ...item, conversationTitle: titles.get(String(item.conversationId)) || 'Conversation' })));
});

app.get('/api/conversations/:id/export', authenticateToken, exportLimiter, async (req, res) => {
    const conversation = await getOwnedConversation(req.user.sessionId, req.params.id);
    if (!conversation) return res.status(404).json({ error: 'Conversation not found.', code: 'CONVERSATION_NOT_FOUND' });

    const format = String(req.query.format || 'txt').toLowerCase();
    const fileBase = sanitizeFileName(conversation.title).replace(/\s+/g, '-').toLowerCase() || 'conversation';

    const query = Message.find({ conversationId: conversation._id, userId: req.user.sessionId })
        .sort({ createdAt: 1 })
        .limit(5000);

    if (format === 'pdf') {
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="conversation.pdf"; filename*=UTF-8''${encodeURIComponent(fileBase)}.pdf`);
        const doc = new PDFDocument({ margin: 48, size: 'A4', info: { Title: conversation.title } });
        doc.pipe(res);
        doc.fontSize(20).text(conversation.title, { align: 'center' });
        doc.moveDown();

        const cursor = query.cursor();
        for await (const message of cursor) {
            const label = message.role === 'model' ? 'Monika' : message.role === 'user' ? 'You' : 'System';
            doc.fontSize(10).fillColor('#666666').text(`${label} · ${new Date(message.createdAt).toLocaleString()}`);
            doc.fontSize(12).fillColor('#111111').text(message.content, { paragraphGap: 6 });
            if (message.attachments?.length) {
                doc.fontSize(9).fillColor('#555555').text(`Attachments: ${message.attachments.map((item) => item.name).join(', ')}`);
            }
            doc.moveDown(0.6);
            if (doc.y > 740) doc.addPage();
        }
        doc.end();
        return undefined;
    }

    const messages = await query.lean();
    const markdown = format === 'md';
    const body = messages.map((message) => {
        const label = message.role === 'model' ? 'Monika' : message.role === 'user' ? 'You' : 'System';
        const date = new Date(message.createdAt).toISOString();
        return markdown
            ? `## ${label}\n\n_${date}_\n\n${message.content}\n`
            : `[${date}] ${label}:\n${message.content}\n`;
    }).join('\n');
    res.setHeader('Content-Type', markdown ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8');
    const ext = markdown ? 'md' : 'txt';
    res.setHeader('Content-Disposition', `attachment; filename="conversation.${ext}"; filename*=UTF-8''${encodeURIComponent(fileBase)}.${ext}`);
    return res.send(markdown ? `# ${conversation.title}\n\n${body}` : `${conversation.title}\n${'='.repeat(conversation.title.length)}\n\n${body}`);
});

app.get('/api/memories', authenticateToken, async (req, res) => {
    const memories = await Fact.find({ sessionId: req.user.sessionId })
        .sort({ updatedAt: -1, timestamp: -1 })
        .limit(200)
        .lean();
    return res.json(memories);
});

app.post('/api/memories', verifyTrustedOrigin, authenticateToken, dataWriteLimiter, validateBody(validators.memoryCreate), async (req, res) => {
    const existing = await Fact.findOne({ sessionId: req.user.sessionId, fact: req.validatedBody.fact }).select('_id').lean();
    if (existing) {
        return res.status(409).json({ error: 'This memory already exists.', code: 'MEMORY_EXISTS' });
    }
    const memoryCount = await Fact.countDocuments({ sessionId: req.user.sessionId });
    if (memoryCount >= MAX_MEMORIES_PER_USER) {
        return res.status(409).json({
            error: `You can save at most ${MAX_MEMORIES_PER_USER} memories. Delete one to add another.`,
            code: 'LIMIT_REACHED'
        });
    }
    try {
        const memory = await Fact.create({
            sessionId: req.user.sessionId,
            ...req.validatedBody,
            source: 'manual',
            timestamp: new Date(),
            updatedAt: new Date()
        });
        return res.status(201).json(memory);
    } catch (error) {
        if (error.code === 11000) return res.status(409).json({ error: 'This memory already exists.', code: 'MEMORY_EXISTS' });
        throw error;
    }
});

app.patch('/api/memories/:id', verifyTrustedOrigin, authenticateToken, dataWriteLimiter, validateBody(validators.memoryUpdate), async (req, res) => {
    const memory = await Fact.findOneAndUpdate(
        { _id: req.params.id, sessionId: req.user.sessionId },
        { $set: { ...req.validatedBody, source: 'manual', updatedAt: new Date() } },
        { returnDocument: 'after', runValidators: true }
    );
    if (!memory) return res.status(404).json({ error: 'Memory not found.', code: 'MEMORY_NOT_FOUND' });
    return res.json(memory);
});

app.delete('/api/memories/:id', verifyTrustedOrigin, authenticateToken, dataWriteLimiter, async (req, res) => {
    const result = await Fact.deleteOne({ _id: req.params.id, sessionId: req.user.sessionId });
    if (result.deletedCount === 0) return res.status(404).json({ error: 'Memory not found.', code: 'MEMORY_NOT_FOUND' });
    return res.status(204).send();
});

app.delete('/api/memories', verifyTrustedOrigin, authenticateToken, dataWriteLimiter, async (req, res) => {
    await Fact.deleteMany({ sessionId: req.user.sessionId });
    recordAudit('memory.all_cleared', req.user.sessionId, req);
    return res.status(204).send();
});

app.get('/api/sessions', authenticateToken, async (req, res) => {
    const sessions = await Session.find({
        userId: req.user.sessionId,
        revokedAt: null,
        expiresAt: mongoose.trusted({ $gt: new Date() })
    }).sort({ lastSeenAt: -1 }).select('deviceName browser operatingSystem createdAt lastSeenAt expiresAt').lean();
    return res.json(sessions.map((session) => ({
        ...session,
        current: String(session._id) === String(req.user.authSessionId)
    })));
});

app.delete('/api/sessions/:id', verifyTrustedOrigin, authenticateToken, dataWriteLimiter, async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid session identifier.', code: 'INVALID_ID' });
    const session = await Session.findOneAndUpdate(
        { _id: req.params.id, userId: req.user.sessionId, revokedAt: null },
        { $set: { revokedAt: new Date(), revocationReason: 'device_revoked' } },
        { returnDocument: 'after' }
    );
    if (!session) return res.status(404).json({ error: 'Session not found.', code: 'SESSION_NOT_FOUND' });
    recordAudit('session.revoked', req.user.sessionId, req, { sessionId: req.params.id });
    return res.json({ success: true, current: String(req.params.id) === String(req.user.authSessionId) });
});

app.post('/api/sessions/revoke-others', verifyTrustedOrigin, authenticateToken, dataWriteLimiter, async (req, res) => {
    const result = await Session.updateMany(
        {
            userId: req.user.sessionId,
            _id: mongoose.trusted({ $ne: new mongoose.Types.ObjectId(req.user.authSessionId) }),
            revokedAt: null
        },
        { $set: { revokedAt: new Date(), revocationReason: 'revoke_other_devices' } }
    );
    recordAudit('session.others_revoked', req.user.sessionId, req, { count: result.modifiedCount });
    return res.json({ success: true, revoked: result.modifiedCount });
});

app.post('/api/messages/:id/feedback', verifyTrustedOrigin, authenticateToken, dataWriteLimiter, validateBody(validators.feedback), async (req, res) => {
    const update = {};
    if (req.validatedBody.reaction !== undefined) update['feedback.reaction'] = req.validatedBody.reaction;
    if (req.validatedBody.reportType !== undefined) update['feedback.reportType'] = req.validatedBody.reportType;
    const sanitizedComment = typeof req.validatedBody.comment === 'string'
        ? xss(req.validatedBody.comment, { whiteList: {}, stripIgnoredTag: true }).trim()
        : '';
    update['feedback.comment'] = sanitizedComment;
    update['feedback.updatedAt'] = new Date();
    const message = await Message.findOneAndUpdate(
        { _id: req.params.id, userId: req.user.sessionId, role: 'model' },
        { $set: update },
        { returnDocument: 'after' }
    );
    if (!message) return res.status(404).json({ error: 'Message not found.', code: 'MESSAGE_NOT_FOUND' });
    if (req.validatedBody.reportType) recordAudit('message.reported', req.user.sessionId, req, { messageId: req.params.id, type: req.validatedBody.reportType });
    return res.json(message.feedback);
});

app.post('/api/ask/stream', verifyTrustedOrigin, askLimiter, authenticateToken, largeJsonParser, validateBody(validators.ask), async (req, res) => {
    let disconnected = false;
    res.on('close', () => {
        if (!res.writableEnded) disconnected = true;
    });
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const startedAt = Date.now();
    let context = null;
    let hasOutput = false;
    try {
        context = await prepareAskContext(req.user.sessionId, req.validatedBody);
        sendSse(res, 'meta', {
            conversationId: String(context.conversation._id),
            conversationTitle: context.conversation.title
        });

        const request = {
            model: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
            contents: [{ role: 'user', parts: context.parts }],
            config: { temperature: 0.8 }
        };
        const stream = await generateContent(request, true);
        let reply = '';
        for await (const chunk of stream) {
            if (disconnected) break;
            const text = String(chunk.text || '');
            if (!text) continue;
            hasOutput = true;
            reply += text;
            sendSse(res, 'delta', { text });
        }

        if (disconnected) {
            log('info', 'generation_cancelled', { requestId: req.requestId, durationMs: Date.now() - startedAt });
            return undefined;
        }
        reply = reply.trim();
        const strippedForValidation = reply.replace(/^\[(NORMAL|HAPPY|LOVING|ANGRY|SAD)\]\s*/i, '').trim();
        if (!strippedForValidation) throw new Error('Gemini returned no usable text response.');

        const message = await Message.create({
            conversationId: context.conversation._id,
            userId: req.user.sessionId,
            role: 'model',
            content: reply
        });
        await updateConversationAfterResponse(context.conversation, context.question, reply);
        await incrementUsage({
            userId: req.user.sessionId,
            dateKey: context.dateKey,
            imageCount: context.normalized.imageCount,
            inputCharacters: context.inputCharacters,
            outputCharacters: reply.length
        });
        sendSse(res, 'done', {
            messageId: String(message._id),
            conversationId: String(context.conversation._id),
            reply,
            durationMs: Date.now() - startedAt
        });
        res.end();
        if (context.shouldStoreUserMessage && context.question) {
            setImmediate(() => extractMemoryInBackground(req.user.sessionId, context.question));
        }
        log('info', 'generation_completed', {
            requestId: req.requestId,
            durationMs: Date.now() - startedAt,
            outputCharacters: reply.length
        });
        return undefined;
    } catch (error) {
        if (context?.quotaReservation && !hasOutput && !disconnected) {
            await refundChatQuota(context.quotaReservation).catch(() => { });
        }
        const publicError = toPublicAskError(error);
        log('error', 'generation_failed', { requestId: req.requestId, status: error.status, code: error.code, message: error.message });
        recordAudit('ai.request_failed', req.user?.sessionId || null, req, { code: publicError.code });
        sendSse(res, 'error', {
            error: publicError.error,
            code: publicError.code,
            status: publicError.status
        });
        res.end();
        return undefined;
    }
});

app.post('/ask', verifyTrustedOrigin, askLimiter, authenticateToken, largeJsonParser, validateBody(validators.ask), async (req, res) => {
    const startedAt = Date.now();
    let context = null;
    let hasOutput = false;
    try {
        context = await prepareAskContext(req.user.sessionId, req.validatedBody);
        const result = await generateContent({
            model: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
            contents: [{ role: 'user', parts: context.parts }],
            config: { temperature: 0.8 }
        }, false);
        const reply = String(result.text || '').trim();
        const strippedForValidation = reply.replace(/^\[(NORMAL|HAPPY|LOVING|ANGRY|SAD)\]\s*/i, '').trim();
        if (!strippedForValidation) throw new Error('Gemini returned no usable text response.');
        hasOutput = true;
        const message = await Message.create({
            conversationId: context.conversation._id,
            userId: req.user.sessionId,
            role: 'model',
            content: reply
        });
        await updateConversationAfterResponse(context.conversation, context.question, reply);
        await incrementUsage({
            userId: req.user.sessionId,
            dateKey: context.dateKey,
            imageCount: context.normalized.imageCount,
            inputCharacters: context.inputCharacters,
            outputCharacters: reply.length
        });
        if (context.shouldStoreUserMessage && context.question) setImmediate(() => extractMemoryInBackground(req.user.sessionId, context.question));
        return res.json({
            reply,
            messageId: String(message._id),
            conversationId: String(context.conversation._id),
            durationMs: Date.now() - startedAt
        });
    } catch (error) {
        if (context?.quotaReservation && !hasOutput) {
            await refundChatQuota(context.quotaReservation).catch(() => { });
        }
        const publicError = toPublicAskError(error);
        log('error', 'generation_failed', { requestId: req.requestId, status: error.status, code: error.code, message: error.message });
        recordAudit('ai.request_failed', req.user?.sessionId || null, req, { code: publicError.code });
        return res.status(publicError.status).json({
            error: publicError.error,
            code: publicError.code
        });
    }
});

app.post('/api/journal/generate', verifyTrustedOrigin, authenticateToken, askLimiter, validateBody(validators.journalRequest), async (req, res) => {
    const settings = await getUserSettings(req.user.sessionId);
    if (!settings.journalEnabled) {
        return res.status(403).json({ error: 'Journal summaries are disabled in settings.', code: 'JOURNAL_DISABLED' });
    }
    const periodDays = req.validatedBody.period === 'weekly' ? 7 : 1;
    const from = new Date(Date.now() - periodDays * 24 * 60 * 60 * 1000);
    const messages = await Message.find({
        userId: req.user.sessionId,
        createdAt: mongoose.trusted({ $gte: from })
    }).sort({ createdAt: 1 }).limit(500).select('role content createdAt').lean();
    if (messages.length === 0) return res.status(404).json({ error: 'No conversations are available for this period.', code: 'NO_JOURNAL_DATA' });
    const transcript = messages.map((item) => `${item.role}: ${item.content}`).join('\n').slice(0, 80_000);

    let reservation = null;
    let hasOutput = false;
    try {
        reservation = await reserveCounterQuota({
            userId: req.user.sessionId,
            field: 'utilityCount',
            limit: getMaxDailyUtilities(),
            errorMessage: 'Daily AI utility limit reached.',
            errorCode: 'DAILY_UTILITY_LIMIT'
        });
        const result = await generateContent({
            model: process.env.GEMINI_FACT_MODEL || 'gemini-2.5-flash-lite',
            contents: `Create a private ${req.validatedBody.period} recap from this conversation transcript. Summarize themes, progress, useful highlights, and possible next steps. Do not diagnose mental health or infer sensitive traits.\n\n${transcript}`,
            config: { temperature: 0.3 }
        }, false);
        const summary = String(result.text || '').trim();
        if (summary) hasOutput = true;
        return res.json({ period: req.validatedBody.period, summary });
    } catch (error) {
        if (reservation && !hasOutput) {
            await refundCounterQuota(reservation).catch(() => { });
        }
        if (error.code === 'DAILY_UTILITY_LIMIT') {
            return res.status(429).json({ error: error.message, code: error.code });
        }
        const rawStatus = Number(error?.status);
        if (rawStatus === 429 || rawStatus === 503) {
            log('warn', 'journal_ai_busy', { requestId: req.requestId, status: rawStatus, message: error.message });
            return res.status(503).json({
                error: 'The assistant is busy. Please try again in a moment.',
                code: 'AI_BUSY'
            });
        }
        throw error;
    }
});

app.post('/api/tts', verifyTrustedOrigin, ttsIpLimiter, authenticateToken, ttsLimiter, validateBody(validators.ttsRequest), async (req, res) => {
    let reservation = null;
    let hasOutput = false;
    try {
        reservation = await reserveCounterQuota({
            userId: req.user.sessionId,
            field: 'ttsCount',
            limit: getMaxDailyTts(),
            errorMessage: 'Daily AI voice limit reached.',
            errorCode: 'DAILY_TTS_LIMIT'
        });
        const { text } = req.validatedBody;
        const result = await generateContent({
            model: process.env.GEMINI_TTS_MODEL || 'gemini-2.5-flash-preview-tts',
            contents: [{ role: 'user', parts: [{ text }] }],
            config: {
                responseModalities: ['AUDIO'],
                speechConfig: {
                    voiceConfig: {
                        prebuiltVoiceConfig: {
                            voiceName: 'Aoede'
                        }
                    }
                }
            }
        }, false);

        const inlineData = result.candidates?.[0]?.content?.parts?.[0]?.inlineData || result.response?.candidates?.[0]?.content?.parts?.[0]?.inlineData;
        if (!inlineData || !inlineData.data) {
            throw new Error('No audio returned from Gemini.');
        }
        hasOutput = true;

        const pcmBuffer = Buffer.from(inlineData.data, 'base64');
        const wavBuffer = pcmToWav(pcmBuffer, inlineData.mimeType);
        res.setHeader('Content-Type', 'audio/wav');
        res.setHeader('Content-Length', wavBuffer.length);
        return res.send(wavBuffer);
    } catch (error) {
        if (error.code === 'DAILY_TTS_LIMIT') {
            return res.status(429).json({ error: error.message, code: error.code });
        }
        if (reservation && !hasOutput) {
            await refundCounterQuota(reservation).catch(() => { });
        }
        const isQuota = error.status === 429 || error.code === 429 || /RESOURCE_EXHAUSTED|429/i.test(error.message);
        if (isQuota) {
            let retryAfterSeconds = null;
            const details = error.errorDetails || error.details || error.response?.data?.error?.details;
            if (Array.isArray(details)) {
                for (const d of details) {
                    if (d?.retryDelay) {
                        const parsed = parseFloat(String(d.retryDelay).replace(/[^\d.]/g, ''));
                        if (!Number.isNaN(parsed) && parsed > 0) {
                            retryAfterSeconds = Math.ceil(parsed);
                            break;
                        }
                    }
                }
            }
            if (retryAfterSeconds === null && typeof error.message === 'string') {
                const match = error.message.match(/retryDelay["']?\s*:\s*["']?(\d+(?:\.\d+)?)\s*s?["']?/i) || error.message.match(/(?:retry in|retry after)\s*(\d+(?:\.\d+)?)\s*s?/i);
                if (match) {
                    const parsed = parseFloat(match[1]);
                    if (!Number.isNaN(parsed) && parsed > 0) {
                        retryAfterSeconds = Math.ceil(parsed);
                    }
                }
            }

            log('warn', 'tts_quota_exceeded', { requestId: req.requestId, message: error.message, retryAfterSeconds });
            if (retryAfterSeconds) {
                res.setHeader('Retry-After', String(retryAfterSeconds));
            }
            return res.status(429).json({
                error: 'AI voice quota exceeded.',
                code: 'TTS_QUOTA_EXCEEDED',
                ...(retryAfterSeconds ? { retryAfterSeconds } : {})
            });
        }
        log('error', 'tts_generation_failed', { requestId: req.requestId, message: error.message });
        return res.status(500).json({ error: 'Failed to generate speech.', code: 'TTS_GENERATION_FAILED' });
    }
});

app.get('/api/reminders', authenticateToken, async (req, res) => {
    const reminders = await Reminder.find({ userId: req.user.sessionId })
        .sort({ status: 1, dueAt: 1 })
        .limit(200)
        .lean();
    return res.json(reminders);
});

app.post('/api/reminders', verifyTrustedOrigin, authenticateToken, dataWriteLimiter, validateBody(validators.reminderCreate), async (req, res) => {
    const dueAt = new Date(req.validatedBody.dueAt);
    if (dueAt.getTime() < Date.now() - 60_000) {
        return res.status(400).json({ error: 'Reminder time must be in the future.', code: 'REMINDER_IN_PAST' });
    }
    const [totalCount, activeCount] = await Promise.all([
        Reminder.countDocuments({ userId: req.user.sessionId }),
        Reminder.countDocuments({
            userId: req.user.sessionId,
            status: mongoose.trusted({ $in: ['pending', 'processing'] })
        })
    ]);
    if (totalCount >= MAX_TOTAL_REMINDERS_PER_USER) {
        return res.status(409).json({
            error: `You can have at most ${MAX_TOTAL_REMINDERS_PER_USER} reminders total. Delete an old reminder to add a new one.`,
            code: 'LIMIT_REACHED'
        });
    }
    if (activeCount >= MAX_ACTIVE_REMINDERS_PER_USER) {
        return res.status(409).json({
            error: `You can have at most ${MAX_ACTIVE_REMINDERS_PER_USER} active reminders. Cancel or delete one to add another.`,
            code: 'LIMIT_REACHED'
        });
    }
    const reminder = await Reminder.create({
        userId: req.user.sessionId,
        ...req.validatedBody,
        dueAt,
        updatedAt: new Date()
    });
    recordAudit('reminder.created', req.user.sessionId, req, { reminderId: String(reminder._id) });
    return res.status(201).json(reminder);
});

app.post('/api/reminders/parse', verifyTrustedOrigin, authenticateToken, askLimiter, async (req, res) => {
    const text = String(req.body.text || '').trim().slice(0, 500);
    const zone = resolveTimeZone(req.body.timeZone, DEFAULT_TIME_ZONE);
    if (!text) return res.status(400).json({ error: 'Reminder text is required.', code: 'INVALID_PAYLOAD' });
    const now = getCurrentDateTime(zone);
    const aiRequest = {
        model: process.env.GEMINI_FACT_MODEL || 'gemini-2.5-flash-lite',
        contents: `Convert the reminder request into strict JSON with keys text, dueAt, recurrence. dueAt must be an ISO-8601 timestamp with an offset. recurrence must be none, daily, or weekly. Current local date: ${now.localDate}. Current local time: ${now.localTime}. Time zone: ${zone}. Request: ${text}`,
        config: { temperature: 0, responseMimeType: 'application/json' }
    };
    const isAiBusy = (err) => err.status === 429 || err.status === 503 || String(err.message || '').includes('UNAVAILABLE');
    let reservation = null;
    let hasOutput = false;
    let result;
    try {
        reservation = await reserveCounterQuota({
            userId: req.user.sessionId,
            field: 'utilityCount',
            limit: getMaxDailyUtilities(),
            errorMessage: 'Daily AI utility limit reached.',
            errorCode: 'DAILY_UTILITY_LIMIT'
        });
        try {
            result = await generateContent(aiRequest, false);
        } catch (firstError) {
            if (!isAiBusy(firstError)) throw firstError;
            log('warn', 'reminder_parse_ai_busy_retrying', { requestId: req.requestId, message: firstError.message });
            await new Promise((resolve) => setTimeout(resolve, 1500));
            try {
                result = await generateContent(aiRequest, false);
            } catch (secondError) {
                if (isAiBusy(secondError)) {
                    await refundCounterQuota(reservation).catch(() => { });
                    log('warn', 'reminder_parse_ai_busy', { requestId: req.requestId, message: secondError.message });
                    return res.status(503).json({ error: 'The assistant is busy. Please try again in a moment.', code: 'AI_BUSY' });
                }
                throw secondError;
            }
        }
        if (String(result?.text || '').trim()) hasOutput = true;
    } catch (error) {
        if (reservation && !hasOutput) {
            await refundCounterQuota(reservation).catch(() => { });
        }
        if (error.status === 429) {
            return res.status(429).json({ error: error.message, code: error.code });
        }
        throw error;
    }
    try {
        const parsed = JSON.parse(String(result.text || '{}'));
        const validated = validators.reminderCreate.parse({ ...parsed, timeZone: zone });
        return res.json(validated);
    } catch (_) {
        return res.status(422).json({ error: 'The reminder time could not be understood. Use the reminder form instead.', code: 'REMINDER_PARSE_FAILED' });
    }
});

app.patch('/api/reminders/:id', verifyTrustedOrigin, authenticateToken, dataWriteLimiter, validateBody(validators.reminderUpdate), async (req, res) => {
    const update = { ...req.validatedBody, updatedAt: new Date() };
    if (update.dueAt) {
        update.dueAt = new Date(update.dueAt);
        if (update.dueAt.getTime() < Date.now() - 60_000) {
            return res.status(400).json({ error: 'Reminder time must be in the future.', code: 'REMINDER_IN_PAST' });
        }
    }
    if (update.status === 'pending') {
        const existingReminder = await Reminder.findOne({ _id: req.params.id, userId: req.user.sessionId }).select('_id status').lean();
        if (!existingReminder) return res.status(404).json({ error: 'Reminder not found.', code: 'REMINDER_NOT_FOUND' });
        if (existingReminder.status !== 'pending' && existingReminder.status !== 'processing') {
            const activeCount = await Reminder.countDocuments({
                userId: req.user.sessionId,
                status: mongoose.trusted({ $in: ['pending', 'processing'] })
            });
            if (activeCount >= MAX_ACTIVE_REMINDERS_PER_USER) {
                return res.status(409).json({
                    error: `You can have at most ${MAX_ACTIVE_REMINDERS_PER_USER} active reminders. Cancel or delete one to reactivate this one.`,
                    code: 'LIMIT_REACHED'
                });
            }
        }
    }
    const reminder = await Reminder.findOneAndUpdate(
        { _id: req.params.id, userId: req.user.sessionId },
        { $set: update },
        { returnDocument: 'after', runValidators: true }
    );
    if (!reminder) return res.status(404).json({ error: 'Reminder not found.', code: 'REMINDER_NOT_FOUND' });
    return res.json(reminder);
});

app.delete('/api/reminders/:id', verifyTrustedOrigin, authenticateToken, dataWriteLimiter, async (req, res) => {
    const result = await Reminder.deleteOne({ _id: req.params.id, userId: req.user.sessionId });
    if (result.deletedCount === 0) return res.status(404).json({ error: 'Reminder not found.', code: 'REMINDER_NOT_FOUND' });
    return res.status(204).send();
});

app.get('/api/reminders/due', authenticateToken, async (req, res) => {
    const dueCandidates = await Reminder.find({
        userId: req.user.sessionId,
        status: 'pending',
        dueAt: mongoose.trusted({ $lte: new Date() })
    }).sort({ dueAt: 1 }).limit(20).select('_id').lean();
    const payload = [];
    for (const candidate of dueCandidates) {
        const reminder = await Reminder.findOneAndUpdate(
            { _id: candidate._id, userId: req.user.sessionId, status: 'pending' },
            { $set: { status: 'processing', updatedAt: new Date() } },
            { returnDocument: 'after' }
        );
        if (!reminder) continue;
        payload.push(reminder.toObject());
        await advanceRecurringReminder(reminder);
    }
    return res.json(payload);
});

app.get('/api/push/public-key', authenticateToken, (req, res) => {
    if (!pushConfigured) return res.status(503).json({ error: 'Push notifications are not configured.', code: 'PUSH_NOT_CONFIGURED' });
    return res.json({ publicKey: process.env.VAPID_PUBLIC_KEY });
});

app.post('/api/push/subscribe', verifyTrustedOrigin, authenticateToken, pushSubscribeLimiter, validateBody(validators.pushSubscription), async (req, res) => {
    if (!pushConfigured) return res.status(503).json({ error: 'Push notifications are not configured.', code: 'PUSH_NOT_CONFIGURED' });
    const now = new Date();
    const subscription = await PushSubscription.findOneAndUpdate(
        { endpoint: req.validatedBody.endpoint },
        {
            $set: {
                endpoint: req.validatedBody.endpoint,
                expirationTime: req.validatedBody.expirationTime ?? null,
                keys: req.validatedBody.keys,
                userId: req.user.sessionId,
                authSessionId: new mongoose.Types.ObjectId(req.user.authSessionId),
                lastUsedAt: now
            },
            $setOnInsert: { createdAt: now }
        },
        { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    );
    const overflow = await PushSubscription.find({ userId: req.user.sessionId })
        .sort({ lastUsedAt: -1, createdAt: -1, _id: -1 })
        .skip(MAX_PUSH_SUBSCRIPTIONS_PER_USER)
        .select('_id')
        .lean();
    if (overflow.length > 0) {
        await PushSubscription.deleteMany({ _id: mongoose.trusted({ $in: overflow.map((item) => item._id) }) });
    }
    return res.status(201).json({ success: true, id: String(subscription._id) });
});

app.post('/api/push/refresh', verifyTrustedOrigin, authenticateToken, pushRefreshLimiter, validateBody(validators.pushSubscription), async (req, res) => {
    if (!pushConfigured) return res.status(503).json({ error: 'Push notifications are not configured.', code: 'PUSH_NOT_CONFIGURED' });
    const subscription = await PushSubscription.findOneAndUpdate(
        { endpoint: req.validatedBody.endpoint, userId: req.user.sessionId },
        {
            $set: {
                expirationTime: req.validatedBody.expirationTime ?? null,
                keys: req.validatedBody.keys,
                authSessionId: new mongoose.Types.ObjectId(req.user.authSessionId),
                lastUsedAt: new Date()
            }
        },
        { returnDocument: 'after' }
    );
    if (!subscription) return res.status(404).json({ error: 'Push subscription not found.', code: 'PUSH_SUBSCRIPTION_NOT_FOUND' });
    return res.json({ success: true, id: String(subscription._id) });
});

app.delete('/api/push/subscribe', verifyTrustedOrigin, authenticateToken, dataWriteLimiter, async (req, res) => {
    const endpoint = String(req.body.endpoint || '').slice(0, 4000);
    if (endpoint) await PushSubscription.deleteOne({ endpoint, userId: req.user.sessionId });
    return res.status(204).send();
});

app.post('/api/user/delete', verifyTrustedOrigin, authenticateToken, dataWriteLimiter, async (req, res) => {
    const userId = req.user.sessionId;
    const performDelete = async (mongoSession = null) => {
        const options = mongoSession ? { session: mongoSession } : {};
        const operations = [
            () => Message.deleteMany({ userId }, options),
            () => Conversation.deleteMany({ userId }, options),
            () => LegacyChat.deleteMany({ sessionId: userId }, options),
            () => Fact.deleteMany({ sessionId: userId }, options),
            () => Reminder.deleteMany({ userId }, options),
            () => PushSubscription.deleteMany({ userId }, options),
            () => UsageDaily.deleteMany({ userId }, options),
            () => AuditEvent.deleteMany({ userId }, options),
            () => Session.deleteMany({ userId }, options),
            () => User.deleteOne({ sessionId: userId }, options),
            ...(emailRegex.test(userId)
                ? [
                    () => WelcomeTrack.deleteOne({ email: normalizeEmail(userId) }, options),
                    () => Otp.deleteOne({ email: normalizeEmail(userId) }, options)
                ]
                : [])
        ];
        if (mongoSession) {
            for (const runDelete of operations) {
                await runDelete();
            }
            return;
        }
        await Promise.all(operations.map((runDelete) => runDelete()));
    };

    const dbSession = await mongoose.startSession();
    try {
        try {
            await dbSession.withTransaction(() => performDelete(dbSession));
        } catch (error) {
            if (!/Transaction numbers are only allowed|replica set|Transaction support|retryable writes/i.test(error.message)) throw error;
            log('warn', 'account_delete_transaction_unavailable', { requestId: req.requestId });
            await performDelete();
        }
        clearRefreshCookies(res);
        recordAudit('account.deleted', null, req, { userIdHash: hashValue(userId) });
        return res.json({ success: true });
    } catch (error) {
        log('error', 'account_delete_failed', { requestId: req.requestId, message: error.message });
        return res.status(500).json({ error: 'Data wipe execution failed.', code: 'ACCOUNT_DELETE_FAILED' });
    } finally {
        await dbSession.endSession();
    }
});

const adminLoginLimiter = rateLimit(createLimiterOptions('rate_limit.admin_login', {
    windowMs: 15 * 60 * 1000,
    limit: 8,
    message: { error: 'Too many admin login attempts. Try again later.', code: 'RATE_LIMITED' }
}));

const ADMIN_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const ADMIN_LOGIN_MAX_FAILURES = 5;
const ADMIN_LOGIN_BASE_LOCK_MS = 15 * 60 * 1000;
const ADMIN_LOGIN_MAX_LOCK_MS = 60 * 60 * 1000;
const ADMIN_MAX_ATTEMPTS_ENTRIES = 5000;

const adminFailedAttempts = new Map();

const pruneExpiredAdminAttempts = () => {
    const now = Date.now();
    const windowStart = now - ADMIN_LOGIN_WINDOW_MS;
    for (const [key, record] of adminFailedAttempts.entries()) {
        const isLocked = record.lockedUntil > now;
        const hasRecentFailures = Array.isArray(record.failures) && record.failures.some((ts) => ts > windowStart);
        if (!isLocked && !hasRecentFailures) {
            adminFailedAttempts.delete(key);
        }
    }
};

const adminPruneInterval = setInterval(pruneExpiredAdminAttempts, 5 * 60 * 1000);
if (adminPruneInterval && typeof adminPruneInterval.unref === 'function') {
    adminPruneInterval.unref();
}

app.post('/api/admin/login', verifyTrustedOrigin, adminLoginLimiter, validateBody(validators.adminLogin), async (req, res) => {
    const adminEmail = getAdminConsoleEmail();
    const adminHash = getAdminConsolePasswordHash();
    if (!adminEmail || !adminHash) {
        return res.status(503).json({ error: 'Admin console is not configured.', code: 'ADMIN_NOT_CONFIGURED' });
    }
    const email = normalizeEmail(req.body.email);
    const ip = getClientIp(req) || 'unknown-ip';
    const attemptKey = `${ip}:${email}`;
    const now = Date.now();
    let attempts = adminFailedAttempts.get(attemptKey);

    if (attempts) {
        if (attempts.lockedUntil > 0 && attempts.lockedUntil <= now) {
            attempts.failures = [];
            attempts.lockedUntil = 0;
        }
        if (attempts.failures && attempts.failures.length > 0) {
            const windowStart = now - ADMIN_LOGIN_WINDOW_MS;
            attempts.failures = attempts.failures.filter((ts) => ts > windowStart);
        }
    }

    if (attempts && attempts.lockedUntil > now) {
        return res.status(429).json({ error: 'Account temporarily locked due to too many failed attempts.', code: 'ACCOUNT_LOCKED' });
    }

    const { password } = req.body;
    const emailMatches = email === adminEmail;
    const hashToVerify = emailMatches ? adminHash : DUMMY_ADMIN_PASSWORD_HASH;
    const passwordMatches = verifyAdminPassword(password, hashToVerify);
    const matches = emailMatches && passwordMatches;

    if (!matches) {
        if (!attempts) {
            attempts = { failures: [], lockedUntil: 0, lockCount: 0 };
        }
        attempts.failures.push(now);
        if (attempts.failures.length >= ADMIN_LOGIN_MAX_FAILURES) {
            attempts.lockCount = (attempts.lockCount || 0) + 1;
            const lockDuration = Math.min(
                Math.round(ADMIN_LOGIN_BASE_LOCK_MS * Math.pow(1.5, attempts.lockCount - 1)),
                ADMIN_LOGIN_MAX_LOCK_MS
            );
            attempts.lockedUntil = now + lockDuration;
            attempts.failures = [];
            recordAudit('admin_login_locked', email || 'unknown-admin', req, { email, lockedUntil: attempts.lockedUntil });
        }
        if (!adminFailedAttempts.has(attemptKey) && adminFailedAttempts.size >= ADMIN_MAX_ATTEMPTS_ENTRIES) {
            pruneExpiredAdminAttempts();
            if (adminFailedAttempts.size >= ADMIN_MAX_ATTEMPTS_ENTRIES) {
                const oldestKey = adminFailedAttempts.keys().next().value;
                if (oldestKey) adminFailedAttempts.delete(oldestKey);
            }
        }
        adminFailedAttempts.set(attemptKey, attempts);
        recordAudit('admin_login_failed', email || 'unknown-admin', req, { email });
        return res.status(401).json({ error: 'Invalid email or password.', code: 'ADMIN_LOGIN_INVALID' });
    }

    adminFailedAttempts.delete(attemptKey);
    res.cookie(ADMIN_COOKIE_NAME, signAdminToken(), adminCookieOptions());
    recordAudit('admin_login_success', email || adminEmail || 'admin', req, { email: email || adminEmail });
    return res.json({ success: true });
});

// Adds the token's id to the revoked list, but only for a genuine, unexpired admin token.
// Forged or empty cookies fail verification and change nothing.
const revokeAdminToken = (token) => {
    try {
        const payload = jwt.verify(String(token || ''), process.env.JWT_SECRET, {
            algorithms: ['HS256'],
            issuer: ADMIN_TOKEN_ISSUER,
            audience: ADMIN_TOKEN_AUDIENCE
        });
        if (payload.type === 'admin' && payload.role === 'admin-console' && typeof payload.jti === 'string' && payload.jti.length <= 64 && payload.exp) {
            revokedAdminTokenIds.set(payload.jti, payload.exp);
        }
    } catch (_) {
        // Expired, missing or invalid token: nothing to revoke.
    }
};

app.post('/api/admin/logout', verifyTrustedOrigin, adminLimiter, (req, res) => {
    revokeAdminToken(req.cookies[ADMIN_COOKIE_NAME]);
    clearAdminCookie(res);
    res.clearCookie(CSRF_COOKIE, { httpOnly: true, secure: isProduction, sameSite: 'lax', path: '/' });
    return res.json({ success: true });
});

app.get('/api/admin/session', adminLimiter, requireAdminSession, (req, res) => res.json({ success: true }));

app.get('/api/admin/diagnostics/client-ip', adminLimiter, requireAdminSession, (req, res) => {
    const { forwardedFor, candidates } = describeProxyChain(
        req.socket?.remoteAddress,
        req.headers['x-forwarded-for']
    );
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
        trustProxyHops,
        ipSeenByApp: req.ip,
        socketAddress: req.socket?.remoteAddress || '',
        forwardedFor,
        candidates,
        help: "Find your own public IP in 'candidates'. The 'hops' number next to it is the value for TRUST_PROXY_HOPS. Never use a higher number."
    });
});

app.get('/api/admin/overview', adminLimiter, requireAdminSession, async (req, res) => {
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [
        users,
        newUsers,
        activeUsers,
        conversations,
        messages,
        sessions,
        reports,
        aiFailures,
        authenticationFailures,
        rateLimitEvents,
        aiUsage,
        pendingReminders
    ] = await Promise.all([
        User.countDocuments(),
        User.countDocuments({ firstLogin: mongoose.trusted({ $gte: dayAgo }) }),
        User.countDocuments({ lastActive: mongoose.trusted({ $gte: dayAgo }) }),
        Conversation.countDocuments(),
        Message.countDocuments(),
        Session.countDocuments({ revokedAt: null, expiresAt: mongoose.trusted({ $gt: new Date() }) }),
        Message.countDocuments({ 'feedback.reportType': mongoose.trusted({ $ne: null }) }),
        AuditEvent.countDocuments({ action: 'ai.request_failed', createdAt: mongoose.trusted({ $gte: dayAgo }) }),
        AuditEvent.countDocuments({ action: /^auth\./, createdAt: mongoose.trusted({ $gte: dayAgo }) }),
        AuditEvent.countDocuments({ action: /^rate_limit\./, createdAt: mongoose.trusted({ $gte: dayAgo }) }),
        UsageDaily.aggregate([{ $group: { _id: null, messages: { $sum: '$messageCount' }, estimatedTokens: { $sum: '$estimatedTokens' } } }]),
        Reminder.countDocuments({ status: 'pending' })
    ]);
    const usage = aiUsage[0] || { messages: 0, estimatedTokens: 0 };
    usage.estimatedCostUsd = Number(((usage.estimatedTokens / 1_000_000) * ESTIMATED_COST_PER_MILLION_TOKENS_USD).toFixed(6));
    return res.json({
        users,
        newUsers24h: newUsers,
        activeUsers24h: activeUsers,
        conversations,
        messages,
        activeSessions: sessions,
        reports,
        aiFailures24h: aiFailures,
        authenticationFailures24h: authenticationFailures,
        rateLimitEvents24h: rateLimitEvents,
        pendingReminders,
        usage
    });
});

app.get('/api/admin/people', adminLimiter, requireAdminSession, async (_req, res) => {
    const users = await User.find()
        .sort({ lastActive: -1 })
        .limit(25)
        .select('sessionId lastActive firstLogin suspendedAt')
        .lean();
    if (!users.length) return res.json([]);

    const userIds = users.map(user => user.sessionId);
    const [loginMethods, latestActions] = await Promise.all([
        AuditEvent.aggregate([
            { $match: { userId: mongoose.trusted({ $in: userIds }), action: 'session.created' } },
            { $sort: { createdAt: -1 } },
            { $group: { _id: '$userId', method: { $first: '$metadata.method' } } }
        ]),
        AuditEvent.aggregate([
            { $match: { userId: mongoose.trusted({ $in: userIds }) } },
            { $sort: { createdAt: -1 } },
            { $group: { _id: '$userId', action: { $first: '$action' } } }
        ])
    ]);
    const methodByUser = new Map(loginMethods.map(item => [item._id, item.method]));
    const actionByUser = new Map(latestActions.map(item => [item._id, item.action]));
    const methodLabels = { google: 'Google', email: 'Email', phone: 'Phone' };

    return res.json(users.map(user => ({
        userIdMasked: maskIdentifier(user.sessionId),
        loginMethod: methodLabels[methodByUser.get(user.sessionId)] || (user.sessionId.includes('@') ? 'Email' : 'Phone'),
        lastActive: user.lastActive,
        firstLogin: user.firstLogin,
        status: user.suspendedAt ? 'suspended' : 'active',
        lastAction: actionByUser.get(user.sessionId) || null
    })));
});

app.get('/api/admin/reports', adminLimiter, requireAdminSession, async (req, res) => {
    const reports = await Message.find({ 'feedback.reportType': mongoose.trusted({ $ne: null }) })
        .sort({ 'feedback.updatedAt': -1 })
        .limit(100)
        .select('userId conversationId content feedback createdAt')
        .lean();
    return res.json(reports.map((r) => ({ ...withoutKeys(r, ['userId']), userIdMasked: maskIdentifier(r.userId) })));
});

app.get('/api/admin/audit', adminLimiter, requireAdminSession, async (req, res) => {
    const AUDIT_CATEGORY_PREFIXES = { auth: /^auth\./, admin: /^admin\./, rate_limit: /^rate_limit\./, ai: /^ai\./ };
    const category = String(req.query.category || '').toLowerCase();
    const filter = {};
    if (category && AUDIT_CATEGORY_PREFIXES[category]) {
        filter.action = AUDIT_CATEGORY_PREFIXES[category];
    }
    const events = await AuditEvent.find(filter).sort({ createdAt: -1 }).limit(200).lean();
    return res.json(events.map((event) => ({
        ...withoutKeys(event, ['userId']),
        metadata: withoutKeys(event.metadata, ['email', 'phone', 'uid', 'targetUserId']),
        identifierMasked: auditIdentifier(event),
        method: event.metadata?.method || null
    })));
});

app.patch('/api/admin/users/:userId/suspension', verifyTrustedOrigin, adminLimiter, requireAdminSession, validateBody(validators.adminSuspend), async (req, res) => {
    const rawUserId = decodeURIComponent(req.params.userId).trim().slice(0, 254);
    const userId = emailRegex.test(rawUserId) ? normalizeEmail(rawUserId) : rawUserId;
    const update = req.validatedBody.suspended
        ? { suspendedAt: new Date(), suspensionReason: req.validatedBody.reason || 'Administrative action' }
        : { suspendedAt: null, suspensionReason: '' };
    const user = await User.findOneAndUpdate({ sessionId: userId }, { $set: update }, { returnDocument: 'after' });
    if (!user) return res.status(404).json({ error: 'User not found.', code: 'USER_NOT_FOUND' });
    if (req.validatedBody.suspended) {
        await Session.updateMany({ userId, revokedAt: null }, { $set: { revokedAt: new Date(), revocationReason: 'account_suspended' } });
    }
    recordAudit(req.validatedBody.suspended ? 'admin.user_suspended' : 'admin.user_unsuspended', req.user.sessionId, req, { targetUserId: userId });
    return res.json({ success: true, userId, suspendedAt: user.suspendedAt, suspensionReason: user.suspensionReason });
});

app.get('/api/admin/sessions', adminLimiter, requireAdminSession, async (req, res) => {
    const sessions = await Session.find({ revokedAt: null, expiresAt: mongoose.trusted({ $gt: new Date() }) })
        .sort({ lastSeenAt: -1 })
        .limit(100)
        .select('userId deviceName browser operatingSystem createdAt lastSeenAt lastIpHash')
        .lean();
    return res.json(sessions.map((s) => ({ ...withoutKeys(s, ['userId']), userIdMasked: maskIdentifier(s.userId) })));
});

app.delete('/api/admin/sessions/:sessionId', verifyTrustedOrigin, adminLimiter, requireAdminSession, async (req, res) => {
    const sessionId = String(req.params.sessionId || '').slice(0, 128);
    const session = await Session.findOneAndUpdate(
        mongoose.trusted({ _id: sessionId, revokedAt: null }),
        { $set: { revokedAt: new Date(), revocationReason: 'admin_revoked' } },
        { returnDocument: 'after' }
    );
    if (!session) return res.status(404).json({ error: 'Session not found or already revoked.', code: 'SESSION_NOT_FOUND' });
    recordAudit('admin.session_revoked', req.user.sessionId, req, { targetSessionId: sessionId, targetUserId: session.userId });
    return res.json({ success: true, sessionId });
});

app.get('/api/admin/users/suspended', adminLimiter, requireAdminSession, async (req, res) => {
    const users = await User.find({ suspendedAt: mongoose.trusted({ $ne: null }) })
        .sort({ suspendedAt: -1 })
        .limit(100)
        .select('sessionId suspendedAt suspensionReason lastActive')
        .lean();
    return res.json(users.map((u) => ({ ...withoutKeys(u, ['sessionId']), sessionIdMasked: maskIdentifier(u.sessionId) })));
});



app.get('/api/admin/search', adminLimiter, requireAdminSession, async (req, res) => {
    const query = String(req.query.q || '').trim().slice(0, 100);
    if (!query) return res.json({ users: [], auditEvents: [], reports: [] });
    const regex = new RegExp(escapeRegExp(query), 'i');
    const [usersResult, auditResult, reportsResult] = await Promise.allSettled(
        buildAdminSearchQueries({ Message, User, AuditEvent, mongoose }, regex)
    );
    const sectionNames = ['users', 'audit', 'reports'];
    const failedSections = [];
    const [usersRaw, auditEventsRaw, reportsRaw] = [usersResult, auditResult, reportsResult].map((result, i) => {
        if (result.status === 'fulfilled') return result.value;
        log('error', 'admin_search_section_failed', { requestId: req.requestId, section: sectionNames[i], message: result.reason?.message });
        failedSections.push(sectionNames[i]);
        return [];
    });
    const response = {
        users: usersRaw.map((u) => ({ ...withoutKeys(u, ['sessionId']), sessionIdMasked: maskIdentifier(u.sessionId) })),
        auditEvents: auditEventsRaw.map((a) => ({
            ...withoutKeys(a, ['userId']),
            metadata: withoutKeys(a.metadata, ['email', 'phone', 'uid', 'targetUserId']),
            identifierMasked: auditIdentifier(a),
            method: a.metadata?.method || null
        })),
        reports: reportsRaw.map((r) => ({ ...withoutKeys(r, ['userId']), userIdMasked: maskIdentifier(r.userId) }))
    };
    if (failedSections.length > 0) {
        response.partial = true;
        response.failedSections = failedSections;
    }
    return res.json(response);
});
app.get('/api/admin/analytics', adminLimiter, requireAdminSession, async (req, res) => {
    const rangeStart = new Date();
    rangeStart.setDate(rangeStart.getDate() - 13);
    rangeStart.setHours(0, 0, 0, 0);

    const dateKeys = [];
    const labels = [];
    for (let i = 13; i >= 0; i--) {
        const d = new Date();
        d.setDate(d.getDate() - i);
        const dateKey = d.toISOString().slice(0, 10);
        dateKeys.push(dateKey);
        labels.push((d.getMonth() + 1).toString().padStart(2, '0') + '-' + d.getDate().toString().padStart(2, '0'));
    }

    const [messagesAgg, signupsAgg, activeAgg, errorAgg, browserAgg, osAgg, featureTotals] = await Promise.all([
        Message.aggregate([
            { $match: { createdAt: mongoose.trusted({ $gte: rangeStart }) } },
            { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } }, count: { $sum: 1 } } }
        ]),
        User.aggregate([
            { $match: { firstLogin: mongoose.trusted({ $gte: rangeStart }) } },
            { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$firstLogin" } }, count: { $sum: 1 } } }
        ]),
        UsageDaily.aggregate([
            { $match: { dateKey: { $gte: dateKeys[0] } } },
            { $group: { _id: '$dateKey', count: { $addToSet: '$userId' } } },
            { $project: { count: { $size: '$count' } } }
        ]),
        AuditEvent.aggregate([
            { $match: { createdAt: mongoose.trusted({ $gte: rangeStart }), action: { $in: [/^auth\./, /^rate_limit\./, 'ai.request_failed'] } } },
            { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } }, count: { $sum: 1 } } }
        ]),
        Session.aggregate([
            { $match: { revokedAt: null, expiresAt: mongoose.trusted({ $gt: new Date() }) } },
            { $group: { _id: '$browser', count: { $sum: 1 } } }
        ]),
        Session.aggregate([
            { $match: { revokedAt: null, expiresAt: mongoose.trusted({ $gt: new Date() }) } },
            { $group: { _id: '$operatingSystem', count: { $sum: 1 } } }
        ]),
        Promise.all([
            Conversation.countDocuments(),
            Message.countDocuments(),
            Reminder.countDocuments(),
            Fact.countDocuments()
        ])
    ]);

    const toMap = (agg) => new Map(agg.map(a => [a._id, a.count]));
    const messagesMap = toMap(messagesAgg);
    const signupsMap = toMap(signupsAgg);
    const activeMap = toMap(activeAgg);
    const errorMap = toMap(errorAgg);

    return res.json({
        dates: labels,
        messages: dateKeys.map(k => messagesMap.get(k) || 0),
        signups: dateKeys.map(k => signupsMap.get(k) || 0),
        activeUsers: dateKeys.map(k => activeMap.get(k) || 0),
        errors: dateKeys.map(k => errorMap.get(k) || 0),
        devices: {
            browsers: Object.fromEntries(browserAgg.map(b => [b._id || 'Unknown', b.count])),
            operatingSystems: Object.fromEntries(osAgg.map(o => [o._id || 'Unknown', o.count]))
        },
        featureTotals: {
            conversations: featureTotals[0],
            messages: featureTotals[1],
            reminders: featureTotals[2],
            memoryFacts: featureTotals[3]
        }
    });
});

app.get('/api/admin/maintenance', adminLimiter, requireAdminSession, (req, res) => {
    return res.json({ maintenanceMode: globalMaintenanceMode });
});

app.post('/api/admin/maintenance', verifyTrustedOrigin, adminLimiter, requireAdminSession, async (req, res) => {
    globalMaintenanceMode = !globalMaintenanceMode;
    recordAudit(globalMaintenanceMode ? 'admin.maintenance_enabled' : 'admin.maintenance_disabled', req.user.sessionId, req, {});
    return res.json({ success: true, maintenanceMode: globalMaintenanceMode });
});

const publicPath = path.join(__dirname, '../public');

app.get('/admin-login', adminLimiter, (req, res) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(publicPath, 'admin-login.html'));
});

app.get('/admin-dashboard', adminLimiter, (req, res) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(publicPath, 'admin.html'));
});

app.get('/admin', adminLimiter, (req, res) => {
    res.redirect(302, req.cookies[ADMIN_COOKIE_NAME] ? '/admin-dashboard' : '/admin-login');
});

app.get('/admin.html', adminLimiter, (req, res) => res.redirect(301, '/admin-login'));

app.use(express.static(publicPath, {
    etag: true,
    maxAge: isProduction ? '5m' : 0,
    setHeaders(res, filePath) {
        if (filePath.endsWith('sw.js') || filePath.endsWith('script.js')) res.setHeader('Cache-Control', 'no-cache');
    }
}));

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.', code: 'NOT_FOUND' }));

app.get('*', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(publicPath, 'index.html'));
});

app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error?.code === 'EBADCSRFTOKEN') {
        return res.status(403).json({ error: 'CSRF token is invalid or missing.', code: 'CSRF_INVALID', requestId: req.requestId });
    }
    if (error?.message === 'Origin is not allowed by CORS policy.') {
        return res.status(403).json({ error: error.message, code: 'ORIGIN_REJECTED', requestId: req.requestId });
    }
    if (error?.type === 'entity.too.large' || error?.status === 413) {
        return res.status(413).json({ error: 'Request payload is too large.', code: 'PAYLOAD_TOO_LARGE', requestId: req.requestId });
    }
    if (error?.name === 'CastError') {
        return res.status(400).json({ error: 'Invalid identifier.', code: 'INVALID_ID', requestId: req.requestId });
    }
    log('error', 'unhandled_request_error', { requestId: req.requestId, message: error.message });
    return res.status(500).json({ error: 'Internal server error.', code: 'INTERNAL_ERROR', requestId: req.requestId });
});

const PORT = positiveInteger(process.env.PORT, 10000);
let server;

const shutdown = async (signal) => {
    log('info', 'shutdown_started', { signal });
    shuttingDown = true;
    clearInterval(reminderWorkerTimer);
    if (reminderWorkerPromise) await reminderWorkerPromise.catch(() => { });
    if (server) await new Promise((resolve) => server.close(resolve));
    await mongoose.connection.close(false);
};

const startServer = async () => {
    await connectDB();
    startReminderWorker();
    server = app.listen(PORT, () => {
        log('info', 'server_started', {
            port: PORT,
            environment: process.env.NODE_ENV || 'development',
            pushConfigured
        });
    });
    return server;
};

if (require.main === module) {
    process.on('SIGTERM', () => shutdown('SIGTERM').finally(() => process.exit(0)));
    process.on('SIGINT', () => shutdown('SIGINT').finally(() => process.exit(0)));
    process.on('unhandledRejection', (reason) => {
        log('error', 'unhandled_rejection', { message: reason instanceof Error ? reason.message : String(reason) });
    });
    process.on('uncaughtException', (error) => {
        log('fatal', 'uncaught_exception', { message: error.message });
        process.exit(1);
    });
    startServer().catch(() => process.exit(1));
}

module.exports = {
    app,
    startServer,
    shutdown,
    deliverReminder,
    runReminderWorker,
    adminFailedAttempts,
    pruneExpiredAdminAttempts,
    DUMMY_ADMIN_PASSWORD_HASH
};
