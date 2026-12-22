const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { afterEach, beforeEach, test } = require('node:test');

const routePath = path.resolve(
    __dirname,
    '../app/api/webhooks/whatsapp/route.js'
);
const routeSource = readFileSync(routePath, 'utf8');
const routeModuleUrl = `data:text/javascript;base64,${Buffer.from(routeSource).toString('base64')}`;
const routeModule = import(routeModuleUrl);

const TEST_VERIFY_TOKEN = 'test-verify-token';
const TEST_APP_SECRET = 'test-app-secret';
const TEST_PHONE_NUMBER_ID = '1234567890';

const originalEnvironment = {
    WHATSAPP_VERIFY_TOKEN: process.env.WHATSAPP_VERIFY_TOKEN,
    WHATSAPP_APP_SECRET: process.env.WHATSAPP_APP_SECRET,
    WHATSAPP_PHONE_NUMBER_ID: process.env.WHATSAPP_PHONE_NUMBER_ID,
};

beforeEach(() => {
    process.env.WHATSAPP_VERIFY_TOKEN = TEST_VERIFY_TOKEN;
    process.env.WHATSAPP_APP_SECRET = TEST_APP_SECRET;
    process.env.WHATSAPP_PHONE_NUMBER_ID = TEST_PHONE_NUMBER_ID;
});

afterEach(() => {
    for (const [name, value] of Object.entries(originalEnvironment)) {
        if (value === undefined) {
            delete process.env[name];
        } else {
            process.env[name] = value;
        }
    }
});

function createGetRequest(params = {}) {
    const url = new URL('https://example.com/api/webhooks/whatsapp');

    for (const [name, value] of Object.entries(params)) {
        url.searchParams.set(name, value);
    }

    return new Request(url);
}

function createSignature(body) {
    return `sha256=${createHmac('sha256', TEST_APP_SECRET)
        .update(Buffer.from(body))
        .digest('hex')}`;
}

function createPostRequest(body, signature = createSignature(body)) {
    const headers = { 'content-type': 'application/json' };
    if (signature !== null) {
        headers['x-hub-signature-256'] = signature;
    }

    return new Request('https://example.com/api/webhooks/whatsapp', {
        method: 'POST',
        headers,
        body,
    });
}

function createWebhookPayload(value, field = 'messages') {
    return {
        object: 'whatsapp_business_account',
        entry: [
            {
                id: 'waba-id',
                changes: [
                    {
                        field,
                        value: {
                            messaging_product: 'whatsapp',
                            metadata: {
                                phone_number_id: TEST_PHONE_NUMBER_ID,
                            },
                            ...value,
                        },
                    },
                ],
            },
        ],
    };
}

test('GET returns the challenge for a valid verification request', async () => {
    const { GET } = await routeModule;
    const response = await GET(
        createGetRequest({
            'hub.mode': 'subscribe',
            'hub.verify_token': TEST_VERIFY_TOKEN,
            'hub.challenge': 'challenge-value',
        })
    );

    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'challenge-value');
    assert.match(response.headers.get('content-type'), /^text\/plain/);
});

test('GET rejects an invalid verification token', async () => {
    const { GET } = await routeModule;
    const response = await GET(
        createGetRequest({
            'hub.mode': 'subscribe',
            'hub.verify_token': 'wrong-token',
            'hub.challenge': 'challenge-value',
        })
    );

    assert.equal(response.status, 403);
});

test('GET rejects missing verification parameters', async () => {
    const { GET } = await routeModule;
    const response = await GET(createGetRequest());

    assert.equal(response.status, 403);
});

test('POST accepts a valid signature and WhatsApp payload', async () => {
    const { POST } = await routeModule;
    const body = JSON.stringify(createWebhookPayload({ messages: [] }));
    const response = await POST(createPostRequest(body));

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { received: true });
});

test('POST rejects an invalid signature', async () => {
    const { POST } = await routeModule;
    const body = JSON.stringify(createWebhookPayload({ messages: [] }));
    const response = await POST(
        createPostRequest(body, `sha256=${'0'.repeat(64)}`)
    );

    assert.equal(response.status, 403);
});

test('POST rejects a missing signature', async () => {
    const { POST } = await routeModule;
    const body = JSON.stringify(createWebhookPayload({ messages: [] }));
    const response = await POST(createPostRequest(body, null));

    assert.equal(response.status, 403);
});

test('POST rejects validly signed malformed JSON', async () => {
    const { POST } = await routeModule;
    const response = await POST(createPostRequest('{"incomplete":'));

    assert.equal(response.status, 400);
});

test('POST identifies an incoming text message', async () => {
    const { POST } = await routeModule;
    const body = JSON.stringify(
        createWebhookPayload({
            messages: [
                {
                    id: 'wamid.incoming',
                    type: 'text',
                },
            ],
        })
    );

    const response = await POST(createPostRequest(body));

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { received: true });
});

test('POST identifies a delivery-status notification', async () => {
    const { POST } = await routeModule;
    const body = JSON.stringify(
        createWebhookPayload({
            statuses: [
                {
                    id: 'wamid.outgoing',
                    status: 'delivered',
                },
            ],
        })
    );

    const response = await POST(createPostRequest(body));

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { received: true });
});

test('POST safely accepts a valid unsupported event type', async () => {
    const { POST } = await routeModule;
    const body = JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [
            {
                changes: [
                    {
                        field: 'message_template_status_update',
                        value: {},
                    },
                ],
            },
        ],
    });

    const response = await POST(createPostRequest(body));

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { received: true });
});

test('POST ignores messages for an unexpected phone number ID', async () => {
    const { POST } = await routeModule;
    const payload = createWebhookPayload({ messages: [] });
    payload.entry[0].changes[0].value.metadata.phone_number_id =
        'different-phone-number-id';
    const body = JSON.stringify(payload);

    const response = await POST(createPostRequest(body));

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { received: true });
});

test('POST rejects an invalid WhatsApp payload structure', async () => {
    const { POST } = await routeModule;
    const body = JSON.stringify({
        object: 'whatsapp_business_account',
        entry: {},
    });

    const response = await POST(createPostRequest(body));

    assert.equal(response.status, 400);
});
