import type { TemplateDef } from "./catalog";

/**
 * Templates written ahead of their image's first release. They are NOT part of the catalog: nothing lists them and no install can name
 * them (the catalog, and so the install path, never reads this file), because a template whose image cannot be pulled fails at its first
 * pull. When the image is published, the entry moves into the catalog as it is (catalog-drafts.spec.ts checks it would fit there).
 */
export const DRAFT_TEMPLATES: Record<string, TemplateDef & { waitsFor: string }> = {
  // Mahzen: Simeray's S3-compatible object storage, in MinIO's place (same API and ports; it reads MinIO's variable names too).
  mahzen: {
    slug: "mahzen",
    name: "Mahzen",
    description: "S3-compatible object storage with built-in image delivery.",
    category: "security", // where the MinIO template sits
    icon: "🪣",
    secrets: ["MAHZEN_ROOT_PASSWORD"],
    // the S3 region the server answers for: chosen at install (clients must sign for the same one)
    env: { MAHZEN_REGION: "us-east-1" },
    waitsFor: "the first release of ghcr.io/simeraycom/mahzen (tag 0.1.0-beta.1)",
    composeFile: `services:
  mahzen:
    image: ghcr.io/simeraycom/mahzen:0.1.0-beta.1
    restart: unless-stopped
    ports:
      - "9110:9000"
      - "9111:9001"
    environment:
      MAHZEN_ROOT_USER: mahzenadmin
      MAHZEN_ROOT_PASSWORD: \${MAHZEN_ROOT_PASSWORD}
      MAHZEN_REGION: \${MAHZEN_REGION}
    volumes:
      - mahzen_data:/data
volumes:
  mahzen_data:
`,
  },
};
