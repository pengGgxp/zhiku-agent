"use client";

import { useParams } from "next/navigation";
import { SupplierModels } from "../../../../../features/suppliers/supplier-models";

export default function ModelConnectionModelsPage() {
  const { id } = useParams<{ id: string }>();
  return <SupplierModels key={id} id={id} />;
}