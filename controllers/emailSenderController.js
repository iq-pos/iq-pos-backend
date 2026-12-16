/**
 * Email Sender Controller — Gmail API OAuth 2.0 Management & PDF Report Delivery
 */

const db = require('../config/db');
const cryptoUtil = require('../utils/cryptoUtil');
const nodemailer = require('nodemailer');
const MailComposer = require('nodemailer/lib/mail-composer');
const https = require('https');
const path = require('path');

/**
 * Helper: Refreshes Google OAuth2 access token using client credentials and refresh token.
 */
async function refreshAccessToken(clientId, clientSecret, refreshToken) {
  const postData = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  }).toString();

  return new Promise((resolve, reject) => {
    const req = https.request('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(postData),
      },
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (parsed.error) {
            reject(new Error(parsed.error_description || parsed.error));
          } else if (parsed.access_token) {
            resolve(parsed.access_token);
          } else {
            reject(new Error('No access_token returned by Google OAuth'));
          }
        } catch (e) {
          reject(new Error('Failed to parse Google OAuth token response: ' + data));
        }
      });
    });
    req.on('error', reject);
    req.write(postData);
    req.end();
  });
}

/**
 * Helper: Sends an email with optional attachments using the official Gmail REST API.
 * This avoids SMTP XOAUTH2 authentication issues (535 BadCredentials) since Google's
 * gmail.send scope is natively supported by the REST API endpoint.
 */
