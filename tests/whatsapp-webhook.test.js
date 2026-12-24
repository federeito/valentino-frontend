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
                            contacts: [
                                {
                                    user_id: 'US.customer',
                                    wa_id: 'customer-number',
                                    profile: { name: 'Customer' },
                                },
                            ],
                            ...value,
                        },
                    },
                ],
            },
        ],
    };
}

function createPersistenceDependency(
    implementation = async () => ({
        success: true,
        duplicate: false,
    })
) {
    const calls = [];
    return {
        dependencies: {
            async persistIncomingWhatsAppMessage(input) {
                calls.push(input);
                return implementation(input, calls.length - 1);
            },
        },
        calls,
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
    const persistence = createPersistenceDependency();
    const body = JSON.stringify(createWebhookPayload({ messages: [] }));
    const response = await POST(
        createPostRequest(body, `sha256=${'0'.repeat(64)}`),
        persistence.dependencies
    );

    assert.equal(response.status, 403);
    assert.equal(persistence.calls.length, 0);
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
    const persistence = createPersistenceDependency();
    const body = JSON.stringify(
        createWebhookPayload({
            messages: [
                {
                    id: 'wamid.incoming',
                    type: 'text',
                    timestamp: '1700000000',
                    from_user_id: 'US.customer',
                    text: { body: 'Hello' },
                },
            ],
        })
    );

    const response = await POST(
        createPostRequest(body),
        persistence.dependencies
    );

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { received: true });
    assert.equal(persistence.calls.length, 1);
    assert.equal(persistence.calls[0].phoneNumberId, TEST_PHONE_NUMBER_ID);
    assert.equal(
        persistence.calls[0].contact.user_id,
        'US.customer'
    );
});

test('POST identifies a delivery-status notification', async () => {
    const { POST } = await routeModule;
    const persistence = createPersistenceDependency();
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

    const response = await POST(
        createPostRequest(body),
        persistence.dependencies
    );

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { received: true });
    assert.equal(persistence.calls.length, 0);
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
    const persistence = createPersistenceDependency();
    const payload = createWebhookPayload({ messages: [] });
    payload.entry[0].changes[0].value.metadata.phone_number_id =
        'different-phone-number-id';
    const body = JSON.stringify(payload);

    const response = await POST(
        createPostRequest(body),
        persistence.dependencies
    );

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { received: true });
    assert.equal(persistence.calls.length, 0);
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

test('POST persists every message in a payload', async () => {
    const { POST } = await routeModule;
    const persistence = createPersistenceDependency();
    const payload = createWebhookPayload({
        messages: [
            {
                id: 'wamid.one',
                type: 'text',
                timestamp: '1700000000',
                from_user_id: 'US.customer',
                text: { body: 'One' },
            },
            {
                id: 'wamid.two',
                type: 'image',
                timestamp: '1700000001',
                from_user_id: 'US.customer',
            },
        ],
    });

    const response = await POST(
        createPostRequest(JSON.stringify(payload)),
        persistence.dependencies
    );

    assert.equal(response.status, 200);
    assert.equal(persistence.calls.length, 2);
});

test('POST persists messages across multiple entries and changes', async () => {
    const { POST } = await routeModule;
    const persistence = createPersistenceDependency();
    const change = (id) => ({
        field: 'messages',
        value: {
            messaging_product: 'whatsapp',
            metadata: { phone_number_id: TEST_PHONE_NUMBER_ID },
            contacts: [
                {
                    user_id: 'US.customer',
                    wa_id: 'customer-number',
                },
            ],
            messages: [
                {
                    id,
                    type: 'text',
                    timestamp: '1700000000',
                    from_user_id: 'US.customer',
                    text: { body: 'Hello' },
                },
            ],
        },
    });
    const payload = {
        object: 'whatsapp_business_account',
        entry: [
            { changes: [change('wamid.first'), change('wamid.second')] },
            { changes: [change('wamid.third')] },
        ],
    };

    const response = await POST(
        createPostRequest(JSON.stringify(payload)),
        persistence.dependencies
    );

    assert.equal(response.status, 200);
    assert.equal(persistence.calls.length, 3);
});

test('POST acknowledges duplicate messages without stopping the batch', async () => {
    const { POST } = await routeModule;
    const persistence = createPersistenceDependency(
        async (_input, index) => ({
            success: true,
            duplicate: index === 0,
        })
    );
    const payload = createWebhookPayload({
        messages: [
            {
                id: 'wamid.duplicate',
                type: 'text',
                timestamp: '1700000000',
                from_user_id: 'US.customer',
                text: { body: 'Hello' },
            },
            {
                id: 'wamid.new',
                type: 'text',
                timestamp: '1700000001',
                from_user_id: 'US.customer',
                text: { body: 'Hello again' },
            },
        ],
    });

    const response = await POST(
        createPostRequest(JSON.stringify(payload)),
        persistence.dependencies
    );

    assert.equal(response.status, 200);
    assert.equal(persistence.calls.length, 2);
});

