# fffleet worker images: one file, two build targets.
#
#   --target lean   fffleet-worker: Node.js + ffmpeg. No sharp, no poppler. The last stage, so it is the default.
#   --target media  fffleet-worker-media: lean plus fffleet-executors (image and pdf jobs: sharp and poppler-utils).
#                   Its executors run isolated, one child process per job. It is the always-on pool for image work;
#                   burst workers use lean, which starts faster and has a smaller attack surface.
#
# Both targets start with the same base stage (ffmpeg, the worker, the fleet packages).

FROM node:22-bookworm-slim AS base

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg fontconfig fonts-dejavu-core ca-certificates openssh-client \
 && rm -rf /var/lib/apt/lists/* \
 && ffmpeg -hide_banner -filters | grep -qE '^ \S{3} ass ' \
 && ffmpeg -hide_banner -filters | grep -qE '^ \S{3} drawtext ' \
 && ffmpeg -hide_banner -encoders | grep -q libx264

WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/fffleet/package.json packages/fffleet/
COPY packages/fffleet-worker/package.json packages/fffleet-worker/
COPY packages/fffleet-orchestrator/package.json packages/fffleet-orchestrator/
# Only the workspaces present here are installed, so sharp (a dependency of fffleet-executors) stays out of this stage.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY packages/fffleet/src packages/fffleet/src
COPY packages/fffleet-worker/src packages/fffleet-worker/src
COPY packages/fffleet-worker/bin packages/fffleet-worker/bin

RUN mkdir -p /var/lib/fffleet && chown node:node /var/lib/fffleet
USER node
ENV NODE_ENV=production \
    PORT=5100 \
    HOST=0.0.0.0 \
    FFFLEET_WORK_DIR=/var/lib/fffleet
EXPOSE 5100
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "packages/fffleet-worker/bin/fffleet-worker.js"]

# Media: Debian bookworm (sharp's prebuilt libvips and poppler-utils both need glibc, not musl).
FROM base AS media
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends poppler-utils \
 && rm -rf /var/lib/apt/lists/* \
 && command -v pdfinfo \
 && command -v pdftoppm
WORKDIR /app
COPY packages/fffleet-executors/package.json packages/fffleet-executors/
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY packages/fffleet-executors/src packages/fffleet-executors/src
USER node
ENV FFFLEET_EXECUTORS=fffleet-executors

# Lean: the default target (last stage).
FROM base AS lean
CMD ["node", "packages/fffleet-worker/bin/fffleet-worker.js"]