async function sendViaGmailRest({ clientId, clientSecret, refreshToken, from, to, subject, text, attachments = [] }) {
  const accessToken = await refreshAccessToken(clientId, clientSecret, refreshToken);

  const mail = new MailComposer({
    from,
    to,
    subject,
    text,
    attachments,
  });

  const messageBuffer = await mail.compile().build();
  const raw = messageBuffer.toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

  const payload = JSON.stringify({ raw });

  return new Promise((resolve, reject) => {
    const req = https.request('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(parsed);
          } else {
            reject(new Error(parsed.error?.message || `Failed to send email via Gmail API (${res.statusCode})`));
          }
        } catch (e) {
          reject(new Error(`Gmail API response error: ${data}`));
        }
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

/**
 * Helper to get the canonical OAuth callback URL
 */
function getCallbackUrl(req) {
  const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.get('host') || 'localhost:5000';
  return `${protocol}://${host}/api/superadmin/email-settings/oauth/callback`;
}

/**
 * GET /api/superadmin/email-settings
 * Returns list of all registered businesses along with their email sender configuration.
 * Safely masks client secret and tokens (never exposed).
 */
async function getAllEmailConfigs(req, res) {
  try {
    const businessesQuery = `
      SELECT
        b.business_id,
        COALESCE(NULLIF(b.company_name, ''), b.owner_name, b.business_id) AS business_name,
        COALESCE(NULLIF(b.industry, ''), 'Hospitality') AS business_type,
        COALESCE(NULLIF(b.owner_name, ''), MAX(u.username), 'Owner') AS owner_name,
        b.email AS business_contact_email,
        COALESCE(b.status, 'Active') AS business_status,
        MAX(e.id) AS email_sender_id,
        MAX(e.sender_email) AS sender_email,
        MAX(e.client_id) AS client_id,
        MAX(CASE WHEN e.client_secret_encrypted IS NOT NULL AND TRIM(e.client_secret_encrypted) != '' THEN 1 ELSE 0 END) AS client_secret_configured,
        MAX(CASE WHEN e.refresh_token_encrypted IS NOT NULL AND TRIM(e.refresh_token_encrypted) != '' THEN 1 ELSE 0 END) AS refresh_token_configured,
        COALESCE(MAX(e.is_connected), 0) AS is_connected,
        COALESCE(MAX(e.status), 'Inactive') AS sender_status,
        MAX(e.last_tested_at) AS last_tested_at,
        MAX(e.updated_at) AS updated_at
      FROM businesses b
      LEFT JOIN users u ON u.business_id = b.business_id AND u.role = 'Admin'
      LEFT JOIN email_senders e ON e.business_id = b.business_id COLLATE utf8mb4_unicode_ci
      GROUP BY b.id
      ORDER BY b.created_at DESC
    `;

    const userFallbackQuery = `
      SELECT
        u.business_id,
        MAX(COALESCE(NULLIF(u.company_name, ''), u.username)) AS business_name,
        MAX(COALESCE(NULLIF(u.industry, ''), 'Hospitality')) AS business_type,
        MAX(COALESCE(NULLIF(u.owner_name, ''), u.username)) AS owner_name,
        MAX(u.email) AS business_contact_email,
        'Active' AS business_status,
        MAX(e.id) AS email_sender_id,
        MAX(e.sender_email) AS sender_email,
        MAX(e.client_id) AS client_id,
        MAX(CASE WHEN e.client_secret_encrypted IS NOT NULL AND TRIM(e.client_secret_encrypted) != '' THEN 1 ELSE 0 END) AS client_secret_configured,
        MAX(CASE WHEN e.refresh_token_encrypted IS NOT NULL AND TRIM(e.refresh_token_encrypted) != '' THEN 1 ELSE 0 END) AS refresh_token_configured,
        COALESCE(MAX(e.is_connected), 0) AS is_connected,
        COALESCE(MAX(e.status), 'Inactive') AS sender_status,
        MAX(e.last_tested_at) AS last_tested_at,
        MAX(e.updated_at) AS updated_at
      FROM users u
      LEFT JOIN email_senders e ON e.business_id = u.business_id COLLATE utf8mb4_unicode_ci
      WHERE u.role = 'Admin' OR u.company_name IS NOT NULL
      GROUP BY u.business_id
      ORDER BY MAX(u.created_at) DESC
    `;

    let rows;
    try {
      [rows] = await db.query(businessesQuery);
    } catch (_) {
      [rows] = await db.query(userFallbackQuery);
    }

    const settings = rows.map((row) => {
      const isConfigured = Boolean(row.sender_email && row.client_id);
      const isConnected = Boolean(row.is_connected && row.refresh_token_configured);

      let status = 'Unconfigured';
      if (isConnected) {
        status = 'Connected';
      } else if (isConfigured) {
        status = 'Pending OAuth';
      }

      return {
        business_id: row.business_id,
        business_name: row.business_name,
        business_type: row.business_type,
        owner_name: row.owner_name,
        business_contact_email: row.business_contact_email,
        business_status: row.business_status,
        sender_email: row.sender_email || '',
        client_id: row.client_id || '',
        client_id_configured: Boolean(row.client_id),
        client_secret_configured: Boolean(row.client_secret_configured),
        is_connected: isConnected,
        status: status,
        last_tested_at: row.last_tested_at,
        updated_at: row.updated_at,
      };
    });

    return res.status(200).json({
      success: true,
      count: settings.length,
      settings,
    });
  } catch (error) {
    console.error('getAllEmailConfigs error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve business email configurations.',
    });
  }
}

/**
 * GET /api/superadmin/email-settings/:business_id
 * Returns sanitized configuration status for a business.
 * NEVER returns the client secret or refresh token.
 */
async function getEmailConfig(req, res) {
  try {
    const businessId = String(req.params.business_id || '').trim();
    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'business_id is required.',
      });
    }

    const [rows] = await db.query(
      `SELECT business_id, sender_email, client_id,
              client_secret_encrypted, refresh_token_encrypted,
              is_connected, status, last_tested_at
       FROM email_senders
       WHERE business_id = ?
       LIMIT 1`,
      [businessId]
    );

    if (rows.length === 0) {
      return res.status(200).json({
        success: true,
        configured: false,
        settings: {
          business_id: businessId,
          sender_email: '',
          client_id: '',
          client_id_configured: false,
          client_secret_configured: false,
          is_connected: false,
          status: 'Inactive',
          last_tested_at: null,
        },
      });
    }

    const row = rows[0];
    const hasSecret = Boolean(row.client_secret_encrypted && row.client_secret_encrypted.trim().length > 0);
    const hasRefresh = Boolean(row.refresh_token_encrypted && row.refresh_token_encrypted.trim().length > 0);

    return res.status(200).json({
      success: true,
      configured: true,
      settings: {
        business_id: row.business_id,
        sender_email: row.sender_email || '',
        client_id: row.client_id || '',
        client_id_configured: Boolean(row.client_id),
        client_secret_configured: hasSecret,
        is_connected: Boolean(row.is_connected && hasRefresh),
        status: row.status || 'Active',
        last_tested_at: row.last_tested_at,
      },
    });
  } catch (error) {
    console.error('getEmailConfig error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve email configuration.',
    });
  }
}

