FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY src ./src
# config.json, prompts/, templates/, supabase/schema.sql are mounted at runtime
# (see docker-compose.yml) so the same image works across environments.
ENV NODE_ENV=production
EXPOSE 8080
CMD ["node", "src/index.js"]
