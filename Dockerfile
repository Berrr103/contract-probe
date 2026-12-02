# ContractProbe has no runtime dependencies: Node strips the TypeScript types itself, so the image is
# the interpreter plus this repository. `npm ci` is deliberately absent — the Pi host packages are
# peer dependencies of the extension, and the CLI never imports them.
FROM node:22.19-alpine

WORKDIR /app

COPY package.json ./
COPY src ./src
COPY demo ./demo
COPY examples ./examples

# Report output lives here. Created before dropping privileges so a named volume mounted over it
# inherits ownership instead of arriving root-owned.
RUN mkdir -p /reports && chown node:node /reports

# Nothing is written to disk except what the caller asks for, and the container is not privileged.
USER node

ENTRYPOINT ["node", "/app/src/cli.ts"]
CMD ["help"]
