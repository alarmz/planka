# Engine API + web image (ADR-0010 §1). Base pinned by digest; Python deps installed only from the hash-locked
# export of uv.lock (pip --require-hashes). Runs as an unprivileged user; no secrets baked in (env at runtime).
FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016
ARG CC_SOURCE_SHA=unknown
LABEL cc.source_sha=$CC_SOURCE_SHA
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PYTHONPATH=/app/engine CC_WEB_DIR=/app/web/dist
COPY deploy/s1/engine/requirements.txt /tmp/requirements.txt
# ADR-0013 §1: git for the local Git broker, version pinned (a changed archive fails the build instead of upgrading silently)
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends git=1:2.47.3-0+deb13u1 \
 && rm -rf /var/lib/apt/lists/*
RUN pip install --require-hashes --no-deps -r /tmp/requirements.txt && rm /tmp/requirements.txt \
 && useradd --system --uid 10001 --home-dir /app --shell /usr/sbin/nologin ccengine \
 && mkdir -p /data/attachments /data/git && chown -R 10001:10001 /data && chmod 700 /data/attachments /data/git
COPY --chown=root:root engine/cc_engine /app/engine/cc_engine
COPY --chown=root:root web/dist /app/web/dist
# ADR-0012 §2: synthetic fixture conversation of the fake-profile discussion agent (used only when CC_SPEC_AGENT=fixture)
COPY --chown=root:root tests/fixtures/spec_conversation /app/fixtures/spec_conversation
# Read-only for the runtime user regardless of the build host umask (S3 RED run d687bd50 served 0600 assets).
# ADR-0025 §2.4: the accepted ADRs, the only repository documents an administrator may archive to Notion
COPY --chown=root:root docs/adr/ADR-*.md /app/docs/adr/
RUN chmod -R a+rX,go-w /app/engine /app/web/dist /app/fixtures /app/docs
USER 10001
WORKDIR /app
EXPOSE 8000
CMD ["sh", "-c", "python -m cc_engine.db.migrate && exec uvicorn --factory cc_engine.api.app:app_factory --host 0.0.0.0 --port 8000 --no-server-header --log-level info"]
