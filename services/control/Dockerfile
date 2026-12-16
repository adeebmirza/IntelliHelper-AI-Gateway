FROM node:22-slim AS console
WORKDIR /console
COPY apps/console/package.json apps/console/package-lock.json ./
RUN npm ci
COPY apps/console/ ./
RUN npm run build

FROM python:3.12-slim
WORKDIR /src
COPY services/control /src/services/control
COPY contracts/snapshot.schema.json /src/contracts/snapshot.schema.json
COPY scripts/generate_models.py /src/scripts/generate_models.py
COPY deploy/prices.seed.json /src/deploy/prices.seed.json
COPY --from=console /console/dist /srv/console
RUN pip install --no-cache-dir "datamodel-code-generator[black,isort]==0.112.0" \
    && python /src/scripts/generate_models.py \
    && pip install --no-cache-dir /src/services/control
ENV IH_PRICES_SEED=/src/deploy/prices.seed.json
ENV IH_SNAPSHOT_SCHEMA=/src/contracts/snapshot.schema.json
ENV IH_CONSOLE_DIST=/srv/console
WORKDIR /src/services/control
EXPOSE 8000
CMD ["python", "-m", "ih_control"]
