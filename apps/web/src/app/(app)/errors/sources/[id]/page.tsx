"use client";

import { useParams } from "next/navigation";
import { SourceDetail } from "../../../../../components/errors/source-detail";

export default function SourceDetailPage() {
  return <SourceDetail id={useParams<{ id: string }>().id} />;
}
