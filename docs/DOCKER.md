# Docker Deployment Guide

This guide covers building, running, and deploying LuxMark with Docker.

The guide, compose.yml and the image belong together: read and use the copies of the release you run (`git checkout v2026.12.0`). The ones on `main` may already be ahead of it.

## Quick Start

```bash
# Run a published release on a host port
docker run -d -p 8080:8080 -e SERVER_NAMES=localhost --name luxmark ghcr.io/luxardolabs/luxmark:2026.12.0

# Or build and run from source
docker build -t luxmark .
docker run -d -p 8080:8080 -e SERVER_NAMES=localhost --name luxmark luxmark
```

Access LuxMark at `http://localhost:8080`

### `SERVER_NAMES` is required

`SERVER_NAMES` lists the hostnames or IP addresses people open the site under, separated by spaces, without scheme or port (an IPv6 address in brackets, `[::1]`): `-e SERVER_NAMES="localhost notes.example.com"`. nginx answers a request for any other name with `400 Invalid host header`. A container started without `SERVER_NAMES` refuses every request, and one started with it empty or `*` does not start.

compose.yml is the stack behind a reverse proxy: it publishes no host port, and the proxy reaches the container as `luxmark:8080` on a shared docker network (`EDGE_NETWORK`, default `luxardolabs`).

## Docker Compose

### Development

```bash
cp .env.example .env     # set TAG to the release you want, e.g. TAG=2026.12.0, and SERVER_NAMES to your hostname
docker network create luxardolabs 2>/dev/null || true   # the proxy's network; compose.yml joins it
docker compose up -d     # needs TAG and SERVER_NAMES in .env (compose.yml has no default for either)
docker compose logs -f
docker compose down
```

## Reverse Proxy

### Nginx

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name luxmark.yourdomain.com;

    ssl_certificate /path/to/cert.pem;
    ssl_certificate_key /path/to/key.pem;

    location / {
        proxy_pass http://luxmark:8080;   # nginx on the same docker network (EDGE_NETWORK); with `docker run -p`, 127.0.0.1:<port>
        proxy_set_header Host $host;      # the name in SERVER_NAMES; without this line nginx sends `luxmark`, which is refused
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

nginx looks `luxmark` up once, when it starts. After you recreate the container, run `nginx -s reload` in the proxy so it finds the new address.

The scripts and stylesheets carry a `?v=` that changes with their content, so the proxy may cache them for as long as you like. Do not cache `/` or `/index.html`.

### Traefik

```yaml
services:
  luxmark:
    image: ghcr.io/luxardolabs/luxmark:2026.12.0
    environment:
      SERVER_NAMES: luxmark.yourdomain.com
    labels:
      - "traefik.enable=true"
      - "traefik.http.routers.luxmark.rule=Host(`luxmark.yourdomain.com`)"
      - "traefik.http.routers.luxmark.tls=true"
      - "traefik.http.routers.luxmark.tls.certresolver=letsencrypt"
      - "traefik.http.services.luxmark.loadbalancer.server.port=8080"   # the image also declares its base's port 80, where nothing listens
    networks:
      - traefik

networks:
  traefik:
    external: true
```

## Multi-Architecture Builds

```bash
# Build for ARM64 (e.g., Raspberry Pi, Apple Silicon)
docker buildx build --platform linux/arm64 -t luxmark:arm64 .

# Build multi-arch
docker buildx build --platform linux/amd64,linux/arm64 -t luxmark:latest .
```

## Security

The Docker image includes:

- **Alpine Linux base** — minimal attack surface (~25MB total image)
- **Non-root nginx user** — reduced privileges
- **Host check** — only the names in `SERVER_NAMES` are served
- **Security headers** — CSP, X-Frame-Options, X-Content-Type-Options, Referrer-Policy

compose.yml adds a read-only filesystem (with tmpfs for the cache directories), the no-new-privileges flag and CPU and memory limits. A plain `docker run` has none of them unless you pass `--read-only --tmpfs /tmp --tmpfs /var/cache/nginx --tmpfs /var/run --tmpfs /etc/nginx/conf.d:mode=1777 --security-opt no-new-privileges`.

## Customization

### Change Port

Choose the host port with `docker run -p <port>:8080` (`-p 127.0.0.1:<port>:8080` keeps it on loopback). Under compose the container publishes nothing; your proxy chooses the public port.

## Image Size

- Base: nginx:alpine (~9MB)
- App files: ~450KB
- Total: ~25MB

## Troubleshooting

### View Logs

```bash
docker logs luxmark-web
docker compose logs -f
```

### Debug Shell

```bash
docker exec -it luxmark sh      # in the running container (`luxmark-web` under compose)

# In a container of its own; then start nginx in it with: /docker-entrypoint.sh nginx -g 'daemon off;'
docker run -it --rm -p 8080:8080 -e SERVER_NAMES=localhost luxmark sh
```

### Build Cache Issues

```bash
docker builder prune -f
docker build --no-cache -t luxmark .
```

## Updating

```bash
# Move to a new release: set TAG in .env (and SERVER_NAMES, if it is not there yet), take the
# release's compose.yml, then pull and recreate
sed -i 's/^TAG=.*/TAG=2026.12.0/' .env
docker compose pull
docker compose up -d --wait
docker exec luxmark-web wget -qO- --header "Host: luxmark.yourdomain.com" http://127.0.0.1:8080/health   # should report the new version
```

Maintainers release with `make release`, then `make release-public`, which publishes the version and `:latest` to GHCR and then the GitHub Release, so a Release never names a version you cannot pull. They then deploy the hosted site with `make prod-deploy` (see the Makefile's Production section). Every release is a new, newest CalVer version, so `:latest` moves with each one.
