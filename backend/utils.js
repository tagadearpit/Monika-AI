'use strict';

const crypto = require('crypto');
const net = require('net');
const nodeUrl = require('node:url');

const positiveInteger = (value, fallback) => {
    const parsed = Number.parseInt(value, 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
};

const normalizeEmail = (email) => String(email || '').trim().toLowerCase();
const canonicalizeAccountKey = (value) => {
    const trimmed = String(value || '').trim();
    if (!trimmed.includes('@')) return trimmed;
    const lower = trimmed.toLowerCase();
    const atIndex = lower.lastIndexOf('@');
    let local = lower.slice(0, atIndex);
    let domain = lower.slice(atIndex + 1);
    const plusIndex = local.indexOf('+');
    if (plusIndex !== -1) local = local.slice(0, plusIndex);
    if (domain === 'gmail.com' || domain === 'googlemail.com') {
        domain = 'gmail.com';
        local = local.replace(/\./g, '');
    }
    return `${local}@${domain}`;
};
const hashValue = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const hmacSha256 = (secret, value) => crypto.createHmac('sha256', secret).update(String(value)).digest('hex');
const hashOtp = (secret, email, code) => crypto.createHmac('sha256', secret).update(`${email}:${code}`).digest('hex');

const isValidPushEndpoint = (rawUrl) => {
    if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 4000) return false;
    if (!/^https:\/\//i.test(rawUrl)) return false;
    if (/[\s\u0000-\u001f\u007f]/.test(rawUrl)) return false;
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch (_) {
        return false;
    }
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username !== '' || parsed.password !== '') return false;
    if (parsed.port !== '') return false;
    const authority = rawUrl.slice('https://'.length).split(/[/?#]/)[0];
    if (!authority || authority.includes('@') || authority.includes(':')) return false;
    // Plain hostname characters only: rejects %-escapes, backslashes and non-ASCII in the host.
    if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(authority)) return false;
    const hostname = parsed.hostname.toLowerCase();
    if (!hostname || hostname.endsWith('.') || net.isIP(hostname) !== 0) return false;
    // web-push connects using legacy url.parse(). Both parsers must name the same host.
    let legacyHostname = '';
    try {
        legacyHostname = String(nodeUrl.parse(rawUrl).hostname || '').toLowerCase();
    } catch (_) {
        return false;
    }
    if (legacyHostname !== hostname) return false;
    if (hostname === 'fcm.googleapis.com' || hostname === 'jmt17.google.com' || hostname === 'web.push.apple.com') return true;
    const subdomainLabel = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?';
    const mozillaRegex = new RegExp(`^${subdomainLabel}(?:\\.${subdomainLabel})*\\.push\\.services\\.mozilla\\.com$`);
    const windowsRegex = new RegExp(`^${subdomainLabel}(?:\\.${subdomainLabel})*\\.notify\\.windows\\.com$`);
    return mozillaRegex.test(hostname) || windowsRegex.test(hostname);
};

const maskIdentifier = (value) => {
    if (!value) return '';
    const str = String(value);
    if (str.includes('@')) {
        const [local, domain] = str.split('@');
        return `${local.charAt(0)}***@${domain}`;
    }
    if (str.startsWith('+') && str.length > 5) {
        return `${str.slice(0, 3)}****${str.slice(-4)}`;
    }
    if (str.length > 4) {
        return `${str.slice(0, 2)}***${str.slice(-2)}`;
    }
    return '***';
};

const ADMIN_SCRYPT_KEYLEN = 64;

const hashAdminPassword = (password) => {
    const salt = crypto.randomBytes(16);
    const derivedKey = crypto.scryptSync(String(password), salt, ADMIN_SCRYPT_KEYLEN);
    return `${salt.toString('hex')}:${derivedKey.toString('hex')}`;
};

const verifyAdminPassword = (password, stored) => {
    const cleanStored = String(stored || '').replace(/\s+/g, '');
    if (!cleanStored || !cleanStored.includes(':')) return false;
    const [saltHex, hashHex] = cleanStored.split(':');
    if (!saltHex || !hashHex) return false;
    try {
        const salt = Buffer.from(saltHex, 'hex');
        const expected = Buffer.from(hashHex, 'hex');
        const derivedKey = crypto.scryptSync(String(password), salt, ADMIN_SCRYPT_KEYLEN);
        return expected.length === derivedKey.length && crypto.timingSafeEqual(expected, derivedKey);
    } catch (_) {
        return false;
    }
};

const resolveTimeZone = (value, fallback = 'Asia/Kolkata') => {
    const candidate = typeof value === 'string' ? value.trim() : '';
    if (!candidate || candidate.length > 64) return fallback;
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: candidate }).format(new Date());
        return candidate;
    } catch (_) {
        return fallback;
    }
};

const getCurrentDateTime = (timeZone) => {
    const now = new Date();
    return {
        localDate: new Intl.DateTimeFormat('en-IN', {
            timeZone,
            weekday: 'long',
            day: '2-digit',
            month: 'long',
            year: 'numeric'
        }).format(now),
        localTime: new Intl.DateTimeFormat('en-IN', {
            timeZone,
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: true,
            timeZoneName: 'short'
        }).format(now),
        timeZone,
        utcTimestamp: now.toISOString()
    };
};

