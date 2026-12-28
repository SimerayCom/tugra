export interface CloudServerCreateOpts {
  name: string;
  location: string; // curated catalog key, e.g. "nbg1"
  serverType: string; // curated catalog key, e.g. "cx22"
  image: string; // curated catalog key, e.g. "ubuntu-24.04"
  userData: string; // cloud-init script — carries the enroll token, NEVER the provider API token
}

export interface CloudServerCreateResult {
  providerServerId: string;
  publicIp: string | null;
  publicIpv6: string | null;
}

/** A provider account whose credential can be checked. */
export interface CloudAccount {
  readonly name: string;
  /** True when the token authenticates; false on 401/403; throws on other/network errors. */
  verifyToken(token: string): Promise<{ valid: boolean }>;
}

/** A provider account that can create a server. */
export interface CloudServerCreator extends CloudAccount {
  createServer(token: string, opts: CloudServerCreateOpts): Promise<CloudServerCreateResult>;
}

/** The order was sent and no clear answer came back: the server may exist, and cost money. Never ordered again by itself. */
export class OrderOutcomeUnknownError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrderOutcomeUnknownError";
  }
}

/**
 * A cloud provider (Hetzner in v1; DigitalOcean/Vultr later). Every method takes the API token
 * EXPLICITLY — it is never stored on the instance — and no method interpolates the token into a
 * thrown/logged message (a leaked exception must never reveal the credential from request headers).
 */
export interface CloudProvider extends CloudServerCreator {
  /** Idempotent — an already-gone (404) VM resolves normally (best-effort teardown). */
  destroyServer(token: string, providerServerId: string): Promise<void>;
}

/** Out-of-band power actions that work whether or not the Tugra agent is alive. `reboot` is a HARD reset
 *  (cut power and start again) and `power_off` cuts power: both can lose unflushed data, so the service
 *  requires a typed confirmation for them. `shutdown` is the graceful (ACPI) stop. */
export const OOB_POWER_ACTIONS = ["power_on", "power_off", "reboot", "shutdown"] as const;
export type OobPowerAction = (typeof OOB_POWER_ACTIONS)[number];

/** The provider-side view of one VM (never carries a credential). */
export interface ProviderServerState {
  providerServerId: string;
  name: string;
  /** Provider status word, e.g. running | off | starting | stopping | rebuilding | migrating | initializing. */
  status: string;
  locked: boolean;
  rescueEnabled: boolean;
  publicIpv4: string | null;
  publicIpv6: string | null;
}

/** The provider-side action a call started. `status` is "running" while the provider works on it. */
export interface ProviderActionResult {
  id: string;
  status: "running" | "success" | "error";
  command: string;
}

export interface EnableRescueResult {
  action: ProviderActionResult;
  /** One-time root password of the rescue system. Shown once; never stored or logged by Tugra. */
  rootPassword: string;
}

export interface ConsoleSession {
  action: ProviderActionResult;
  /** Short-lived websocket URL of the provider's VNC proxy (carries a token). Shown once. */
  wssUrl: string;
  /** VNC password for that URL. Shown once; never stored or logged by Tugra. */
  password: string;
  /** How long the URL stays valid for a first connect. */
  validForSeconds: number;
}

/** What a provider's API offers besides power. */
export interface OobFeatures {
  rescue: boolean;
  console: boolean;
  snapshots: boolean;
  firewalls: boolean;
  /** Read only: the hub never orders or upgrades anything through these offers. */
  upgradeOffers: boolean;
}

export interface ProviderSnapshot {
  id: string;
  name: string;
  description: string;
  createdAt: string | null;
  /** When the provider removes it by itself, if it says so. */
  autoDeleteAt: string | null;
  imageName: string | null;
}

/** One inbound rule of a provider firewall, as the provider words it. */
export interface ProviderFirewallRule {
  name: string;
  /** tcp | udp | icmp | "" (any traffic). */
  protocol: string;
  /** Single ports ("80") or ranges ("80-90"). */
  ports: string[];
  sources: string[];
  action: string;
  active: boolean;
}

export interface ProviderFirewall {
  id: string;
  name: string;
  description: string;
  active: boolean;
  /** The provider server ids it is assigned to. */
  serverIds: string[];
  rules: ProviderFirewallRule[];
}

