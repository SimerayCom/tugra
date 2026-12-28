# Open-core & editions

Tugra is **open-core**. The Community edition in this repository is the complete,
production-grade self-hosted product — not a crippled demo. A separate proprietary
layer (Pro and Cloud) is built on top of it, and its code is kept entirely outside this
repository and the OSS Docker image.

## Licensing

| Component | License | Notes |
|-----------|---------|-------|
| Core (this repo: hub + web) | [AGPL-3.0](../LICENSE) | Free to self-host, study, modify. Run a modified network service → share your changes under the same license. |
| Agent & CLI | [MIT](../agent/LICENSE) | Use anywhere, no strings attached. |
| Pro & Cloud | Proprietary | Not in this repo / OSS image. Separate private packages. |

Contributions are accepted under a [CLA](../CLA.md) so the core can be
dual-licensed (AGPL-3.0 + a commercial license). This is what lets us offer a
proprietary Pro/Cloud layer without relicensing the community core. Need to build
a proprietary or SaaS product on top of Tugra and can't comply with the AGPL?
A commercial license is available at **license@tugra.io**.

## Editions

Editions are ordered `community < pro < cloud`. The edition is a **deployment
signal**, injected at build/license time via the `TUGRA_EDITION` build arg — it is
**not** a runtime setting an operator can flip (otherwise anyone could unlock Pro
for free). It is surfaced read-only on `GET /version`, `GET /instance/status`, and
the owner's `GET /instance/settings`.

The core also **verifies a signed license** to raise the edition at runtime: a
Tugra-issued EdDSA (ed25519) JWT is checked against a public key **compiled into the
build** (never sourced from the environment, so an operator can't substitute their
own key and self-sign). The matching private key is held in Tugra's own infrastructure, outside this
repository; the community core only *verifies* license tokens, it never issues them. Community builds run as the community edition.

| Feature area | Community | Pro | Cloud |
|--------------|:---------:|:---:|:-----:|
| Deploy, rollback, build/registry | ✅ | ✅ | ✅ |
| Fleet / bulk operations | ✅ | ✅ | ✅ |
| Monitoring, live logs, uptime | ✅ | ✅ | ✅ |
| Backups & restore | ✅ | ✅ | ✅ |
| RBAC — teams, custom roles & granular permissions | ✅ | ✅ | ✅ |
| Web terminal | ✅ | ✅ | ✅ |
| Public API + CLI | ✅ | ✅ | ✅ |
| Self-update & onboarding | ✅ | ✅ | ✅ |
| Notifications (22 providers) | ✅ | ✅ | ✅ |
| Single sign-on with an OIDC identity provider | ✅ | ✅ | ✅ |
| SAML single sign-on & SCIM provisioning (coming soon) | — | ✅ | ✅ |
| Audit-log export & retention policy | — | ✅ | ✅ |
| Connecting an external secret store (Vault, Infisical) | — | ✅ | ✅ |
| Whitelabel / branding | — | ✅ | ✅ |
| Advanced backup policy | — | ✅ | ✅ |
| Priority support | — | ✅ | ✅ |
| Multi-tenant control plane | — | — | ✅ |
| Billing & metering | — | — | ✅ |
| Managed backup storage | — | — | ✅ |
| Team SLA | — | — | ✅ |

Everything in the Community column is what ships in this repository today. The Pro
and Cloud columns describe the paid layer. Its proprietary code does not live here; the few Pro routes
that do are listed under [Edition gating](#edition-gating), and they are open source like the rest.

## Edition gating

Routes for Pro/Cloud features declare their required edition with the `RequireEdition`
decorator; Community routes are un-gated. These routes of this repository need Pro and answer `403` below it:

| Route | Feature |
|-------|---------|
| `GET /audit/export` | Audit-log export |
| `PATCH /instance/branding` | Whitelabel / branding |
| `POST /secret-providers` | Connect an external secret store |
| `PUT /secret-providers/:id` | Change its connection |
| `POST /secret-providers/:id/test` | Test its connection |
| `POST /apps/:id/secret-refs` | Bind a secret of a store to an app |
| `POST /apps/:id/secret-refs/fields` | List the field names of a secret to bind |

`POST /databases` needs Pro only when it is sent with `passwordFrom`, and `POST /import/apply` only when its mapping reads a value from a store. Secret bindings that exist keep working below
Pro: a deploy still reads them, and stores and bindings can be listed and removed. An own brand is only shown under Pro.

A gated route uses the decorator + guard:

```ts
import { RequireEdition, RequireEditionGuard } from "../common/edition";

@Controller("sso")
@UseGuards(JwtAuthGuard, RequireEditionGuard)
export class SsoController {
  @Post("saml")
  @RequireEdition("pro") // 403 "requires the pro edition" in community
  configure() { /* ... */ }
}
```

Without the decorator the guard lets every request through. The tier comparison (`editionAtLeast`) and normalization live in
[`@tugra/shared` `editions.ts`](../packages/shared/src/editions.ts); the hub guard
is in [`apps/hub-api/src/common/edition.ts`](../apps/hub-api/src/common/edition.ts).

## Where proprietary code lives

Proprietary Pro/Cloud packages use the reserved `@tugra/cloud-*` npm namespace and
live in a **separate private repository**, never merged into this AGPL core. The
top-level [`proprietary/`](../proprietary/README.md) directory documents that
convention and is intentionally empty in the open-source repository.