const parseUserAgent = (value) => {
    const ua = String(value || '');
    let browser = 'Unknown browser';
    let operatingSystem = 'Unknown OS';
    let deviceName = 'Unknown device';

    if (/Edg\//i.test(ua)) browser = 'Microsoft Edge';
    else if (/OPR\//i.test(ua)) browser = 'Opera';
    else if (/Chrome\//i.test(ua)) browser = 'Google Chrome';
    else if (/Firefox\//i.test(ua)) browser = 'Mozilla Firefox';
    else if (/Safari\//i.test(ua)) browser = 'Safari';

    if (/Windows NT 10/i.test(ua)) operatingSystem = 'Windows 10/11';
    else if (/Android/i.test(ua)) operatingSystem = 'Android';
    else if (/iPhone|iPad|iPod/i.test(ua)) operatingSystem = 'iOS/iPadOS';
    else if (/Mac OS X/i.test(ua)) operatingSystem = 'macOS';
    else if (/Linux/i.test(ua)) operatingSystem = 'Linux';

    if (/Mobile/i.test(ua) && /Android/i.test(ua)) deviceName = 'Android phone';
    else if (/iPhone/i.test(ua)) deviceName = 'iPhone';
    else if (/iPad/i.test(ua)) deviceName = 'iPad';
    else if (/Android/i.test(ua)) deviceName = 'Android device';
    else if (/Windows|Macintosh|Linux/i.test(ua)) deviceName = 'Desktop browser';

    return { browser, operatingSystem, deviceName };
};

const getClientIp = (req) => req.ip || req.socket?.remoteAddress || '';

const getClientIpHash = (req, secret) => {
    const ip = getClientIp(req);
    if (!ip) return null;
    return crypto.createHmac('sha256', secret).update(ip).digest('hex');
};

const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const sanitizeFileName = (value) => String(value || 'attachment')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim()
    .slice(0, 160) || 'attachment';

const approximateBase64Bytes = (value) => {
    const normalized = String(value || '').replace(/\s/g, '');
    if (!normalized) return 0;
    const padding = normalized.endsWith('==') ? 2 : normalized.endsWith('=') ? 1 : 0;
    return Math.floor((normalized.length * 3) / 4) - padding;
};

const dateKeyForTimeZone = (timeZone) => new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
}).format(new Date());

const estimateTokens = (inputCharacters, outputCharacters) => Math.ceil((inputCharacters + outputCharacters) / 4);

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

const withoutKeys = (doc, keys) => Object.fromEntries(Object.entries(doc || {}).filter(([key]) => !keys.includes(key)));

const parseTrustProxyHops = (rawValue) => {
    if (rawValue === undefined || rawValue === null) return 1;
    if (typeof rawValue !== 'string') {
        throw new Error('TRUST_PROXY_HOPS must be a whole number from 0 to 10.');
    }
    const trimmed = rawValue.trim();
    if (trimmed === '') return 1;
    if (!/^[0-9]+$/.test(trimmed)) {
        throw new Error('TRUST_PROXY_HOPS must be a whole number from 0 to 10.');
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 10) {
        throw new Error('TRUST_PROXY_HOPS must be a whole number from 0 to 10.');
    }
    return parsed;
};

const INTERNAL_IP_BLOCKLIST = new net.BlockList();
INTERNAL_IP_BLOCKLIST.addSubnet('10.0.0.0', 8, 'ipv4');
INTERNAL_IP_BLOCKLIST.addSubnet('172.16.0.0', 12, 'ipv4');
INTERNAL_IP_BLOCKLIST.addSubnet('192.168.0.0', 16, 'ipv4');
INTERNAL_IP_BLOCKLIST.addSubnet('127.0.0.0', 8, 'ipv4');
INTERNAL_IP_BLOCKLIST.addSubnet('169.254.0.0', 16, 'ipv4');
INTERNAL_IP_BLOCKLIST.addAddress('::1', 'ipv6');
INTERNAL_IP_BLOCKLIST.addSubnet('fe80::', 10, 'ipv6');
INTERNAL_IP_BLOCKLIST.addSubnet('fc00::', 7, 'ipv6');

const isInternalAddress = (ip) => {
    if (typeof ip !== 'string') return false;
    const trimmed = ip.trim();
    if (!trimmed) return false;
    const family = net.isIP(trimmed);
    if (family === 0) return false;
    return INTERNAL_IP_BLOCKLIST.check(trimmed, family === 4 ? 'ipv4' : 'ipv6');
};

const trimAsciiSpaces = (value) => {
    let start = 0;
    let end = value.length;
    while (start < end && value.charCodeAt(start) === 0x20) start += 1;
    while (end > start && value.charCodeAt(end - 1) === 0x20) end -= 1;
    return value.slice(start, end);
};

const describeProxyChain = (socketAddress, forwardedForHeader) => {
    const rawHeader = Array.isArray(forwardedForHeader)
        ? forwardedForHeader.join(',')
        : (typeof forwardedForHeader === 'string' ? forwardedForHeader : '');
    const forwardedFor = rawHeader
        .split(',')
        .map(trimAsciiSpaces)
        .filter((entry) => entry.length > 0);
    const socketIp = typeof socketAddress === 'string' ? socketAddress : '';
    const chain = [socketIp, ...[...forwardedFor].reverse()];
    const candidates = chain.map((ip, hops) => ({
        hops,
        ip,
        internal: isInternalAddress(ip)
    }));
    return { forwardedFor, candidates };
};

module.exports = {
    positiveInteger,
    normalizeEmail,
    canonicalizeAccountKey,
    hashValue,
    hmacSha256,
    hashOtp,
    isValidPushEndpoint,
    maskIdentifier,
    hashAdminPassword,
    verifyAdminPassword,
    resolveTimeZone,
    getCurrentDateTime,
    parseUserAgent,
    getClientIp,
    getClientIpHash,
    escapeRegExp,
    sanitizeFileName,
    approximateBase64Bytes,
    dateKeyForTimeZone,
    estimateTokens,
    clamp,
    withoutKeys,
    parseTrustProxyHops,
    isInternalAddress,
    describeProxyChain
};
