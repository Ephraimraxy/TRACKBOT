import { NextRequest, NextResponse } from "next/server";

import { prisma } from "@/lib/utils/prisma";
import { PaymentError } from "@/lib/payments/gateway";
import { processWebhook } from "@/lib/services/paymentService";

/**
 * The payments platform (admin.burstbrainconcepts.site) calls this itself when a payment succeeds, so the order is
 * marked paid even if the customer closed the browser before coming back. Add it as this platform's webhook URL:
 *   https://<your-site>/api/payments/webhook
 * Only events signed with PAYMENTS_WEBHOOK_SECRET are accepted. Anything but a 2xx makes the platform retry later.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.PAYMENTS_WEBHOOK_SECRET?.trim();
  if (!secret) return NextResponse.json({ error: "Payments are not configured." }, { status: 503 });

  // The signature is computed over the exact bytes sent, so read the body as text, not JSON.
  const rawBody = await req.text();

  try {
    const { handled } = await processWebhook(prisma, {
      rawBody,
      signature: req.headers.get("x-bb-signature"),
      secret,
    });
    return NextResponse.json({ received: true, handled }, { status: 200 });
  } catch (error) {
    if (error instanceof PaymentError && error.code === "BAD_SIGNATURE") {
      return NextResponse.json({ error: "Invalid signature." }, { status: 401 });
    }
    console.error("API Error [POST /api/payments/webhook]:", error);
    // A 500 makes the platform retry later, which is what we want for a transient failure.
    return NextResponse.json({ error: "Could not process the event." }, { status: 500 });
  }
}
