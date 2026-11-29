# Payments the owner must look at

An order is marked **Paid** only when Burst Brain Pay reports a successful transaction in **NGN** for **exactly the order total**
(`lib/services/paymentService.ts`). Everything else is recorded, the owner is told, and nothing is guessed.

| Case | What the system does | What the owner does |
|---|---|---|
| **Underpayment** or **overpayment** (or another currency) | the order is NOT marked paid; an issue "Wrong amount" is recorded with both amounts and whether it is over or under; the owner and the customer get a notification | collect the difference or refund in the Burst Brain Pay dashboard, then **Mark resolved** |
| **Paid twice** (the customer started a second attempt and both were paid) | the first payment marks the order paid; the second is recorded as "Paid twice" | refund the second payment in Burst Brain Pay, then resolve |
| **Dispute** (chargeback), platform event `dispute.opened` | recorded as an open "Dispute"; the owner is notified | answer the dispute in the Burst Brain Pay dashboard before its deadline, then resolve. `charge.dispute.resolve` closes it automatically with Burst Brain Pay's outcome |
| **Refund**, platform event `refund.processed` | recorded as an already-resolved "Refund" and announced | nothing to do |
| **Payment fails or is abandoned** | marked failed or left waiting; the customer can pay again (each attempt has its own reference) | nothing |

Each issue is stored once per (Burst Brain Pay reference, kind), so Burst Brain Pay retrying a webhook never creates duplicates.

## Where
- Owner page: **Payments to look at** (`/admin/payment-issues`, link on the Deliveries page). API: `GET /api/admin/payment-issues?status=open|resolved`, `PATCH /api/admin/payment-issues/{id}` (owner only; customers, delivery people and visitors get 403/401).
- Owner notifications link to that page. The assistant answers payment questions for the owner with the `payment_issues` tool.
- Database: table `incident_paiement` (migration `20261120100000_payment_issues`, additive).

## Setting up payments
Payments go through the central Burst Brain payments platform (the admin). There, add this shop as a platform, copy its key and webhook
secret into `PAYMENTS_API_KEY` and `PAYMENTS_WEBHOOK_SECRET`, set the platform's webhook URL to `https://<your-site>/api/payments/webhook`
and add this site's hostname to its allowed return hosts. Dispute and refund events arrive at the same address.

## Limits (be honest about them)
- The system **does not move money**: refunds and dispute answers are done in the payments admin.
- The dispute and refund event shapes follow the platform's documented events and are read defensively. Trigger a test refund before relying on them.
- A customer cannot normally choose the amount on the payment page, so wrong amounts should be rare; the check protects against a changed price between checkout and payment, tampering and unexpected channels.
- The platform itself sweeps the processor for missed payments and retries undelivered events for days, and this shop re-checks when the customer returns; an unusual gap is still worth a look in the payments admin.
