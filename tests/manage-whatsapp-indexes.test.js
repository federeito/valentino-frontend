const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const mongoose = require('mongoose');

const {
    APPROVED_COLLECTIONS,
    APPLY_CONFIRMATION,
    EXPECTED_DATABASE_NAME,
    findConflict,
    getApprovedDefinitions,
    manageWhatsAppIndexes,
    parseModeArgs,
} = require('../scripts/manage-whatsapp-indexes.js');

function loadSchemas() {
    const { transformSync } = require('next/dist/build/swc');
    const load = (relativePath) => {
        const filename = path.resolve(__dirname, '..', relativePath);
        const { code } = transformSync(readFileSync(filename, 'utf8'), {
            filename,
            jsc: {
                parser: { syntax: 'ecmascript' },
                target: 'es2022',
            },
            module: { type: 'commonjs' },
        });
        const Module = require('node:module');
        const loaded = new Module(filename, module);
        loaded.filename = filename;
        loaded.paths = Module._nodeModulePaths(path.dirname(filename));
        loaded._compile(code, filename);
        return loaded.exports;
    };

    return {
        contact: load('models/whatsapp/WhatsAppContact.js'),
        conversation: load(
            'models/whatsapp/WhatsAppConversation.js'
        ),
        message: load('models/whatsapp/WhatsAppMessage.js'),
    };
}

function createFixture({
    existingCollections = [],
    existingIndexes = {},
    databaseName = EXPECTED_DATABASE_NAME,
    globalConnection = false,
    autoIndex = false,
    autoCreate = false,
    listCollectionsError,
    indexDiscoveryError,
    closeError,
    connectionError,
    unrelatedCollections = [],
} = {}) {
    const writes = [];
    const discoveryCalls = [];
    const global = { readyState: 0 };
    const schemas = loadSchemas();
    const connection = {
        name: databaseName,
        readyState: 1,
        models: {},
        db: {
            listCollections(filter, options) {
                discoveryCalls.push({ filter, options });
                return {
                    async toArray() {
                        if (listCollectionsError) {
                            throw listCollectionsError;
                        }
                        return [
                            ...existingCollections,
                            ...unrelatedCollections,
                        ].map((name) => ({ name }));
                    },
                };
            },
            collection(name) {
                writes.push({ operation: 'collection', name });
                return {
                    async indexes() {
                        if (indexDiscoveryError) {
                            throw indexDiscoveryError;
                        }
                        return existingIndexes[name] || [{ name: '_id_', key: { _id: 1 } }];
                    },
                    async createIndexes(indexes) {
                        writes.push({
                            operation: 'createIndexes',
                            name,
                            indexes,
                        });
                    },
                };
            },
            async createCollection(name) {
                writes.push({ operation: 'createCollection', name });
            },
        },
        get(option) {
            return option === 'autoIndex' ? autoIndex : autoCreate;
        },
        async close() {
            writes.push({ operation: 'close' });
            if (closeError) {
                throw closeError;
            }
        },
        model(name, schema) {
            if (!this.models[name]) {
                const collectionNames = {
                    WhatsAppContact: 'whatsappcontacts',
                    WhatsAppConversation: 'whatsappconversations',
                    WhatsAppMessage: 'whatsappmessages',
                };
                this.models[name] = {
                    schema,
                    collection: {
                        collectionName: collectionNames[name],
                    },
                };
            }
            return this.models[name];
        },
    };
    connection.models = {};

    if (!globalConnection) {
        connection._approvedModels = {
            WhatsAppContact: schemas.contact.getWhatsAppContactModel(connection),
            WhatsAppConversation:
                schemas.conversation.getWhatsAppConversationModel(connection),
            WhatsAppMessage:
                schemas.message.getWhatsAppMessageModel(connection),
        };
    }

    const dependencies = {
        mongoose: { connection: global },
        async getWhatsAppMongooseConnection() {
            if (connectionError) {
                throw connectionError;
            }
            return globalConnection ? global : connection;
        },
        getModels(receivedConnection) {
            assert.equal(receivedConnection, connection);
            return connection._approvedModels;
        },
    };

    return {
        connection,
        dependencies,
        writes,
        discoveryCalls,
    };
}

function validEnvironment() {
    return {
        WHATSAPP_MONGODB_URI:
            'mongodb+srv://redacted.example/soledadaccesorios_chatbot',
        WHATSAPP_MONGODB_DB_NAME: EXPECTED_DATABASE_NAME,
        MONGODB_URI: 'mongodb+srv://production.example/production',
    };
}

