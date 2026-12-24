const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { afterEach, beforeEach, test } = require('node:test');
const mongoose = require('mongoose');
const { transformSync } = require('next/dist/build/swc');

const CACHE_KEY = '__valentinoWhatsAppMongooseState';

function loadEsModule(relativePath) {
    const filename = path.resolve(__dirname, '..', relativePath);
    const source = readFileSync(filename, 'utf8');
    const { code } = transformSync(source, {
        filename,
        jsc: {
            parser: { syntax: 'ecmascript' },
            target: 'es2022',
        },
        module: { type: 'commonjs' },
    });
    const Module = require('node:module');
    const loadedModule = new Module(filename, module);
    loadedModule.filename = filename;
    loadedModule.paths = module.paths;
    loadedModule._compile(code, filename);
    return loadedModule.exports;
}

const connectionModule = loadEsModule('lib/whatsapp/mongoose.js');
const contactModule = loadEsModule(
    'models/whatsapp/WhatsAppContact.js'
);
const conversationModule = loadEsModule(
    'models/whatsapp/WhatsAppConversation.js'
);
const messageModule = loadEsModule(
    'models/whatsapp/WhatsAppMessage.js'
);

const openedConnections = [];

beforeEach(() => {
    delete globalThis[CACHE_KEY];
});

afterEach(async () => {
    for (const connection of openedConnections.splice(0)) {
        if (connection.readyState !== 0) {
            await connection.close();
        }
    }
    delete globalThis[CACHE_KEY];
});

function createLocalConnection() {
    const connection = mongoose.createConnection();
    openedConnections.push(connection);
    return connection;
}

test('requires dedicated WhatsApp MongoDB configuration', () => {
    assert.throws(
        () =>
            connectionModule.getWhatsAppDatabaseConfiguration({
                WHATSAPP_MONGODB_DB_NAME: 'chatbot',
            }),
        /WHATSAPP_MONGODB_URI/
    );

    assert.throws(
        () =>
            connectionModule.getWhatsAppDatabaseConfiguration({
                WHATSAPP_MONGODB_URI: 'mongodb+srv://cluster.example',
            }),
        /WHATSAPP_MONGODB_DB_NAME/
    );
});

test('does not fall back to the production MongoDB URI', () => {
    assert.throws(
        () =>
            connectionModule.getWhatsAppDatabaseConfiguration({
                MONGODB_URI: 'mongodb+srv://production.example/database',
                WHATSAPP_MONGODB_DB_NAME: 'chatbot',
            }),
        /WHATSAPP_MONGODB_URI/
    );
});

test('rejects a conflicting database in the WhatsApp URI', () => {
    assert.throws(
        () =>
            connectionModule.getWhatsAppDatabaseConfiguration({
                WHATSAPP_MONGODB_URI:
                    'mongodb+srv://cluster.example/production',
                WHATSAPP_MONGODB_DB_NAME: 'chatbot',
            }),
        /conflict/
    );
});

test('reuses one dedicated connection and disables automatic database changes', async () => {
    const calls = [];
    let resolveConnection;
    const connectionPromise = new Promise((resolve) => {
        resolveConnection = resolve;
    });
    const connection = {
        readyState: 2,
        asPromise: async () => {
            const result = await connectionPromise;
            connection.name = 'chatbot';
            return result;
        },
        close: async () => {
            connection.readyState = 0;
        },
    };
    const createConnection = (uri, options) => {
        calls.push({ uri, options });
        return connection;
    };
    const invocation = {
        environment: {
            WHATSAPP_MONGODB_URI: 'mongodb+srv://cluster.example',
            WHATSAPP_MONGODB_DB_NAME: 'chatbot',
        },
        createConnection,
    };

    const first = connectionModule.getWhatsAppMongooseConnection(invocation);
    const second = connectionModule.getWhatsAppMongooseConnection(invocation);
    connection.readyState = 1;
    resolveConnection(connection);

    const [firstResult, secondResult] = await Promise.all([first, second]);

    assert.equal(firstResult, connection);
    assert.equal(secondResult, connection);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.dbName, 'chatbot');
    assert.equal(calls[0].options.autoIndex, false);
    assert.equal(calls[0].options.autoCreate, false);
    assert.ok(calls[0].options.maxPoolSize <= 5);
});

