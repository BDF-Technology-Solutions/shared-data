const { GoogleAuth } = require('google-auth-library');
const { google } = require('googleapis');
const crypto = require('crypto');
const { Client } = require('pg');

const PROJECT_ID = process.env.GCP_PROJECT_ID;
const INSTANCE_NAME = process.env.CLOUD_SQL_INSTANCE;
const SLACK_SIGNING_SECRET = process.env.SLACK_SIGNING_SECRET;
const SCHEDULER_SECRET = process.env.SCHEDULER_SECRET;

const SYSTEM_DATABASES = ['postgres', 'cloudsqladmin', 'template0', 'template1'];

const AVAILABLE_COMMANDS = [
  '`/db-help` — Muestra los comandos disponibles',
  '`/db-status` — Estado actual de la instancia',
  '`/db-start` — Enciende la instancia Cloud SQL',
  '`/db-stop` — Apaga la instancia Cloud SQL',
  '`/db-list` — Lista las bases de datos de la instancia',
  '`/db-pause [nombre]` — Bloquea nuevas conexiones y termina las activas de una DB',
  '`/db-resume [nombre]` — Restaura las conexiones a una DB pausada',
];

// ─────────────────────────────────────────────
// Cloud SQL Admin helpers
// ─────────────────────────────────────────────

async function getSQLAdminClient() {
  const auth = new GoogleAuth({
    scopes: ['https://www.googleapis.com/auth/sqlservice.admin'],
  });
  return google.sqladmin({ version: 'v1', auth });
}

async function startInstance() {
  const sqladmin = await getSQLAdminClient();
  await sqladmin.instances.patch({
    project: PROJECT_ID,
    instance: INSTANCE_NAME,
    requestBody: { settings: { activationPolicy: 'ALWAYS' } },
  });
}

async function stopInstance() {
  const sqladmin = await getSQLAdminClient();
  await sqladmin.instances.patch({
    project: PROJECT_ID,
    instance: INSTANCE_NAME,
    requestBody: { settings: { activationPolicy: 'NEVER' } },
  });
}

async function getInstanceStatus() {
  const sqladmin = await getSQLAdminClient();
  const response = await sqladmin.instances.get({ project: PROJECT_ID, instance: INSTANCE_NAME });
  return response.data.state;
}

async function listDatabases() {
  const sqladmin = await getSQLAdminClient();
  const response = await sqladmin.databases.list({ project: PROJECT_ID, instance: INSTANCE_NAME });
  return (response.data.items || []).filter(db => !SYSTEM_DATABASES.includes(db.name));
}

// ─────────────────────────────────────────────
// PostgreSQL direct connection helpers
// ─────────────────────────────────────────────

async function getDbClient() {
  const client = new Client({
    host: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT || '5432'),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: 'postgres',
    connectionTimeoutMillis: 5000,
  });
  await client.connect();
  return client;
}

async function pauseDatabase(dbName) {
  const client = await getDbClient();
  try {
    await client.query(`REVOKE CONNECT ON DATABASE "${dbName}" FROM PUBLIC`);
    const result = await client.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName]
    );
    return result.rowCount || 0;
  } finally {
    await client.end();
  }
}

async function resumeDatabase(dbName) {
  const client = await getDbClient();
  try {
    await client.query(`GRANT CONNECT ON DATABASE "${dbName}" TO PUBLIC`);
  } finally {
    await client.end();
  }
}

// ─────────────────────────────────────────────
// Slack signature verification
// ─────────────────────────────────────────────

function verifySlackSignature(req) {
  const slackSignature = req.headers['x-slack-signature'];
  const timestamp = req.headers['x-slack-request-timestamp'];
  if (!slackSignature || !timestamp) return false;

  const currentTime = Math.floor(Date.now() / 1000);
  if (Math.abs(currentTime - parseInt(timestamp)) > 60 * 5) return false;

  const sigBaseString = `v0:${timestamp}:${req.rawBody || ''}`;
  const mySignature =
    'v0=' +
    crypto
      .createHmac('sha256', SLACK_SIGNING_SECRET)
      .update(sigBaseString, 'utf8')
      .digest('hex');

  try {
    return crypto.timingSafeEqual(
      Buffer.from(mySignature, 'utf8'),
      Buffer.from(slackSignature, 'utf8')
    );
  } catch {
    return false;
  }
}

// ─────────────────────────────────────────────
// Cloud Function entry point
// ─────────────────────────────────────────────