test('dry-run is the default and apply requires confirmation', () => {
    assert.equal(parseModeArgs([]), 'dry-run');
    assert.equal(parseModeArgs(['--dry-run']), 'dry-run');
    assert.equal(parseModeArgs(['--verify']), 'verify');
    assert.throws(() => parseModeArgs(['--apply']), /requires/);
    assert.equal(
        parseModeArgs([
            '--apply',
            `--confirm=${APPLY_CONFIRMATION}`,
        ]),
        'apply'
    );
});

test('dry-run inspects approved collections and performs no writes', async () => {
    const fixture = createFixture();
    const result = await manageWhatsAppIndexes({
        mode: 'dry-run',
        environment: validEnvironment(),
        dependencies: fixture.dependencies,
    });

    assert.equal(result.mode, 'dry-run');
    assert.deepEqual(result.proposedCollections, APPROVED_COLLECTIONS);
    assert.equal(result.proposedIndexes.length, 7);
    assert.equal(
        fixture.writes.some((entry) =>
            ['createCollection', 'createIndexes'].includes(
                entry.operation
            )
        ),
        false
    );
});

test('apply mode creates only approved collections and indexes', async () => {
    const fixture = createFixture();
    const result = await manageWhatsAppIndexes({
        mode: 'apply',
        confirmation: APPLY_CONFIRMATION,
        environment: validEnvironment(),
        dependencies: fixture.dependencies,
    });

    assert.equal(result.collectionsCreated, 3);
    assert.equal(result.indexesCreated, 7);
    for (const write of fixture.writes) {
        if (
            ['createCollection', 'createIndexes'].includes(
                write.operation
            )
        ) {
            assert.ok(APPROVED_COLLECTIONS.includes(write.name));
        }
    }
});

test('verify mode performs no writes and rejects missing deployment state', async () => {
    const fixture = createFixture();

    await assert.rejects(
        manageWhatsAppIndexes({
            mode: 'verify',
            environment: validEnvironment(),
            dependencies: fixture.dependencies,
        }),
        (error) => error.category === 'VERIFICATION_FAILED'
    );
    assert.equal(
        fixture.writes.some((entry) =>
            ['createCollection', 'createIndexes'].includes(
                entry.operation
            )
        ),
        false
    );
});

test('empty database remains a successful read-only dry-run', async () => {
    const fixture = createFixture({ existingCollections: [] });
    const result = await manageWhatsAppIndexes({
        mode: 'dry-run',
        environment: validEnvironment(),
        dependencies: fixture.dependencies,
    });

    assert.equal(result.proposedCollections.length, 3);
    assert.equal(result.proposedIndexes.length, 7);
    assert.equal(
        fixture.writes.some((entry) =>
            ['createCollection', 'createIndexes'].includes(
                entry.operation
            )
        ),
        false
    );
});

test('collection discovery uses an empty filter and nameOnly mode', async () => {
    const fixture = createFixture();

    await manageWhatsAppIndexes({
        mode: 'dry-run',
        environment: validEnvironment(),
        dependencies: fixture.dependencies,
    });

    assert.deepEqual(fixture.discoveryCalls, [
        {
            filter: {},
            options: { nameOnly: true },
        },
    ]);
});

test('unrelated collections and their indexes are ignored', async () => {
    const fixture = createFixture({
        unrelatedCollections: ['unrelated_collection'],
    });

    const result = await manageWhatsAppIndexes({
        mode: 'dry-run',
        environment: validEnvironment(),
        dependencies: fixture.dependencies,
    });

    assert.equal(
        result.proposedCollections.includes('unrelated_collection'),
        false
    );
    assert.equal(
        result.proposedIndexes.some(
            (index) => index.collectionName === 'unrelated_collection'
        ),
        false
    );
    assert.equal(
        fixture.writes.some(
            (entry) => entry.name === 'unrelated_collection'
        ),
        false
    );
    assert.equal(
        fixture.writes.some((entry) => entry.operation === 'collection'),
        false
    );
});

test('incorrect database target is rejected before inspection', async () => {
    const fixture = createFixture({ databaseName: 'production' });

    await assert.rejects(
        manageWhatsAppIndexes({
            mode: 'dry-run',
            environment: validEnvironment(),
            dependencies: fixture.dependencies,
        }),
        (error) => error.category === 'UNEXPECTED_DATABASE'
    );
    assert.equal(
        fixture.writes.some((entry) => entry.operation === 'collection'),
        false
    );
});

