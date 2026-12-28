"use client";

import { useSearchParams } from "next/navigation";
import { ErrorList } from "../../../components/errors/error-list";

export default function ErrorsPage() {
  const source = useSearchParams().get("source") ?? "";
  return <ErrorList key={source} sourceId={source} />;
}