/**
 * POST /api/superadmin/email-settings
 * Saves or updates Gmail OAuth2 client details for a business.
 * Encrypts client_secret with AES-256-GCM.
 */
async function saveEmailConfig(req, res) {
  try {
    const { business_id, sender_email, client_id, client_secret } = req.body;

    const cleanBizId = String(business_id || '').trim();
    const cleanSender = String(sender_email || '').trim().toLowerCase();
    const cleanClientId = String(client_id || '').trim();
    const cleanSecret = String(client_secret || '').trim();

    if (!cleanBizId) {
      return res.status(400).json({ success: false, message: 'business_id is required.' });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!cleanSender || !emailRegex.test(cleanSender)) {
      return res.status(400).json({ success: false, message: 'A valid Sender Gmail address is required.' });
    }

    if (!cleanClientId) {
      return res.status(400).json({ success: false, message: 'Google Client ID is required.' });
    }

    // Check existing record
    const [existing] = await db.query(
      `SELECT id, client_secret_encrypted FROM email_senders WHERE business_id = ? LIMIT 1`,
      [cleanBizId]
    );

    if (existing.length > 0) {
      // Record exists — update
      if (cleanSecret) {
        const encryptedSecret = cryptoUtil.encrypt(cleanSecret);
        await db.query(
          `UPDATE email_senders
           SET sender_email = ?, client_id = ?, client_secret_encrypted = ?, status = 'Active'
           WHERE business_id = ?`,
          [cleanSender, cleanClientId, encryptedSecret, cleanBizId]
        );
      } else {
        await db.query(
          `UPDATE email_senders
           SET sender_email = ?, client_id = ?, status = 'Active'
           WHERE business_id = ?`,
          [cleanSender, cleanClientId, cleanBizId]
        );
      }
    } else {
      // New record — secret is mandatory
      if (!cleanSecret) {
        return res.status(400).json({
          success: false,
          message: 'Google Client Secret is required for new configurations.',
        });
      }
      const encryptedSecret = cryptoUtil.encrypt(cleanSecret);
      await db.query(
        `INSERT INTO email_senders
           (business_id, sender_email, client_id, client_secret_encrypted, status)
         VALUES (?, ?, ?, ?, 'Active')`,
        [cleanBizId, cleanSender, cleanClientId, encryptedSecret]
      );
    }

    return res.status(200).json({
      success: true,
      message: 'Email credentials saved successfully! You can now click "Connect Gmail" to authorize.',
    });
  } catch (error) {
    console.error('saveEmailConfig error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to save email configuration.',
    });
  }
}

/**
 * GET /api/superadmin/email-settings/oauth/connect?business_id=...
 * Redirects user to Google OAuth 2.0 consent screen with offline access.
 */
async function initiateOAuth(req, res) {
  try {
    const businessId = String(req.query.business_id || '').trim();
    if (!businessId) {
      return res.status(400).send('business_id query parameter is required.');
    }

    const [rows] = await db.query(
      `SELECT client_id, sender_email FROM email_senders WHERE business_id = ? LIMIT 1`,
      [businessId]
    );

    if (rows.length === 0 || !rows[0].client_id) {
      return res.status(400).send('Please enter and save Google Client ID before connecting.');
    }

    const clientId = rows[0].client_id;
    const callbackUrl = getCallbackUrl(req);
    const scope = encodeURIComponent('https://www.googleapis.com/auth/gmail.send');
    const state = encodeURIComponent(JSON.stringify({ business_id: businessId }));

    const authUrl =
      `https://accounts.google.com/o/oauth2/v2/auth?` +
      `client_id=${encodeURIComponent(clientId)}&` +
      `redirect_uri=${encodeURIComponent(callbackUrl)}&` +
      `response_type=code&` +
      `scope=${scope}&` +
      `access_type=offline&` +
      `prompt=consent&` +
      `state=${state}`;

    return res.redirect(authUrl);
  } catch (error) {
    console.error('initiateOAuth error:', error);
    return res.status(500).send('Internal server error while initiating Google OAuth.');
  }
}

