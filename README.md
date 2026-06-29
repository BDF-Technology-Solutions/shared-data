# shared-data-infra

GCP shared infrastructure: Cloud SQL auto-scheduler and Slack controls for BDF Technology Solutions.

## Features

- ⏰ **Auto start/stop** de la instancia Cloud SQL via Cloud Scheduler (9am–10pm)
- 💬 **Slack slash commands** para control manual
- 🔒 Verificación de firma para requests de Slack

## Slash Commands

| Comando | Descripción |
|---|---|
| `/db-start` | Enciende la instancia Cloud SQL |
| `/db-stop` | Apaga la instancia Cloud SQL |
| `/db-status` | Muestra el estado actual |

## Setup

### 1. Variables de entorno
```bash
cp .env.example .env
# Completar los valores en .env
```

### 2. GitHub Secrets necesarios

| Secret | Descripción |
|---|---|
| `GOOGLE_APPLICATION_CREDENTIALS` | Contenido del SA JSON de shared-data-p |
| `GCP_PROJECT_ID` | `shared-data-p` |
| `GCP_REGION` | Región de la Cloud Function |
| `CLOUD_SQL_INSTANCE` | Nombre de la instancia Cloud SQL |
| `SCHEDULER_SECRET` | Secret compartido con Cloud Scheduler |
| `SLACK_SIGNING_SECRET` | Signing secret de la Slack App |
| `SLACK_BOT_TOKEN` | Bot token de la Slack App |

### 3. Cloud Scheduler jobs

Crear dos jobs en GCP Console → Cloud Scheduler:

**Encender (9am, lunes a viernes):**
```
Target: HTTP
URL: https://<REGION>-<PROJECT>.cloudfunctions.net/sql-controller
Method: POST
Body: {"action": "start"}
Header: x-scheduler-secret: <SCHEDULER_SECRET>
Cron: 0 9 * * 1-5
Timezone: America/Argentina/Buenos_Aires
```

**Apagar (10pm, todos los días):**
```
Target: HTTP
URL: https://<REGION>-<PROJECT>.cloudfunctions.net/sql-controller
Method: POST
Body: {"action": "stop"}
Header: x-scheduler-secret: <SCHEDULER_SECRET>
Cron: 0 22 * * *
Timezone: America/Argentina/Buenos_Aires
```

### 4. Slack App

1. Ir a [api.slack.com/apps](https://api.slack.com/apps) → Create New App
2. **Slash Commands** → crear `/db-start`, `/db-stop`, `/db-status`
   - Request URL: `https://<REGION>-<PROJECT>.cloudfunctions.net/sql-controller`
3. **Basic Information** → copiar *Signing Secret* → `SLACK_SIGNING_SECRET`
4. **OAuth & Permissions** → instalar en workspace → copiar *Bot Token* → `SLACK_BOT_TOKEN`
