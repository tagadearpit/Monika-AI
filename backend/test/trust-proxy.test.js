'use strict';

process.env.NODE_ENV = 'test';
process.env.GEMINI_API_KEY = 'test-key';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/monika-test';
process.env.JWT_SECRET = '0123456789abcdef0123456789abcdef';
process.env.OTP_SECRET = 'abcdef0123456789abcdef0123456789';
process.env.ALLOWED_ORIGINS = 'http://localhost:10000';
process.env.APP_URL = 'http://localhost:10000';
process.env.TRUST_PROXY_HOPS = '3';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const { app } = require('../server');
const {
    parseTrustProxyHops,
    isInternalAddress,
    describeProxyChain
} = require('../utils');

const forgeAdminCookie = (claims = { role: 'admin-console', type: 'admin' }) => (
    `monika_admin=${jwt.sign(
        claims,
        process.env.JWT_SECRET,
        { algorithm: 'HS256', expiresIn: 900, issuer: 'monika-ai', audience: 'monika-admin-console' }
    )}`
);

const parseRateLimitRemaining = (headerValue) => {
    const match = /remaining=(\d+)/i.exec(String(headerValue || ''));
    assert.ok(match, `Expected RateLimit header with remaining=<n>, got ${JSON.stringify(headerValue)}`);
    return Number.parseInt(match[1], 10);
};

const sendRawHttpRequest = (port, headerLines) => new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
        const lines = [
            'GET /ip HTTP/1.1',
            `Host: 127.0.0.1:${port}`,
            ...headerLines,
            'Connection: close',
            '',
            ''
        ];
        socket.write(lines.join('\r\n'));
    });
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('error', reject);
    socket.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const bodyStart = raw.indexOf('\r\n\r\n');
        assert.ok(bodyStart !== -1, 'Expected HTTP response header/body separator');
        resolve(JSON.parse(raw.slice(bodyStart + 4)));
    });
});

test('parseTrustProxyHops accepts default and whole numbers 0..10 and rejects everything else', () => {
    assert.equal(parseTrustProxyHops(undefined), 1);
    assert.equal(parseTrustProxyHops(null), 1);
    assert.equal(parseTrustProxyHops(''), 1);
    assert.equal(parseTrustProxyHops('   \t  '), 1);

    assert.equal(parseTrustProxyHops('0'), 0);
    assert.equal(parseTrustProxyHops('1'), 1);
    assert.equal(parseTrustProxyHops('03'), 3);
    assert.equal(parseTrustProxyHops(' 5 '), 5);
    assert.equal(parseTrustProxyHops('10'), 10);

    const invalidValues = [
        '11',
        '-1',
        '1.5',
        'abc',
        'true',
        'false',
        '*',
        '3 hops',
        '0x3',
        '1e1',
        '1,2',
        true,
        3
    ];
    for (const invalid of invalidValues) {
        assert.throws(
            () => parseTrustProxyHops(invalid),
            { message: 'TRUST_PROXY_HOPS must be a whole number from 0 to 10.' },
            `Expected ${JSON.stringify(invalid)} to throw`
        );
    }
});

test('isInternalAddress classifies internal and public IPv4/IPv6 addresses accurately', () => {
    const internalIps = [
        '10.0.0.1',
        '10.255.255.255',
        '172.16.0.1',
        '172.31.255.255',
        '192.168.1.1',
        '127.0.0.1',
        '::1',
        'fe80::1',
        'fd12:3456::1',
        '::ffff:10.0.0.1'
    ];
    for (const ip of internalIps) {
        assert.equal(isInternalAddress(ip), true, `Expected ${ip} to be internal`);
    }

    const externalOrInvalidIps = [
        '172.32.0.1',
        '172.15.0.1',
        '8.8.8.8',
        '203.0.113.5',
        '2001:4860:4860::8888',
        '',
        'not-an-ip'
    ];
    for (const ip of externalOrInvalidIps) {
        assert.equal(isInternalAddress(ip), false, `Expected ${JSON.stringify(ip)} to be non-internal`);
    }
});

