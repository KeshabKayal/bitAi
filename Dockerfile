# One container: Node API (public) + Python agents (gunicorn on localhost only).
# Runs on Azure App Service (WEBSITES_PORT=8080) or Render (injects PORT). Contains no secrets:
# all configuration comes from environment variables / app settings at runtime.

# ---- Build the TypeScript backend ----
FROM node:22-bookworm-slim AS backend-build
WORKDIR /build
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY backend/tsconfig.json ./
COPY backend/src ./src
RUN npm run build && npm prune --omit=dev

# ---- Runtime: Python image + the Node binary ----
FROM python:3.12-slim-bookworm
COPY --from=node:22-bookworm-slim /usr/local/bin/node /usr/local/bin/node

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    NODE_ENV=production \
    PORT=8080 \
    AGENT_SERVER_PORT=5001 \
    AGENT_SERVER_URL=http://127.0.0.1:5001 \
    AGENT_WORKERS=1

WORKDIR /app
COPY agents/requirements.txt agents/constraints.txt agents/
RUN pip install --no-cache-dir -r agents/requirements.txt -c agents/constraints.txt

COPY agents/ agents/
COPY --from=backend-build /build/dist backend/dist
COPY --from=backend-build /build/node_modules backend/node_modules
COPY backend/package.json backend/package.json
COPY start.sh /app/start.sh

# Run unprivileged; the PDF loader needs a writable /app/pdf_doc
RUN useradd --create-home --uid 10001 app \
    && mkdir -p /app/pdf_doc/processed \
    && chmod +x /app/start.sh \
    && chown -R app:app /app
USER app

# The Node API listens on $PORT: 8080 by default (set WEBSITES_PORT=8080 on App Service);
# platforms that inject PORT (Render) override it.
EXPOSE 8080
CMD ["/app/start.sh"]