test('global Mongoose connection is rejected', async () => {
    const fixture = createFixture({ globalConnection: true });

    await assert.rejects(
        manageWhatsAppIndexes({
            mode: 'dry-run',
            environment: validEnvironment(),
            dependencies: fixture.dependencies,
        }),
        (error) => error.category === 'GLOBAL_CONNECTION_REJECTED'
    );
});

test('conflicting indexes are detected before writes', async () => {
    const fixture = createFixture({
        existingCollections: ['whatsappcontacts'],
        existingIndexes: {
            whatsappcontacts: [
                { name: '_id_', key: { _id: 1 } },
                {
                    name: 'phoneNumberId_1_identityKey_1',
                    key: { phoneNumberId: 1, identityKey: 1 },
                    unique: false,
                },
            ],
        },
    });

    await assert.rejects(
        manageWhatsAppIndexes({
            mode: 'apply',
            confirmation: APPLY_CONFIRMATION,
            environment: validEnvironment(),
            dependencies: fixture.dependencies,
        }),
        (error) => error.category === 'INDEX_CONFLICT'
    );
    assert.equal(
        fixture.writes.some((entry) =>
            ['createCollection', 'createIndexes'].includes(
                entry.operation
            )
        ),
        false
    );
});

test('classifies collection discovery failures', async () => {
    const fixture = createFixture({
        listCollectionsError: new Error(
            'mongodb+srv://username:password@private-host'
        ),
    });

    await assert.rejects(
        manageWhatsAppIndexes({
            mode: 'dry-run',
            environment: validEnvironment(),
            dependencies: fixture.dependencies,
        }),
        (error) =>
            error.stage === 'collection-discovery' &&
            error.category === 'COLLECTION_DISCOVERY_FAILED' &&
            !error.message.includes('username') &&
            !error.message.includes('password') &&
            !error.message.includes('private-host')
    );
});

test('classifies recognized collection discovery permission failures', async () => {
    const fixture = createFixture({
        listCollectionsError: { code: 13, codeName: 'Unauthorized' },
    });

    await assert.rejects(
        manageWhatsAppIndexes({
            mode: 'dry-run',
            environment: validEnvironment(),
            dependencies: fixture.dependencies,
        }),
        (error) =>
            error.stage === 'collection-discovery' &&
            error.category === 'PERMISSION_DENIED'
    );
});

test('classifies index discovery failures', async () => {
    const fixture = createFixture({
        existingCollections: ['whatsappcontacts'],
        indexDiscoveryError: new Error('raw index discovery details'),
    });

    await assert.rejects(
        manageWhatsAppIndexes({
            mode: 'dry-run',
            environment: validEnvironment(),
            dependencies: fixture.dependencies,
        }),
        (error) =>
            error.stage === 'index-discovery' &&
            error.category === 'INDEX_DISCOVERY_FAILED' &&
            !error.message.includes('raw index discovery details')
    );
});

test('classifies recognized index discovery permission failures', async () => {
    const fixture = createFixture({
        existingCollections: ['whatsappcontacts'],
        indexDiscoveryError: {
            codeName: 'Unauthorized',
            code: 13,
        },
    });

    await assert.rejects(
        manageWhatsAppIndexes({
            mode: 'dry-run',
            environment: validEnvironment(),
            dependencies: fixture.dependencies,
        }),
        (error) =>
            error.stage === 'index-discovery' &&
            error.category === 'PERMISSION_DENIED'
    );
});

test('does not infer permission denial from generic errors', async () => {
    const fixture = createFixture({
        listCollectionsError: new Error('not authorized is text only'),
    });

    await assert.rejects(
        manageWhatsAppIndexes({
            mode: 'dry-run',
            environment: validEnvironment(),
            dependencies: fixture.dependencies,
        }),
        (error) =>
            error.stage === 'collection-discovery' &&
            error.category === 'COLLECTION_DISCOVERY_FAILED'
    );
});

test('classifies schema comparison failures without exposing details', async () => {
    const fixture = createFixture();
    fixture.dependencies.getModels = () => {
        throw new Error('schema detail must remain private');
    };

    await assert.rejects(
        manageWhatsAppIndexes({
            mode: 'dry-run',
            environment: validEnvironment(),
            dependencies: fixture.dependencies,
        }),
        (error) =>
            error.stage === 'index-comparison' &&
            error.category === 'INDEX_COMPARISON_FAILED' &&
            !error.message.includes('schema detail')
    );
});

