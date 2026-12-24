const assert = require('node:assert/strict');
const Module = require('node:module');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { transformSync } = require('next/dist/build/swc');

function loadPersistenceModule() {
    const originalExtension = Module._extensions['.js'];
    const root = path.resolve(__dirname, '..');
    const transpileTargets = [
        path.join(root, 'lib', 'whatsapp'),
        path.join(root, 'models', 'whatsapp'),
    ];

    Module._extensions['.js'] = (loadedModule, filename) => {
        if (
            transpileTargets.some((target) =>
                filename.startsWith(target)
            )
        ) {
            const source = readFileSync(filename, 'utf8');
            const { code } = transformSync(source, {
                filename,
                jsc: {
                    parser: { syntax: 'ecmascript' },
                    target: 'es2022',
                },
                module: { type: 'commonjs' },
            });
            loadedModule._compile(code, filename);
            return;
        }
        originalExtension(loadedModule, filename);
    };

    try {
        const persistencePath = path.resolve(
            root,
            'lib/whatsapp/persistence.js'
        );
        delete require.cache[persistencePath];
        return require(persistencePath);
    } finally {
        Module._extensions['.js'] = originalExtension;
    }
}

const {
    persistIncomingWhatsAppMessage,
} = loadPersistenceModule();

function createId(value) {
    return {
        value,
        toString() {
            return value;
        },
    };
}

class LeanResult {
    constructor(value) {
        this.value = value;
    }

    lean() {
        return Promise.resolve(this.value);
    }
}

function createStore() {
    const contacts = [];
    const conversations = [];
    const messages = [];
    const operations = [];
    let nextId = 1;

    const store = {
        contacts,
        conversations,
        messages,
        operations,
        Contact: {
            findOneAndUpdate(filter, update) {
                operations.push({ type: 'contact-upsert' });
                let contact = contacts.find(
                    (item) =>
                        item.phoneNumberId === filter.phoneNumberId &&
                        item.identityKey === filter.identityKey
                );
                if (!contact) {
                    contact = {
                        _id: createId(`contact-${nextId++}`),
                        ...update.$setOnInsert,
                    };
                    contacts.push(contact);
                }
                Object.assign(contact, update.$set || {});
                return Promise.resolve(contact);
            },
            findOne(filter) {
                return Promise.resolve(
                    contacts.find(
                        (item) =>
                            item.phoneNumberId === filter.phoneNumberId &&
                            item.identityKey === filter.identityKey
                    ) || null
                );
            },
        },
        Conversation: {
            findOneAndUpdate(filter, update) {
                operations.push({ type: 'conversation-upsert' });
                let conversation = conversations.find(
                    (item) =>
                        item.contactId === filter.contactId &&
                        item.phoneNumberId === filter.phoneNumberId &&
                        item.isActive
                );
                if (!conversation) {
                    conversation = {
                        _id: createId(`conversation-${nextId++}`),
                        ...update.$setOnInsert,
                    };
                    conversations.push(conversation);
                }
                return Promise.resolve(conversation);
            },
            findOne(filter) {
                return Promise.resolve(
                    conversations.find(
                        (item) =>
                            item.contactId === filter.contactId &&
                            item.phoneNumberId === filter.phoneNumberId &&
                            item.isActive
                    ) || null
                );
            },
            updateOne(filter, update) {
                operations.push({ type: 'conversation-update' });
                const conversation = conversations.find(
                    (item) => item._id === filter._id
                );
                if (!conversation) {
                    return Promise.resolve({ modifiedCount: 0 });
                }
                const previous = {
                    lastMessageAt: conversation.lastMessageAt,
                    lastInboundAt: conversation.lastInboundAt,
                    serviceWindowExpiresAt:
                        conversation.serviceWindowExpiresAt,
                };
                for (const [field, value] of Object.entries(
                    update.$max
                )) {
                    if (
                        !conversation[field] ||
                        conversation[field].getTime() < value.getTime()
                    ) {
                        conversation[field] = value;
                    }
                }
                return Promise.resolve({
                    modifiedCount:
                        JSON.stringify(previous) ===
                        JSON.stringify({
                            lastMessageAt:
                                conversation.lastMessageAt,
                            lastInboundAt:
                                conversation.lastInboundAt,
                            serviceWindowExpiresAt:
                                conversation.serviceWindowExpiresAt,
                        })
                            ? 0
                            : 1,
                });
            },
        },
        Message: {
            findOne(filter) {
                return new LeanResult(
                    messages.find(
                        (item) =>
                            item.metaMessageId === filter.metaMessageId
                    ) || null
                );
            },
            async create(document) {
                operations.push({ type: 'message-create' });
                if (
                    messages.some(
                        (item) =>
                            item.metaMessageId ===
                            document.metaMessageId
                    )
                ) {
                    const error = new Error('duplicate');
                    error.code = 11000;
                    throw error;
                }
                const message = {
                    _id: createId(`message-${nextId++}`),
                    ...document,
                };
                messages.push(message);
                return message;
            },
        },
    };

    return store;
}

