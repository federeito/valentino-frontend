import mongoose from 'mongoose';

const CACHE_KEY = '__valentinoWhatsAppMongooseState';
const SUPPORTED_PROTOCOLS = new Set(['mongodb:', 'mongodb+srv:']);
const CONNECTION_ERROR_CATEGORIES = new Set([
    'CONFIGURATION_INVALID',
    'AUTHENTICATION_FAILED',
    'DNS_SRV_FAILED',
    'NETWORK_UNREACHABLE',
    'CONNECTION_TIMEOUT',
    'CONNECTION_FAILED',
]);

class WhatsAppDatabaseConfigurationError extends Error {
    constructor(message) {
        super(message);
        this.name = 'WhatsAppDatabaseConfigurationError';
        this.category = 'CONFIGURATION_INVALID';
    }
}

class WhatsAppDatabaseConnectionError extends Error {
    constructor(category = 'CONNECTION_FAILED') {
        super('WhatsApp database connection failed');
        this.name = 'WhatsAppDatabaseConnectionError';
        this.category = CONNECTION_ERROR_CATEGORIES.has(category)
            ? category
            : 'CONNECTION_FAILED';
    }
}

function collectErrorCodes(error, errorCodes = [], visited = new Set()) {
    if (!error || typeof error !== 'object') {
        return errorCodes;
    }

    if (visited.has(error)) {
        return errorCodes;
    }
    visited.add(error);

    if (typeof error.code === 'string' || typeof error.code === 'number') {
        errorCodes.push(error.code);
    }

    if (typeof error.codeName === 'string') {
        errorCodes.push(error.codeName);
    }

    if (error.cause && error.cause !== error) {
        collectErrorCodes(error.cause, errorCodes, visited);
    }

    const reason = error.reason;
    if (reason && reason !== error) {
        if (
            typeof reason === 'object' &&
            reason.type &&
            !errorCodes.includes(reason.type)
        ) {
            errorCodes.push(reason.type);
        }
        collectErrorCodes(reason, errorCodes, visited);
    }

    if (reason?.servers instanceof Map) {
        for (const serverError of reason.servers.values()) {
            collectErrorCodes(serverError, errorCodes, visited);
        }
    }

    return errorCodes;
}

export function classifyWhatsAppConnectionError(error) {
    const codes = collectErrorCodes(error);
    const names = [];
    let current = error;

    while (current && typeof current === 'object') {
        if (typeof current.name === 'string') {
            names.push(current.name);
        }
        current = current.cause && current.cause !== current
            ? current.cause
            : null;
    }

    if (
        error?.name === 'WhatsAppDatabaseConfigurationError' ||
        error?.category === 'CONFIGURATION_INVALID'
    ) {
        return 'CONFIGURATION_INVALID';
    }

    if (
        names.includes('MongoAuthenticationError') ||
        codes.some((code) => code === 'Unauthorized' || code === 18)
    ) {
        return 'AUTHENTICATION_FAILED';
    }

    if (
        codes.some(
            (code) =>
                code === 'ENOTFOUND' ||
                code === 'EAI_AGAIN' ||
                code === 'ESERVFAIL'
        )
    ) {
        return 'DNS_SRV_FAILED';
    }

    if (
        codes.some(
            (code) =>
                code === 'ECONNREFUSED' ||
                code === 'ENETUNREACH' ||
                code === 'EHOSTUNREACH'
        )
    ) {
        return 'NETWORK_UNREACHABLE';
    }

    if (
        names.includes('MongoNetworkTimeoutError') ||
        codes.some(
            (code) =>
                code === 'ETIMEDOUT' ||
                code === 'ESOCKETTIMEDOUT' ||
                code === 'ETIMEOUT'
        )
    ) {
        return 'CONNECTION_TIMEOUT';
    }

    return 'CONNECTION_FAILED';
}

function getCacheState() {
    if (!globalThis[CACHE_KEY]) {
        globalThis[CACHE_KEY] = {
            connection: null,
            connectionPromise: null,
        };
    }

    return globalThis[CACHE_KEY];
}

