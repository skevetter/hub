# Browser SSH tunnel

The optional `cloudflared` service in `compose.yml` connects the host to Cloudflare so an operator can open an SSH session from a browser.

## What it exposes

1. Browser SSH to the host, through Cloudflare Access. Access policy decides who can reach it. The tunnel adds no login of its own.
2. Nothing else. Hub is not routed through the tunnel and the `hub` service is unchanged.

## Network

1. The tunnel is outbound-only. `cloudflared` opens connections from the host to Cloudflare.
2. It publishes no ports and adds no inbound firewall rule.
3. The service uses `network_mode: host` so the Cloudflare route `ssh://localhost:4423` reaches the host sshd. On the Compose network, `localhost` would be the container itself.
4. The public hostname, the Access application and its policy live in the Cloudflare dashboard, not in this repository.

## Sign in

Authentication is the host sshd's: after the Access check, the browser asks for the SSH user and that user's private key. The key stays in the browser and is never sent to Cloudflare. The sshd behind the route drops idle pre-auth connections after about a minute, so paste the key promptly after the prompt appears.

## Run it

The service is in the `tunnel` profile, so a plain `docker compose up -d` does not start it.

On VPS2, use the [CD control](../.github/workflows/cd-control.yml) workflow from `main`. Only the repository owner can run these actions.

1. `tunnel-up` sends the GitHub secret `CLOUDFLARE_TUNNEL_TOKEN` to the host on SSH stdin, starts `cloudflared` with `docker compose --profile tunnel up -d cloudflared`, then polls up to 10 times until the connector reports `running` and connected.
2. `tunnel-down` runs `docker compose --profile tunnel stop cloudflared`.

The token never appears in command arguments, logs or the step summary. The host side of `tunnel-up`, `tunnel-down` and `tunnel-status` lives in the VPS2 provisioning, outside this repository. `tunnel-up` reads the token from stdin and replies `{"ok":true,"state":"running","connected":true}`. `tunnel-status` replies the same shape.

To run it by hand elsewhere:

1. Set `CLOUDFLARE_TUNNEL_TOKEN` in the environment Compose reads. Do not commit it.
2. Run `docker compose --profile tunnel up -d cloudflared`.

The token is a credential for the tunnel. Anyone holding it can run a connector for that tunnel. Rotate it in Cloudflare if it leaks.

If you set the token in `.env`, the `hub` service also receives it, because it loads `.env` whole. Export it in the shell instead when that matters.
