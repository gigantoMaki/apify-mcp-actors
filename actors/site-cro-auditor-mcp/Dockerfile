FROM apify/actor-node-playwright-chrome:22

COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY .actor ./.actor
COPY src ./src
COPY README.md ./

ENV NODE_ENV=production
CMD ["npm", "start"]
