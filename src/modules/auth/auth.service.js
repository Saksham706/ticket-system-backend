const bcrypt = require("bcryptjs");

const { User } = require("../user/user.model");
const ApiError = require("../../utils/ApiError");
const authRepository = require("./auth.repository");
const tokenService = require("./auth.tokenService");
const otpService = require("../../services/otp.service");
const { getMailTransporter } = require("../../config/mail");

const OTP_PURPOSE = {
  EMAIL_VERIFICATION: "EMAIL_VERIFICATION",
  LOGIN: "LOGIN",
  PASSWORD_RESET: "PASSWORD_RESET",
};

const ALLOWED_ROLES = ["customer", "agent", "admin"];

async function sendOtpEmail(email, otp, purpose) {
  const appsScriptUrl = process.env.APPS_SCRIPT_URL;
  const apiKey = process.env.EMAIL_API_KEY;

  if (!appsScriptUrl || !apiKey) {
    throw new Error("Google Apps Script email configuration is incomplete");
  }

  const subjects = {
    EMAIL_VERIFICATION: "Verify your email",
    LOGIN: "Your login verification code",
    PASSWORD_RESET: "Reset your password",
  };

  const subject = subjects[purpose] || "Your verification code";

  const text =
    `Your verification code is ${otp}. ` + "It expires in 10 minutes.";

  const html = `
    <div style="font-family:Arial,sans-serif;max-width:520px;margin:auto">
      <h2>Ticketing System</h2>
      <p>Your verification code is:</p>
      <h1 style="letter-spacing:6px">${otp}</h1>
      <p>This code expires in 10 minutes.</p>
      <p>If you did not request this code, you can ignore this email.</p>
    </div>
  `;

  let response;

  try {
    response = await fetch(appsScriptUrl, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain;charset=utf-8",
      },
      body: JSON.stringify({
        apiKey,
        to: email,
        subject,
        text,
        html,
      }),
      signal: AbortSignal.timeout(25000),
    });
  } catch (error) {
    console.error("Apps Script request failed:", {
      message: error.message,
      purpose,
    });

    throw new Error("Unable to contact the email service");
  }

  if (!response.ok) {
    throw new Error(`Email service returned HTTP ${response.status}`);
  }

  const result = await response.json();

  if (!result.success) {
    console.error("Apps Script email failure:", {
      message: result.message,
      purpose,
    });

    throw new Error("Email delivery failed");
  }

  console.log("OTP email sent successfully:", {
    purpose,
    destination: email,
  });
}

async function issueOtp(user, purpose, destination) {
  const otp = await otpService.generateAndStore({
    userId: user._id,
    purpose,
    destination,
  });

  try {
    await sendOtpEmail(destination, otp, purpose);
  } catch (error) {
    console.error("OTP email delivery failed:", {
      purpose,
      message: error.message,
      code: error.code,
      responseCode: error.responseCode,
    });

    throw new ApiError(
      503,
      "Unable to send the verification email right now. Please try again later.",
    );
  }

  return {
    message: "Verification code sent successfully",
  };
}