/** A plan one VM could be upgraded to. Prices are the provider's numbers: its API names no currency or billing period. */
export interface ProviderUpgradeOffer {
  productId: string;
  name: string;
  category: string | null;
  cpuCores: number | null;
  ramGb: number | null;
  diskGb: number | null;
  price: number | null;
  priceDifference: number | null;
  priceDifferenceWithStorage: number | null;
  locationChangeRequired: boolean;
}

/**
 * Providers that can act on a VM without its agent: power, and whatever else `features` says. Same contract
 * as CloudProvider (the token is an explicit argument, never kept, never in a thrown message). Hetzner and Contabo.
 */
export interface CloudOobProvider {
  readonly name: string;
  readonly features: OobFeatures;
  /** Read one VM. A 404 throws (the VM is gone or belongs to another project). */
  getServerState(token: string, providerServerId: string): Promise<ProviderServerState>;
  /** The VMs of the token's project (first pages only: bounded). */
  listServers(token: string): Promise<ProviderServerState[]>;
  power(token: string, providerServerId: string, action: OobPowerAction): Promise<ProviderActionResult>;
  enableRescue?(token: string, providerServerId: string): Promise<EnableRescueResult>;
  disableRescue?(token: string, providerServerId: string): Promise<ProviderActionResult>;
  requestConsole?(token: string, providerServerId: string): Promise<ConsoleSession>;
  listSnapshots?(token: string, providerServerId: string): Promise<ProviderSnapshot[]>;
  getSnapshot?(token: string, providerServerId: string, snapshotId: string): Promise<ProviderSnapshot>;
  createSnapshot?(token: string, providerServerId: string, name: string, description?: string): Promise<void>;
  deleteSnapshot?(token: string, providerServerId: string, snapshotId: string): Promise<void>;
  /** Puts the disk back to the snapshot: everything written since is lost. */
  rollbackSnapshot?(token: string, providerServerId: string, snapshotId: string): Promise<void>;
  /** The firewalls of the whole account. */
  listFirewalls?(token: string): Promise<ProviderFirewall[]>;
  getFirewall?(token: string, firewallId: string): Promise<ProviderFirewall>;
  assignFirewall?(token: string, firewallId: string, providerServerId: string): Promise<void>;
  unassignFirewall?(token: string, firewallId: string, providerServerId: string): Promise<void>;
  listUpgradeOffers?(token: string, providerServerId: string): Promise<ProviderUpgradeOffer[]>;
}

/** A provider plan (server type) with the resources it offers; the disk of an existing VM never shrinks. */
export interface ProviderPlanSpec {
  slug: string;
  cores: number;
  memoryGb: number;
  diskGb: number;
  /** "x86" | "arm": a VM cannot move between architectures. */
  architecture: string;
}

/** One cloud VM with the plan it runs and what that plan costs per month at its location (excluding VAT). */
export interface ProviderServerPlan {
  providerServerId: string;
  plan: ProviderPlanSpec;
  location: string | null;
  /** Integer cents, or null when the provider did not price that plan at that location. */
  monthlyCents: number | null;
  currency: string;
}

/** A plan that can be ordered, priced per location (cents per month, excluding VAT). */
export interface ProviderPlan extends ProviderPlanSpec {
  deprecated: boolean;
  monthlyCentsByLocation: Record<string, number>;
  currency: string;
}

/**
 * Providers whose API reports what their VMs cost (read-only). Same contract as CloudProvider: the token is an
 * explicit argument, never kept, never in a thrown message. Hetzner, DigitalOcean and Vultr.
 */
export interface CloudPriceReader {
  readonly name: string;
  /** The VMs of the token's project with the plan they run and its price (first pages only: bounded). */
  listServerPlans(token: string): Promise<ProviderServerPlan[]>;
}

/**
 * Providers that can also list their plans and change a VM's plan (one-click rescale). Hetzner is the first.
 */
export interface CloudPlanProvider extends CloudPriceReader {
  /** The plans one can switch to, with prices per location. */
  listPlanCatalog(token: string): Promise<ProviderPlan[]>;
  getServerPlan(token: string, providerServerId: string): Promise<ProviderServerPlan>;
  /** Change the plan of a VM that is powered off. `upgradeDisk` false keeps the disk size (the move stays reversible). */
  changeType(token: string, providerServerId: string, planSlug: string, upgradeDisk: boolean): Promise<ProviderActionResult>;
}
