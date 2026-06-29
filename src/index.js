const { GoogleAuth } = require('google-auth-library');
const { google } = require('googleapis');
const crypto = require('crypto');

const PROJECT_ID = process.env.GCP_PROJECT_ID;
const INSTANCE_NAME = process.env.CLOUD_SQL_INSTANCE;
const SLACK_SIGNING_SECRET = process.env.SLACK_SIGNING_SECRET;
const SCHEDULER_SECRET = process.env.SCHEDULER_SECRET;

// ─────────────────────────────────────────────
// Cloud SQL helpers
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
    requestBody: {
      settings: { activationPolicy: 'ALWAYS' },
    },
  });
}

async function stopInstance() {
  const sqladmin = await getSQLAdminClient();
  await sqladmin.instances.patch({
    project: PROJECT_ID,
    instance: INSTANCE_NAME,
    requestBody: {
      settings: { activationPolicy: 'NEVER' },
    },
  });
}

async function getInstanceStatus() {
  const sqladmin = await getSQLAdminClient();
  const response = await sqladmin.instances.get({
    project: PROJECT_ID,
    instance: INSTANCE_NAME,
  });
  return response.data.state; // RUNNABLE | SUSPENDED | PENDING_CREATE etc.
}

// ─────────────────────────────────────────────
// Slack signature verification
// ─────────────────────────────────────────────

function verifySlackSignature(req) {
  const slackSignature = req.headers['x-slack-signature'];
  const timestamp = req.headers['x-slack-request-timestamp'];

  if (!slackSignature || !timestamp) return false;

  // Prevent replay attacks (5 min window)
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
    const action = req.body?.action; // 'start' | 'stop'
    try {
      if (action === 'start') {
        await startInstance();
        console.log(`[Scheduler] Instance ${INSTANCE_NAME} started`);
        return res.status(200).json({ message: `Instance ${INSTANCE_NAME} started` });
      } else if (action === 'stop') {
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

    try {
      if (command === '/db-start') {
        await startInstance();
        return res.status(200).json({
          response_type: 'in_channel',
          text: `✅ *Database started* — Instance \`${INSTANCE_NAME}\` is now running.`,
        });
      } else if (command === '/db-stop') {
        await stopInstance();
        return res.status(200).json({
          response_type: 'in_channel',
          text: `🛑 *Database stopped* — Instance \`${INSTANCE_NAME}\` has been shut down.`,
        });
      } else if (command === '/db-status') {
        const status = await getInstanceStatus();
        const emoji = status === 'RUNNABLE' ? '🟢' : '🔴';
        return res.status(200).json({
          response_type: 'in_channel',
          text: `${emoji} *Database status:* \`${status}\` — Instance: \`${INSTANCE_NAME}\``,
        });
      }

      return res.status(200).json({
        response_type: 'ephemeral',
        text: `❓ Unknown command. Available: \`/db-start\`, \`/db-stop\`, \`/db-status\``,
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
