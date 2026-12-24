const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const Module = require('node:module');
const { readFileSync } = require('node:fs');
const { transformSync } = require('next/dist/build/swc');

const {
    WhatsAppMongoValidationError,
    EXPECTED_DATABASE_NAME,
    runValidation,
    validateEnvironment,
} = require('../scripts/validate-whatsapp-mongodb.js');

function loadConnectionModule() {
    const filename = path.resolve(
        __dirname,
        '../lib/whatsapp/mongoose.js'
    );
    const source = readFileSync(filename, 'utf8');
    const { code } = transformSync(source, {
        filename,
        jsc: {
            parser: { syntax: 'ecmascript' },
            target: 'es2022',
        },
        module: { type: 'commonjs' },
    });
    const loadedModule = new Module(filename, module);
    loadedModule.filename = filename;
    loadedModule.paths = Module._nodeModulePaths(path.dirname(filename));
    loadedModule._compile(code, filename);
    return loadedModule.exports;
}

const { classifyWhatsAppConnectionError } = loadConnectionModule();

function createDependencies({
    connectionOverrides = {},
    connectionError,
    pingError,
    mutateGlobalModels = false,
    modelError,
} = {}) {
    const globalConnection = { readyState: 0 };
    const globalMongoose = {
        connection: globalConnection,
        models: {},
    };
    let closeCount = 0;
    let pingCount = 0;
    const dedicatedConnection = {
        name: EXPECTED_DATABASE_NAME,
        readyState: 1,
        models: {},
        db: {
            async command(command) {
                assert.deepEqual(command, { ping: 1 });
                pingCount += 1;
                if (pingError) {
                    throw pingError;
                }
                return { ok: 1 };
            },
        },
        get(name) {
            if (name === 'autoIndex') {
                return false;
            }
            if (name === 'autoCreate') {
                return false;
            }
            return undefined;
        },
        async close() {
            closeCount += 1;
        },
        ...connectionOverrides,
    };

    return {
        dependencies: {
            mongoose: globalMongoose,
            async getWhatsAppMongooseConnection(options) {
                assert.equal(
                    options.environment.WHATSAPP_MONGODB_DB_NAME,
                    EXPECTED_DATABASE_NAME
                );
                if (connectionError) {
                    throw connectionError;
                }
                return dedicatedConnection;
            },
            getModels(connection) {
                if (modelError) {
                    throw modelError;
                }
                connection.models.WhatsAppContact = {};
                connection.models.WhatsAppConversation = {};
                connection.models.WhatsAppMessage = {};
                if (mutateGlobalModels) {
                    globalMongoose.models.WhatsAppContact = {};
                }
                return connection.models;
            },
        },
        dedicatedConnection,
        globalConnection,
        globalMongoose,
        getCloseCount: () => closeCount,
        getPingCount: () => pingCount,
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

test('requires dedicated WhatsApp environment variables', () => {
    assert.throws(
        () =>
            validateEnvironment({
                WHATSAPP_MONGODB_DB_NAME: EXPECTED_DATABASE_NAME,
            }),
        /WHATSAPP_MONGODB_URI/
    );
    assert.throws(
        () =>
            validateEnvironment({
                WHATSAPP_MONGODB_URI: 'mongodb+srv://redacted.example',
            }),
        /WHATSAPP_MONGODB_DB_NAME/
    );
});

test('requires the chatbot database name', () => {
    assert.throws(
        () =>
            validateEnvironment({
                WHATSAPP_MONGODB_URI: 'mongodb+srv://redacted.example',
                WHATSAPP_MONGODB_DB_NAME: 'production',
            }),
        new RegExp(EXPECTED_DATABASE_NAME)
    );
});

test('passes a read-only connection and model validation', async () => {
    const fixture = createDependencies();
    const result = await runValidation({
        environment: validEnvironment(),
        dependencies: fixture.dependencies,
    });

    assert.equal(result.databaseName, EXPECTED_DATABASE_NAME);
    assert.equal(result.connected, true);
    assert.equal(result.autoIndex, false);
    assert.equal(result.autoCreate, false);
    assert.equal(result.globalWhatsAppModels, 0);
    assert.equal(fixture.getPingCount(), 1);
    assert.equal(fixture.getCloseCount(), 1);
    assert.equal(fixture.globalConnection.readyState, 0);
    assert.deepEqual(fixture.globalMongoose.models, {});
});

test('rejects the global Mongoose connection without closing it', async () => {
    const fixture = createDependencies();
    fixture.dependencies.getWhatsAppMongooseConnection = async () =>
        fixture.globalConnection;

    await assert.rejects(
        runValidation({
            environment: validEnvironment(),
            dependencies: fixture.dependencies,
        }),
        /unexpected database|default MongoDB connection/
    );
    assert.equal(fixture.getCloseCount(), 0);
});

test('rejects an unexpected resolved database', async () => {
    const fixture = createDependencies({
        connectionOverrides: { name: 'production' },
    });

    await assert.rejects(
        runValidation({
            environment: validEnvironment(),
            dependencies: fixture.dependencies,
        }),
        /unexpected database/
    );
    assert.equal(fixture.getPingCount(), 0);
    assert.equal(fixture.getCloseCount(), 1);
});

test('requires autoIndex to be disabled', async () => {
    const fixture = createDependencies({
        connectionOverrides: {
            get(name) {
                return name === 'autoCreate' ? false : true;
            },
        },
    });

    await assert.rejects(
        runValidation({
            environment: validEnvironment(),
            dependencies: fixture.dependencies,
        }),
        /autoIndex must be disabled/
    );
    assert.equal(fixture.getPingCount(), 0);
    assert.equal(fixture.getCloseCount(), 1);
});

test('requires autoCreate to be disabled', async () => {
    const fixture = createDependencies({
        connectionOverrides: {
            get(name) {
                return name === 'autoIndex' ? false : true;
            },
        },
    });

    await assert.rejects(
        runValidation({
            environment: validEnvironment(),
            dependencies: fixture.dependencies,
        }),
        /autoCreate must be disabled/
    );
    assert.equal(fixture.getPingCount(), 0);
    assert.equal(fixture.getCloseCount(), 1);
});

test('sanitizes unexpected connection and ping failures', async () => {
    const connectionFixture = createDependencies({
        connectionError: new Error(
            'mongodb+srv://username:password@private-cluster'
        ),
    });

    await assert.rejects(
        runValidation({
            environment: validEnvironment(),
            dependencies: connectionFixture.dependencies,
        }),
        (error) =>
            error.stage === 'connection' &&
            error.category === 'CONNECTION_FAILED' &&
            !error.message.includes('username') &&
            !error.message.includes('password')
    );

    const pingFixture = createDependencies({
        pingError: new Error('secret raw MongoDB error'),
    });

    await assert.rejects(
        runValidation({
            environment: validEnvironment(),
            dependencies: pingFixture.dependencies,
        }),
        (error) =>
            error.stage === 'ping' &&
            !error.message.includes('secret raw MongoDB error')
    );
    assert.equal(pingFixture.getCloseCount(), 1);
});

test('classifies dedicated connection configuration failures', async () => {
    const configurationError = new Error('raw configuration details');
    configurationError.name = 'WhatsAppDatabaseConfigurationError';
    const fixture = createDependencies({
        connectionError: configurationError,
    });

    await assert.rejects(
        runValidation({
            environment: validEnvironment(),
            dependencies: fixture.dependencies,
        }),
        (error) =>
            error.stage === 'connection' &&
            error.category === 'CONFIGURATION_INVALID'
    );
});

for (const category of [
    'CONFIGURATION_INVALID',
    'AUTHENTICATION_FAILED',
    'DNS_SRV_FAILED',
    'NETWORK_UNREACHABLE',
    'CONNECTION_TIMEOUT',
    'CONNECTION_FAILED',
]) {
    test(`preserves sanitized ${category} connection classification`, async () => {
        const connectionError = new Error(
            'mongodb+srv://username:password@private-cluster'
        );
        connectionError.name = 'WhatsAppDatabaseConnectionError';
        connectionError.category = category;
        const fixture = createDependencies({ connectionError });

        await assert.rejects(
            runValidation({
                environment: validEnvironment(),
                dependencies: fixture.dependencies,
            }),
            (error) =>
                error.stage === 'connection' &&
                error.category === category &&
                !error.message.includes('username') &&
                !error.message.includes('password') &&
                !error.message.includes('private-cluster')
        );
    });
}

test('rejects model registration failures at the correct stage', async () => {
    const fixture = createDependencies({
        modelError: new Error('raw model schema details'),
    });

    await assert.rejects(
        runValidation({
            environment: validEnvironment(),
            dependencies: fixture.dependencies,
        }),
        (error) =>
            error.stage === 'model-registration' &&
            !error.message.includes('raw model schema details')
    );
    assert.equal(fixture.getCloseCount(), 1);
});

test('marks validation errors with safe stage and category metadata', () => {
    const error = new WhatsAppMongoValidationError(
        'safe message',
        'cleanup',
        'CONNECTION_FAILED'
    );

    assert.equal(error.stage, 'cleanup');
    assert.equal(error.category, 'CONNECTION_FAILED');
    assert.equal(error.cause, undefined);
});

test('classifies allowlisted direct and nested driver codes', () => {
    const cases = [
        [{ name: 'MongoAuthenticationError' }, 'AUTHENTICATION_FAILED'],
        [{ code: 18 }, 'AUTHENTICATION_FAILED'],
        [{ code: 'ENOTFOUND' }, 'DNS_SRV_FAILED'],
        [{ code: 'EAI_AGAIN' }, 'DNS_SRV_FAILED'],
        [{ code: 'ECONNREFUSED' }, 'NETWORK_UNREACHABLE'],
        [{ code: 'ENETUNREACH' }, 'NETWORK_UNREACHABLE'],
        [{ code: 'ETIMEDOUT' }, 'CONNECTION_TIMEOUT'],
        [{ name: 'MongoNetworkTimeoutError' }, 'CONNECTION_TIMEOUT'],
        [
            {
                name: 'MongoServerSelectionError',
                reason: {
                    type: 'ReplicaSetNoPrimary',
                    servers: new Map([
                        ['private-host', { code: 'ECONNREFUSED' }],
                    ]),
                },
            },
            'NETWORK_UNREACHABLE',
        ],
        [
            {
                name: 'WhatsAppDatabaseConfigurationError',
                category: 'CONFIGURATION_INVALID',
            },
            'CONFIGURATION_INVALID',
        ],
        [{ name: 'MongoServerSelectionError' }, 'CONNECTION_FAILED'],
    ];

    for (const [driverError, expected] of cases) {
        assert.equal(
            classifyWhatsAppConnectionError(driverError),
            expected
        );
    }
});

test('rejects changes to the global Mongoose model registry', async () => {
    const fixture = createDependencies({ mutateGlobalModels: true });

    await assert.rejects(
        runValidation({
            environment: validEnvironment(),
            dependencies: fixture.dependencies,
        }),
        /global connection/
    );
    assert.equal(fixture.getCloseCount(), 1);
});
