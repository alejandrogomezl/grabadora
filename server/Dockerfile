# Construir desde la raíz del repositorio:  docker compose -f server/docker-compose.yml up -d --build
FROM python:3.12-slim
WORKDIR /srv/grabadora
COPY server/requirements.txt server/
RUN pip install --no-cache-dir -r server/requirements.txt
COPY server/server.py server/
COPY app/ app/
ENV DATA_DIR=/data
VOLUME /data
EXPOSE 8080
WORKDIR /srv/grabadora/server
CMD ["uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8080", "--proxy-headers", "--forwarded-allow-ips", "*"]