/**
 * GET /api/superadmin/email-settings/oauth/callback
 * Handles Google OAuth redirect, exchanges code for refresh token, encrypts and stores it.
 */
async function handleOAuthCallback(req, res) {
  try {
    const { code, state, error } = req.query;

    if (error) {
      return res.status(400).send(`
        <html>
          <body style="font-family:sans-serif;background:#0b0f19;color:#f87171;padding:40px;text-align:center;">
            <h2>Google Authorization Failed</h2>
            <p>${String(error)}</p>
          </body>
        </html>
      `);
    }

    if (!code || !state) {
      return res.status(400).send('Missing code or state parameter from Google OAuth.');
    }

    let parsedState = {};
    try {
      parsedState = JSON.parse(decodeURIComponent(state));
    } catch (_) {
      return res.status(400).send('Invalid OAuth state parameter.');
    }

    const businessId = parsedState.business_id;
    if (!businessId) {
      return res.status(400).send('No business_id found in OAuth state.');
    }

    // Retrieve business's client details
    const [rows] = await db.query(
      `SELECT client_id, client_secret_encrypted FROM email_senders WHERE business_id = ? LIMIT 1`,
      [businessId]
    );

    if (rows.length === 0) {
      return res.status(404).send('Business email configuration not found.');
    }

    const clientId = rows[0].client_id;
    const clientSecret = cryptoUtil.decrypt(rows[0].client_secret_encrypted);
    const callbackUrl = getCallbackUrl(req);

    // Exchange authorization code for tokens
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        code: String(code),
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: callbackUrl,
        grant_type: 'authorization_code',
      }),
    });

    const tokens = await tokenResponse.json();

    if (!tokenResponse.ok || !tokens.refresh_token) {
      console.error('Google token exchange error:', tokens);
      const errMsg = tokens.error_description || tokens.error || 'No refresh_token returned by Google.';
      return res.status(400).send(`
        <html>
          <body style="font-family:sans-serif;background:#0b0f19;color:#f87171;padding:40px;text-align:center;">
            <h2>Google Token Exchange Failed</h2>
            <p>${errMsg}</p>
            <p style="color:#94a3b8;font-size:13px;">Make sure "prompt=consent" and "access_type=offline" are used.</p>
          </body>
        </html>
      `);
    }

    // Encrypt refresh token
    const encryptedRefreshToken = cryptoUtil.encrypt(tokens.refresh_token);

    // Update database
    await db.query(
      `UPDATE email_senders
       SET refresh_token_encrypted = ?, is_connected = 1, status = 'Active'
       WHERE business_id = ?`,
      [encryptedRefreshToken, businessId]
    );

    return res.status(200).send(`
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <title>Gmail Connected Successfully</title>
        <style>
          body {
            font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
            background: #0b0f19;
            color: #f8fafc;
            display: flex;
            align-items: center;
            justify-content: center;
            height: 100vh;
            margin: 0;
          }
          .card {
            background: #131b2e;
            border: 1px solid #23304a;
            border-radius: 16px;
            padding: 40px;
            text-align: center;
            max-width: 420px;
            box-shadow: 0 20px 40px rgba(0,0,0,0.6);
          }
          .icon {
            width: 60px;
            height: 60px;
            background: rgba(16, 185, 129, 0.15);
            color: #10b981;
            border-radius: 50%;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            font-size: 32px;
            margin-bottom: 20px;
          }
          h2 { margin: 0 0 10px 0; font-size: 22px; color: #f8fafc; }
          p { color: #94a3b8; font-size: 14px; line-height: 1.6; margin: 0 0 20px 0; }
          .badge {
            display: inline-block;
            background: rgba(16, 185, 129, 0.2);
            color: #34d399;
            font-size: 12px;
            font-weight: 700;
            padding: 4px 12px;
            border-radius: 12px;
            text-transform: uppercase;
          }
        </style>
      </head>
      <body>
        <div class="card">
          <div class="icon">✓</div>
          <h2>Gmail Connected Successfully!</h2>
          <p>Your Gmail account has been securely authorized to deliver IQ POS PDF reports for Business <strong>${businessId}</strong>.</p>
          <span class="badge">Connection Active</span>
        </div>
        <script>
          try {
            if (window.opener && !window.opener.closed) {
              window.opener.postMessage({
                type: 'GMAIL_CONNECTED',
                business_id: '${businessId}'
              }, '*');
            }
          } catch (_) {}
          setTimeout(() => {
            if (window.opener && !window.opener.closed) {
              window.close();
            } else {
              window.location.href = '/superadmin/email-settings#edit?id=${businessId}&connected=1';
            }
          }, 1800);
        </script>
      </body>
      </html>
    `);
  } catch (error) {
    console.error('handleOAuthCallback error:', error);
    return res.status(500).send('Internal server error handling OAuth callback.');
  }
}

