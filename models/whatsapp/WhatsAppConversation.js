import mongoose, { Schema } from 'mongoose';

export const WHATSAPP_MANAGEMENT_MODES = Object.freeze([
    'AI_MANAGED',
    'HUMAN_REQUESTED',
    'HUMAN_MANAGED',
    'CLOSED',
]);

export const WhatsAppConversationSchema = new Schema(
    {
        contactId: {
            type: Schema.Types.ObjectId,
            ref: 'WhatsAppContact',
            required: true,
        },
        phoneNumberId: {
            type: String,
            required: true,
            trim: true,
            maxlength: 128,
        },
        managementMode: {
            type: String,
            enum: WHATSAPP_MANAGEMENT_MODES,
            default: 'AI_MANAGED',
            required: true,
        },
        isActive: {
            type: Boolean,
            default: true,
            required: true,
        },
        lastMessageAt: {
            type: Date,
        },
        lastInboundAt: {
            type: Date,
        },
        serviceWindowExpiresAt: {
            type: Date,
        },
        closedAt: {
            type: Date,
        },
    },
    {
        timestamps: true,
        strict: true,
    }
);

WhatsAppConversationSchema.pre('validate', function validateClosedState() {
    if (
        this.managementMode === 'CLOSED' &&
        (this.isActive || !this.closedAt)
    ) {
        this.invalidate(
            'managementMode',
            'Closed conversations require isActive=false and closedAt'
        );
    }

    if (this.managementMode !== 'CLOSED' && !this.isActive) {
        this.invalidate(
            'isActive',
            'Inactive conversations must use managementMode=CLOSED'
        );
    }
});

WhatsAppConversationSchema.index(
    { contactId: 1, phoneNumberId: 1 },
    {
        unique: true,
        partialFilterExpression: { isActive: true },
    }
);
WhatsAppConversationSchema.index({
    phoneNumberId: 1,
    lastInboundAt: -1,
});

export function getWhatsAppConversationModel(connection) {
    if (!connection || connection === mongoose.connection) {
        throw new Error(
            'WhatsAppConversation requires the dedicated WhatsApp connection'
        );
    }

    return (
        connection.models.WhatsAppConversation ||
        connection.model('WhatsAppConversation', WhatsAppConversationSchema)
    );
}
