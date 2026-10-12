const EMAIL_PROVIDER = (
  process.env.EMAIL_PROVIDER || "APPS_SCRIPT"
).toUpperCase();

async function sendViaAppsScript({
  to,
  subject,
  text,
  html,
}) {
  const scriptUrl = process.env.APPS_SCRIPT_URL;
  const apiKey = process.env.EMAIL_API_KEY;

  if (!scriptUrl || !apiKey) {
    throw new Error(
      "Google Apps Script email configuration is incomplete",
    );
  }

  let response;

  try {
    response = await fetch(scriptUrl, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain;charset=utf-8",
      },
      body: JSON.stringify({
        apiKey,
        to,
        subject,
        text,
        html,
      }),
      signal: AbortSignal.timeout(25000),
    });
  } catch (error) {
    throw new Error(
      `Unable to contact the email service: ${error.message}`,
    );
  }

  if (!response.ok) {
    throw new Error(
      `Email service returned HTTP ${response.status}`,
    );
  }

  let result;

  try {
    result = await response.json();
  } catch {
    throw new Error(
      "Email service returned an invalid response",
    );
  }

  if (!result.success) {
    throw new Error(
      result.message || "Email delivery failed",
    );
  }

  return result;
}

async function sendEmail({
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

  if (EMAIL_PROVIDER === "APPS_SCRIPT") {
    return sendViaAppsScript({
      to,
      subject,
      text,
      html,
    });
  }

  throw new Error(
    `Unsupported email provider: ${EMAIL_PROVIDER}`,
  );
}

module.exports = {
  sendEmail,
};