import dotenv from "dotenv";
import { z } from "zod";

// Load environment variables
dotenv.config();

const envSchema = z.object({
  PORT: z.coerce.number().default(5000),
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PROCESS_ROLE: z.enum(["all", "api", "worker"]).default("all"),
  MONGO_URI: z
    .string()
    .min(1, "MONGO_URI is required")
    .refine(
      (uri) => {
        try {
          const trimmed = uri.trim();
          if (!trimmed.startsWith("mongodb+srv://")) return false;
          const afterScheme = trimmed.replace("mongodb+srv://", "");
          const hostPart = afterScheme.split("/")[0].split("?")[0];
          const hostWithoutAuth = hostPart.includes("@") ? hostPart.split("@")[1] : hostPart;
          const hostOnly = hostWithoutAuth.split(":")[0].toLowerCase();
          return hostOnly.endsWith(".mongodb.net");
        } catch (_) {
          return false;
        }
      },
      {
        message: "MONGO_URI must be a valid MongoDB Atlas SRV connection string targeting *.mongodb.net (e.g. mongodb+srv://<user>:<password>@cluster.xxxx.mongodb.net/<dbname>). Localhost and non-Atlas hosts are strictly forbidden.",
      }
    ),
  REDIS_HOST: z.string().default("127.0.0.1"),
  REDIS_PORT: z.coerce.number().default(6379),
  REDIS_URL: z.string().optional(),
  JWT_SECRET: z.string().min(8, "JWT_SECRET must be at least 8 characters"),
  JWT_REFRESH_SECRET: z.string().min(8, "JWT_REFRESH_SECRET must be at least 8 characters"),
  JWT_ACCESS_EXPIRATION: z.string().default("15m"),
  JWT_REFRESH_EXPIRATION: z.string().default("7d"),
  CLOUDINARY_CLOUD_NAME: z.string().optional(),
  CLOUDINARY_API_KEY: z.string().optional(),
  CLOUDINARY_API_SECRET: z.string().optional(),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().optional().default(587),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  EMAIL_FROM: z.string().optional().default("Saloon ERP <no-reply@saloonerp.com>"),
  SMS_API_KEY: z.string().optional(),
  SMS_SENDER_ID: z.string().optional().default("SALOON"),
  AUTOBYSMS_API_KEY: z.string().optional(),
  AUTOBYSMS_SENDER_ID: z.string().optional().default("SALOON"),
  AUTOBYSMS_TEMPLATE_ID: z.string().optional(),
  AUTOBYSMS_ROUTE_ID: z.string().optional().default("9"),
  AUTOBYSMS_CAMPAIGN: z.string().optional().default("0"),
  CORS_ALLOWED_ORIGINS: z.string().optional(),
  FRONTEND_URL: z.string().optional(),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("❌ Invalid environment configuration:");
  console.error(JSON.stringify(parsed.error.format(), null, 2));
  process.exit(1);
}

export const env = parsed.data;
