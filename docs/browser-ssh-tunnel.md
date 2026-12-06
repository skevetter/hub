# Browser SSH tunnel

The optional `cloudflared` service in `compose.yml` connects the host to Cloudflare so an operator can open an SSH session from a browser.

## What it exposes

1. Browser SSH to the host, through Cloudflare Access. Access policy decides who can reach it. The tunnel adds no login of its own.
2. Nothing else. Hub is not routed through the tunnel and the `hub` service is unchanged.

## Network

1. The tunnel is outbound-only. `cloudflared` opens connections from the host to Cloudflare.
2. It publishes no ports and adds no inbound firewall rule.
3. The public hostname, the Access application and its policy live in the Cloudflare dashboard, not in this repository.

## Run it

The service is in the `tunnel` profile, so a plain `docker compose up -d` does not start it.

1. Set `CLOUDFLARE_TUNNEL_TOKEN` in the environment Compose reads. Take it from the GitHub secret of the same name. Do not commit it.
2. Run `docker compose --profile tunnel up -d cloudflared`.

The token is a credential for the tunnel. Anyone holding it can run a connector for that tunnel. Rotate it in Cloudflare if it leaks.

If you set the token in `.env`, the `hub` service also receives it, because it loads `.env` whole. Export it in the shell instead when that matters.
