import { z } from "zod";
import { OOB_POWER_ACTIONS } from "./providers/cloud-provider.interface";
import { FIREWALL_RISKS } from "./firewall-access";

/** The power actions whose effect is a stop or a hard cut: they need the server's name typed as confirmation. */
export const OOB_DESTRUCTIVE_POWER_ACTIONS = ["power_off", "reboot", "shutdown"] as const;

// `reboot` is a HARD reset (power cut and started again), `power_off` cuts power, `shutdown` is the graceful stop.
export const OobPowerSchema = z
  .object({
    action: z.enum(OOB_POWER_ACTIONS),
    // Required (and compared with the server's name in the service) for power_off / reboot / shutdown.
    confirmName: z.string().min(1).max(200).optional(),
  })
  .strict();
export type OobPowerInput = z.infer<typeof OobPowerSchema>;

export const OobLinkSchema = z
  .object({
    cloudCredentialId: z.string().min(1),
    providerServerId: z.string().regex(/^[1-9]\d{0,18}$/, "must be the provider's numeric server id"),
    // Needed only when the provider server's public IPv4 cannot be matched to this server's: type the provider
    // server's name to say "yes, this is the machine".
    confirmProviderName: z.string().min(1).max(200).optional(),
  })
  .strict();
export type OobLinkInput = z.infer<typeof OobLinkSchema>;

const ProviderActionSchema = z.object({ id: z.string(), status: z.enum(["running", "success", "error"]), command: z.string() });

const ProviderStateSchema = z.object({
  providerServerId: z.string(),
  name: z.string(),
  status: z.string(),
  locked: z.boolean(),
  rescueEnabled: z.boolean(),
  publicIpv4: z.string().nullable(),
  publicIpv6: z.string().nullable(),
});

export const OobStatusSchema = z.object({
  linked: z.boolean(),
  provider: z.string().nullable(),
  providerServerId: z.string().nullable(),
  /** true = linked by hand (Tugra did not create the VM and never destroys it). */
  manual: z.boolean(),
  /** The linked provider has an out-of-band client (Hetzner, Contabo). */
  supported: z.boolean(),
  /** What that provider offers besides power. */
  features: z.object({ rescue: z.boolean(), console: z.boolean(), snapshots: z.boolean(), firewalls: z.boolean(), upgradeOffers: z.boolean() }),
  credentialName: z.string().nullable(),
  /** The server still names a provider VM but its credential was deleted: link it again. */
  credentialMissing: z.boolean(),
  canManage: z.boolean(),
  canOps: z.boolean(),
  state: ProviderStateSchema.nullable(),
  /** Why the live provider state could not be read (the link itself is fine). */
  stateError: z.string().nullable(),
});
export type OobStatusView = z.infer<typeof OobStatusSchema>;

export const OobActionResultSchema = z.object({
  ok: z.literal(true),
  action: z.string(),
  providerAction: ProviderActionSchema,
});
export type OobActionResult = z.infer<typeof OobActionResultSchema>;

/** Returned ONCE; never stored, logged or audited. */
export const OobRescueResultSchema = OobActionResultSchema.extend({
  rootPassword: z.string(),
  /** Rescue boots on the next (re)boot and switches itself off after that boot or after this many minutes. */
  expiresInMinutes: z.number(),
});
export type OobRescueResult = z.infer<typeof OobRescueResultSchema>;

/** Returned ONCE; never stored, logged or audited. */
export const OobConsoleResultSchema = OobActionResultSchema.extend({
  wssUrl: z.string(),
  password: z.string(),
  validForSeconds: z.number(),
});
export type OobConsoleResult = z.infer<typeof OobConsoleResultSchema>;

export const OobCandidateSchema = ProviderStateSchema.extend({
  /** The provider server's public IPv4 equals this server's: the safe pick. */
  matchesIp: z.boolean(),
  /** Already linked to another Tugra server in this team. */
  taken: z.boolean(),
});
export const OobCandidatesSchema = z.array(OobCandidateSchema);
export type OobCandidate = z.infer<typeof OobCandidateSchema>;

/** Contabo's own limits for a snapshot: letters, numbers, spaces and dashes, 30 characters; 255 for the description. */
export const OobSnapshotCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(30).regex(/^[A-Za-z0-9 -]+$/, "use letters, numbers, spaces and dashes"),
    description: z.string().trim().max(255).optional(),
  })
  .strict();
export type OobSnapshotCreateInput = z.infer<typeof OobSnapshotCreateSchema>;

export const OobConfirmSchema = z.object({ confirmName: z.string().min(1).max(300) }).strict();
export type OobConfirmInput = z.infer<typeof OobConfirmSchema>;

export const OobFirewallAssignSchema = z
  .object({
    confirmName: z.string().min(1).max(300),
    // Needed when the firewall's rules could cut SSH or the agent's connection (`risks` in the list).
    acceptAccessRisk: z.boolean().optional(),
  })
  .strict();
export type OobFirewallAssignInput = z.infer<typeof OobFirewallAssignSchema>;

export const OobOkSchema = z.object({ ok: z.literal(true) });
export type OobOk = z.infer<typeof OobOkSchema>;

export const OobSnapshotsSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    createdAt: z.string().nullable(),
    autoDeleteAt: z.string().nullable(),
    imageName: z.string().nullable(),
  }),
);

export const OobFirewallSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  active: z.boolean(),
  /** Assigned to this server. */
  assigned: z.boolean(),
  /** How many servers of the account it is assigned to; which ones is not said. */
  serverCount: z.number(),
  rules: z.array(z.object({ name: z.string(), protocol: z.string(), ports: z.array(z.string()), sources: z.array(z.string()), action: z.string(), active: z.boolean() })),
  risks: z.array(z.enum(FIREWALL_RISKS)),
});
export const OobFirewallsSchema = z.array(OobFirewallSchema);
export type OobFirewallView = z.infer<typeof OobFirewallSchema>;

export const OobUpgradeOffersSchema = z.array(
  z.object({
    productId: z.string(),
    name: z.string(),
    category: z.string().nullable(),
    cpuCores: z.number().nullable(),
    ramGb: z.number().nullable(),
    diskGb: z.number().nullable(),
    price: z.number().nullable(),
    priceDifference: z.number().nullable(),
    priceDifferenceWithStorage: z.number().nullable(),
    locationChangeRequired: z.boolean(),
  }),
);
