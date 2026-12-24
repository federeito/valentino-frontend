import { getWhatsAppMongooseConnection } from './mongoose.js';
import { getWhatsAppContactModel } from '../../models/whatsapp/WhatsAppContact.js';
import { getWhatsAppConversationModel } from '../../models/whatsapp/WhatsAppConversation.js';
import { getWhatsAppMessageModel } from '../../models/whatsapp/WhatsAppMessage.js';

const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
const DUPLICATE_KEY_CODE = 11000;
const MAX_IDENTIFIER_LENGTH = 512;
const MAX_MESSAGE_TYPE_LENGTH = 64;
const MAX_TEXT_LENGTH = 10_000;

export const WHATSAPP_PERSISTENCE_ERROR_CATEGORIES = Object.freeze({
    INVALID_MESSAGE_DATA: 'INVALID_MESSAGE_DATA',
    MISSING_CONTACT_IDENTITY: 'MISSING_CONTACT_IDENTITY',
    TEMPORARY_DATABASE_FAILURE: 'TEMPORARY_DATABASE_FAILURE',
    PERSISTENCE_FAILED: 'PERSISTENCE_FAILED',
});

export class WhatsAppPersistenceError extends Error {
    constructor(
        category = WHATSAPP_PERSISTENCE_ERROR_CATEGORIES.PERSISTENCE_FAILED
    ) {
        super('WhatsApp message persistence failed');
        this.name = 'WhatsAppPersistenceError';
        this.category = category;
    }
}

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanString(value, maximumLength) {
    if (typeof value !== 'string') {
        return undefined;
    }

    const cleaned = value.trim();
    if (!cleaned || cleaned.length > maximumLength) {
        return undefined;
    }

    return cleaned;
}

function parseReceivedAt(message, receivedAt) {
    const rawValue = receivedAt ?? message.timestamp;
    let timestamp;

    if (rawValue instanceof Date) {
        timestamp = rawValue.getTime();
    } else if (typeof rawValue === 'number') {
        timestamp = rawValue < 1_000_000_000_000
            ? rawValue * 1000
            : rawValue;
    } else if (
        typeof rawValue === 'string' &&
        /^\d{1,13}$/.test(rawValue.trim())
    ) {
        const numericValue = Number(rawValue);
        timestamp = numericValue < 1_000_000_000_000
            ? numericValue * 1000
            : numericValue;
    } else {
        return null;
    }

    const date = new Date(timestamp);
    return Number.isNaN(date.getTime()) ? null : date;
}

function validatePersistenceInput(input) {
    if (!isRecord(input) || !isRecord(input.message)) {
        throw new WhatsAppPersistenceError(
            WHATSAPP_PERSISTENCE_ERROR_CATEGORIES.INVALID_MESSAGE_DATA
        );
    }

    const phoneNumberId = cleanString(input.phoneNumberId, 128);
    const metaMessageId = cleanString(
        input.message.id,
        MAX_IDENTIFIER_LENGTH
    );
    const messageType = cleanString(
        input.message.type,
        MAX_MESSAGE_TYPE_LENGTH
    );
    const receivedAt = parseReceivedAt(input.message, input.receivedAt);

    if (!phoneNumberId || !metaMessageId || !messageType || !receivedAt) {
        throw new WhatsAppPersistenceError(
            WHATSAPP_PERSISTENCE_ERROR_CATEGORIES.INVALID_MESSAGE_DATA
        );
    }

    const contact = isRecord(input.contact) ? input.contact : {};
    const metaUserId = cleanString(
        contact.metaUserId ??
            contact.user_id ??
            input.message.from_user_id,
        128
    );
    const waId = cleanString(
        contact.waId ?? contact.wa_id ?? input.message.from,
        64
    );

    if (!metaUserId && !waId) {
        throw new WhatsAppPersistenceError(
            WHATSAPP_PERSISTENCE_ERROR_CATEGORIES.MISSING_CONTACT_IDENTITY
        );
    }

    const rawText = input.message.text?.body;
    if (
        rawText !== undefined &&
        (typeof rawText !== 'string' || rawText.length > MAX_TEXT_LENGTH)
    ) {
        throw new WhatsAppPersistenceError(
            WHATSAPP_PERSISTENCE_ERROR_CATEGORIES.INVALID_MESSAGE_DATA
        );
    }

    const identityKey = metaUserId
        ? `meta:${metaUserId}`
        : `wa:${waId}`;

    return {
        phoneNumberId,
        metaMessageId,
        messageType,
        receivedAt,
        metaUserId,
        waId,
        identityKey,
        displayName: cleanString(
            contact.displayName ?? contact.profile?.name,
            200
        ),
        text:
            messageType === 'text' && typeof rawText === 'string'
                ? rawText
                : undefined,
    };
}