/**
 * POST /api/superadmin/email-settings/test
 * Sends a test email to verify Gmail OAuth connectivity.
 */
async function testEmailConfig(req, res) {
  try {
    const { business_id, test_recipient } = req.body;
    const cleanBizId = String(business_id || '').trim();

    if (!cleanBizId) {
      return res.status(400).json({ success: false, message: 'business_id is required.' });
    }

    const [rows] = await db.query(
      `SELECT sender_email, client_id, client_secret_encrypted, refresh_token_encrypted, is_connected
       FROM email_senders
       WHERE business_id = ?
       LIMIT 1`,
      [cleanBizId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'No email configuration found for this business.' });
    }

    const row = rows[0];
    if (!row.is_connected || !row.refresh_token_encrypted) {
      return res.status(400).json({
        success: false,
        message: 'Gmail is not connected. Please click "Connect Gmail" first.',
      });
    }

    const clientSecret = cryptoUtil.decrypt(row.client_secret_encrypted);
    const refreshToken = cryptoUtil.decrypt(row.refresh_token_encrypted);
    const recipient = String(test_recipient || row.sender_email).trim();

    await sendViaGmailRest({
      clientId: row.client_id,
      clientSecret,
      refreshToken,
      from: `"IQ POS Reports" <${row.sender_email}>`,
      to: recipient,
      subject: `IQ POS Test Email — Business ${cleanBizId}`,
      text: `Hello,\n\nThis is a verification email from IQ POS platform confirming that your Gmail API OAuth 2.0 integration for Business ${cleanBizId} is working properly.\n\nTimestamp: ${new Date().toISOString()}\n\nBest regards,\nIQ POS Team`,
    });

    await db.query(`UPDATE email_senders SET last_tested_at = NOW() WHERE business_id = ?`, [cleanBizId]);

    return res.status(200).json({
      success: true,
      message: `Test email sent successfully to ${recipient}!`,
    });
  } catch (error) {
    console.error('testEmailConfig error:', error);
    return res.status(500).json({
      success: false,
      message: `Failed to send test email: ${error.message}`,
    });
  }
}

/**
 * POST /api/reports/send-email
 * Sends a PDF report to the configured recipient via Gmail OAuth2.
 * Enforces strict tenant security and file validation.
 */