test('validates the database name only after asPromise completes', async () => {
    let releaseConnection;
    const connection = {
        readyState: 2,
        name: undefined,
        asPromise: async () => {
            await new Promise((resolve) => {
                releaseConnection = resolve;
            });
            connection.name = 'chatbot';
            connection.readyState = 1;
            return connection;
        },
        close: async () => {
            connection.readyState = 0;
        },
    };
    const resultPromise =
        connectionModule.getWhatsAppMongooseConnection({
            environment: {
                WHATSAPP_MONGODB_URI:
                    'mongodb+srv://cluster.example',
                WHATSAPP_MONGODB_DB_NAME: 'chatbot',
            },
            createConnection: () => connection,
        });

    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(connection.name, undefined);
    assert.equal(connection.readyState, 2);
    releaseConnection();

    assert.equal(await resultPromise, connection);
    assert.equal(connection.name, 'chatbot');
});

test('rejects an incorrect database name after connection completes', async () => {
    let closeCount = 0;
    const connection = {
        readyState: 2,
        name: undefined,
        asPromise: async () => {
            connection.name = 'production';
            connection.readyState = 1;
            return connection;
        },
        close: async () => {
            closeCount += 1;
            connection.readyState = 0;
        },
    };

    await assert.rejects(
        connectionModule.getWhatsAppMongooseConnection({
            environment: {
                WHATSAPP_MONGODB_URI:
                    'mongodb+srv://cluster.example',
                WHATSAPP_MONGODB_DB_NAME: 'chatbot',
            },
            createConnection: () => connection,
        }),
        (error) =>
            error.name === 'WhatsAppDatabaseConnectionError' &&
            error.category === 'CONFIGURATION_INVALID'
    );
    assert.equal(closeCount, 1);
});

test('preserves configuration error classification during cleanup', async () => {
    const connection = {
        readyState: 2,
        asPromise: async () => {
            connection.name = 'wrong-database';
            connection.readyState = 1;
            return connection;
        },
        close: async () => {
            throw new Error('cleanup details must be hidden');
        },
    };

    await assert.rejects(
        connectionModule.getWhatsAppMongooseConnection({
            environment: {
                WHATSAPP_MONGODB_URI:
                    'mongodb+srv://cluster.example',
                WHATSAPP_MONGODB_DB_NAME: 'chatbot',
            },
            createConnection: () => connection,
        }),
        (error) =>
            error.category === 'CONFIGURATION_INVALID' &&
            !error.message.includes('cleanup')
    );
});

test('clears a failed connection attempt so a later request can retry', async () => {
    let attempts = 0;
    const createConnection = () => {
        attempts += 1;
        return {
            name: 'chatbot',
            readyState: 2,
            asPromise: async () => {
                throw new Error('simulated connection failure');
            },
            close: async () => {},
        };
    };
    const invocation = {
        environment: {
            WHATSAPP_MONGODB_URI: 'mongodb+srv://cluster.example',
            WHATSAPP_MONGODB_DB_NAME: 'chatbot',
        },
        createConnection,
    };

    await assert.rejects(
        connectionModule.getWhatsAppMongooseConnection(invocation),
        /connection failed/
    );
    await assert.rejects(
        connectionModule.getWhatsAppMongooseConnection(invocation),
        /connection failed/
    );
    assert.equal(attempts, 2);
});

