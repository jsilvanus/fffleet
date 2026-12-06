# Tunnel kit for the sshd host

This directory is the server side of the worker tunnels described in
[docs/security.md](../../docs/security.md) ("Tunnel workers"). It is what you
install on the host that runs sshd and is reachable from the LAN workers. It
changes no daemon code: it adds one sshd drop-in, two small POSIX `sh` scripts
(`curl`, `ss`, `ps`, `sed` only) and one systemd unit.

> **Status: unverified.** These files were written against the OpenSSH options
> documented in `sshd_config(5)` and `authorized_keys(5)`. Nothing here has been
> run on a real host yet. Run the end-to-end check in step 7 before relying on it.

## What is in here

| File | Installs to | Purpose |
|---|---|---|
| `sshd_config.d/fffleet-tunnel.conf` | `/etc/ssh/sshd_config.d/` | `Match User fftunnel` rules: remote forwarding only, no TTY, no agent or X11, key lookup through the helper |
| `fffleet-tunnel-keys` | `/usr/local/bin/` | sshd `AuthorizedKeysCommand`. Asks the orchestrator for the valid keys of one fingerprint. Fails closed. |
| `fffleet-tunnel-reaper` | `/usr/local/bin/` | Polls the orchestrator for revoked ports and ends the matching sshd session |
| `systemd/fffleet-tunnel-reaper.service` | `/etc/systemd/system/` | Runs the reaper |

Each worker gets one `permitlisten` port. The key line the orchestrator returns
to the helper looks like this (one line, shown wrapped):

```
restrict,port-forwarding,permitlisten="127.0.0.1:7101",command="/bin/false" ssh-ed25519 AAAA...
```

`restrict` turns off pty, agent, X11 and user rc. `port-forwarding` plus
`permitlisten` lets that key open exactly one remote listener. `command="/bin/false"`
means that if anyone tries a shell, the command runs and does nothing. The helper
prints a key line only when it has exactly this shape.

## 1. Create the accounts

```sh
# Tunnel account: no login shell needed, it only forwards ports.
sudo useradd --system --home-dir /var/lib/fftunnel --create-home \
  --shell /usr/sbin/nologin fftunnel
# Unprivileged account that sshd uses to run the key helper.
sudo useradd --system --no-create-home --shell /usr/sbin/nologin fffleet-keys
```

If your sshd already has a `fftunnel` account, stop: pick another name and change
`Match User` in the drop-in and `FFFLEET_TUNNEL_USER` for the reaper to match.

## 2. Install the scripts

```sh
sudo install -o root -g root -m 0755 deploy/tunnel/fffleet-tunnel-keys /usr/local/bin/
sudo install -o root -g root -m 0755 deploy/tunnel/fffleet-tunnel-reaper /usr/local/bin/
sudo install -o root -g root -m 0644 deploy/tunnel/systemd/fffleet-tunnel-reaper.service /etc/systemd/system/
```

sshd refuses an `AuthorizedKeysCommand` that is not owned by root or that is
writable by others, so keep the owner and mode as shown.

## 3. Create the config file

The helper and the reaper read the same file. It holds the token, so it is readable
only by root and the `fffleet-keys` account.

```sh
sudo install -d -o root -g fffleet-keys -m 0750 /etc/fffleet
sudo install -o root -g fffleet-keys -m 0640 /dev/null /etc/fffleet/tunnel.env
sudo tee /etc/fffleet/tunnel.env >/dev/null <<'EOT'
FFFLEET_TUNNEL_URL=http://10.0.0.2:7000
FFFLEET_TUNNEL_TOKEN=REPLACE_WITH_TUNNEL_SSHD_TOKEN
EOT
```

- `FFFLEET_TUNNEL_URL` is the orchestrator address on a private network. Use
  `https://` if the orchestrator sits behind TLS on a private name.
- `FFFLEET_TUNNEL_TOKEN` must be the same value as `FFFLEET_TUNNEL_TOKEN` on the
  orchestrator. The orchestrator accepts it only on the two helper endpoints, and it
  has no other scope. Generate it with `node -e 'console.log(require("crypto").randomBytes(32).toString("base64url"))'`,
  and do not reuse the admin, worker or enrol tokens. To rotate it, change it on the
  orchestrator and in this file, then restart the orchestrator and the reaper.

## 4. Install the sshd drop-in

Check that the main config includes the drop-in directory (Debian and Ubuntu do
by default):

```sh
grep -n '^Include' /etc/ssh/sshd_config
```

If there is no `Include /etc/ssh/sshd_config.d/*.conf` line, add it near the top,
before any `Match` block. Then:

```sh
sudo install -o root -g root -m 0644 deploy/tunnel/sshd_config.d/fffleet-tunnel.conf \
  /etc/ssh/sshd_config.d/fffleet-tunnel.conf
sudo sshd -t && sudo systemctl reload ssh      # or sshd on some distributions
```

`sshd -t` must print nothing. If it prints an error, fix it before reloading.

### Bind address

The worker's forward has to match what the key allows. The default bind is
`127.0.0.1`, so the listener is reachable on the sshd host only. If the
orchestrator runs in Docker and must reach the listener through the bridge
address (as the web-radio-relay STT tunnel does with `host.docker.internal`), set
`FFFLEET_TUNNEL_BIND` on the orchestrator to that bridge address. Then check that
sshd accepts a `permitlisten` on that address. This is one of the unverified
points: if sshd refuses it, fall back to loopback plus a second hop.

## 5. Start the reaper

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now fffleet-tunnel-reaper
journalctl -u fffleet-tunnel-reaper -n 20 --no-pager
```

The reaper logs only when it ends a session. Its poll interval is 10 seconds by
default (`FFFLEET_REAPER_INTERVAL`).

## 6. Check it

```sh
sudo sshd -T -C user=fftunnel,host=localhost,addr=127.0.0.1 | grep -Ei 'allowtcpforwarding|gatewayports|permittty|authorizedkeyscommand'
/usr/local/bin/fffleet-tunnel-keys "SHA256:test"   # prints nothing for an unknown key
ss -tlnp                                              # lists one listener per live worker, on the bind address
```

## 7. End-to-end check

`deploy/tunnel/test-tunnel.sh` runs the checks a live worker should fail or pass:
a forward to the worker's own port works, a forward to another port is refused,
a local forward and a shell are refused. Run it from a host that holds a key the
orchestrator has enrolled:

```sh
deploy/tunnel/test-tunnel.sh <sshd-host> <allowed-port> <private-key-file>
```

Then revoke that worker on the orchestrator and check that the listener on the
allowed port disappears within about 10 seconds.

## Troubleshooting

- **Login refused, nothing in the log.** Run `sudo sshd -T -C user=fftunnel` and
  check `authorizedkeyscommand`. Then run the helper by hand with the fingerprint from
  `ssh-keygen -lf <pubkey>`. An empty result means the orchestrator does not know the key,
  the key expired, or the worker was revoked.
- **Forward refused.** The `permitlisten` port in the key must equal the
  `-R` port the worker uses, and the bind address must match exactly.
- **Revoked session still listening.** Check `journalctl -u fffleet-tunnel-reaper`. The
  reaper only ends sessions whose command line starts with `sshd: fftunnel`.

## What to keep out of here

Keep every host-specific value (addresses, tokens, account names beyond the
defaults above) in `/etc/fffleet/tunnel.env` or in the orchestrator's
configuration. Do not commit them into this directory.
