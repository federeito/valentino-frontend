import mongoose, { Schema } from 'mongoose';

export const WHATSAPP_DIRECTIONS = Object.freeze(['INBOUND', 'OUTBOUND']);
export const WHATSAPP_PROCESSING_STATUSES = Object.freeze([
    'RECEIVED',
    'PROCESSING',
    'PROCESSED',
    'FAILED',
]);

export const WhatsAppMessageSchema = new Schema(
    {
        conversationId: {
            type: Schema.Types.ObjectId,
            ref: 'WhatsAppConversation',
            required: true,
        },
        contactId: {
            type: Schema.Types.ObjectId,
            ref: 'WhatsAppContact',
            required: true,
        },
        metaMessageId: {
            type: String,
            required: true,
            trim: true,
            maxlength: 512,
        },
        direction: {
            type: String,
            enum: WHATSAPP_DIRECTIONS,
            required: true,
        },
        messageType: {
            type: String,
            required: true,
            trim: true,
            maxlength: 64,
        },
        text: {
            type: String,
            maxlength: 10_000,
        },
        processingStatus: {
            type: String,
            enum: WHATSAPP_PROCESSING_STATUSES,
            default: 'RECEIVED',
            required: true,
        },
        receivedAt: {
            type: Date,
            required: true,
        },
        processedAt: {
            type: Date,
        },
        failureCategory: {
            type: String,
            trim: true,
            maxlength: 128,
        },
    },
    {
        timestamps: true,
        strict: true,
    }
);

WhatsAppMessageSchema.index({ metaMessageId: 1 }, { unique: true });
WhatsAppMessageSchema.index({ conversationId: 1, receivedAt: -1 });
WhatsAppMessageSchema.index({ processingStatus: 1, createdAt: 1 });

export function getWhatsAppMessageModel(connection) {
    if (!connection || connection === mongoose.connection) {
        throw new Error(
            'WhatsAppMessage requires the dedicated WhatsApp connection'
        );
    }

    return (
        connection.models.WhatsAppMessage ||
        connection.model('WhatsAppMessage', WhatsAppMessageSchema)
    );
}
