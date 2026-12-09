import express, { type Request, type Response } from "express";
import type { Db, MongoClient } from "mongodb";
import {
  ApiError,
  createAccount,
  listAccounts,
  listLedgerBlocks,
  transferFunds,
  verifyLedger
} from "./ledger.js";

const MAX_SAFE_CENTS = Number.MAX_SAFE_INTEGER;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readAccountInput(body: unknown): {
  accountId: string;
  ownerName: string;
  balanceCents: number;
} {
  if (!isRecord(body)) {
    throw new ApiError(400, "Request body must be a JSON object.");
  }
  const { accountId, ownerName, balanceCents } = body;
  if (
    typeof accountId !== "string" ||
    accountId.trim().length === 0 ||
    accountId.trim().length > 128
  ) {
    throw new ApiError(400, "accountId must be a non-empty string of at most 128 characters.");
  }
  if (
    typeof ownerName !== "string" ||
    ownerName.trim().length === 0 ||
    ownerName.trim().length > 200
  ) {
    throw new ApiError(400, "ownerName must be a non-empty string of at most 200 characters.");
  }
  if (
    typeof balanceCents !== "number" ||
    !Number.isSafeInteger(balanceCents) ||
    balanceCents < 0 ||
    balanceCents > MAX_SAFE_CENTS
  ) {
    throw new ApiError(400, "balanceCents must be a non-negative safe integer in cents.");
  }
  return {
    accountId: accountId.trim(),
    ownerName: ownerName.trim(),
    balanceCents
  };
}

function readTransferInput(body: unknown): {
  fromAccountId: string;
  toAccountId: string;
  amountCents: number;
} {
  if (!isRecord(body)) {
    throw new ApiError(400, "Request body must be a JSON object.");
  }
  const { fromAccountId, toAccountId, amountCents } = body;
  if (
    typeof fromAccountId !== "string" ||
    fromAccountId.trim().length === 0 ||
    fromAccountId.trim().length > 128 ||
    typeof toAccountId !== "string" ||
    toAccountId.trim().length === 0 ||
    toAccountId.trim().length > 128
  ) {
    throw new ApiError(400, "fromAccountId and toAccountId must be non-empty strings.");
  }
  if (fromAccountId.trim() === toAccountId.trim()) {
    throw new ApiError(400, "Source and destination accounts must be different.");
  }
  if (
    typeof amountCents !== "number" ||
    !Number.isSafeInteger(amountCents) ||
    amountCents <= 0 ||
    amountCents > MAX_SAFE_CENTS
  ) {
    throw new ApiError(400, "amountCents must be a positive safe integer in cents.");
  }
  return {
    fromAccountId: fromAccountId.trim(),
    toAccountId: toAccountId.trim(),
    amountCents
  };
}

function respondWithError(
  response: Response,
  error: unknown,
  operation: string
): void {
  if (error instanceof ApiError) {
    response.status(error.statusCode).json({ error: error.message });
    return;
  }
  console.error(`[${operation}] Database operation failed.`);
  response.status(503).json({
    error: "The database operation could not be completed. Retry safely."
  });
}

export function createApiRouter(client: MongoClient, db: Db): express.Router {
  const router = express.Router();

  router.get("/accounts", async (_request: Request, response: Response) => {
    try {
      response.json(await listAccounts(db));
    } catch (error) {
      respondWithError(response, error, "accounts");
    }
  });

  router.post("/accounts", async (request: Request, response: Response) => {
    try {
      const input = readAccountInput(request.body);
      const account = await createAccount(client, db, input);
      response.status(201).json(account);
    } catch (error) {
      respondWithError(response, error, "accounts");
    }
  });

  router.post("/transfers", async (request: Request, response: Response) => {
    try {
      const idempotencyKey = request.header("Idempotency-Key")?.trim();
      if (!idempotencyKey || idempotencyKey.length > 256) {
        throw new ApiError(
          400,
          "A non-empty Idempotency-Key header of at most 256 characters is required."
        );
      }
      const input = readTransferInput(request.body);
      const result = await transferFunds(client, db, idempotencyKey, input);
      response.status(result.httpStatus).json(result.receipt);
    } catch (error) {
      respondWithError(response, error, "transfers");
    }
  });

  router.get("/ledger/blocks", async (_request: Request, response: Response) => {
    try {
      response.json(await listLedgerBlocks(db));
    } catch (error) {
      respondWithError(response, error, "ledger");
    }
  });

  router.get("/audit/verify", async (_request: Request, response: Response) => {
    try {
      response.json(await verifyLedger(db));
    } catch {
      console.error("[audit] Could not read the ledger from MongoDB.");
      response.status(503).json({ error: "Could not read the ledger from MongoDB." });
    }
  });

  return router;
}