function isDuplicateKeyError(error) {
    return (
        error?.code === DUPLICATE_KEY_CODE ||
        error?.codeName === 'DuplicateKey' ||
        error?.name === 'MongoServerError' &&
            String(error?.message || '').includes('E11000')
    );
}

function classifyDatabaseError(error) {
    if (error?.name === 'WhatsAppDatabaseConnectionError') {
        const temporaryCategories = new Set([
            'DNS_SRV_FAILED',
            'NETWORK_UNREACHABLE',
            'CONNECTION_TIMEOUT',
        ]);

        return temporaryCategories.has(error.category)
            ? WHATSAPP_PERSISTENCE_ERROR_CATEGORIES.TEMPORARY_DATABASE_FAILURE
            : WHATSAPP_PERSISTENCE_ERROR_CATEGORIES.PERSISTENCE_FAILED;
    }

    const temporaryNames = new Set([
        'MongoNetworkError',
        'MongoNetworkTimeoutError',
        'MongoServerSelectionError',
    ]);
    const temporaryCodes = new Set([
        6,
        7,
        89,
        91,
        11600,
        11602,
        'ECONNREFUSED',
        'ENETUNREACH',
        'EHOSTUNREACH',
        'ETIMEDOUT',
        'ESOCKETTIMEDOUT',
    ]);

    if (
        temporaryNames.has(error?.name) ||
        temporaryCodes.has(error?.code)
    ) {
        return WHATSAPP_PERSISTENCE_ERROR_CATEGORIES.TEMPORARY_DATABASE_FAILURE;
    }

    return WHATSAPP_PERSISTENCE_ERROR_CATEGORIES.PERSISTENCE_FAILED;
}

function safePersistenceError(error) {
    if (error instanceof WhatsAppPersistenceError) {
        return error;
    }

    return new WhatsAppPersistenceError(classifyDatabaseError(error));
}

function getDefaultDependencies() {
    return {
        getConnection: getWhatsAppMongooseConnection,
        getModels(connection) {
            return {
                Contact: getWhatsAppContactModel(connection),
                Conversation: getWhatsAppConversationModel(connection),
                Message: getWhatsAppMessageModel(connection),
            };
        },
    };
}

async function runLeanQuery(query) {
    return typeof query?.lean === 'function' ? query.lean() : query;
}

async function findMessageByMetaId(Message, metaMessageId) {
    return runLeanQuery(
        Message.findOne(
            { metaMessageId },
            {
                _id: 1,
                conversationId: 1,
                receivedAt: 1,
            }
        )
    );
}

async function upsertContact(Contact, event) {
    const setOnInsert = {
        phoneNumberId: event.phoneNumberId,
        identityKey: event.identityKey,
    };
    const set = {};

    if (event.metaUserId) {
        set.metaUserId = event.metaUserId;
    }
    if (event.waId) {
        set.waId = event.waId;
    }
    if (event.displayName) {
        set.displayName = event.displayName;
    }

    const update = { $setOnInsert: setOnInsert };
    if (Object.keys(set).length > 0) {
        update.$set = set;
    }

    try {
        return await Contact.findOneAndUpdate(
            {
                phoneNumberId: event.phoneNumberId,
                identityKey: event.identityKey,
            },
            update,
            {
                new: true,
                upsert: true,
                runValidators: true,
                setDefaultsOnInsert: true,
            }
        );
    } catch (error) {
        if (!isDuplicateKeyError(error)) {
            throw error;
        }

        const contact = await Contact.findOne({
            phoneNumberId: event.phoneNumberId,
            identityKey: event.identityKey,
        });
        if (!contact) {
            throw error;
        }
        return contact;
    }
}