exports.sqlController = async (req, res) => {

  // ── Cloud Scheduler trigger ──────────────────
  if (req.headers['x-scheduler-secret'] === SCHEDULER_SECRET) {
    const action = req.body?.action;
    try {
      if (action === 'start') {
        await startInstance();
        console.log(`[Scheduler] Instance ${INSTANCE_NAME} started`);
        return res.status(200).json({ message: `Instance ${INSTANCE_NAME} started` });
      }
      if (action === 'stop') {
        await stopInstance();
        console.log(`[Scheduler] Instance ${INSTANCE_NAME} stopped`);
        return res.status(200).json({ message: `Instance ${INSTANCE_NAME} stopped` });
      }
      return res.status(400).json({ error: 'Unknown action. Use "start" or "stop".' });
    } catch (err) {
      console.error(`[Scheduler] Error:`, err.message);
      return res.status(500).json({ error: err.message });
    }
  }

  // ── Slack slash commands ─────────────────────
  if (req.headers['x-slack-signature']) {
    if (!verifySlackSignature(req)) {
      return res.status(401).json({ error: 'Invalid Slack signature' });
    }

    const command = req.body?.command;
    const text = (req.body?.text || '').trim();

    try {
      // /db-help
      if (command === '/db-help') {
        return res.status(200).json({
          response_type: 'ephemeral',
          text: `📖 *Comandos disponibles:*\n${AVAILABLE_COMMANDS.join('\n')}`,
        });
      }

      // /db-start
      if (command === '/db-start') {
        await startInstance();
        return res.status(200).json({
          response_type: 'in_channel',
          text: `✅ *Database started* — Instance \`${INSTANCE_NAME}\` is now running.`,
        });
      }

      // /db-stop
      if (command === '/db-stop') {
        await stopInstance();
        return res.status(200).json({
          response_type: 'in_channel',
          text: `🛑 *Database stopped* — Instance \`${INSTANCE_NAME}\` has been shut down.`,
        });
      }

      // /db-status
      if (command === '/db-status') {
        const status = await getInstanceStatus();
        const statusMap = {
          RUNNABLE:       { emoji: '🟢', label: 'Encendida' },
          SUSPENDED:      { emoji: '🔴', label: 'Apagada' },
          PENDING_CREATE: { emoji: '🟡', label: 'Creándose...' },
          MAINTENANCE:    { emoji: '🟠', label: 'En mantenimiento' },
          FAILED:         { emoji: '❌', label: 'Error' },
        };
        const { emoji, label } = statusMap[status] || { emoji: '⚪', label: status };
        return res.status(200).json({
          response_type: 'in_channel',
          text: `${emoji} *Base de datos ${label}* — Instancia: \`${INSTANCE_NAME}\``,
        });
      }

      // /db-list
      if (command === '/db-list') {
        const databases = await listDatabases();
        const dbList = databases.map(db => `• \`${db.name}\``).join('\n');
        return res.status(200).json({
          response_type: 'in_channel',
          text: `📦 *Bases de datos en \`${INSTANCE_NAME}\`:*\n${dbList || '_No se encontraron bases de datos._'}`,
        });
      }

      // /db-pause [nombre]
      if (command === '/db-pause') {
        if (!text) {
          return res.status(200).json({
            response_type: 'ephemeral',
            text: '⚠️ Especificá el nombre de la base de datos: `/db-pause nombre-db`',
          });
        }
        if (SYSTEM_DATABASES.includes(text)) {
          return res.status(200).json({
            response_type: 'ephemeral',
            text: `⛔ No se puede pausar la base de datos del sistema \`${text}\`.`,
          });
        }
        const terminated = await pauseDatabase(text);
        return res.status(200).json({
          response_type: 'in_channel',
          text: `⏸️ *Database pausada:* \`${text}\` — ${terminated} conexión(es) terminada(s). Nuevas conexiones bloqueadas.`,
        });
      }

      // /db-resume [nombre]
      if (command === '/db-resume') {
        if (!text) {
          return res.status(200).json({
            response_type: 'ephemeral',
            text: '⚠️ Especificá el nombre de la base de datos: `/db-resume nombre-db`',
          });
        }
        await resumeDatabase(text);
        return res.status(200).json({
          response_type: 'in_channel',
          text: `▶️ *Database resumida:* \`${text}\` — Conexiones restauradas.`,
        });
      }

      return res.status(200).json({
        response_type: 'ephemeral',
        text: `❓ Comando desconocido. Usá \`/db-help\` para ver los comandos disponibles.`,
      });

    } catch (err) {
      console.error(`[Slack] Error handling command ${command}:`, err.message);
      return res.status(200).json({
        response_type: 'ephemeral',
        text: `❌ Error: ${err.message}`,
      });
    }
  }

  return res.status(400).json({ error: 'Unknown request source' });
};
