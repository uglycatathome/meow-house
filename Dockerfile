FROM node:22-alpine AS build
WORKDIR /app
COPY . .
RUN npm ci
RUN npm run build

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
COPY --from=build /app/plugins ./plugins
COPY --from=build /app/plugins.lock.json ./
COPY --from=build /app/web ./web
COPY --from=build /app/admin/dist ./admin/dist
EXPOSE 3000
CMD ["node", "packages/core/dist/main.js"]
