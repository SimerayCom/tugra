import { BadRequestException, Injectable } from "@nestjs/common";
import type { CloudAccount, CloudOobProvider, CloudPlanProvider, CloudPriceReader, CloudProvider, CloudServerCreator } from "./cloud-provider.interface";
import { HetznerApiClient } from "./hetzner.client";
import { DigitalOceanApiClient } from "./digitalocean.client";
import { VultrApiClient } from "./vultr.client";
import { ContaboApiClient } from "./contabo.client";

/** Maps a provider name → its client. A new provider is added purely by implementing its client +
 *  extending this switch (plus its curated catalog in provider-catalogs.ts). */
@Injectable()
export class CloudProviderFactory {
  constructor(
    private readonly hetzner: HetznerApiClient,
    private readonly digitalocean: DigitalOceanApiClient,
    private readonly vultr: VultrApiClient,
    private readonly contabo: ContaboApiClient,
  ) {}

  get(provider: string): CloudProvider {
    if (provider === "hetzner") return this.hetzner;
    if (provider === "digitalocean") return this.digitalocean;
    if (provider === "vultr") return this.vultr;
    throw new BadRequestException(`provider not yet supported: ${provider}`);
  }

  /** The client that creates a server. Contabo can order one but not take it back: its servers are contracts, ended in its control panel. */
  getCreator(provider: string): CloudServerCreator {
    return provider === "contabo" ? this.contabo : this.get(provider);
  }

  /** The client that checks a credential: every provider an account can be linked to, also one that cannot delete a server. */
  getAccount(provider: string): CloudAccount {
    return provider === "contabo" ? this.contabo : this.get(provider);
  }

  /** The provider's out-of-band client (power, and what its `features` say), or null when it has none yet. DigitalOcean
   *  and Vultr stay provisioning-only until their console/rescue APIs are verified. */
  getOob(provider: string): CloudOobProvider | null {
    if (provider === "contabo") return this.contabo;
    return provider === "hetzner" ? this.hetzner : null;
  }

  /** The provider's plan/price client (plan prices from its API, change a VM's plan), or null when it has none yet. */
  getPlans(provider: string): CloudPlanProvider | null {
    return provider === "hetzner" ? this.hetzner : null;
  }

  /** The provider's read-only price client (what a linked VM costs per month from the provider's API), or null when it has none. */
  getPrices(provider: string): CloudPriceReader | null {
    if (provider === "hetzner") return this.hetzner;
    if (provider === "digitalocean") return this.digitalocean;
    if (provider === "vultr") return this.vultr;
    return null;
  }
}
