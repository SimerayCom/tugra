# External secrets

Tugra can read secrets from HashiCorp Vault (KV secrets engine v2) or Infisical (cloud or self-hosted) at each
deploy and pass them to an app as environment variables. Only the location is stored in Tugra; these values are never saved, shown or written to the
audit log. A new database can also [take its password from a store](#a-new-databases-password). Adding a binding is a Pro feature; bindings that exist keep working without a license.

## Connect a store

Add the store under **Secret stores**. Private network addresses are allowed; loopback, link-local and cloud
metadata addresses are not.

- **Vault**: the address and a token. The token needs `read` on the data paths you bind (`<mount>/data/<path>`).
- **Infisical**: the address (`https://app.infisical.com`, `https://eu.infisical.com` or your own server) and the
  client ID and client secret of a machine identity with universal auth. Add the identity to each project you
  bind, with a role that may read secret values. Tugra signs in once per deploy.

## Bind to an app

Open the app's **External secrets** card. You need permission to change the app's configuration and the
`integrations` permission on the team. Then choose what to inject:

- **One variable**: a name and a location. In Vault `<mount>/<path>#<field>`, for example
  `secret/myapp#DB_PASSWORD`. In Infisical `<project id>/<environment>/<folder>#<secret name>`; the environment
  is its slug (`prod`) and the folder is optional.
- **Whole path**: the same location without `#…`, for example `secret/myapp`, and optionally a prefix. Every
  field of the Vault secret, or every secret of the Infisical folder, becomes a variable named prefix + field.
  **Show field names** reads the names (never the values) so you can see what will be injected.

In Infisical, references (`${OTHER}`) are resolved, and a folder brings what it imports: its own secret wins over
an imported one, and the last import wins over earlier ones. Folders inside the folder are not read, and personal
overrides are ignored.

Redeploy to apply a change, in Tugra or in the store. Preview deployments get no external secrets. An app with a
binding is never skipped as unchanged.

## Over the MCP server

`list_env_secret_refs`, `bind_env_secret` and `unbind_env_secret` do what the card does, with the same permissions and the `write` scope (`read` for the
list). They take and return a location, never a value.

## A new database's password

When you create a database (*New resource*, or `passwordFrom` on `POST /databases`), its password can come from a store instead of being
generated: choose the store under **Password** and enter the location of one secret, written as for one variable. It needs Pro, the
permission to create databases and the `integrations` permission on the team.

Unlike an app's variable, the password is read once, when the database is created, and kept encrypted in Tugra like a generated one. It is
then shown like one too: whoever may change the team's databases sees it in the connection details, also without the `integrations`
permission. A later change in the store does not change the database. The secret must have 8 to 256 characters and no line break; if it
cannot be read, no database is created. libSQL has no password.

## While importing

On the review step of an import you can read a value from a store of the target server's team instead of copying it: pick one variable of an
app, or the password of a database, and enter its location, written as for one variable. The review names what will be read and never shows
a value. It needs what binding by hand needs (Pro, permission to change app configuration, the `integrations` permission); a password needs
the permission to create databases. A token that applies such a mapping over the API needs the `write` scope as well as `deploy`.

- The reference is read before the app or database is created. If it cannot be read, that item is not created.
- A bound variable is read at each deploy and is not copied into Tugra. It is set at run time only: a variable the source uses at build time
  only cannot be bound.
- A database password is read once, as for a new database. The source's password is then not carried, so the apps' connection strings are
  rewritten with the new one, and that rewritten variable is stored in the app like any other. Bind it too if it must come from the store.
- For a compose stack, pick a variable its compose file uses. It is handed to the stack at each deploy like a copied one.
- Over the MCP server, `import_apply` takes the same choices with a token that has the `write` scope.
- Not available for a volume copy of a database or in a guided move. A guided move and an in-place takeover compare and realign values with the
  source while the app runs, so bind after it: with **Only if the value is the same** (`onlyIfSame` in the API) the store is read once and the binding
  is made only when it holds the value the app uses, so the next deploy changes nothing. A variable the image is built with is refused: a build cannot read a store. Then remove the variable's own value if you want.

## Which value wins

From lowest to highest: team shared variables, linked databases, the app's own variables, external secrets.

- A single binding wins over a whole path for the same name; that field of the path is ignored. The whole path must still be readable: one Infisical secret whose value the machine identity may not see stops the deploy.
- Two whole paths that give the same name fail the deploy. Give one of them a prefix.
- A whole path that gives the name of a linked database's variable fails the deploy.

## What fails a deploy

A deploy, rollback or redeploy stops with a message naming the binding (and the field, never a value) when:

- the store cannot be reached, refuses the token or the machine identity, or has no such secret;
- Infisical: the machine identity may see the secret but not its value;
- a value contains a line break or a NUL character;
- for a whole path: the secret has no fields, a value is empty (`null`) or an object or list, or a name is not
  allowed. Names are letters, digits and `_`, not starting with a digit, and not reserved (`PATH`, `HOME`,
  `PORT`, names starting with `LD_`, `DOCKER_`, `COMPOSE_`, `TUGRA_` and similar);
- for a whole path: the secret has more than 100 fields, or more than 64 KiB of names and values.

Numbers and booleans are passed as text. A variable that comes from a secret cannot be a build-time variable.

## Rolling the hub back

A hub from before Infisical support refuses to deploy an app that has an Infisical binding, and one from before
whole-path bindings an app that has such a binding, until the binding is removed or the hub is upgraded again.
