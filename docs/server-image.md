# Make a server image with Tugra on it

A server image (a snapshot) that installs Tugra by itself the first time a server made from it starts. It works with any provider that can take a snapshot of a server and start new servers from it.

## Before you start

- A **new, empty** server to build on: Ubuntu 22.04, 24.04 or 26.04, or Debian 12 or 13, with `cloud-init`. Take the smallest size your provider has: a snapshot often cannot be restored to a smaller disk.
- Never build on a server where Tugra already ran. Its passwords and keys would be in every server made from the image, so the script refuses it.

## Steps

1. On the build server, as root:

   ```bash
   cd /opt && curl -fsSL https://tugra.io/install | TUGRA_REF=vX.Y.Z sh -s -- --prepare-image
   ```

   It checks the release's signature, installs security updates and Docker, downloads the images of that release, opens only SSH, 80 and 443 in the firewall, and adds a service for the first start. Tugra itself is not installed here.

2. Add anything else you want in the image.

3. Remove what belongs to the build server alone:

   ```bash
   bash /opt/tugra/scripts/lib/image.sh seal
   ```

   This deletes the SSH keys that let you in, the server's own SSH host keys, its machine id, cloud-init data, logs and shell history. A shell writes its history again when it closes, so type `unset HISTFILE` in every shell that is open. You cannot sign in again after this session. It then checks the image and lists what is still there. A password, a private key or a registry sign-in stops it before it deletes anything.

4. Power the server off and take the snapshot. Do not start it again before that: it would install Tugra on itself.

`bash /opt/tugra/scripts/lib/image.sh check` runs the check alone and changes nothing. In an automated build, use `seal --yes` as the last step.

## What a new server does

- On its first start it makes its own passwords, keys and setup code and starts Tugra. This takes a few minutes. When the network or a registry is not ready it tries again, up to five times, and once more each time the server starts.
- There is no default account and no default password. Sign in over SSH: the login message shows the panel's address and the command that prints the setup code. Enter the code in the panel to create the owner account.
- The panel opens on `http://<server-ip>/`. Set a domain under **Settings → Instance → Panel domain** to get HTTPS.
- It installs the release the image was made from. Later releases are offered under **Settings → Updates**.

## Limits

- The panel's address is the server's own first IPv4 address. Where the provider gives servers only a private address and maps a public one to it, the login message shows the private one. The panel also opens on the public address; set a domain before you connect other servers, GitHub or single sign-on, because those use the panel's configured address.
- Docker opens the ports of the apps you deploy past `ufw`. Use the provider's firewall to close a port of an app.
- The free space of the disk is not overwritten. If your provider asks for that, run its own cleanup tool after `seal`.

## Common questions

**A new server says that the installation failed.** Read `/var/log/tugra-first-boot.log`, then run `systemctl reset-failed tugra-first-boot.service; systemctl start tugra-first-boot.service`.

**A server says that a `.env` was already in the image.** The image was made from a server that had Tugra on it. Do not use that image: make a new one.

**I take a snapshot of a server that already runs Tugra.** A server made from that snapshot keeps the same hub, with the same secrets. That is a copy of your hub, not a new one: see [Disaster recovery](disaster-recovery.md).