function getDatabaseFromUri(uri) {
    let parsed;

    try {
        parsed = new URL(uri);
    } catch {
        throw new WhatsAppDatabaseConfigurationError(
            'WHATSAPP_MONGODB_URI is not a valid MongoDB URI'
        );
    }

    if (!SUPPORTED_PROTOCOLS.has(parsed.protocol)) {
        throw new WhatsAppDatabaseConfigurationError(
            'WHATSAPP_MONGODB_URI must use the MongoDB protocol'
        );
    }

    const databasePath = parsed.pathname.replace(/^\/+/, '');
    if (!databasePath) {
        return null;
    }

    try {
        return decodeURIComponent(databasePath);
    } catch {
        throw new WhatsAppDatabaseConfigurationError(
            'WHATSAPP_MONGODB_URI contains an invalid database name'
        );
    }
}

export function getWhatsAppDatabaseConfiguration(environment = process.env) {
    const uri = environment.WHATSAPP_MONGODB_URI?.trim();
    const databaseName = environment.WHATSAPP_MONGODB_DB_NAME?.trim();

    if (!uri) {
        throw new WhatsAppDatabaseConfigurationError(
            'WHATSAPP_MONGODB_URI is not defined'
        );
    }

    if (!databaseName) {
        throw new WhatsAppDatabaseConfigurationError(
            'WHATSAPP_MONGODB_DB_NAME is not defined'
        );
    }

    if (databaseName.includes('/') || databaseName.includes('\\')) {
        throw new WhatsAppDatabaseConfigurationError(
            'WHATSAPP_MONGODB_DB_NAME is invalid'
        );
    }

    const uriDatabaseName = getDatabaseFromUri(uri);
    if (uriDatabaseName && uriDatabaseName !== databaseName) {
        throw new WhatsAppDatabaseConfigurationError(
            'WHATSAPP_MONGODB_URI and WHATSAPP_MONGODB_DB_NAME conflict'
        );
    }

    return { uri, databaseName };
}

function verifyDedicatedConnection(connection) {
    if (connection === mongoose.connection) {
        throw new WhatsAppDatabaseConfigurationError(
            'WhatsApp models cannot use the default MongoDB connection'
        );
    }
}

function verifyResolvedConnection(connection, databaseName) {
    if (connection.name !== databaseName) {
        throw new WhatsAppDatabaseConfigurationError(
            'WhatsApp database connection resolved to an unexpected database'
        );
    }
}

export async function getWhatsAppMongooseConnection(options = {}) {
    const state = getCacheState();
    const { uri, databaseName } = getWhatsAppDatabaseConfiguration(
        options.environment
    );

    if (state.connection) {
        verifyDedicatedConnection(state.connection);
        verifyResolvedConnection(state.connection, databaseName);

        if (state.connection.readyState === 1) {
            return state.connection;
        }

        if (state.connection.readyState === 0 || state.connection.readyState === 3) {
            state.connection = null;
        }
    }

    if (state.connectionPromise) {
        return state.connectionPromise;
    }

    const createConnection =
        options.createConnection ||
        ((connectionUri, connectionOptions) =>
            mongoose.createConnection(connectionUri, connectionOptions));

    state.connectionPromise = (async () => {
        let connection;

        try {
            connection = createConnection(uri, {
                dbName: databaseName,
                autoIndex: false,
                autoCreate: false,
                bufferCommands: false,
                minPoolSize: 0,
                maxPoolSize: 5,
                connectTimeoutMS: 10_000,
                serverSelectionTimeoutMS: 10_000,
            });

            verifyDedicatedConnection(connection);
            await connection.asPromise();
            verifyResolvedConnection(connection, databaseName);
            state.connection = connection;

            return connection;
        } catch (error) {
            state.connection = null;

            if (connection && connection.readyState !== 0) {
                try {
                    await connection.close();
                } catch {
                    // The original connection failure is the actionable error.
                }
            }

            throw new WhatsAppDatabaseConnectionError(
                classifyWhatsAppConnectionError(error)
            );
        } finally {
            state.connectionPromise = null;
        }
    })();

    return state.connectionPromise;
}