// REGISTER
async function register(data) {
  const fullName = data.fullName?.trim();
  const email = data.email?.trim().toLowerCase();
  const phone = data.phone?.trim();
  const password = data.password;

  if (!fullName || !email || !phone || !password) {
    throw new ApiError(
      400,
      "Full name, email, phone number, and password are required.",
    );
  }

  if (fullName.length < 2) {
    throw new ApiError(400, "Full name must contain at least 2 characters.");
  }

  if (password.length < 8) {
    throw new ApiError(400, "Password must contain at least 8 characters.");
  }

  const role = data.role?.trim().toLowerCase() || "customer";

  if (!ALLOWED_ROLES.includes(role)) {
    throw new ApiError(400, "Role must be customer, agent, or admin.");
  }

  const existingUser = await User.findOne({
    $or: [{ email }, { phone }],
  });

  if (existingUser) {
    if (existingUser.email === email) {
      throw new ApiError(
        409,
        "An account with this email already exists. Please log in or use another email.",
      );
    }

    throw new ApiError(
      409,
      "An account with this phone number already exists. Please use another phone number.",
    );
  }

  const requiresEmailVerification = role === "customer";
  const passwordHash = await bcrypt.hash(password, 12);

  let user;

  try {
    user = await User.create({
      fullName,
      email,
      phone,
      password: passwordHash,
      role,
      isEmailVerified: !requiresEmailVerification,
      isPhoneVerified: false,
      isActive: true,
    });
  } catch (error) {
    // A database unique-index collision can occur if two registrations
    // using the same email or phone arrive simultaneously.
    if (error.code === 11000) {
      const duplicateField = Object.keys(error.keyPattern || {})[0];

      if (duplicateField === "email") {
        throw new ApiError(
          409,
          "An account with this email already exists. Please log in or use another email.",
        );
      }

      if (duplicateField === "phone") {
        throw new ApiError(
          409,
          "An account with this phone number already exists. Please use another phone number.",
        );
      }

      throw new ApiError(409, "An account with these details already exists.");
    }

    throw error;
  }

  if (requiresEmailVerification) {
    try {
      await issueOtp(user, OTP_PURPOSE.EMAIL_VERIFICATION, user.email);
    } catch (error) {
      // Remove the newly created account only if it remains unverified.
      // Do not remove an account that has already been verified.
      try {
        await User.deleteOne({
          _id: user._id,
          isEmailVerified: false,
        });
      } catch (cleanupError) {
        console.error("Failed to clean up unverified account:", {
          userId: String(user._id),
          message: cleanupError.message,
        });
      }

      throw error;
    }
  }

  return {
    userId: user._id,
    email: user.email,
    role: user.role,
    requiresEmailVerification,
    message: requiresEmailVerification
      ? "Account created. Verify your email to continue."
      : "Account created successfully. You can log in now.",
  };
}

// VERIFY EMAIL / OTHER OTP PURPOSES
async function verifyOtp({ email, otp, purpose }) {
  const normalizedEmail = email?.trim().toLowerCase();

  if (!normalizedEmail || !otp) {
    throw new ApiError(400, "Email and verification code are required.");
  }

  const user = await User.findOne({
    email: normalizedEmail,
  });

  if (!user) {
    throw new ApiError(400, "Invalid verification request.");
  }

  const selectedPurpose = purpose || OTP_PURPOSE.EMAIL_VERIFICATION;

  if (
    selectedPurpose === OTP_PURPOSE.EMAIL_VERIFICATION &&
    user.isEmailVerified
  ) {
    return {
      message: "Email is already verified",
    };
  }

  await otpService.verify({
    userId: user._id,
    purpose: selectedPurpose,
    destination: normalizedEmail,
    otp,
  });

  if (selectedPurpose === OTP_PURPOSE.EMAIL_VERIFICATION) {
    user.isEmailVerified = true;
    await user.save();
  }

  return {
    message: "OTP verified successfully",
  };
}

// LOGIN WITH EMAIL AND PASSWORD
async function loginWithPassword(data, request) {
  const email = data.email?.trim().toLowerCase();

  if (!email || !data.password) {
    throw new ApiError(400, "Email and password are required.");
  }

  const user = await User.findOne({ email }).select("+password");

  if (!user || !user.password) {
    throw new ApiError(401, "Invalid email or password.");
  }

  const passwordMatches = await bcrypt.compare(data.password, user.password);

  if (!passwordMatches) {
    throw new ApiError(401, "Invalid email or password.");
  }

  if (!user.isActive) {
    throw new ApiError(403, "Your account has been disabled.");
  }

  if (!user.isEmailVerified) {
    throw new ApiError(403, "Please verify your email before logging in.");
  }

  const tokens = await tokenService.issueTokens(user, request);

  if (!tokens?.accessToken || !tokens?.refreshToken) {
    throw new ApiError(500, "Failed to generate authentication tokens.");
  }

  return {
    user: user.toSafeObject(),
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
  };
}