async function upsertActiveConversation(
    Conversation,
    contactId,
    phoneNumberId
) {
    const filter = {
        contactId,
        phoneNumberId,
        isActive: true,
    };

    try {
        return await Conversation.findOneAndUpdate(
            filter,
            {
                $setOnInsert: {
                    contactId,
                    phoneNumberId,
                    managementMode: 'AI_MANAGED',
                    isActive: true,
                },
            },
            {
                new: true,
                upsert: true,
                runValidators: true,
                setDefaultsOnInsert: true,
            }
        );
    } catch (error) {
        if (!isDuplicateKeyError(error)) {
            throw error;
        }

        const conversation = await Conversation.findOne(filter);
        if (!conversation) {
            throw error;
        }
        return conversation;
    }
}

async function updateConversationTimestamps(
    Conversation,
    conversationId,
    receivedAt
) {
    const serviceWindowExpiresAt = new Date(
        receivedAt.getTime() + SERVICE_WINDOW_MS
    );

    await Conversation.updateOne(
        {
            _id: conversationId,
            $or: [
                { lastMessageAt: { $lt: receivedAt } },
                { lastMessageAt: { $exists: false } },
                { lastInboundAt: { $lt: receivedAt } },
                { lastInboundAt: { $exists: false } },
                { serviceWindowExpiresAt: { $lt: serviceWindowExpiresAt } },
                { serviceWindowExpiresAt: { $exists: false } },
            ],
        },
        {
            $max: {
                lastMessageAt: receivedAt,
                lastInboundAt: receivedAt,
                serviceWindowExpiresAt,
            },
        }
    );
}

async function createInboundMessage(Message, event, contact, conversation) {
    const document = {
        conversationId: conversation._id,
        contactId: contact._id,
        metaMessageId: event.metaMessageId,
        direction: 'INBOUND',
        messageType: event.messageType,
        processingStatus: 'RECEIVED',
        receivedAt: event.receivedAt,
    };

    if (event.text !== undefined) {
        document.text = event.text;
    }

    return Message.create(document);
}

async function repairDuplicateTimestamp(
    Conversation,
    existingMessage
) {
    if (
        existingMessage?.conversationId &&
        existingMessage?.receivedAt
    ) {
        await updateConversationTimestamps(
            Conversation,
            existingMessage.conversationId,
            new Date(existingMessage.receivedAt)
        );
    }
}

export async function persistIncomingWhatsAppMessage(
    input,
    dependencies = getDefaultDependencies()
) {
    try {
        const event = validatePersistenceInput(input);
        const connection = await dependencies.getConnection();
        const { Contact, Conversation, Message } =
            dependencies.getModels(connection);

        const existingMessage = await findMessageByMetaId(
            Message,
            event.metaMessageId
        );
        if (existingMessage) {
            await repairDuplicateTimestamp(Conversation, existingMessage);
            return {
                success: true,
                duplicate: true,
            };
        }

        const contact = await upsertContact(Contact, event);
        const conversation = await upsertActiveConversation(
            Conversation,
            contact._id,
            event.phoneNumberId
        );

        let storedMessage;
        try {
            storedMessage = await createInboundMessage(
                Message,
                event,
                contact,
                conversation
            );
        } catch (error) {
            if (!isDuplicateKeyError(error)) {
                throw error;
            }

            const duplicateMessage = await findMessageByMetaId(
                Message,
                event.metaMessageId
            );
            if (!duplicateMessage) {
                throw error;
            }
            await repairDuplicateTimestamp(
                Conversation,
                duplicateMessage
            );
            return {
                success: true,
                duplicate: true,
            };
        }

        await updateConversationTimestamps(
            Conversation,
            conversation._id,
            event.receivedAt
        );

        return {
            success: true,
            duplicate: false,
            messageId: storedMessage._id.toString(),
            conversationId: conversation._id.toString(),
        };
    } catch (error) {
        throw safePersistenceError(error);
    }
}
