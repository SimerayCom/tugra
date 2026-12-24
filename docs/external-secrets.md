# External secrets

Tugra can read secrets from a HashiCorp Vault (KV secrets engine v2) at each deploy and pass them to an app as
environment variables. Only the location is stored in Tugra; values are never saved, shown or written to the
audit log. Adding a binding is a Pro feature; bindings that exist keep working without a license.

## Connect a store

Add the Vault address and a token under **Secret stores**. The token needs `read` on the data paths you bind
(`<mount>/data/<path>`). Private network addresses are allowed; loopback, link-local and cloud metadata
addresses are not.

## Bind to an app

Open the app's **External secrets** card. You need permission to change the app's configuration and the
`integrations` permission on the team. Then choose what to inject:

- **One variable**: a name and `<mount>/<path>#<field>`, for example `secret/myapp#DB_PASSWORD`.
- **Whole path**: `<mount>/<path>`, for example `secret/myapp`, and optionally a prefix. Every field of the
  secret becomes a variable named prefix + field. **Show field names** reads the names (never the values) so you
  can see what will be injected.

Redeploy to apply a change, in Tugra or in Vault. Preview deployments get no external secrets. An app with a
binding is never skipped as unchanged.

## Which value wins

From lowest to highest: team shared variables, linked databases, the app's own variables, external secrets.

- A single binding wins over a whole path for the same name; that field of the path is ignored.
- Two whole paths that give the same name fail the deploy. Give one of them a prefix.
- A whole path that gives the name of a linked database's variable fails the deploy.

## What fails a deploy

A deploy, rollback or redeploy stops with a message naming the binding (and the field, never a value) when:

- the store cannot be reached, refuses the token or has no such secret;
- a value contains a line break or a NUL character;
- for a whole path: the secret has no fields, a value is empty (`null`) or an object or list, or a name is not
  allowed. Names are letters, digits and `_`, not starting with a digit, and not reserved (`PATH`, `HOME`,
  `PORT`, names starting with `LD_`, `DOCKER_`, `COMPOSE_`, `TUGRA_` and similar);
- for a whole path: the secret has more than 100 fields, or more than 64 KiB of names and values.

Numbers and booleans are passed as text. A variable that comes from a secret cannot be a build-time variable.

## Rolling the hub back

A hub from before whole-path bindings cannot read them: deploys of an app that has one fail until the binding is
removed (or the hub is upgraded again).