function validInput(overrides = {}) {
    return {
        phoneNumberId: 'business-phone-id',
        contact: {
            user_id: 'US.customer',
            wa_id: 'customer-number',
            profile: { name: 'Customer' },
        },
        message: {
            id: 'wamid.message-1',
            type: 'text',
            timestamp: '1700000000',
            from_user_id: 'US.customer',
            text: { body: 'Hello' },
        },
        ...overrides,
    };
}

function dependenciesFor(store) {
    return {
        getConnection: async () => ({}),
        getModels: () => ({
            Contact: store.Contact,
            Conversation: store.Conversation,
            Message: store.Message,
        }),
    };
}

test('creates a contact, conversation, and inbound message', async () => {
    const store = createStore();
    const result = await persistIncomingWhatsAppMessage(
        validInput(),
        dependenciesFor(store)
    );

    assert.equal(result.success, true);
    assert.equal(result.duplicate, false);
    assert.equal(store.contacts.length, 1);
    assert.equal(store.conversations.length, 1);
    assert.equal(store.messages.length, 1);
    assert.equal(store.messages[0].direction, 'INBOUND');
    assert.equal(store.messages[0].processingStatus, 'RECEIVED');
    assert.equal(store.messages[0].text, 'Hello');
});

test('reuses existing contact and active conversation', async () => {
    const store = createStore();
    await persistIncomingWhatsAppMessage(
        validInput(),
        dependenciesFor(store)
    );
    const input = validInput({
        message: {
            ...validInput().message,
            id: 'wamid.message-2',
        },
    });

    await persistIncomingWhatsAppMessage(input, dependenciesFor(store));

    assert.equal(store.contacts.length, 1);
    assert.equal(store.conversations.length, 1);
    assert.equal(store.messages.length, 2);
});

test('prefers the Meta user identity when both IDs are available', async () => {
    const store = createStore();
    await persistIncomingWhatsAppMessage(
        validInput(),
        dependenciesFor(store)
    );

    assert.equal(store.contacts[0].identityKey, 'meta:US.customer');
    assert.equal(store.contacts[0].metaUserId, 'US.customer');
});

test('returns duplicate before creating contact or conversation', async () => {
    const store = createStore();
    const dependencies = dependenciesFor(store);
    await persistIncomingWhatsAppMessage(validInput(), dependencies);
    const operationCount = store.operations.length;

    const result = await persistIncomingWhatsAppMessage(
        validInput(),
        dependencies
    );

    assert.deepEqual(result, { success: true, duplicate: true });
    assert.equal(
        store.operations.filter(
            (operation) =>
                operation.type === 'contact-upsert' ||
                operation.type === 'conversation-upsert'
        ).length,
        2
    );
    assert.equal(store.operations.length, operationCount + 1);
});

test('concurrent duplicate deliveries create one message record', async () => {
    const store = createStore();
    const dependencies = dependenciesFor(store);

    const results = await Promise.all(
        Array.from({ length: 6 }, () =>
            persistIncomingWhatsAppMessage(validInput(), dependencies)
        )
    );

    assert.equal(store.contacts.length, 1);
    assert.equal(store.conversations.length, 1);
    assert.equal(store.messages.length, 1);
    assert.equal(results.filter((result) => !result.duplicate).length, 1);
    assert.equal(results.filter((result) => result.duplicate).length, 5);
});

test('handles an E11000 race after another worker inserts the message', async () => {
    const store = createStore();
    const dependencies = dependenciesFor(store);
    const originalCreate = store.Message.create;
    let releaseCreate;
    const loserReady = new Promise((resolve) => {
        releaseCreate = resolve;
    });

    store.Message.create = async (document) => {
        const current = store.messages.find(
            (item) => item.metaMessageId === document.metaMessageId
        );
        if (current) {
            await loserReady;
            const error = new Error('duplicate');
            error.code = 11000;
            throw error;
        }
        const message = await originalCreate(document);
        releaseCreate();
        return message;
    };

    const [winner, loser] = await Promise.all([
        persistIncomingWhatsAppMessage(validInput(), dependencies),
        persistIncomingWhatsAppMessage(validInput(), dependencies),
    ]);

    assert.equal(store.messages.length, 1);
    assert.equal(winner.duplicate, false);
    assert.equal(loser.duplicate, true);
});

