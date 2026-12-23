"use client";

import { useParams } from "next/navigation";
import { SupplierConnectionEditor } from "../../../../features/models/providers/supplier-connection-form";

export default function ModelConnectionDetailPage() {
  const { id } = useParams<{ id: string }>();
  return <SupplierConnectionEditor key={id} id={id} />;
}