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
    // The S3 region the server answers for: asked in the install form (clients must sign their requests for the same one).
    fields: [
      {
        key: "MAHZEN_REGION",
        type: "text",
        label: "S3 region",
        hint: "The region your apps sign their requests for, for example eu-central-1.",
        required: false, // left empty: Mahzen's own default
        default: "us-east-1",
        regex: "^(?=.{1,32}$)[a-z0-9]+(-[a-z0-9]+)*$",
      },
    ],
    waitsFor: "the first release of ghcr.io/simeraycom/mahzen (tag 0.1.0-beta.1)",
    // Mahzen makes a data directory only on request, so that a disk that failed to mount never becomes an empty store. Here the data is
    // always a named Docker volume (never an unmounted disk), so the template asks for it with MAHZEN_INIT=1, the way Mahzen's deploy
    // guide gives for one-click templates; on a volume that already holds data it changes nothing. (A one-shot `init` service cannot be
    // used: compose runs it again on every `up`, and `init` cannot open a store the running server holds.)
    composeFile: `services:
  mahzen:
    image: ghcr.io/simeraycom/mahzen:0.1.0-beta.1
    restart: unless-stopped
    ports:
      - "9110:9000"
      - "9111:9001"
    environment:
      MAHZEN_INIT: "1"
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
