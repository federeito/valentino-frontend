const path = require('node:path');
const Module = require('node:module');
const { readFileSync } = require('node:fs');
const mongoose = require('mongoose');
const { transformSync } = require('next/dist/build/swc');

const EXPECTED_DATABASE_NAME = 'soledadaccesorios_chatbot';
const WHATSAPP_MODEL_NAMES = [
    'WhatsAppContact',
    'WhatsAppConversation',
    'WhatsAppMessage',
];

class WhatsAppMongoValidationError extends Error {
    constructor(message, stage, category = null) {
        super(message);
        this.name = 'WhatsAppMongoValidationError';
        this.stage = stage;
        this.category = category;
    }
}

function loadStage3AModule(relativePath) {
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
    const loadedModule = new Module(filename, module);
    loadedModule.filename = filename;
    loadedModule.paths = Module._nodeModulePaths(path.dirname(filename));
    loadedModule._compile(code, filename);
    return loadedModule.exports;
}

function getDefaultDependencies() {
    const connectionModule = loadStage3AModule(
        'lib/whatsapp/mongoose.js'
    );
    const contactModule = loadStage3AModule(
        'models/whatsapp/WhatsAppContact.js'
    );
    const conversationModule = loadStage3AModule(
        'models/whatsapp/WhatsAppConversation.js'
    );
    const messageModule = loadStage3AModule(
        'models/whatsapp/WhatsAppMessage.js'
    );

    return {
        mongoose,
        getWhatsAppMongooseConnection:
            connectionModule.getWhatsAppMongooseConnection,
        getModels(connection) {
            return {
                WhatsAppContact:
                    contactModule.getWhatsAppContactModel(connection),
                WhatsAppConversation:
                    conversationModule.getWhatsAppConversationModel(
                        connection
                    ),
                WhatsAppMessage:
                    messageModule.getWhatsAppMessageModel(connection),
            };
        },
    };
}

function validateEnvironment(environment) {
    if (!environment.WHATSAPP_MONGODB_URI?.trim()) {
        throw new WhatsAppMongoValidationError(
            'WHATSAPP_MONGODB_URI is required',
            'environment',
            'CONFIGURATION_INVALID'
        );
    }

    if (!environment.WHATSAPP_MONGODB_DB_NAME?.trim()) {
        throw new WhatsAppMongoValidationError(
            'WHATSAPP_MONGODB_DB_NAME is required',
            'environment',
            'CONFIGURATION_INVALID'
        );
    }

    if (
        environment.WHATSAPP_MONGODB_DB_NAME.trim() !==
        EXPECTED_DATABASE_NAME
    ) {
        throw new WhatsAppMongoValidationError(
            `WHATSAPP_MONGODB_DB_NAME must be ${EXPECTED_DATABASE_NAME}`,
            'environment',
            'CONFIGURATION_INVALID'
        );
    }
}

function snapshotGlobalState(globalMongoose) {
    return {
        readyState: globalMongoose.connection.readyState,
        modelNames: Object.keys(globalMongoose.models).sort(),
    };
}

function assertGlobalStateUnchanged(globalMongoose, snapshot) {
    const current = snapshotGlobalState(globalMongoose);

    if (current.readyState !== snapshot.readyState) {
        throw new WhatsAppMongoValidationError(
            'The global MongoDB connection state changed',
            'global-isolation'
        );
    }

    if (
        current.modelNames.length !== snapshot.modelNames.length ||
        current.modelNames.some(
            (name, index) => name !== snapshot.modelNames[index]
        )
    ) {
        throw new WhatsAppMongoValidationError(
            'The global Mongoose model registry changed',
            'global-isolation'
        );
    }
}

async function closeDedicatedConnection(connection, globalConnection) {
    if (!connection || connection === globalConnection) {
        return;
    }

    try {
        await connection.close();
    } catch {
        throw new WhatsAppMongoValidationError(
            'The dedicated MongoDB connection could not be closed cleanly',
            'cleanup'
        );
    }
}

