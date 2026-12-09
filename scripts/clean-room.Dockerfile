FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium postgresql python3 make g++ git ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && printf '#!/bin/sh\nexec /usr/bin/chromium --no-sandbox --disable-dev-shm-usage "$@"\n' > /usr/local/bin/regression-chrome \
    && chmod +x /usr/local/bin/regression-chrome \
    && mkdir /work && chown node:node /work
USER node
WORKDIR /work/project
COPY --chown=node:node . .
ENV PUPPETEER_EXECUTABLE_PATH=/usr/local/bin/regression-chrome
CMD ["bash", "scripts/container-check.sh"]
