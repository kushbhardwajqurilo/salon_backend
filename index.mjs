import crypto from "crypto";
// Polyfill global crypto for Node.js versions < 19 (e.g. Node 16)
if (!globalThis.crypto) {
  globalThis.crypto = crypto;
}

import { connectDB } from "./src/database/db.js";
import { env } from "./src/config/env.js";
import { connectRedis, disconnectRedis } from "./src/config/redis.js";
import { logger } from "./src/utils/logger.js";
import {
  startNotificationWorkers,
  stopNotificationWorkers,
} from "./src/workers/notification.worker.js";
import {
  startOutboxRelay,
  stopOutboxRelay,
} from "./src/services/notifications/outboxRelay.service.js";
import {
  startSubscriptionReconciliationWorker,
  stopSubscriptionReconciliationWorker,
} from "./src/workers/subscriptionReconciliation.worker.js";
import {
  startSubscriptionCancellationWorker,
  stopSubscriptionCancellationWorker,
} from "./src/workers/subscriptionCancellation.worker.js";
import {
  startAttendanceSyncWorker,
  stopAttendanceSyncWorker,
} from "./src/workers/attendanceSync.worker.js";
import {
  startAutoMarkAbsentWorker,
  stopAutoMarkAbsentWorker,
} from "./src/workers/autoMarkAbsent.worker.js";
import mongoose from "mongoose";

let server;

const serverStart = async () => {
  try {
    // 1. Connect to MongoDB Database
    await connectDB();

    // 2. Connect to Redis Database ONCE at Server Startup
    await connectRedis();

    if (env.PROCESS_ROLE !== "api") {
      // 3. Start background workers and scheduled jobs only in worker/all roles.
      startNotificationWorkers();
      startOutboxRelay();
      startSubscriptionReconciliationWorker();
      startSubscriptionCancellationWorker();
      startAttendanceSyncWorker();
      startAutoMarkAbsentWorker();
    }

    if (env.PROCESS_ROLE !== "worker") {
      // 4. Start Express Web Server unless running as a worker-only process.
      const { default: app } = await import("./app.mjs");
      server = app.listen(env.PORT, () => {
        logger.info(
          `🚀 Unisex Parlour ERP Server running in [${env.NODE_ENV}] mode on port ${env.PORT}`,
        );
      });
    }
  } catch (error) {
    logger.error(`❌ Server failed to start: ${error.message}`);
    process.exit(1);
  }
};

// Graceful Shutdown Handler
let isShuttingDown = false;
const gracefulShutdown = async (signal) => {
  if (isShuttingDown) return;
  isShuttingDown = true;
  logger.warn(`⚠️ Received ${signal}. Starting graceful shutdown...`);

  try {
    if (server) {
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      logger.info("🛑 Express server stopped.");
    }

    await stopAttendanceSyncWorker();
    await stopAutoMarkAbsentWorker();
    await stopSubscriptionCancellationWorker();
    await stopSubscriptionReconciliationWorker();
    await stopOutboxRelay();
    await stopNotificationWorkers();
    await disconnectRedis();
    await mongoose.connection.close();
    logger.info("💾 Database, Redis, and Worker connections closed safely.");
    process.exit(0);
  } catch (err) {
    logger.error(`❌ Error during shutdown connection close: ${err.message}`);
    process.exit(1);
  }
};

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

// Start Execution
serverStart();

// "seed": "node src/seed/seed.js",
// "permissions:sync": "node src/scripts/syncPermissions.js"
