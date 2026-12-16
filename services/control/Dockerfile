FROM python:3.12-slim
WORKDIR /app
COPY services/control /app
RUN pip install --no-cache-dir .
EXPOSE 8000
CMD ["python", "-m", "ih_control"]
