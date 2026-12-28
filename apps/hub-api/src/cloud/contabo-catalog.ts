import { snapshotFor } from "../costs/price-snapshot.data";

/**
 * What can be ordered at Contabo. `value` is the key the API, CLI and panel use, `providerValue` what Contabo's API expects.
 *
 * Its API says what a new server costs nowhere, so only what has a listed price (costs/price-snapshot.data.ts) is offered: the Cloud VPS
 * line, in the one region that price is for. Other regions carry a location fee and the other lines are not on the list.
 */
export const CONTABO_LOCATIONS = [{ value: "eu", label: "European Union", providerValue: "EU" }] as const;

export const CONTABO_SERVER_TYPES = [
  { value: "cloud-vps-4", label: "Cloud VPS 4", providerValue: "V153" },
  { value: "cloud-vps-6", label: "Cloud VPS 6", providerValue: "V154" },
  { value: "cloud-vps-8", label: "Cloud VPS 8", providerValue: "V155" },
  { value: "cloud-vps-12", label: "Cloud VPS 12", providerValue: "V156" },
  { value: "cloud-vps-16", label: "Cloud VPS 16", providerValue: "V157" },
  { value: "cloud-vps-18", label: "Cloud VPS 18", providerValue: "V158" },
] as const;

/** `providerValue` is the name of Contabo's own image; its id is looked up when a server is ordered. */
export const CONTABO_IMAGES = [
  { value: "ubuntu-24.04", label: "Ubuntu 24.04", providerValue: "ubuntu-24.04" },
  { value: "ubuntu-22.04", label: "Ubuntu 22.04", providerValue: "ubuntu-22.04" },
  { value: "debian-12", label: "Debian 12", providerValue: "debian-12" },
] as const;

export const CONTABO_DEFAULT_IMAGE = "ubuntu-24.04";

/** The shortest contract Contabo offers; longer ones are left to its own shop. */
export const CONTABO_PERIOD_MONTHS = 1;

export const contaboRegion = (key: string): string | undefined => CONTABO_LOCATIONS.find((e) => e.value === key)?.providerValue;
export const contaboProduct = (key: string): string | undefined => CONTABO_SERVER_TYPES.find((e) => e.value === key)?.providerValue;
export const contaboImageName = (key: string): string | undefined => CONTABO_IMAGES.find((e) => e.value === key)?.providerValue;

export interface OrderPlan {
  value: string;
  label: string;
  cores: number;
  memoryGb: number;
  diskGb: number | null;
  monthlyCents: number;
}

/** What the person is shown before a paid order, and what the order has to repeat. */
export interface OrderOffer {
  provider: "contabo";
  periodMonths: number;
  currency: string;
  /** The listed prices include VAT (at the rate of the country the list was read for). */
  vatIncluded: boolean;
  /** The day the prices were read, and where: the provider's own order page has the last word. */
  priceDate: string;
  priceSource: string;
  locations: { value: string; label: string }[];
  images: { value: string; label: string }[];
  defaultImage: string;
  plans: OrderPlan[];
}

/** The plans with a listed price; one without is not offered, because nobody could be shown what it costs. */
export function contaboOffer(): OrderOffer | null {
  const list = snapshotFor("contabo");
  if (!list) return null;
  const plans = CONTABO_SERVER_TYPES.flatMap(({ value, label }) => {
    const p = list.plans.find((x) => x.slug === value);
    return p ? [{ value, label, cores: p.cores, memoryGb: p.memoryGb, diskGb: p.diskGb, monthlyCents: p.monthlyCents }] : [];
  });
  const pick = (e: { value: string; label: string }) => ({ value: e.value, label: e.label });
  return {
    provider: "contabo",
    periodMonths: CONTABO_PERIOD_MONTHS,
    currency: list.currency,
    vatIncluded: list.vatIncluded === true,
    priceDate: list.date,
    priceSource: list.sourceUrl,
    locations: CONTABO_LOCATIONS.map(pick),
    images: CONTABO_IMAGES.map(pick),
    defaultImage: CONTABO_DEFAULT_IMAGE,
    plans,
  };
}
