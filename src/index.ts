import app from "./app";
import { env } from "./config/env";
import { verifyDatabaseConnection } from "./config/db";

async function start() {
  try {
    await verifyDatabaseConnection();
    app.listen(env.PORT, () => {
      console.log(`VESTRA API running on http://localhost:${env.PORT}/api/v1`);
    });
  } catch (err) {
    console.error("Failed to start server:", err);
    process.exit(1);
  }
}

void start();
