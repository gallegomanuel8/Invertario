# Invertario: la web (Vite) y /api/fund en un único contenedor Node, sin dependencias en ejecución.
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
RUN npm run build

FROM node:24-alpine
ENV NODE_ENV=production PORT=80
WORKDIR /app
# package.json lleva "type": "module", así Node carga fund.ts como ESM
COPY package.json server.mjs ./
COPY api/fund.ts api/
COPY --from=build /app/dist dist
# Docker permite puertos <1024 a usuarios sin privilegios dentro del contenedor
USER node
EXPOSE 80
CMD ["node", "server.mjs"]
