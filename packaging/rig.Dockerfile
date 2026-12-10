FROM node:24-bookworm@sha256:6449e19d8184d84062525b6a7524def03146c2cb04a7f08b076680d0e8e4240a
RUN apt-get update && apt-get install -y --no-install-recommends openssh-server tmux screen python3 python3-tk tigervnc-standalone-server tigervnc-tools xclip iproute2 util-linux chromium xvfb xauth openbox xdotool x11-utils vim libgtk-3-0 libnss3 libasound2 libxss1 libgbm1 libxkbcommon0 libxcomposite1 libxdamage1 libxrandr2 && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /run/sshd
WORKDIR /work
RUN chown node:node /work
USER node
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node scripts/postinstall.mjs scripts/postinstall.mjs
RUN npm ci
COPY --chown=node:node . .
RUN npm run build
USER root
