import mongoose, { Schema } from 'mongoose';

export const WhatsAppContactSchema = new Schema(
    {
        waId: {
            type: String,
            trim: true,
            maxlength: 64,
        },
        metaUserId: {
            type: String,
            trim: true,
            maxlength: 128,
        },
        identityKey: {
            type: String,
            required: true,
            trim: true,
            maxlength: 256,
        },
        displayName: {
            type: String,
            trim: true,
            maxlength: 200,
        },
        phoneNumberId: {
            type: String,
            required: true,
            trim: true,
            maxlength: 128,
        },
    },
    {
        timestamps: true,
        strict: true,
    }
);

WhatsAppContactSchema.pre('validate', function validateIdentity() {
    if (!this.waId && !this.metaUserId) {
        this.invalidate(
            'identityKey',
            'A WhatsApp contact requires a Meta identity or WhatsApp ID'
        );
    }
});

WhatsAppContactSchema.index(
    { phoneNumberId: 1, identityKey: 1 },
    { unique: true }
);
WhatsAppContactSchema.index(
    { phoneNumberId: 1, metaUserId: 1 },
    { sparse: true }
);

export function getWhatsAppContactModel(connection) {
    if (!connection || connection === mongoose.connection) {
        throw new Error(
            'WhatsAppContact requires the dedicated WhatsApp connection'
        );
    }

    return (
        connection.models.WhatsAppContact ||
        connection.model('WhatsAppContact', WhatsAppContactSchema)
    );
}
