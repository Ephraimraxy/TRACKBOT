import { Suspense } from "react";

import RestrictedAccess from "@/components/common/RestrictedAccess";
import PaymentResult from "@/components/store/payment/PaymentResult";
import { auth } from "@/lib/auth";
import { UserRole } from "@prisma/client";

/** Burst Brain Pay sends the customer here after they pay (or give up). We then ask Burst Brain Pay what happened. */
export default async function PaymentCallbackPage() {
  const session = await auth();
  if (!session) return <RestrictedAccess />;
  if (session.user.role !== UserRole.CLIENT) {
    return <RestrictedAccess message="You do not have permission to access this page, which is reserved for customers only." />;
  }

  return (
    <Suspense fallback={null}>
      <PaymentResult />
    </Suspense>
  );
}
