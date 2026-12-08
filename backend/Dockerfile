FROM python:3.11-slim

WORKDIR /app

# Install system libs, Node.js 22 (for glTF-Transform + meshoptimizer), and KTX-Software (toktx)
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    gnupg \
    libgl1 \
    libglib2.0-0 \
    && mkdir -p /etc/apt/keyrings \
    && curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg \
    && echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" > /etc/apt/sources.list.d/nodesource.list \
    && apt-get update && apt-get install -y --no-install-recommends nodejs \
    && (curl -fsSL -o /tmp/ktx.deb https://github.com/KhronosGroup/KTX-Software/releases/download/v4.3.2/KTX-Software-4.3.2-Linux-x86_64.deb \
        && dpkg -i /tmp/ktx.deb || apt-get install -f -y --no-install-recommends) \
    && rm -f /tmp/ktx.deb \
    && rm -rf /var/lib/apt/lists/*

# Install Node model optimizer dependencies
COPY optimizer/package.json ./optimizer/package.json
RUN npm --prefix ./optimizer install --omit=dev --no-audit --no-fund \
    && rm -rf /usr/lib/node_modules/npm /usr/lib/node_modules/corepack \
              /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
              /usr/bin/npm /usr/bin/npx /usr/bin/corepack \
              /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
              /root/.npm

# Install Python CV & API dependencies (upgrade setuptools/wheel first to clear bundled CVEs)
COPY requirements.txt .
RUN pip install --no-cache-dir --upgrade pip "setuptools>=82.0.0" "wheel>=0.46.2" \
    && pip install --no-cache-dir -r requirements.txt \
    && rm -rf /usr/local/lib/python*/ensurepip/_bundled \
              /usr/lib/python*/ensurepip/_bundled \
              /usr/local/lib/python*/site-packages/pip/_vendor/bom.cdx.json \
              /usr/local/lib/python*/site-packages/pip-*.dist-info/sboms \
    && find /usr -path '*setuptools*70.3.0*' -exec rm -rf {} + 2>/dev/null || true

COPY . .

# Run as unprivileged user
RUN useradd --create-home --shell /bin/sh appuser \
    && chown -R appuser:appuser /app
USER appuser

ENV PORT=8000
EXPOSE 8000

CMD ["sh", "-c", "uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8000}"]
