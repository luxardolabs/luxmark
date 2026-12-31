Release notes, as a breaking change for self-hosters: the container needs `SERVER_NAMES`, the hostnames people open the site under, separated by spaces (`docker run -e SERVER_NAMES=localhost …`, or in `.env` for compose). Without it nginx refuses every request with `400 Invalid host header`. Take this release's compose.yml with its image: it also mounts `/etc/nginx/conf.d` as a tmpfs.

Before `make prod-deploy`: `.env.prod` in the main checkout holds `SERVER_NAMES=luxmark.luxardolabs.com`.
