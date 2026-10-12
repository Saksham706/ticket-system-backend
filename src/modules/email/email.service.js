const env = require("../../config/env");
const repository = require("./email.repository");
const { EmailEvent } = require("./emailEvent.model");
const logger = require("../../utils/logger");

const EMAIL_PROVIDER = (
  process.env.EMAIL_PROVIDER || "APPS_SCRIPT"
).toUpperCase();

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, (character) => {
    const entities = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };

    return entities[character];
  });
}

function getSenderAddress() {
  return (
    env.SMTP_FROM_EMAIL ||
    env.SMTP_USER ||
    process.env.SMTP_FROM_EMAIL ||
    process.env.SMTP_USER ||
    ""
  );
}

function getAppsScriptConfig() {
  const url = process.env.APPS_SCRIPT_URL;
  const apiKey = process.env.EMAIL_API_KEY;

  if (!url || !apiKey) {
    throw new Error(
      "APPS_SCRIPT_URL and EMAIL_API_KEY must be configured",
    );
  }

  return { url, apiKey };
}

async function deliverEmail({
  to,
  subject,
  text,
  html,
}) {
  if (!to || !subject || (!text && !html)) {
    throw new Error(
      "Recipient, subject, and email content are required",
    );
  }

  if (EMAIL_PROVIDER !== "APPS_SCRIPT") {
    throw new Error(
      `Unsupported email provider: ${EMAIL_PROVIDER}`,
    );
  }

  const { url, apiKey } = getAppsScriptConfig();

  let response;

  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain;charset=utf-8",
      },
      body: JSON.stringify({
        apiKey,
        to: Array.isArray(to) ? to.join(",") : to,
        subject,
        text: text || "",
        html: html || "",
      }),
      signal: AbortSignal.timeout(25000),
    });
  } catch (error) {
    throw new Error(
      `Google Apps Script connection failed: ${error.message}`,
    );
  }

  if (!response.ok) {
    throw new Error(
      `Google Apps Script returned HTTP ${response.status}`,
    );
  }

  let result;

  try {
    result = await response.json();
  } catch {
    throw new Error(
      "Google Apps Script returned an invalid JSON response",
    );
  }

  if (!result.success) {
    throw new Error(
      result.message || "Google Apps Script email delivery failed",
    );
  }

  return result;
}

async function sendEmail({
  to,
  subject,
  text,
  html,
  ticketId,
  messageId,
  inReplyTo,
  references,
  replyTo,
}) {
  if (!to || !subject || (!text && !html)) {
    throw new Error(
      "Recipient, subject, and email content are required",
    );
  }

  const from = getSenderAddress();

  if (!from) {
    logger.warn(
      "No sender address configured; using SupportDesk as the sender name",
    );
  }

  let normalizedReferences = [];

  if (Array.isArray(references)) {
    normalizedReferences = references.filter(Boolean);
  } else if (typeof references === "string" && references.trim()) {
    normalizedReferences = references
      .split(/\s+/)
      .filter(Boolean);
  }

  // Preserve email threading metadata for future inbound-email processing.
  if (ticketId && !inReplyTo) {
    const previousEvent = await EmailEvent.findOne({
      ticket: ticketId,
      direction: "outbound",
      messageId: { $type: "string" },
      status: "sent",
    }).sort({ createdAt: -1 });

    if (previousEvent?.messageId) {
      inReplyTo = previousEvent.messageId;

      normalizedReferences = [
        ...new Set([
          ...normalizedReferences,
          previousEvent.messageId,
        ]),
      ];
    }
  }

  const event = await repository.createEmailEvent({
    direction: "outbound",
    messageId: messageId || null,
    ticket: ticketId || null,
    from: from || "SupportDesk",
    to: Array.isArray(to) ? to : [to],
    subject,
    status: "processing",
    metadata: {
      provider: "APPS_SCRIPT",
      inReplyTo: inReplyTo || null,
      references: normalizedReferences,
      replyTo: replyTo || null,
    },
  });

  try {
    // Google Apps Script sends the email over HTTPS.
    // The Apps Script implementation must accept this payload.
    const result = await deliverEmail({
      to,
      subject,
      text,
      html,
    });

    await repository.updateEmailEvent(event._id, {
      status: "sent",
      processedAt: new Date(),
      metadata: {
        provider: "APPS_SCRIPT",
        inReplyTo: inReplyTo || null,
        references: normalizedReferences,
        replyTo: replyTo || null,
        providerResponse: result,
      },
    });

    return {
      eventId: event._id,
      provider: "APPS_SCRIPT",
      accepted: Array.isArray(to) ? to : [to],
      rejected: [],
      message: result.message || "Email accepted for delivery",
    };
  } catch (error) {
    try {
      await repository.updateEmailEvent(event._id, {
        status: "failed",
        error: String(error.message || error).slice(0, 1000),
        processedAt: new Date(),
        metadata: {
          provider: "APPS_SCRIPT",
          inReplyTo: inReplyTo || null,
          references: normalizedReferences,
          replyTo: replyTo || null,
        },
      });
    } catch (loggingError) {
      logger.error("Failed to update email event", {
        eventId: String(event._id),
        error: loggingError.message,
      });
    }

    logger.error("Email delivery failed", {
      eventId: String(event._id),
      ticketId: ticketId ? String(ticketId) : null,
      provider: "APPS_SCRIPT",
      error: error.message,
    });

    throw error;
  }
}