test('registers WhatsApp models only on the dedicated connection', () => {
    const connection = createLocalConnection();
    const Contact = contactModule.getWhatsAppContactModel(connection);
    const Conversation =
        conversationModule.getWhatsAppConversationModel(connection);
    const Message = messageModule.getWhatsAppMessageModel(connection);

    assert.equal(connection.models.WhatsAppContact, Contact);
    assert.equal(connection.models.WhatsAppConversation, Conversation);
    assert.equal(connection.models.WhatsAppMessage, Message);
    assert.equal(mongoose.models.WhatsAppContact, undefined);
    assert.equal(mongoose.models.WhatsAppConversation, undefined);
    assert.equal(mongoose.models.WhatsAppMessage, undefined);
});

test('rejects WhatsApp model registration on the default connection', () => {
    assert.throws(
        () => contactModule.getWhatsAppContactModel(mongoose.connection),
        /dedicated WhatsApp connection/
    );
    assert.throws(
        () =>
            conversationModule.getWhatsAppConversationModel(
                mongoose.connection
            ),
        /dedicated WhatsApp connection/
    );
    assert.throws(
        () => messageModule.getWhatsAppMessageModel(mongoose.connection),
        /dedicated WhatsApp connection/
    );
});

test('defines the required unique and compound indexes', () => {
    const contactIndexes =
        contactModule.WhatsAppContactSchema.indexes();
    const conversationIndexes =
        conversationModule.WhatsAppConversationSchema.indexes();
    const messageIndexes =
        messageModule.WhatsAppMessageSchema.indexes();

    assert.ok(
        contactIndexes.some(
            ([keys, options]) =>
                keys.phoneNumberId === 1 &&
                keys.identityKey === 1 &&
                options.unique === true
        )
    );
    assert.ok(
        conversationIndexes.some(
            ([keys, options]) =>
                keys.contactId === 1 &&
                keys.phoneNumberId === 1 &&
                options.unique === true &&
                options.partialFilterExpression.isActive === true
        )
    );
    assert.ok(
        messageIndexes.some(
            ([keys, options]) =>
                keys.metaMessageId === 1 && options.unique === true
        )
    );
});

test('validates contact identity and required fields', async () => {
    const connection = createLocalConnection();
    const Contact = contactModule.getWhatsAppContactModel(connection);

    await assert.rejects(
        new Contact({
            identityKey: 'identity-only',
            phoneNumberId: 'phone-id',
        }).validate(),
        /Meta identity or WhatsApp ID/
    );

    await new Contact({
        waId: 'customer-number',
        metaUserId: 'US.customer',
        identityKey: 'user:US.customer',
        phoneNumberId: 'phone-id',
    }).validate();
});

test('enforces active and closed conversation states', async () => {
    const connection = createLocalConnection();
    const Conversation =
        conversationModule.getWhatsAppConversationModel(connection);
    const contactId = new mongoose.Types.ObjectId();

    const active = new Conversation({
        contactId,
        phoneNumberId: 'phone-id',
    });
    await active.validate();
    assert.equal(active.managementMode, 'AI_MANAGED');
    assert.equal(active.isActive, true);

    const closed = new Conversation({
        contactId,
        phoneNumberId: 'phone-id',
        managementMode: 'CLOSED',
        isActive: false,
        closedAt: new Date(),
    });
    await closed.validate();

    await assert.rejects(
        new Conversation({
            contactId,
            phoneNumberId: 'phone-id',
            managementMode: 'CLOSED',
            isActive: true,
        }).validate(),
        /Closed conversations/
    );
});

test('validates message enums while allowing non-text content', async () => {
    const connection = createLocalConnection();
    const Message = messageModule.getWhatsAppMessageModel(connection);
    const base = {
        conversationId: new mongoose.Types.ObjectId(),
        contactId: new mongoose.Types.ObjectId(),
        metaMessageId: 'wamid.test',
        receivedAt: new Date(),
    };

    await new Message({
        ...base,
        direction: 'INBOUND',
        messageType: 'image',
    }).validate();

    await assert.rejects(
        new Message({
            ...base,
            direction: 'SIDEWAYS',
            messageType: 'text',
            text: 'hello',
        }).validate(),
        /enum/
    );
});