test('POST handles concurrent duplicate webhook deliveries', async () => {
    const { POST } = await routeModule;
    let accepted = false;
    const persistence = createPersistenceDependency(async () => {
        const duplicate = accepted;
        accepted = true;
        return { success: true, duplicate };
    });
    const body = JSON.stringify(
        createWebhookPayload({
            messages: [
                {
                    id: 'wamid.concurrent',
                    type: 'text',
                    timestamp: '1700000000',
                    from_user_id: 'US.customer',
                    text: { body: 'Hello' },
                },
            ],
        })
    );

    const responses = await Promise.all([
        POST(createPostRequest(body), persistence.dependencies),
        POST(createPostRequest(body), persistence.dependencies),
    ]);

    assert.deepEqual(
        responses.map((response) => response.status),
        [200, 200]
    );
    assert.equal(persistence.calls.length, 2);
});

test('POST returns 503 when persistence is temporarily unavailable', async () => {
    const { POST } = await routeModule;
    const persistence = createPersistenceDependency(async () => {
        const error = new Error('raw database failure');
        error.category = 'TEMPORARY_DATABASE_FAILURE';
        throw error;
    });
    const response = await POST(
        createPostRequest(
            JSON.stringify(
                createWebhookPayload({
                    messages: [
                        {
                            id: 'wamid.retry',
                            type: 'text',
                            timestamp: '1700000000',
                            from_user_id: 'US.customer',
                            text: { body: 'Hello' },
                        },
                    ],
                })
            )
        ),
        persistence.dependencies
    );

    assert.equal(response.status, 503);
});

test('POST persists valid messages before returning 503 for a partial failure', async () => {
    const { POST } = await routeModule;
    const persistence = createPersistenceDependency(
        async (_input, index) => {
            if (index === 1) {
                const error = new Error('raw database failure');
                error.category = 'TEMPORARY_DATABASE_FAILURE';
                throw error;
            }
            return { success: true, duplicate: false };
        }
    );
    const payload = createWebhookPayload({
        messages: [
            {
                id: 'wamid.persisted',
                type: 'text',
                timestamp: '1700000000',
                from_user_id: 'US.customer',
                text: { body: 'First' },
            },
            {
                id: 'wamid.retry',
                type: 'text',
                timestamp: '1700000001',
                from_user_id: 'US.customer',
                text: { body: 'Second' },
            },
            {
                id: 'wamid.also-persisted',
                type: 'text',
                timestamp: '1700000002',
                from_user_id: 'US.customer',
                text: { body: 'Third' },
            },
        ],
    });

    const response = await POST(
        createPostRequest(JSON.stringify(payload)),
        persistence.dependencies
    );

    assert.equal(response.status, 503);
    assert.equal(persistence.calls.length, 3);
});

test('POST acknowledges permanently invalid messages after valid work', async () => {
    const { POST } = await routeModule;
    const persistence = createPersistenceDependency(
        async (_input, index) => {
            if (index === 0) {
                const error = new Error('missing identity details');
                error.category = 'MISSING_CONTACT_IDENTITY';
                throw error;
            }
            return { success: true, duplicate: false };
        }
    );
    const payload = createWebhookPayload({
        messages: [
            {
                id: 'wamid.invalid-contact',
                type: 'text',
                timestamp: '1700000000',
                text: { body: 'Hello' },
            },
            {
                id: 'wamid.valid',
                type: 'text',
                timestamp: '1700000001',
                from_user_id: 'US.customer',
                text: { body: 'Hello' },
            },
        ],
    });

    const response = await POST(
        createPostRequest(JSON.stringify(payload)),
        persistence.dependencies
    );

    assert.equal(response.status, 200);
    assert.equal(persistence.calls.length, 2);
});

test('POST persists malformed-message objects through bounded validation', async () => {
    const { POST } = await routeModule;
    const persistence = createPersistenceDependency(async () => {
        const error = new Error('invalid message details');
        error.category = 'INVALID_MESSAGE_DATA';
        throw error;
    });
    const response = await POST(
        createPostRequest(
            JSON.stringify(
                createWebhookPayload({
                    messages: [null],
                })
            )
        ),
        persistence.dependencies
    );

    assert.equal(response.status, 200);
    assert.equal(persistence.calls.length, 1);
});