function createTicketEmailHtml({
  title,
  recipientName,
  message,
  ticketNumber,
  ticketSubject,
  status,
}) {
  return `
    <!DOCTYPE html>
    <html>
      <body style="
        margin:0;
        padding:24px;
        background:#f8fafc;
        font-family:Arial,sans-serif;
        color:#1e293b;
      ">
        <div style="
          max-width:600px;
          margin:auto;
          padding:28px;
          background:#ffffff;
          border:1px solid #e2e8f0;
          border-radius:12px;
        ">
          <h2 style="color:#4f46e5;">SupportDesk</h2>

          <h3>${escapeHtml(title)}</h3>

          <p>Hello ${escapeHtml(recipientName || "there")},</p>

          <p>${escapeHtml(message)}</p>

          <div style="
            margin-top:20px;
            padding:16px;
            background:#f8fafc;
            border-radius:8px;
          ">
            <p>
              <strong>Ticket number:</strong>
              ${escapeHtml(ticketNumber || "N/A")}
            </p>

            <p>
              <strong>Subject:</strong>
              ${escapeHtml(ticketSubject || "Support request")}
            </p>

            ${
              status
                ? `
                  <p>
                    <strong>Status:</strong>
                    ${escapeHtml(status)}
                  </p>
                `
                : ""
            }
          </div>

          <p style="
            margin-top:28px;
            color:#64748b;
            font-size:13px;
          ">
            This is an automated notification from SupportDesk.
          </p>
        </div>
      </body>
    </html>
  `;
}