test('reports cleanup failure when no primary failure exists', async () => {
    const fixture = createFixture({
        closeError: new Error('raw cleanup details'),
    });

    await assert.rejects(
        manageWhatsAppIndexes({
            mode: 'dry-run',
            environment: validEnvironment(),
            dependencies: fixture.dependencies,
        }),
        (error) =>
            error.stage === 'cleanup' &&
            error.category === 'CLEANUP_FAILED' &&
            !error.message.includes('raw cleanup details')
    );
});

test('cleanup failure does not hide the primary failure', async () => {
    const fixture = createFixture({
        listCollectionsError: { code: 13, codeName: 'Unauthorized' },
        closeError: new Error('raw cleanup details'),
    });

    await assert.rejects(
        manageWhatsAppIndexes({
            mode: 'dry-run',
            environment: validEnvironment(),
            dependencies: fixture.dependencies,
        }),
        (error) =>
            error.stage === 'collection-discovery' &&
            error.category === 'PERMISSION_DENIED'
    );
});

test('unknown connection driver errors are sanitized', async () => {
    const fixture = createFixture({
        connectionError: new Error(
            'mongodb+srv://username:password@private-host'
        ),
    });

    await assert.rejects(
        manageWhatsAppIndexes({
            mode: 'dry-run',
            environment: validEnvironment(),
            dependencies: fixture.dependencies,
        }),
        (error) =>
            error.stage === 'connection' &&
            error.category === 'CONNECTION_FAILED' &&
            !error.message.includes('username') &&
            !error.message.includes('password') &&
            !error.message.includes('private-host')
    );
});

test('classifies recognized authentication failures', async () => {
    const authenticationError = new Error(
        'mongodb+srv://username:password@private-host'
    );
    authenticationError.name = 'MongoAuthenticationError';
    authenticationError.code = 18;
    const fixture = createFixture({
        connectionError: authenticationError,
    });

    await assert.rejects(
        manageWhatsAppIndexes({
            mode: 'dry-run',
            environment: validEnvironment(),
            dependencies: fixture.dependencies,
        }),
        (error) =>
            error.stage === 'connection' &&
            error.category === 'AUTHENTICATION_FAILED' &&
            !error.message.includes('username') &&
            !error.message.includes('private-host')
    );
});

test('programmatic apply mode requires confirmation', async () => {
    const fixture = createFixture();

    await assert.rejects(
        manageWhatsAppIndexes({
            mode: 'apply',
            environment: validEnvironment(),
            dependencies: fixture.dependencies,
        }),
        (error) => error.category === 'APPLY_CONFIRMATION_REQUIRED'
    );
    assert.equal(fixture.writes.length, 0);
});

test('expected indexes include unique and partial definitions', () => {
    const schemas = loadSchemas();
    const connection = mongoose.createConnection();
    const definitions = getApprovedDefinitions({
        WhatsAppContact:
            schemas.contact.getWhatsAppContactModel(connection),
        WhatsAppConversation:
            schemas.conversation.getWhatsAppConversationModel(connection),
        WhatsAppMessage:
            schemas.message.getWhatsAppMessageModel(connection),
    });
    const conversation = definitions.find(
        (item) => item.collectionName === 'whatsappconversations'
    );
    const activeIndex = conversation.indexes.find(
        (index) =>
            index.key.contactId === 1 &&
            index.key.phoneNumberId === 1
    );

    assert.equal(activeIndex.unique, true);
    assert.deepEqual(activeIndex.partialFilterExpression, {
        isActive: true,
    });
});

test('same keys with conflicting options are treated as conflicts', () => {
    const conflict = findConflict(
        {
            key: { metaMessageId: 1 },
            name: 'metaMessageId_1',
            unique: true,
        },
        [
            {
                key: { metaMessageId: 1 },
                name: 'metaMessageId_1',
                unique: false,
            },
        ]
    );

    assert.equal(conflict.name, 'metaMessageId_1');
});

test('script contains no destructive index or document operations', () => {
    const source = readFileSync(
        path.resolve(
            __dirname,
            '../scripts/manage-whatsapp-indexes.js'
        ),
        'utf8'
    );
    for (const forbidden of [
        'syncIndexes',
        'dropIndexes',
        'dropDatabase',
        'deleteMany',
        'updateMany',
    ]) {
        assert.equal(source.includes(forbidden), false);
    }
});
