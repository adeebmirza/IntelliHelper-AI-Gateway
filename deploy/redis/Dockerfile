FROM redis:7
USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*
COPY deploy/redis/entrypoint.sh /usr/local/bin/ih-redis-entrypoint.sh
RUN chmod 755 /usr/local/bin/ih-redis-entrypoint.sh
ENTRYPOINT ["ih-redis-entrypoint.sh"]