async function sendTicketNotification({
  recipientEmail,
  recipientName,
  event,
  ticket,
  message,
}) {
  if (!recipientEmail) {
    throw new Error(
      "Ticket notification recipient email is required",
    );
  }

  if (!ticket) {
    throw new Error(
      "Ticket information is required for a notification",
    );
  }

  const events = {
    CREATED: {
      title: "Your support ticket has been created",
      subject: "Ticket created",
      message:
        "Your support request has been received. Our team will review it.",
    },

    ASSIGNED: {
      title: "A ticket has been assigned to you",
      subject: "Ticket assigned",
      message:
        "A support ticket has been assigned to you. Please review the request.",
    },

    REASSIGNED: {
      title: "A ticket has been reassigned to you",
      subject: "Ticket reassigned",
      message:
        "A support ticket has been reassigned to you. Please review it.",
    },

    REPLIED: {
      title: "New reply on your support ticket",
      subject: "New ticket reply",
      message:
        "A new public reply has been added to your support ticket.",
    },

    RESOLVED: {
      title: "Your support ticket has been resolved",
      subject: "Ticket resolved",
      message:
        "Your support request has been marked as resolved.",
    },

    CLOSED: {
      title: "Your support ticket has been closed",
      subject: "Ticket closed",
      message:
        "Your support request has been closed.",
    },

    REOPENED: {
      title: "Your support ticket has been reopened",
      subject: "Ticket reopened",
      message:
        "Your support request has been reopened for further assistance.",
    },
  };

  const selectedEvent = events[event];

  if (!selectedEvent) {
    throw new Error(
      `Unsupported ticket notification event: ${event}`,
    );
  }

  const ticketNumber =
    ticket.ticketNumber ||
    String(ticket._id || ticket.id || "");

  const ticketSubject =
    ticket.subject ||
    ticket.title ||
    "Support request";

  const status = ticket.status || "open";

  const messageText = [
    `Hello ${recipientName || "there"},`,
    "",
    selectedEvent.message,
    "",
    `Ticket number: ${ticketNumber}`,
    `Subject: ${ticketSubject}`,
    `Status: ${status}`,
    message ? `Reply: ${message}` : "",
    "",
    "This is an automated notification from SupportDesk.",
  ]
    .filter(Boolean)
    .join("\n");

  const html = createTicketEmailHtml({
    title: selectedEvent.title,
    recipientName,
    message: message
      ? `${selectedEvent.message} Reply: ${message}`
      : selectedEvent.message,
    ticketNumber,
    ticketSubject,
    status,
  });

  return sendEmail({
    to: recipientEmail,
    subject:
      `[${ticketNumber}] ${selectedEvent.subject}: ${ticketSubject}`,
    text: messageText,
    html,
    ticketId: ticket._id || ticket.id,
    replyTo: process.env.INBOUND_EMAIL_ADDRESS || undefined,
  });
}

async function sendOtpNotification({
  recipientEmail,
  otp,
  purpose,
}) {
  const templates = {
    EMAIL_VERIFICATION: {
      subject: "Verify your SupportDesk email",
      title: "Email verification",
    },

    LOGIN: {
      subject: "Your SupportDesk login code",
      title: "Login verification",
    },

    PASSWORD_RESET: {
      subject: "Reset your SupportDesk password",
      title: "Password reset",
    },
  };

  const selectedTemplate = templates[purpose];

  if (!selectedTemplate) {
    throw new Error(
      `Unsupported OTP email purpose: ${purpose}`,
    );
  }

  const text =
    `Your verification code is ${otp}. ` +
    "It expires in 10 minutes.";

  const html = `
    <!DOCTYPE html>
    <html>
      <body style="
        font-family:Arial,sans-serif;
        max-width:520px;
        margin:auto;
        color:#1e293b;
      ">
        <h2 style="color:#4f46e5;">SupportDesk</h2>

        <h3>${escapeHtml(selectedTemplate.title)}</h3>

        <p>Your verification code is:</p>

        <h1 style="letter-spacing:6px;">
          ${escapeHtml(otp)}
        </h1>

        <p>This code expires in 10 minutes.</p>

        <p>
          If you did not request this code, you can ignore this email.
        </p>
      </body>
    </html>
  `;

  return sendEmail({
    to: recipientEmail,
    subject: selectedTemplate.subject,
    text,
    html,
  });
}

async function listEmailEvents(query = {}) {
  const page = Math.max(
    1,
    Number.parseInt(query.page, 10) || 1,
  );

  const limit = Math.min(
    100,
    Math.max(1, Number.parseInt(query.limit, 10) || 20),
  );

  return repository.listEmailEvents({
    page,
    limit,
    ticketId: query.ticketId,
    status: query.status,
    direction: query.direction,
  });
}

module.exports = {
  sendEmail,
  sendTicketNotification,
  sendOtpNotification,
  listEmailEvents,
};