// REQUEST LOGIN OTP
async function requestLoginOtp(data) {
  const query = data.email
    ? { email: data.email.trim().toLowerCase() }
    : { phone: data.phone };

  const user = await User.findOne(query);

  if (!user || !user.isActive || !user.isEmailVerified) {
    return {
      message: "If the account exists, a login code will be sent",
    };
  }

  if (!data.email) {
    throw new ApiError(
      501,
      "Phone OTP delivery is not enabled. Configure Twilio before using phone login.",
    );
  }

  await issueOtp(user, OTP_PURPOSE.LOGIN, user.email);

  return {
    message: "If the account exists, a login code will be sent",
  };
}

// VERIFY LOGIN OTP
async function verifyLoginOtp(data, request) {
  const query = data.email
    ? { email: data.email.trim().toLowerCase() }
    : { phone: data.phone };

  const user = await User.findOne(query);

  if (!user || !user.isActive) {
    throw new ApiError(401, "Invalid or expired login code.");
  }

  if (!data.email) {
    throw new ApiError(501, "Phone OTP verification is not enabled yet.");
  }

  await otpService.verify({
    userId: user._id,
    purpose: OTP_PURPOSE.LOGIN,
    destination: user.email,
    otp: data.otp,
  });

  if (!user.isEmailVerified) {
    throw new ApiError(403, "Please verify your email first.");
  }

  const tokens = await tokenService.issueTokens(user, request);

  return {
    user: user.toSafeObject(),
    ...tokens,
  };
}

// REFRESH ACCESS TOKEN
async function refreshToken(refreshToken, request) {
  if (!refreshToken) {
    throw new ApiError(401, "Refresh token is required.");
  }

  return tokenService.rotateRefreshToken(refreshToken, request);
}

// LOGOUT
async function logout(refreshToken) {
  await tokenService.revokeRefreshToken(refreshToken);

  return {
    message: "Logged out successfully",
  };
}

// FORGOT PASSWORD
async function forgotPassword({ email }) {
  const normalizedEmail = email?.trim().toLowerCase();

  if (!normalizedEmail) {
    throw new ApiError(400, "Email is required.");
  }

  const user = await User.findOne({
    email: normalizedEmail,
  });

  if (!user || !user.isActive) {
    return {
      message: "If the account exists, a reset code will be sent",
    };
  }

  await issueOtp(user, OTP_PURPOSE.PASSWORD_RESET, user.email);

  return {
    message: "If the account exists, a reset code will be sent",
  };
}

// RESET PASSWORD
async function resetPassword({ email, otp, newPassword }) {
  const normalizedEmail = email?.trim().toLowerCase();

  if (!normalizedEmail || !otp || !newPassword) {
    throw new ApiError(
      400,
      "Email, verification code, and new password are required.",
    );
  }

  if (newPassword.length < 8) {
    throw new ApiError(400, "New password must contain at least 8 characters.");
  }

  const user = await User.findOne({
    email: normalizedEmail,
  });

  if (!user || !user.isActive) {
    throw new ApiError(400, "Invalid or expired reset code.");
  }

  await otpService.verify({
    userId: user._id,
    purpose: OTP_PURPOSE.PASSWORD_RESET,
    destination: user.email,
    otp,
  });

  user.password = await bcrypt.hash(newPassword, 12);

  await user.save();

  await authRepository.revokeAllUserSessions(user._id);

  return {
    message: "Password reset successfully. Please log in again.",
  };
}

module.exports = {
  register,
  verifyOtp,
  loginWithPassword,
  requestLoginOtp,
  verifyLoginOtp,
  refreshToken,
  logout,
  forgotPassword,
  resetPassword,
};
