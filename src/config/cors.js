const cors = require("cors");

const env = require("./env");

const allowedOrigins = [
  env.CLIENT_URL,
  "https://ticking-system-frontend-d82402zcj-saksham706s-projects.vercel.app",
  "https://ticking-system-frontend-gzzde4gq3-saksham706s-projects.vercel.app",
  "https://ticking-system-frontend-45a2gsmbt-saksham706s-projects.vercel.app",
]
  .filter(Boolean)
  .map((origin) => origin.trim().replace(/\/+$/, ""));

const corsOptions = {
  origin(origin, callback) {
    // Allow requests without an Origin header, such as Postman.
    if (!origin) {
      return callback(null, true);
    }

    const normalizedOrigin = origin.trim().replace(/\/+$/, "");

    if (allowedOrigins.includes(normalizedOrigin)) {
      return callback(null, true);
    }

    console.error("Blocked CORS origin:", origin);

    return callback(new Error("Origin not allowed by CORS"));
  },

  credentials: true,

  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],

  allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With"],

  optionsSuccessStatus: 204,
};

module.exports = cors(corsOptions);