test('rejects missing message ID and contact identity', async () => {
    const store = createStore();

    await assert.rejects(
        persistIncomingWhatsAppMessage(
            validInput({
                message: {
                    ...validInput().message,
                    id: undefined,
                },
            }),
            dependenciesFor(store)
        ),
        (error) => error.category === 'INVALID_MESSAGE_DATA'
    );

    await assert.rejects(
        persistIncomingWhatsAppMessage(
            validInput({
                contact: {},
                message: {
                    id: 'wamid.no-identity',
                    type: 'text',
                    timestamp: '1700000000',
                    text: { body: 'Hello' },
                },
            }),
            dependenciesFor(store)
        ),
        (error) => error.category === 'MISSING_CONTACT_IDENTITY'
    );
});

test('stores non-text messages without a body', async () => {
    const store = createStore();
    await persistIncomingWhatsAppMessage(
        validInput({
            message: {
                id: 'wamid.image',
                type: 'image',
                timestamp: '1700000000',
                from_user_id: 'US.customer',
            },
        }),
        dependenciesFor(store)
    );

    assert.equal(store.messages[0].messageType, 'image');
    assert.equal(store.messages[0].text, undefined);
});

test('does not overwrite newer conversation timestamps', async () => {
    const store = createStore();
    const dependencies = dependenciesFor(store);
    await persistIncomingWhatsAppMessage(
        validInput({
            message: {
                ...validInput().message,
                id: 'wamid.newer',
                timestamp: '1700001000',
            },
        }),
        dependencies
    );
    const newTimestamp =
        store.conversations[0].lastInboundAt.getTime();

    await persistIncomingWhatsAppMessage(
        validInput({
            message: {
                ...validInput().message,
                id: 'wamid.older',
                timestamp: '1700000000',
            },
        }),
        dependencies
    );

    assert.equal(
        store.conversations[0].lastInboundAt.getTime(),
        newTimestamp
    );
});

test('creates a new active conversation after closure', async () => {
    const store = createStore();
    const dependencies = dependenciesFor(store);
    await persistIncomingWhatsAppMessage(
        validInput(),
        dependencies
    );
    store.conversations[0].isActive = false;
    store.conversations[0].managementMode = 'CLOSED';
    store.conversations[0].closedAt = new Date();

    await persistIncomingWhatsAppMessage(
        validInput({
            message: {
                ...validInput().message,
                id: 'wamid.after-close',
            },
        }),
        dependencies
    );

    assert.equal(store.conversations.length, 2);
    assert.equal(store.conversations[1].isActive, true);
    assert.equal(store.conversations[1].managementMode, 'AI_MANAGED');
});

test('sanitizes connection failures', async () => {
    await assert.rejects(
        persistIncomingWhatsAppMessage(validInput(), {
            getConnection: async () => {
                const error = new Error(
                    'mongodb+srv://username:password@private-host'
                );
                error.name = 'MongoNetworkError';
                throw error;
            },
            getModels: () => {
                throw new Error('must not be reached');
            },
        }),
        (error) =>
            error.category === 'TEMPORARY_DATABASE_FAILURE' &&
            !error.message.includes('username') &&
            !error.message.includes('password') &&
            !error.message.includes('private-host')
    );
});

test('does not classify authentication failures as temporary', async () => {
    await assert.rejects(
        persistIncomingWhatsAppMessage(validInput(), {
            getConnection: async () => {
                const error = new Error('raw authentication details');
                error.name = 'WhatsAppDatabaseConnectionError';
                error.category = 'AUTHENTICATION_FAILED';
                throw error;
            },
        }),
        (error) =>
            error.category === 'PERSISTENCE_FAILED' &&
            !error.message.includes('raw authentication details')
    );
});

test('repairs partial timestamp writes on a retry', async () => {
    const store = createStore();
    const originalUpdate = store.Conversation.updateOne;
    let failOnce = true;
    store.Conversation.updateOne = async (...args) => {
        if (failOnce) {
            failOnce = false;
            const error = new Error('temporary database failure');
            error.name = 'MongoNetworkError';
            throw error;
        }
        return originalUpdate(...args);
    };

    await assert.rejects(
        persistIncomingWhatsAppMessage(
            validInput(),
            dependenciesFor(store)
        ),
        (error) => error.category === 'TEMPORARY_DATABASE_FAILURE'
    );
    assert.equal(store.messages.length, 1);
    assert.equal(store.conversations[0].lastInboundAt, undefined);

    const result = await persistIncomingWhatsAppMessage(
        validInput(),
        dependenciesFor(store)
    );

    assert.equal(result.duplicate, true);
    assert.ok(store.conversations[0].lastInboundAt instanceof Date);
});

test('sanitizes unknown persistence errors', async () => {
    const store = createStore();
    store.Message.create = async () => {
        throw new Error('raw database detail with customer content');
    };

    await assert.rejects(
        persistIncomingWhatsAppMessage(
            validInput(),
            dependenciesFor(store)
        ),
        (error) =>
            error.category === 'PERSISTENCE_FAILED' &&
            !error.message.includes('raw database detail') &&
            !error.message.includes('customer content')
    );
});