test('describeProxyChain matches real Express req.ip across hops 0..5 and header shapes', async () => {
    const cases = [
        { name: 'no header', headerLines: [] },
        { name: 'one entry', headerLines: ['X-Forwarded-For: 198.51.100.10'] },
        { name: 'four entries', headerLines: ['X-Forwarded-For: 192.0.2.1, 198.51.100.20, 172.70.1.1, 10.201.5.7'] },
        { name: 'spaces around entries', headerLines: ['X-Forwarded-For:  198.51.100.30 , 172.70.1.2 , 10.201.5.8  '] },
        { name: 'empty entries', headerLines: ['X-Forwarded-For: a,,b'] },
        {
            name: 'two header lines',
            headerLines: [
                'X-Forwarded-For: 198.51.100.51, 198.51.100.52',
                'X-Forwarded-For: 172.70.1.4, 10.201.5.9'
            ]
        },
        { name: 'IPv6 entries', headerLines: ['X-Forwarded-For: 2001:DB8::1, fe80::1, fc00::1'] }
    ];

    for (let hops = 0; hops <= 5; hops += 1) {
        const probeApp = express();
        probeApp.set('trust proxy', hops);
        probeApp.get('/ip', (req, res) => {
            res.json({
                ip: req.ip,
                socketAddress: req.socket.remoteAddress,
                xff: req.headers['x-forwarded-for']
            });
        });

        const server = http.createServer(probeApp);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        try {
            const { port } = server.address();
            for (const headerCase of cases) {
                const body = await sendRawHttpRequest(port, headerCase.headerLines);
                const described = describeProxyChain(body.socketAddress, body.xff);
                const expectedIndex = Math.min(hops, described.candidates.length - 1);
                assert.equal(
                    described.candidates[expectedIndex].ip,
                    body.ip,
                    `Mismatch for hops=${hops}, case="${headerCase.name}"`
                );
                assert.equal(described.candidates[expectedIndex].hops, expectedIndex);
            }
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    }
});

test('spoofed leading X-Forwarded-For entries cannot change the rate-limit bucket when TRUST_PROXY_HOPS=3', async () => {
    const realClientA = '203.0.113.101';
    const realClientB = '203.0.113.102';
    const fakeEntries = ['198.51.100.1', '198.51.100.2', realClientB, '10.0.0.99'];

    const remainingForA = [];
    for (const fake of fakeEntries) {
        const res = await request(app)
            .get('/api/health')
            .set('X-Forwarded-For', `${fake}, ${realClientA}, 172.70.1.1, 10.201.5.7`);
        assert.equal(res.status, 200);
        remainingForA.push(parseRateLimitRemaining(res.headers.ratelimit));
    }
    assert.deepEqual(remainingForA, [119, 118, 117, 116]);

    const resB = await request(app)
        .get('/api/health')
        .set('X-Forwarded-For', `198.51.100.3, ${realClientB}, 172.70.1.1, 10.201.5.7`);
    assert.equal(resB.status, 200);
    assert.equal(parseRateLimitRemaining(resB.headers.ratelimit), 119);
});

test('GET /api/admin/diagnostics/client-ip requires a valid admin cookie and reports proxy chain details', async () => {
    const unauth = await request(app).get('/api/admin/diagnostics/client-ip');
    assert.equal(unauth.status, 401);

    const wrongClaims = await request(app)
        .get('/api/admin/diagnostics/client-ip')
        .set('Cookie', forgeAdminCookie({ sub: 'user-1', sid: 'sess-1', type: 'user' }));
    assert.equal(wrongClaims.status, 401);

    const res = await request(app)
        .get('/api/admin/diagnostics/client-ip')
        .set('Cookie', forgeAdminCookie())
        .set('X-Forwarded-For', '198.51.100.9, 203.0.113.150, 172.70.1.1, 10.201.5.7');

    assert.equal(res.status, 200);
    assert.match(String(res.headers['cache-control'] || ''), /no-store/i);
    assert.equal(res.body.trustProxyHops, 3);
    assert.equal(res.body.ipSeenByApp, '203.0.113.150');
    assert.equal(typeof res.body.socketAddress, 'string');
    assert.deepEqual(res.body.forwardedFor, ['198.51.100.9', '203.0.113.150', '172.70.1.1', '10.201.5.7']);
    assert.equal(res.body.candidates.length, 5);
    assert.deepEqual(res.body.candidates[0], { hops: 0, ip: res.body.socketAddress, internal: true });
    assert.deepEqual(res.body.candidates[1], { hops: 1, ip: '10.201.5.7', internal: true });
    assert.deepEqual(res.body.candidates[2], { hops: 2, ip: '172.70.1.1', internal: false });
    assert.deepEqual(res.body.candidates[3], { hops: 3, ip: '203.0.113.150', internal: false });
    assert.deepEqual(res.body.candidates[4], { hops: 4, ip: '198.51.100.9', internal: false });
    assert.equal(res.body.candidates[3].ip, '203.0.113.150');
    assert.equal(
        res.body.help,
        "Find your own public IP in 'candidates'. The 'hops' number next to it is the value for TRUST_PROXY_HOPS. Never use a higher number."
    );
});

test('default TRUST_PROXY_HOPS is 1 and trusts a single X-Forwarded-For entry', async () => {
    const defaultHops = parseTrustProxyHops(undefined);
    assert.equal(defaultHops, 1);

    const defaultApp = express();
    defaultApp.set('trust proxy', defaultHops);
    defaultApp.get('/ip', (req, res) => res.json({ ip: req.ip }));

    const res = await request(defaultApp)
        .get('/ip')
        .set('X-Forwarded-For', '198.51.100.7');
    assert.equal(res.status, 200);
    assert.equal(res.body.ip, '198.51.100.7');
});

test('server exits with code 1 when TRUST_PROXY_HOPS is invalid', () => {
    const serverPath = path.join(__dirname, '..', 'server.js');
    const result = spawnSync(process.execPath, [serverPath], {
        env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            NODE_ENV: 'test',
            GEMINI_API_KEY: 'test-key',
            MONGO_URI: 'mongodb://127.0.0.1:27017/monika-test',
            JWT_SECRET: '0123456789abcdef0123456789abcdef',
            OTP_SECRET: 'abcdef0123456789abcdef0123456789',
            ALLOWED_ORIGINS: 'http://localhost:10000',
            APP_URL: 'http://localhost:10000',
            TRUST_PROXY_HOPS: 'abc'
        },
        encoding: 'utf8',
        timeout: 15000
    });

    assert.equal(result.status, 1, `Expected exit code 1, got ${result.status}; stdout=${result.stdout}; stderr=${result.stderr}`);
    assert.match(result.stderr, /TRUST_PROXY_HOPS/);
    assert.doesNotMatch(result.stdout, /trust_proxy_configured/);
});
