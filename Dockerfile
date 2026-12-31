# Multi-stage build for minimal final image
FROM nginx:1.31-alpine AS production

# Upgrade the base's OS packages: nginx:1.31-alpine lags Alpine's security fixes, and the release gate
# (`luxaudit --image-archive`) refuses a candidate carrying a fixable HIGH/CRITICAL. The image block passes
# today's UTC date as OS_UPGRADE_DATE, so this layer's cache key changes daily and the upgrade re-runs
# (repo.os_packages_refreshed); without it the cached layer ships the packages it was first built with.
ARG OS_UPGRADE_DATE
RUN apk upgrade --no-cache

# Add security headers and configurations
RUN rm /etc/nginx/conf.d/default.conf

# Copy nginx configurations
COPY docker/nginx-main.conf /etc/nginx/nginx.conf
COPY docker/nginx.conf /etc/nginx/templates/default.conf.template

# Copy static files
COPY src/index.html /usr/share/nginx/html/
COPY src/favicon.ico /usr/share/nginx/html/
COPY src/css/ /usr/share/nginx/html/css/
COPY src/js/ /usr/share/nginx/html/js/
COPY src/images/ /usr/share/nginx/html/images/
COPY src/welcome-to-luxmark.md /usr/share/nginx/html/

# Name every script and stylesheet by content (?v=<hash>), so a browser or proxy that keeps files for
# long still fetches the new ones after a release. One module left unstamped would load twice.
RUN set -e; cd /usr/share/nginx/html; \
    v=$(cat css/*.css js/*.js | sha256sum | cut -c1-12); \
    sed -i -E "s#(href=\"css/[^\"?]+\.css|src=\"js/[^\"?]+\.js)\"#\1?v=$v\"#" index.html; \
    sed -i -E "s#(from '\./[^'?]+\.js)'#\1?v=$v'#" js/*.js; \
    if grep -nE "(href=\"css/|src=\"js/)[^\"?]*\"" index.html || grep -nE "(from|import) *\(?['\"]\./[^'\"?]*['\"]" js/*.js; then \
        echo "REFUSING: the URLs above carry no ?v= stamp"; exit 1; fi

# The served files stay root-owned and world-readable, so code running as nginx cannot rewrite the
# app; nginx owns only the paths it writes: cache, logs and pid. conf.d is open to any user, because the base
# image's entry point writes the site config there from the template, also under `docker run --user`.
RUN mkdir -p /var/cache/nginx /var/log/nginx /var/run && \
    chown -R nginx:nginx /var/cache/nginx /var/log/nginx /var/run && \
    chmod 1777 /etc/nginx/conf.d && \
    chmod -R a+rX,go-w /usr/share/nginx/html

# Provenance build args — the fleet-canonical names (repo.dockerfile_provenance_args). An image
# whose revision cannot be traced to a commit is unauditable after the fact. They come last: the commit
# and the time change at every build, and each step below them runs again.
ARG BUILD_VERSION=unknown
ARG BUILD_COMMIT=unknown
ARG BUILD_TIMESTAMP=unknown

# version.json is JSON written by hand, so a build argument may hold no quote or backslash
RUN case "${BUILD_VERSION}${BUILD_COMMIT}${BUILD_TIMESTAMP}" in *[!A-Za-z0-9._:+-]*) \
        echo "REFUSING: BUILD_VERSION, BUILD_COMMIT and BUILD_TIMESTAMP take letters, digits and . _ : + - only"; exit 1;; esac

# Create version file with build information
RUN echo "{ \
  \"app\": \"luxmark\", \
  \"version\": \"${BUILD_VERSION}\", \
  \"buildTimestamp\": \"${BUILD_TIMESTAMP}\", \
  \"commit\": \"${BUILD_COMMIT}\" \
}" > /usr/share/nginx/html/version.json

# Set environment variables for runtime
ENV APP_VERSION=${BUILD_VERSION} \
    APP_COMMIT=${BUILD_COMMIT} \
    APP_BUILD_TIMESTAMP=${BUILD_TIMESTAMP}

# OCI standard labels (repo.oci_image_labels) — version/created/revision are what `docker inspect`
# and every scanner read. The app.* labels stay as a convenience for anything already keyed on them.
LABEL org.opencontainers.image.title="luxmark" \
      org.opencontainers.image.description="Premium browser-based markdown editor with live preview" \
      org.opencontainers.image.version="${BUILD_VERSION}" \
      org.opencontainers.image.revision="${BUILD_COMMIT}" \
      org.opencontainers.image.created="${BUILD_TIMESTAMP}" \
      org.opencontainers.image.source="https://github.com/luxardolabs/luxmark" \
      org.opencontainers.image.licenses="AGPL-3.0" \
      maintainer="luxardolabs" \
      app.name="luxmark" \
      app.version="${BUILD_VERSION}"

# Run as non-root user
USER nginx

EXPOSE 8080

CMD ["nginx", "-g", "daemon off;"]

# The suite's image (`make test-build`, from the image block): the production layers unchanged. The
# tests run in node:24 against the source, so the image adds nothing. Local builds pass
# `--target production`, so this stage never becomes what they build.
FROM production AS test
