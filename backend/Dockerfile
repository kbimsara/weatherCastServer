FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    MODEL_PATH=/app/models/weather_model.joblib \
    DATA_DIR=/app/data \
    WEEKLY_RETRAIN_ENABLED=true \
    AUTO_TRAIN_ON_STARTUP=true

WORKDIR /app

# libgomp1 is required by XGBoost on Debian slim images
RUN apt-get update \
    && apt-get install -y --no-install-recommends libgomp1 curl \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /app/data /app/models

COPY requirements.txt .
RUN pip install --upgrade pip && pip install -r requirements.txt

COPY app ./app
COPY models ./models

EXPOSE 8000

CMD ["sh", "-c", "if [ \"${AUTO_TRAIN_ON_STARTUP:-true}\" = \"true\" ] && [ ! -f \"${MODEL_PATH:-/app/models/weather_model.joblib}\" ]; then python -m app.train --fast --allow-fallback; fi && exec uvicorn app.main:app --host 0.0.0.0 --port 8000 --proxy-headers --forwarded-allow-ips=*"]
