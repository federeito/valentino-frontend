const path = require('node:path');
const Module = require('node:module');
const { readFileSync } = require('node:fs');
const mongoose = require('mongoose');
const { transformSync } = require('next/dist/build/swc');

const EXPECTED_DATABASE_NAME = 'soledadaccesorios_chatbot';
const APPLY_CONFIRMATION = EXPECTED_DATABASE_NAME;
const APPROVED_COLLECTIONS = Object.freeze([
    'whatsappcontacts',
    'whatsappconversations',
    'whatsappmessages',
]);

class WhatsAppIndexError extends Error {
    constructor(
        message,
        category = 'INDEX_MANAGEMENT_FAILED',
        stage = 'index-comparison'
    ) {
        super(message);
        this.name = 'WhatsAppIndexError';
        this.category = category;
        this.stage = stage;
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

function parseModeArgs(args = process.argv.slice(2)) {
    const supportedArgs = new Set([
        '--dry-run',
        '--verify',
        '--apply',
        `--confirm=${APPLY_CONFIRMATION}`,
    ]);
    const unknown = args.filter((argument) => !supportedArgs.has(argument));

    if (unknown.length > 0) {
        throw new WhatsAppIndexError(
            'Unsupported index-management argument',
            'INVALID_ARGUMENT'
        );
    }

    const selectedModes = [
        args.includes('--dry-run'),
        args.includes('--verify'),
        args.includes('--apply'),
    ].filter(Boolean);

    if (selectedModes.length > 1) {
        throw new WhatsAppIndexError(
            'Select exactly one index-management mode',
            'INVALID_ARGUMENT'
        );
    }

    const mode = args.includes('--apply')
        ? 'apply'
        : args.includes('--verify')
          ? 'verify'
          : 'dry-run';

    if (
        mode === 'apply' &&
        !args.includes(`--confirm=${APPLY_CONFIRMATION}`)
    ) {
        throw new WhatsAppIndexError(
            `Apply mode requires --confirm=${APPLY_CONFIRMATION}`,
            'APPLY_CONFIRMATION_REQUIRED'
        );
    }

    if (
        mode !== 'apply' &&
        args.includes(`--confirm=${APPLY_CONFIRMATION}`)
    ) {
        throw new WhatsAppIndexError(
            'Confirmation is valid only with apply mode',
            'INVALID_ARGUMENT'
        );
    }

    return mode;
}

function validateEnvironment(environment) {
    if (!environment.WHATSAPP_MONGODB_URI?.trim()) {
        throw new WhatsAppIndexError(
            'WHATSAPP_MONGODB_URI is required',
            'CONFIGURATION_INVALID',
            'environment'
        );
    }

    if (!environment.WHATSAPP_MONGODB_DB_NAME?.trim()) {
        throw new WhatsAppIndexError(
            'WHATSAPP_MONGODB_DB_NAME is required',
            'CONFIGURATION_INVALID',
            'environment'
        );
    }

    if (
        environment.WHATSAPP_MONGODB_DB_NAME.trim() !==
        EXPECTED_DATABASE_NAME
    ) {
        throw new WhatsAppIndexError(
            `WHATSAPP_MONGODB_DB_NAME must be ${EXPECTED_DATABASE_NAME}`,
            'CONFIGURATION_INVALID',
            'environment'
        );
    }
}

function compareKey(left, right) {
    return JSON.stringify(left) === JSON.stringify(right);
}

function normalizeOptions(options = {}) {
    const normalized = {};

    if (options.unique === true) {
        normalized.unique = true;
    }
    if (options.sparse === true) {
        normalized.sparse = true;
    }
    if (options.partialFilterExpression) {
        normalized.partialFilterExpression =
            options.partialFilterExpression;
    }

    return normalized;
}

function createIndexName(key) {
    return Object.entries(key)
        .map(([field, direction]) => `${field}_${direction}`)
        .join('_');
}

function getApprovedDefinitions(models) {
    const definitions = Object.entries(models)
        .map(([modelName, model]) => {
            const collectionName = model.collection.collectionName;
            const indexes = model.schema.indexes().map(([key, options]) => {
                const safeOptions = normalizeOptions(options);
                return {
                    key,
                    name: options.name || createIndexName(key),
                    ...safeOptions,
                };
            });

            return { modelName, collectionName, indexes };
        })
        .sort((left, right) =>
            left.collectionName.localeCompare(right.collectionName)
        );

    const collectionNames = definitions.map(
        (definition) => definition.collectionName
    );

    if (
        collectionNames.length !== APPROVED_COLLECTIONS.length ||
        collectionNames.some(
            (name, index) => name !== APPROVED_COLLECTIONS[index]
        )
    ) {
        throw new WhatsAppIndexError(
            'The schema collection allowlist does not match approved collections',
            'UNEXPECTED_COLLECTION'
        );
    }

    return definitions;
}

function sameIndexOptions(expected, existing) {
    return compareKey(
        normalizeOptions(expected),
        normalizeOptions(existing)
    );
}

function findConflict(expected, existingIndexes) {
    return existingIndexes
        .filter((existing) => existing.name !== '_id_')
        .find(
            (existing) =>
                (existing.name === expected.name &&
                    (!compareKey(existing.key, expected.key) ||
                        !sameIndexOptions(expected, existing))) ||
                (compareKey(existing.key, expected.key) &&
                    !sameIndexOptions(expected, existing))
        );
}

async function inspectDefinitions(db, definitions) {
    const approvedNames = definitions.map(
        (definition) => definition.collectionName
    );
    let listedCollections;
    try {
        listedCollections = await db
            .listCollections({}, { nameOnly: true })
            .toArray();
    } catch (error) {
        throw classifyDiscoveryError(
            error,
            'collection-discovery',
            'COLLECTION_DISCOVERY_FAILED'
        );
    }
    const approvedNameSet = new Set(approvedNames);
    const existingNames = new Set(
        listedCollections
            .filter(({ name }) => approvedNameSet.has(name))
            .map(({ name }) => name)
    );
    const plan = {
        createCollections: [],
        createIndexes: [],
        existingIndexes: [],
        conflicts: [],
    };

    for (const definition of definitions) {
        if (!existingNames.has(definition.collectionName)) {
            plan.createCollections.push(definition.collectionName);
            for (const index of definition.indexes) {
                plan.createIndexes.push({
                    collectionName: definition.collectionName,
                    ...index,
                });
            }
            continue;
        }

        let existingIndexes;
        try {
            existingIndexes = await db
                .collection(definition.collectionName)
                .indexes();
        } catch (error) {
            throw classifyDiscoveryError(
                error,
                'index-discovery',
                'INDEX_DISCOVERY_FAILED'
            );
        }

        try {
            for (const expected of definition.indexes) {
                const conflict = findConflict(expected, existingIndexes);
                if (conflict) {
                    plan.conflicts.push({
                        collectionName: definition.collectionName,
                        expected,
                        existingName: conflict.name,
                    });
                    continue;
                }

                const exists = existingIndexes.some(
                    (existing) =>
                        compareKey(existing.key, expected.key) &&
                        sameIndexOptions(expected, existing)
                );

                if (exists) {
                    plan.existingIndexes.push({
                        collectionName: definition.collectionName,
                        name: expected.name,
                    });
                } else {
                    plan.createIndexes.push({
                        collectionName: definition.collectionName,
                        ...expected,
                    });
                }
            }
        } catch {
            throw new WhatsAppIndexError(
                'WhatsApp index comparison failed',
                'INDEX_COMPARISON_FAILED',
                'index-comparison'
            );
        }
    }

    return plan;
}

function collectErrorCodes(error, codes = [], visited = new Set()) {
    if (!error || typeof error !== 'object' || visited.has(error)) {
        return codes;
    }
    visited.add(error);

    if (typeof error.code === 'number' || typeof error.code === 'string') {
        codes.push(error.code);
    }
    if (typeof error.codeName === 'string') {
        codes.push(error.codeName);
    }

    if (error.cause && error.cause !== error) {
        collectErrorCodes(error.cause, codes, visited);
    }
    if (error.reason && error.reason !== error) {
        collectErrorCodes(error.reason, codes, visited);
    }
    if (error.reason?.servers instanceof Map) {
        for (const serverError of error.reason.servers.values()) {
            collectErrorCodes(serverError, codes, visited);
        }
    }

    return codes;
}

function isAuthenticationError(error) {
    let current = error;
    while (current && typeof current === 'object') {
        if (current.name === 'MongoAuthenticationError') {
            return true;
        }
        current = current.cause;
    }
    return collectErrorCodes(error).some(
        (code) => code === 18 || code === 'AuthenticationFailed'
    );
}

function isPermissionDeniedError(error) {
    return collectErrorCodes(error).some(
        (code) =>
            code === 13 ||
            code === 'Unauthorized' ||
            code === 'NotAllowed'
    );
}

function classifyConnectionError(error) {
    return new WhatsAppIndexError(
        'Dedicated WhatsApp MongoDB connection failed',
        isAuthenticationError(error)
            ? 'AUTHENTICATION_FAILED'
            : 'CONNECTION_FAILED',
        'connection'
    );
}

function classifyDiscoveryError(error, stage, fallbackCategory) {
    return new WhatsAppIndexError(
        `${stage === 'collection-discovery'
            ? 'Collection'
            : 'Index'} discovery failed`,
        isPermissionDeniedError(error)
            ? 'PERMISSION_DENIED'
            : fallbackCategory,
        stage
    );
}

async function applyPlan(db, plan) {
    if (plan.conflicts.length > 0) {
        throw new WhatsAppIndexError(
            'Conflicting indexes must be resolved before apply mode',
            'INDEX_CONFLICT'
        );
    }

    for (const collectionName of plan.createCollections) {
        if (!APPROVED_COLLECTIONS.includes(collectionName)) {
            throw new WhatsAppIndexError(
                'Apply mode rejected an unapproved collection',
                'UNEXPECTED_COLLECTION'
            );
        }
        await db.createCollection(collectionName);
    }

    const indexesByCollection = new Map();
    for (const index of plan.createIndexes) {
        if (!APPROVED_COLLECTIONS.includes(index.collectionName)) {
            throw new WhatsAppIndexError(
                'Apply mode rejected an unapproved collection',
                'UNEXPECTED_COLLECTION'
            );
        }
        const indexes =
            indexesByCollection.get(index.collectionName) || [];
        indexes.push({
            key: index.key,
            name: index.name,
            ...normalizeOptions(index),
        });
        indexesByCollection.set(index.collectionName, indexes);
    }

    for (const [collectionName, indexes] of indexesByCollection) {
        await db.collection(collectionName).createIndexes(indexes);
    }
}

async function manageWhatsAppIndexes({
    mode = 'dry-run',
    confirmation,
    environment = process.env,
    dependencies = getDefaultDependencies(),
} = {}) {
    validateEnvironment(environment);

    if (!['dry-run', 'verify', 'apply'].includes(mode)) {
        throw new WhatsAppIndexError(
            'Unsupported index-management mode',
            'INVALID_ARGUMENT'
        );
    }

    if (mode === 'apply' && confirmation !== APPLY_CONFIRMATION) {
        throw new WhatsAppIndexError(
            `Apply mode requires confirmation value ${APPLY_CONFIRMATION}`,
            'APPLY_CONFIRMATION_REQUIRED'
        );
    }

    const { mongoose: globalMongoose } = dependencies;
    const globalConnection = globalMongoose.connection;
    let connection;
    let primaryFailure;
    let result;

    try {
        try {
            connection = await dependencies.getWhatsAppMongooseConnection({
                environment,
            });
        } catch (error) {
            throw classifyConnectionError(error);
        }

        if (connection === globalConnection) {
            throw new WhatsAppIndexError(
                'The index manager rejected the global connection',
                'GLOBAL_CONNECTION_REJECTED',
                'connection'
            );
        }

        if (connection.name !== EXPECTED_DATABASE_NAME) {
            throw new WhatsAppIndexError(
                'The dedicated connection resolved to an unexpected database',
                'UNEXPECTED_DATABASE',
                'connection'
            );
        }

        if (
            connection.get('autoIndex') !== false ||
            connection.get('autoCreate') !== false
        ) {
            throw new WhatsAppIndexError(
                'Automatic index and collection creation must be disabled',
                'UNSAFE_CONNECTION_OPTIONS',
                'connection'
            );
        }

        let definitions;
        try {
            const models = dependencies.getModels(connection);
            definitions = getApprovedDefinitions(models);
        } catch {
            throw new WhatsAppIndexError(
                'WhatsApp index comparison failed',
                'INDEX_COMPARISON_FAILED',
                'index-comparison'
            );
        }
        const plan = await inspectDefinitions(connection.db, definitions);

        if (mode !== 'dry-run' && plan.conflicts.length > 0) {
            throw new WhatsAppIndexError(
                'Existing index conflicts were detected',
                'INDEX_CONFLICT',
                'index-comparison'
            );
        }

        if (
            mode === 'verify' &&
            (plan.createCollections.length > 0 ||
                plan.createIndexes.length > 0)
        ) {
            throw new WhatsAppIndexError(
                'WhatsApp collections or indexes are not fully deployed',
                'VERIFICATION_FAILED',
                'index-comparison'
            );
        }

        if (mode === 'apply') {
            await applyPlan(connection.db, plan);
        }

        result = {
            mode,
            databaseName: EXPECTED_DATABASE_NAME,
            collectionsCreated:
                mode === 'apply' ? plan.createCollections.length : 0,
            indexesCreated:
                mode === 'apply' ? plan.createIndexes.length : 0,
            existingIndexes: plan.existingIndexes,
            proposedCollections: plan.createCollections,
            proposedIndexes: plan.createIndexes,
            conflicts: plan.conflicts,
            changed: mode === 'apply',
        };
    } catch (error) {
        primaryFailure = error instanceof WhatsAppIndexError
            ? error
            : new WhatsAppIndexError(
                  'WhatsApp index management failed',
                  'INDEX_MANAGEMENT_FAILED',
                  'index-comparison'
              );
    } finally {
        if (connection && connection !== globalConnection) {
            try {
                await connection.close();
            } catch {
                if (!primaryFailure) {
                    primaryFailure = new WhatsAppIndexError(
                        'Dedicated connection cleanup failed',
                        'CLEANUP_FAILED',
                        'cleanup'
                    );
                }
            }
        }
    }

    if (primaryFailure) {
        throw primaryFailure;
    }

    return result;
}

function printPlan(result) {
    console.log(`Mode: ${result.mode}`);
    console.log(`Database: ${result.databaseName}`);
    console.log(`Collections to create: ${result.proposedCollections.length}`);
    for (const collection of result.proposedCollections) {
        console.log(`  CREATE COLLECTION ${collection}`);
    }
    console.log(`Indexes to create: ${result.proposedIndexes.length}`);
    for (const index of result.proposedIndexes) {
        console.log(
            `  CREATE INDEX ${index.collectionName}.${index.name}`
        );
    }
    console.log(`Existing approved indexes: ${result.existingIndexes.length}`);
    console.log(`Conflicts detected: ${result.conflicts.length}`);
    for (const conflict of result.conflicts) {
        console.log(
            `  CONFLICT ${conflict.collectionName}.${conflict.expected.name}`
        );
    }
    if (result.mode === 'dry-run') {
        console.log('Writes performed: 0');
    } else if (result.mode === 'verify') {
        console.log('Verification: OK');
        console.log('Writes performed: 0');
    } else {
        console.log(`Collections created: ${result.collectionsCreated}`);
        console.log(`Indexes created: ${result.indexesCreated}`);
    }
}

async function main() {
    try {
        const mode = parseModeArgs();
        printPlan(
            await manageWhatsAppIndexes({
                mode,
                confirmation:
                    mode === 'apply' ? APPLY_CONFIRMATION : undefined,
            })
        );
    } catch (error) {
        console.error('WhatsApp MongoDB index management: FAILED');
        console.error(`Stage: ${error.stage || 'index-comparison'}`);
        console.error(`Category: ${error.category || 'INDEX_MANAGEMENT_FAILED'}`);
        console.error(
            `Detail: ${
                error instanceof WhatsAppIndexError
                    ? error.message
                    : 'WhatsApp index management failed'
            }`
        );
        process.exitCode = 1;
    }
}

if (require.main === module) {
    main();
}

module.exports = {
    APPROVED_COLLECTIONS,
    APPLY_CONFIRMATION,
    EXPECTED_DATABASE_NAME,
    WhatsAppIndexError,
    findConflict,
    inspectDefinitions,
    getApprovedDefinitions,
    manageWhatsAppIndexes,
    parseModeArgs,
};
