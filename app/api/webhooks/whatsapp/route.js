import { createHmac, timingSafeEqual } from 'node:crypto';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const JSON_HEADERS = { 'content-type': 'application/json' };
const SIGNATURE_PATTERN = /^sha256=([0-9a-fA-F]{64})$/;

function textResponse(body, status) {
    return new Response(body, {
        status,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
}

function jsonResponse(body, status) {
    return Response.json(body, { status, headers: JSON_HEADERS });
}

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateSignature(rawBody, signatureHeader, appSecret) {
    const match = SIGNATURE_PATTERN.exec(signatureHeader || '');

    if (!match) {
        return false;
    }

    const expectedSignature = createHmac('sha256', appSecret)
        .update(Buffer.from(rawBody))
        .digest();
    const receivedSignature = Buffer.from(match[1], 'hex');

    return (
        expectedSignature.length === receivedSignature.length &&
        timingSafeEqual(expectedSignature, receivedSignature)
    );
}

function summarizeWebhookPayload(payload, expectedPhoneNumberId) {
    if (
        !isRecord(payload) ||
        payload.object !== 'whatsapp_business_account' ||
        !Array.isArray(payload.entry)
    ) {
        return { valid: false, reason: 'Invalid WhatsApp payload' };
    }

    let incomingMessageCount = 0;
    let statusCount = 0;
    let relevantEventCount = 0;

    for (const entry of payload.entry) {
        if (!isRecord(entry) || !Array.isArray(entry.changes)) {
            return { valid: false, reason: 'Invalid WhatsApp entry' };
        }

        for (const change of entry.changes) {
            if (
                !isRecord(change) ||
                typeof change.field !== 'string' ||
                !isRecord(change.value)
            ) {
                return { valid: false, reason: 'Invalid WhatsApp change' };
            }

            if (change.field !== 'messages') {
                continue;
            }

            const value = change.value;
            if (
                value.messaging_product !== 'whatsapp' ||
                !isRecord(value.metadata) ||
                typeof value.metadata.phone_number_id !== 'string'
            ) {
                return { valid: false, reason: 'Invalid WhatsApp message event' };
            }

            if (value.metadata.phone_number_id !== expectedPhoneNumberId) {
                continue;
            }

            if (value.messages !== undefined && !Array.isArray(value.messages)) {
                return { valid: false, reason: 'Invalid incoming messages' };
            }

            if (value.statuses !== undefined && !Array.isArray(value.statuses)) {
                return { valid: false, reason: 'Invalid message statuses' };
            }

            if (Array.isArray(value.messages)) {
                const allMessagesValid = value.messages.every(
                    (message) =>
                        isRecord(message) &&
                        typeof message.id === 'string' &&
                        typeof message.type === 'string'
                );

                if (!allMessagesValid) {
                    return { valid: false, reason: 'Invalid incoming message' };
                }

                incomingMessageCount += value.messages.length;
                relevantEventCount += value.messages.length;
            }

            if (Array.isArray(value.statuses)) {
                const allStatusesValid = value.statuses.every(
                    (status) =>
                        isRecord(status) &&
                        typeof status.id === 'string' &&
                        typeof status.status === 'string'
                );

                if (!allStatusesValid) {
                    return { valid: false, reason: 'Invalid message status' };
                }

                statusCount += value.statuses.length;
                relevantEventCount += value.statuses.length;
            }
        }
    }

    return {
        valid: true,
        incomingMessageCount,
        statusCount,
        relevantEventCount,
    };
}

export async function GET(request) {
    const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN;

    if (!verifyToken) {
        console.error('[whatsapp-webhook] Missing verification configuration');
        return textResponse('Webhook configuration unavailable', 503);
    }

    const url = new URL(request.url);
    const mode = url.searchParams.get('hub.mode');
    const token = url.searchParams.get('hub.verify_token');
    const challenge = url.searchParams.get('hub.challenge');

    if (
        mode !== 'subscribe' ||
        !token ||
        !challenge ||
        token !== verifyToken
    ) {
        return textResponse('Forbidden', 403);
    }

    return textResponse(challenge, 200);
}

export async function POST(request) {
    const appSecret = process.env.WHATSAPP_APP_SECRET;
    const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;

    if (!appSecret || !phoneNumberId) {
        console.error('[whatsapp-webhook] Missing POST webhook configuration');
        return jsonResponse({ error: 'Webhook configuration unavailable' }, 503);
    }

    const rawBody = await request.arrayBuffer();
    const signature = request.headers.get('x-hub-signature-256');

    if (!signature || !validateSignature(rawBody, signature, appSecret)) {
        return jsonResponse({ error: 'Invalid webhook signature' }, 403);
    }

    let payload;
    try {
        payload = JSON.parse(Buffer.from(rawBody).toString('utf8'));
    } catch {
        return jsonResponse({ error: 'Malformed JSON payload' }, 400);
    }

    const summary = summarizeWebhookPayload(payload, phoneNumberId);
    if (!summary.valid) {
        return jsonResponse({ error: summary.reason }, 400);
    }

    console.info('[whatsapp-webhook] Valid event received', {
        incomingMessageCount: summary.incomingMessageCount,
        statusCount: summary.statusCount,
        relevantEventCount: summary.relevantEventCount,
    });

    return jsonResponse({ received: true }, 200);
}
