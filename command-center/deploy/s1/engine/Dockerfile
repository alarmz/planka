# Engine API + web image (ADR-0010 §1). Base pinned by digest; Python deps installed only from the hash-locked
# export of uv.lock (pip --require-hashes). Runs as an unprivileged user; no secrets baked in (env at runtime).
FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016
ARG CC_SOURCE_SHA=unknown
LABEL cc.source_sha=$CC_SOURCE_SHA
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PYTHONPATH=/app/engine CC_WEB_DIR=/app/web/dist
COPY deploy/s1/engine/requirements.txt /tmp/requirements.txt
RUN pip install --require-hashes --no-deps -r /tmp/requirements.txt && rm /tmp/requirements.txt \
 && useradd --system --uid 10001 --home-dir /app --shell /usr/sbin/nologin ccengine
COPY --chown=root:root engine/cc_engine /app/engine/cc_engine
COPY --chown=root:root web/dist /app/web/dist
USER 10001
WORKDIR /app
EXPOSE 8000
CMD ["sh", "-c", "python -m cc_engine.db.migrate && exec uvicorn --factory cc_engine.api.app:app_factory --host 0.0.0.0 --port 8000 --no-server-header --log-level info"]
