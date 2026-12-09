import cors from "cors";
import express from "express";
import { connectDatabase, getTransactionTopology } from "./db.js";
import { createApiRouter } from "./routes.js";

async function startServer(): Promise<void> {
  const database = await connectDatabase();
  const port = Number(process.env.PORT) || 4000;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    await database.client.close();
    throw new Error("PORT must be an integer between 1 and 65535.");
  }

  const app = express();
  app.use(cors());
  app.use(express.json());

  app.get("/api/health", async (_request, response) => {
    try {
      const topology = await getTransactionTopology(database.db);
      response.json({
        status: "ok",
        topology,
        verifiedIndexNames: database.verifiedIndexNames,
        uptimeSeconds: Math.floor(process.uptime())
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown topology check failure";
      console.error(`[health] Live MongoDB topology check failed: ${message}`);
      response.status(503).json({
        status: "unhealthy",
        message: "Live MongoDB topology check failed."
      });
    }
  });

  app.use("/api", createApiRouter(database.client, database.db));

  app.listen(port, () => {
    console.log(`API listening on port ${port}; MongoDB boot gate passed.`);
  });
}

startServer().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Unknown startup failure";
  console.error(`[boot] ${message}`);
  process.exitCode = 1;
});