async function runValidation({
    environment = process.env,
    dependencies = getDefaultDependencies(),
} = {}) {
    validateEnvironment(environment);

    const {
        mongoose: globalMongoose,
        getWhatsAppMongooseConnection,
        getModels,
    } = dependencies;
    const globalSnapshot = snapshotGlobalState(globalMongoose);
    const globalConnection = globalMongoose.connection;
    let dedicatedConnection;
    let validationResult;
    let failure;

    try {
        try {
            dedicatedConnection = await getWhatsAppMongooseConnection({
                environment,
            });
        } catch (error) {
            throw classifyConnectionStageError(error);
        }

        assertConnectionSettingsForMongoose(
            dedicatedConnection,
            globalConnection
        );

        try {
            await dedicatedConnection.db.command({ ping: 1 });
        } catch {
            throw new WhatsAppMongoValidationError(
                'The read-only MongoDB ping failed',
                'ping'
            );
        }

        try {
            getModels(dedicatedConnection);
        } catch {
            throw new WhatsAppMongoValidationError(
                'WhatsApp model registration failed',
                'model-registration'
            );
        }

        for (const modelName of WHATSAPP_MODEL_NAMES) {
            if (!dedicatedConnection.models[modelName]) {
                throw new WhatsAppMongoValidationError(
                    `${modelName} is not registered on the dedicated connection`,
                    'model-registration'
                );
            }

            if (globalMongoose.models[modelName]) {
                throw new WhatsAppMongoValidationError(
                    `${modelName} was registered on the global connection`,
                    'global-isolation'
                );
            }
        }

        assertGlobalStateUnchanged(globalMongoose, globalSnapshot);

        validationResult = {
            configuration: 'valid',
            connected: true,
            databaseName: EXPECTED_DATABASE_NAME,
            ping: 'ok',
            dedicatedConnection: true,
            globalConnectionUnchanged: true,
            autoIndex: false,
            autoCreate: false,
            dedicatedModels: [...WHATSAPP_MODEL_NAMES],
            globalWhatsAppModels: 0,
            collectionsCreated: 0,
            documentsWritten: 0,
            indexesCreated: 0,
        };
    } catch (error) {
        failure = normalizeValidationError(error);
    }

    try {
        await closeDedicatedConnection(
            dedicatedConnection,
            globalConnection
        );
    } catch (error) {
        if (!failure) {
            failure = error;
        }
    }

    try {
        assertGlobalStateUnchanged(globalMongoose, globalSnapshot);
    } catch (error) {
        if (!failure) {
            failure = error;
        }
    }

    if (failure) {
        throw failure;
    }

    return validationResult;
}

function assertConnectionSettingsForMongoose(
    dedicatedConnection,
    globalConnection
) {
    if (dedicatedConnection === globalConnection) {
        throw new WhatsAppMongoValidationError(
            'The WhatsApp validation used the default MongoDB connection',
            'database-isolation'
        );
    }

    if (dedicatedConnection.name !== EXPECTED_DATABASE_NAME) {
        throw new WhatsAppMongoValidationError(
            'The dedicated connection resolved to an unexpected database',
            'database-isolation'
        );
    }

    if (dedicatedConnection.readyState !== 1) {
        throw new WhatsAppMongoValidationError(
            'The dedicated MongoDB connection is not ready',
            'connection'
        );
    }

    if (dedicatedConnection.get('autoIndex') !== false) {
        throw new WhatsAppMongoValidationError(
            'autoIndex must be disabled',
            'database-isolation'
        );
    }

    if (dedicatedConnection.get('autoCreate') !== false) {
        throw new WhatsAppMongoValidationError(
            'autoCreate must be disabled',
            'database-isolation'
        );
    }
}

function classifyConnectionStageError(error) {
    if (error?.name === 'WhatsAppDatabaseConfigurationError') {
        return new WhatsAppMongoValidationError(
            'WhatsApp database configuration is invalid',
            'connection',
            'CONFIGURATION_INVALID'
        );
    }

    const allowedCategories = new Set([
        'CONFIGURATION_INVALID',
        'AUTHENTICATION_FAILED',
        'DNS_SRV_FAILED',
        'NETWORK_UNREACHABLE',
        'CONNECTION_TIMEOUT',
        'CONNECTION_FAILED',
    ]);
    const category =
        error?.name === 'WhatsAppDatabaseConnectionError' &&
        allowedCategories.has(error.category)
            ? error.category
            : 'CONNECTION_FAILED';

    return new WhatsAppMongoValidationError(
        'The dedicated WhatsApp MongoDB connection failed',
        'connection',
        category
    );
}

function normalizeValidationError(error) {
    return error instanceof WhatsAppMongoValidationError
        ? error
        : new WhatsAppMongoValidationError(
              'WhatsApp MongoDB validation failed',
              'connection',
              'CONNECTION_FAILED'
          );
}

function printSuccess(result) {
    console.log('WhatsApp MongoDB read-only validation: OK');
    console.log(`Database: ${result.databaseName}`);
    console.log(`Ping: ${result.ping}`);
    console.log(`Dedicated connection: ${result.dedicatedConnection}`);
    console.log(
        `Global connection unchanged: ${result.globalConnectionUnchanged}`
    );
    console.log(`autoIndex: ${result.autoIndex}`);
    console.log(`autoCreate: ${result.autoCreate}`);
    console.log(
        `Connection-local models: ${result.dedicatedModels.join(', ')}`
    );
    console.log(`Global WhatsApp models: ${result.globalWhatsAppModels}`);
    console.log(`Collections created: ${result.collectionsCreated}`);
    console.log(`Documents written: ${result.documentsWritten}`);
    console.log(`Indexes created: ${result.indexesCreated}`);
}

async function main() {
    try {
        printSuccess(await runValidation());
        process.exitCode = 0;
    } catch (error) {
        const message =
            error instanceof WhatsAppMongoValidationError
                ? error.message
                : 'WhatsApp MongoDB validation failed';

        console.error(`WhatsApp MongoDB read-only validation: FAILED`);
        console.error(`Stage: ${error.stage || 'connection'}`);
        console.error(`Category: ${error.category || 'CONNECTION_FAILED'}`);
        if (message) {
            console.error(`Detail: ${message}`);
        }
        process.exitCode = 1;
    }
}

if (require.main === module) {
    main();
}

module.exports = {
    WhatsAppMongoValidationError,
    EXPECTED_DATABASE_NAME,
    runValidation,
    validateEnvironment,
};
