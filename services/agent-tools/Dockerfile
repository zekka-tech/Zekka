# ===================================================================
# Zekka agent tools sidecar (Scrapling + browser-use)
#
# Build:  docker build -t zekka-agent-tools services/agent-tools
# Run:    see docker-compose.agent-tools.yml at the repo root
#
# Hardening: non-root user, browsers in a read-only shared path, telemetry and
# update checks off. Run the container with --read-only + a tmpfs /tmp and on a
# network that cannot reach Zekka's database/Redis (the compose file does).
# ===================================================================
FROM python:3.12-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    ANONYMIZED_TELEMETRY=false \
    BROWSER_USE_NO_UPDATE_CHECK=1 \
    BROWSER_USE_SETUP_LOGGING=false \
    HOME=/tmp

WORKDIR /app

# Playwright's bundled Node driver needs libatomic before it can install anything.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libatomic1 \
 && rm -rf /var/lib/apt/lists/*

# Dependencies + both Chromium builds: Playwright's (browser-use) and patchright's
# (Scrapling stealth); --with-deps pulls Chromium's OS libraries. A stub package
# keeps this heavy layer cached when only application code changes.
COPY pyproject.toml ./
RUN mkdir agent_tools && touch agent_tools/__init__.py \
 && pip install --root-user-action=ignore . \
 && rm -rf agent_tools
RUN python -m playwright install --with-deps chromium \
 && python -m patchright install chromium \
 && chmod -R a+rX /ms-playwright \
 && rm -rf /var/lib/apt/lists/*

COPY agent_tools ./agent_tools
RUN pip install --root-user-action=ignore --no-deps --force-reinstall .

RUN groupadd --gid 10001 agent && useradd --uid 10001 --gid agent --no-create-home agent
USER agent

EXPOSE 8088

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8088/health', timeout=4).status == 200 else 1)"

CMD ["uvicorn", "--factory", "agent_tools.main:app_factory", "--host", "0.0.0.0", "--port", "8088", "--no-server-header"]
