"use client";

import { useParams } from "next/navigation";
import { ErrorDetail } from "../../../../components/errors/error-detail";

export default function ErrorDetailPage() {
  return <ErrorDetail id={useParams<{ id: string }>().id} />;
}
