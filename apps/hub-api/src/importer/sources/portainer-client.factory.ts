import { Injectable } from "@nestjs/common";
import { PortainerHttpClient } from "./portainer-http";
import type { PortainerClient } from "./portainer.source";

/** Builds the live Portainer HTTP client. A separate injectable so the source stays unit-testable with a fake. */
@Injectable()
export class PortainerClientFactory {
  create(baseUrl: string, token: string): PortainerClient {
    return new PortainerHttpClient(baseUrl, token);
  }
}
