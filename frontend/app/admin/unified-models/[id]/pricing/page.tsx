"use client";

import { useParams } from "next/navigation";
import { UnifiedPricingBoard } from "../../../../../features/billing/pricing/unified-pricing-board";

export default function UnifiedModelPricingPage() {
  const { id } = useParams<{ id: string }>();
  return <UnifiedPricingBoard key={id} id={id} />;
}
