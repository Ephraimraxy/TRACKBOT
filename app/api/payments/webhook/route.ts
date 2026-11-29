/**
 * Short address for the same Paystack webhook handler, so the central billing platform
 * (admin.burstbrainconcepts.site) can forward events here:
 *   https://<your-site>/api/payments/webhook
 * Behaviour, signature check and error handling are identical to /api/payments/paystack/webhook.
 */
export { POST } from "../paystack/webhook/route";