async function sendReportEmail(req, res) {
  try {
    // 1. Tenant Security Verification
    const requestedBusinessId = String(req.body.business_id || (req.user && req.user.business_id) || '').trim();
    if (!requestedBusinessId) {
      return res.status(400).json({
        success: false,
        message: 'business_id is required.',
      });
    }

    // Reject if caller is not Super Admin and does not belong to the target business
    if (req.user && req.user.role !== 'superadmin' && req.user.business_id && String(req.user.business_id) !== requestedBusinessId) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: You do not have authorization to send reports for this business.',
      });
    }

    // 2. Recipient Email Validation
    const recipientEmail = String(req.body.recipient_email || '').trim().toLowerCase();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!recipientEmail || !emailRegex.test(recipientEmail)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid recipient email address format.',
      });
    }

    // 3. File Validation (PDF only, max 15MB, magic bytes)
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({
        success: false,
        message: 'PDF report file is required.',
      });
    }

    const file = req.file;

    // Check size limit: 15MB
    if (file.size > 15 * 1024 * 1024) {
      return res.status(400).json({
        success: false,
        message: 'File size exceeds maximum allowed limit of 15MB.',
      });
    }

    // Check extension
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (ext !== '.pdf') {
      return res.status(400).json({
        success: false,
        message: 'Invalid file extension. Only .pdf files are permitted.',
      });
    }

    // Check MIME type
    if (file.mimetype !== 'application/pdf') {
      return res.status(400).json({
        success: false,
        message: 'Invalid file MIME type. Expected application/pdf.',
      });
    }

    // Check magic bytes (%PDF-)
    if (file.buffer.length < 5) {
      return res.status(400).json({
        success: false,
        message: 'File is too short to be a valid PDF.',
      });
    }

    const magicBytes = file.buffer.slice(0, 5).toString('ascii');
    if (!magicBytes.startsWith('%PDF-')) {
      return res.status(400).json({
        success: false,
        message: 'Corrupted or invalid PDF file header.',
      });
    }

    // 4. Safe Filename Sanitization
    const rawName = path.basename(file.originalname || 'analytics_report.pdf');
    const safeFilename = rawName.replace(/[^a-zA-Z0-9._-]/g, '_');

    // 5. Retrieve Business Email Configuration
    const [rows] = await db.query(
      `SELECT sender_email, client_id, client_secret_encrypted, refresh_token_encrypted, is_connected
       FROM email_senders
       WHERE business_id = ? AND status = 'Active'
       LIMIT 1`,
      [requestedBusinessId]
    );

    if (rows.length === 0 || !rows[0].is_connected || !rows[0].refresh_token_encrypted) {
      return res.status(400).json({
        success: false,
        message: 'Gmail sender account is not connected for this business. Please contact Super Admin.',
      });
    }

    const config = rows[0];
    const clientSecret = cryptoUtil.decrypt(config.client_secret_encrypted);
    const refreshToken = cryptoUtil.decrypt(config.refresh_token_encrypted);

    // 6. Send Email with PDF attachment via official Gmail REST API
    const locName = req.location?.name || (req.locationScope === 'all' ? 'All Locations' : null);
    const subject = req.body.subject || `IQ POS Document — ${safeFilename}`;
    const mailText = req.body.message || req.body.text ||
      `Hello,\n\n` +
      `Please find attached your IQ POS document (${safeFilename}).\n\n` +
      `Business ID: ${requestedBusinessId}\n` +
      (locName ? `Location: ${locName}\n` : '') +
      `Delivery Date: ${new Date().toLocaleString()}\n\n` +
      `Best regards,\nIQ POS System`;

    await sendViaGmailRest({
      clientId: config.client_id,
      clientSecret,
      refreshToken,
      from: `"IQ POS" <${config.sender_email}>`,
      to: recipientEmail,
      subject,
      text: mailText,
      attachments: [
        {
          filename: safeFilename,
          content: file.buffer,
          contentType: 'application/pdf',
        },
      ],
    });

    return res.status(200).json({
      success: true,
      message: `Report successfully sent to ${recipientEmail}!`,
    });
  } catch (error) {
    console.error('sendReportEmail error:', error);
    return res.status(500).json({
      success: false,
      message: `Failed to send report email: ${error.message}`,
    });
  }
}

module.exports = {
  getAllEmailConfigs,
  getEmailConfig,
  saveEmailConfig,
  initiateOAuth,
  handleOAuthCallback,
  testEmailConfig,
  sendReportEmail,
};
