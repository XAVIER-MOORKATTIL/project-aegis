import { createHash } from "node:crypto";
import {
  Long,
  MongoServerError,
  type ClientSession,
  type Db,
  type Document,
  type MongoClient
} from "mongodb";

const MAX_SEQUENCE_RETRIES = 5;
const transactionOptions = {
  readConcern: { level: "snapshot" as const },
  writeConcern: { w: "majority" as const },
  readPreference: "primary" as const
};

interface AccountDocument extends Document {
  accountId: string;
  ownerName: string;
  balanceCents: number | Long;
  createdAt: string;
}

export interface AccountSummary {
  accountId: string;
  ownerName: string;
  balanceCents: number;
}

interface LedgerBlock extends Document {
  sequenceIndex: number;
  previousHash: string;
  blockHash: string;
  eventType: "genesis" | "account_created" | "transfer";
  accountId?: string;
  ownerName?: string;
  balanceCents?: number | Long;
  fromAccountId?: string;
  toAccountId?: string;
  amountCents?: number | Long;
  idempotencyKey?: string;
}

export interface LedgerExplorerBlock {
  sequenceIndex: number;
  previousHash: string;
  blockHash: string;
  eventType: string;
  payload: Record<string, unknown>;
}

interface TransferRequest {
  fromAccountId: string;
  toAccountId: string;
  amountCents: number;
}

export interface TransferReceipt extends Document {
  idempotencyKey: string;
  fromAccountId: string;
  toAccountId: string;
  amountCents: number;
  fromBalanceCents: number;
  toBalanceCents: number;
  sequenceIndex: number;
  blockHash: string;
  createdAt: string;
}

type StoredTransferReceipt = Omit<
  TransferReceipt,
  "amountCents" | "fromBalanceCents" | "toBalanceCents"
> & {
  amountCents: number | Long;
  fromBalanceCents: number | Long;
  toBalanceCents: number | Long;
};

interface IdempotencyRecord extends Document {
  idempotencyKey: string;
  request: Omit<TransferRequest, "amountCents"> & { amountCents: number | Long };
  status: "processing" | "completed";
  receipt?: StoredTransferReceipt;
  httpStatus?: number;
}

export class ApiError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string
  ) {
    super(message);
    this.name = "ApiError";
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function safeInteger(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? value : null;
  }
  if (Long.isLong(value)) {
    const number = value.toNumber();
    return Number.isSafeInteger(number) && Long.fromNumber(number).equals(value)
      ? number
      : null;
  }
  return null;
}

function hashAccountBlock(
  eventType: "genesis" | "account_created",
  previousHash: string,
  accountId: string,
  ownerName: string,
  balanceCents: number,
  sequenceIndex: number
): string {
  return sha256(
    `${previousHash}${eventType}${accountId}${ownerName}${balanceCents}${sequenceIndex}`
  );
}

function hashTransferBlock(
  previousHash: string,
  fromAccountId: string,
  toAccountId: string,
  amountCents: number,
  idempotencyKey: string,
  sequenceIndex: number
): string {
  return sha256(
    `${previousHash}${fromAccountId}${toAccountId}${amountCents}${idempotencyKey}${sequenceIndex}`
  );
}

function duplicateIndex(error: unknown, field: string, indexName: string): boolean {
  return (
    error instanceof MongoServerError &&
    error.code === 11000 &&
    (error.keyPattern?.[field] === 1 || error.message.includes(indexName))
  );
}

function latestBlock(db: Db, session: ClientSession): Promise<LedgerBlock | null> {
  return db.collection<LedgerBlock>("ledger_blocks").findOne(
    {},
    {
      sort: { sequenceIndex: -1 },
      session
    }
  );
}

export async function listAccounts(db: Db): Promise<AccountSummary[]> {
  const accounts = await db
    .collection<AccountDocument>("accounts")
    .find({}, { projection: { _id: 0, accountId: 1, ownerName: 1, balanceCents: 1 } })
    .sort({ accountId: 1 })
    .toArray();
  return accounts.map((account) => {
    const balanceCents = safeInteger(account.balanceCents);
    if (balanceCents === null || balanceCents < 0) {
      throw new ApiError(503, "An account has an invalid balance.");
    }
    return {
      accountId: account.accountId,
      ownerName: account.ownerName,
      balanceCents
    };
  });
}

export async function listLedgerBlocks(db: Db): Promise<LedgerExplorerBlock[]> {
  const blocks = await db
    .collection<LedgerBlock>("ledger_blocks")
    .find({})
    .sort({ sequenceIndex: 1 })
    .toArray();
  return blocks.map((block) => {
    const payload: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(block)) {
      if (field === "_id" || field === "sequenceIndex" || field === "previousHash" ||
          field === "blockHash" || field === "eventType") {
        continue;
      }
      payload[field] = Long.isLong(value) ? value.toString() : value;
    }
    return {
      sequenceIndex: block.sequenceIndex,
      previousHash: block.previousHash,
      blockHash: block.blockHash,
      eventType: block.eventType,
      payload
    };
  });
}

function nextSequenceIndex(block: LedgerBlock): number {
  if (
    !Number.isSafeInteger(block.sequenceIndex) ||
    block.sequenceIndex < 0 ||
    typeof block.blockHash !== "string"
  ) {
    throw new ApiError(503, "The latest ledger block is malformed.");
  }
  const next = block.sequenceIndex + 1;
  if (!Number.isSafeInteger(next)) {
    throw new ApiError(503, "The ledger sequence has reached its supported limit.");
  }
  return next;
}

export async function createAccount(
  client: MongoClient,
  db: Db,
  input: { accountId: string; ownerName: string; balanceCents: number }
): Promise<Document> {
  const session = client.startSession();
  try {
    for (let attempt = 0; attempt < MAX_SEQUENCE_RETRIES; attempt += 1) {
      try {
        const result = await session.withTransaction(async () => {
          const createdAt = new Date().toISOString();
          await db.collection<AccountDocument>("accounts").insertOne(
            { ...input, balanceCents: Long.fromNumber(input.balanceCents), createdAt },
            { session }
          );

          const latest = await latestBlock(db, session);
          let sequenceIndex: number;
          let previousHash: string;
          let eventType: "genesis" | "account_created";

          if (!latest) {
            const accountCount = await db.collection<AccountDocument>("accounts").countDocuments(
              {},
              { session }
            );
            if (accountCount !== 1) {
              throw new ApiError(
                503,
                "The ledger is missing its genesis block while accounts already exist."
              );
            }
            sequenceIndex = 0;
            previousHash = "GENESIS";
            eventType = "genesis";
          } else {
            sequenceIndex = nextSequenceIndex(latest);
            previousHash = latest.blockHash;
            eventType = "account_created";
          }

          const block: LedgerBlock = {
            sequenceIndex,
            previousHash,
            eventType,
            accountId: input.accountId,
            ownerName: input.ownerName,
            balanceCents: Long.fromNumber(input.balanceCents),
            blockHash: hashAccountBlock(
              eventType,
              previousHash,
              input.accountId,
              input.ownerName,
              input.balanceCents,
              sequenceIndex
            )
          };
          await db.collection<LedgerBlock>("ledger_blocks").insertOne(block, { session });
          return {
            accountId: input.accountId,
            ownerName: input.ownerName,
            balanceCents: input.balanceCents,
            createdAt,
            ledger: {
              sequenceIndex,
              previousHash,
              blockHash: block.blockHash
            }
          };
        }, transactionOptions);

        if (!result) {
          throw new ApiError(503, "The account transaction did not return a result.");
        }
        return result;
      } catch (error) {
        if (duplicateIndex(error, "accountId", "uq_accounts_accountId")) {
          throw new ApiError(409, "An account with this accountId already exists.");
        }
        if (duplicateIndex(error, "sequenceIndex", "uq_ledger_blocks_sequenceIndex")) {
          if (attempt + 1 < MAX_SEQUENCE_RETRIES) {
            continue;
          }
          throw new ApiError(503, "The ledger is busy; retry account creation.");
        }
        throw error;
      }
    }
    throw new ApiError(503, "The ledger is busy; retry account creation.");
  } finally {
    await session.endSession();
  }
}

function sameRequest(
  left: IdempotencyRecord["request"],
  right: TransferRequest
): boolean {
  return (
    left.fromAccountId === right.fromAccountId &&
    left.toAccountId === right.toAccountId &&
    safeInteger(left.amountCents) === right.amountCents
  );
}

async function loadCachedReceipt(
  db: Db,
  idempotencyKey: string,
  request: TransferRequest
): Promise<{ receipt: TransferReceipt; httpStatus: number }> {
  const existing = await db
    .collection<IdempotencyRecord>("idempotency_records")
    .findOne({ idempotencyKey });

  if (!existing || existing.status !== "completed" || !existing.receipt) {
    throw new ApiError(
      503,
      "The idempotency claim is not yet available; retry with the same Idempotency-Key."
    );
  }
  if (!sameRequest(existing.request, request)) {
    throw new ApiError(409, "This Idempotency-Key was already used for a different transfer.");
  }
  const amountCents = safeInteger(existing.receipt.amountCents);
  const fromBalanceCents = safeInteger(existing.receipt.fromBalanceCents);
  const toBalanceCents = safeInteger(existing.receipt.toBalanceCents);
  if (
    amountCents === null ||
    fromBalanceCents === null ||
    toBalanceCents === null
  ) {
    throw new ApiError(503, "The cached idempotency receipt is malformed.");
  }

  return {
    receipt: {
      idempotencyKey: existing.receipt.idempotencyKey,
      fromAccountId: existing.receipt.fromAccountId,
      toAccountId: existing.receipt.toAccountId,
      amountCents,
      fromBalanceCents,
      toBalanceCents,
      sequenceIndex: existing.receipt.sequenceIndex,
      blockHash: existing.receipt.blockHash,
      createdAt: existing.receipt.createdAt
    },
    httpStatus: existing.httpStatus ?? 201
  };
}

export async function transferFunds(
  client: MongoClient,
  db: Db,
  idempotencyKey: string,
  request: TransferRequest
): Promise<{ receipt: TransferReceipt; httpStatus: number }> {
  const session = client.startSession();
  try {
    for (let attempt = 0; attempt < MAX_SEQUENCE_RETRIES; attempt += 1) {
      try {
        const result = await session.withTransaction(async () => {
          const records = db.collection<IdempotencyRecord>("idempotency_records");
          await records.insertOne(
            {
              idempotencyKey,
              request: {
                ...request,
                amountCents: Long.fromNumber(request.amountCents)
              },
              status: "processing",
              createdAt: new Date().toISOString()
            },
            { session }
          );

          const accounts = db.collection<AccountDocument>("accounts");
          const source = await accounts.findOne(
            { accountId: request.fromAccountId },
            { session }
          );
          if (!source) {
            throw new ApiError(404, "The source account does not exist.");
          }
          const destination = await accounts.findOne(
            { accountId: request.toAccountId },
            { session }
          );
          if (!destination) {
            throw new ApiError(404, "The destination account does not exist.");
          }
          const sourceBalanceCents = safeInteger(source.balanceCents);
          const destinationBalanceCents = safeInteger(destination.balanceCents);
          if (
            sourceBalanceCents === null ||
            sourceBalanceCents < 0 ||
            destinationBalanceCents === null ||
            destinationBalanceCents < 0
          ) {
            throw new ApiError(409, "An account has an invalid balance.");
          }

          const amount = Long.fromNumber(request.amountCents);
          const debit = await accounts.updateOne(
            {
              accountId: request.fromAccountId,
              balanceCents: { $gte: amount }
            },
            { $inc: { balanceCents: amount.negate() } },
            { session }
          );
          if (debit.matchedCount !== 1) {
            throw new ApiError(409, "Insufficient funds.");
          }

          const maxDestinationBalance = Long.fromNumber(
            Number.MAX_SAFE_INTEGER - request.amountCents
          );
          const credit = await accounts.updateOne(
            {
              accountId: request.toAccountId,
              balanceCents: { $lte: maxDestinationBalance }
            },
            { $inc: { balanceCents: amount } },
            { session }
          );
          if (credit.matchedCount !== 1) {
            throw new ApiError(422, "The destination balance would exceed the supported limit.");
          }

          const latest = await latestBlock(db, session);
          if (!latest) {
            throw new ApiError(503, "The ledger has no genesis block.");
          }
          const sequenceIndex = nextSequenceIndex(latest);
          const previousHash = latest.blockHash;
          const blockHash = hashTransferBlock(
            previousHash,
            request.fromAccountId,
            request.toAccountId,
            request.amountCents,
            idempotencyKey,
            sequenceIndex
          );
          await db.collection<LedgerBlock>("ledger_blocks").insertOne(
            {
              sequenceIndex,
              previousHash,
              eventType: "transfer",
              fromAccountId: request.fromAccountId,
              toAccountId: request.toAccountId,
              amountCents: amount,
              idempotencyKey,
              blockHash
            },
            { session }
          );

          const receipt: TransferReceipt = {
            idempotencyKey,
            fromAccountId: request.fromAccountId,
            toAccountId: request.toAccountId,
            amountCents: request.amountCents,
            fromBalanceCents: sourceBalanceCents - request.amountCents,
            toBalanceCents: destinationBalanceCents + request.amountCents,
            sequenceIndex,
            blockHash,
            createdAt: new Date().toISOString()
          };
          const completion = await records.updateOne(
            { idempotencyKey, status: "processing" },
            {
              $set: {
                status: "completed",
                receipt: {
                  ...receipt,
                  amountCents: amount,
                  fromBalanceCents: Long.fromNumber(receipt.fromBalanceCents),
                  toBalanceCents: Long.fromNumber(receipt.toBalanceCents)
                },
                httpStatus: 201,
                completedAt: new Date().toISOString()
              }
            },
            { session }
          );
          if (completion.matchedCount !== 1) {
            throw new ApiError(503, "Could not finalize the idempotency receipt.");
          }
          return { receipt, httpStatus: 201 };
        }, transactionOptions);

        if (!result) {
          throw new ApiError(503, "The transfer transaction did not return a result.");
        }
        return result;
      } catch (error) {
        if (duplicateIndex(error, "idempotencyKey", "uq_idempotency_records_idempotencyKey")) {
          return await loadCachedReceipt(db, idempotencyKey, request);
        }
        if (duplicateIndex(error, "sequenceIndex", "uq_ledger_blocks_sequenceIndex")) {
          if (attempt + 1 < MAX_SEQUENCE_RETRIES) {
            continue;
          }
          throw new ApiError(503, "The ledger is busy; retry with the same Idempotency-Key.");
        }
        throw error;
      }
    }
    throw new ApiError(503, "The ledger is busy; retry with the same Idempotency-Key.");
  } finally {
    await session.endSession();
  }
}

export type AuditResult =
  | { valid: true; verifiedBlocks: number }
  | {
      valid: false;
      corruptedSequenceIndex: number;
      expectedHash: string;
      actualHash: string;
    };

function expectedBlockHash(block: LedgerBlock, previousHash: string): string | null {
  if (
    !Number.isSafeInteger(block.sequenceIndex) ||
    block.sequenceIndex < 0 ||
    typeof block.previousHash !== "string"
  ) {
    return null;
  }

  if (block.eventType === "genesis" || block.eventType === "account_created") {
    const balanceCents = safeInteger(block.balanceCents);
    if (
      typeof block.accountId !== "string" ||
      typeof block.ownerName !== "string" ||
      balanceCents === null ||
      balanceCents < 0
    ) {
      return null;
    }
    if (
      (block.eventType === "genesis" && block.sequenceIndex !== 0) ||
      (block.eventType === "account_created" && block.sequenceIndex === 0)
    ) {
      return null;
    }
    return hashAccountBlock(
      block.eventType,
      previousHash,
      block.accountId,
      block.ownerName,
      balanceCents,
      block.sequenceIndex
    );
  }

  if (block.eventType === "transfer") {
    const amountCents = safeInteger(block.amountCents);
    if (
      block.sequenceIndex === 0 ||
      typeof block.fromAccountId !== "string" ||
      typeof block.toAccountId !== "string" ||
      typeof block.idempotencyKey !== "string" ||
      amountCents === null ||
      amountCents <= 0
    ) {
      return null;
    }
    return hashTransferBlock(
      previousHash,
      block.fromAccountId,
      block.toAccountId,
      amountCents,
      block.idempotencyKey,
      block.sequenceIndex
    );
  }

  return null;
}

function invalidBlock(
  block: LedgerBlock,
  expectedSequenceIndex: number
): AuditResult {
  return {
    valid: false,
    corruptedSequenceIndex: Number.isSafeInteger(block.sequenceIndex)
      ? block.sequenceIndex
      : expectedSequenceIndex,
    expectedHash:
      expectedBlockHash(block, block.previousHash) ?? "UNVERIFIABLE",
    actualHash: typeof block.blockHash === "string" ? block.blockHash : "MISSING"
  };
}

export async function verifyLedger(db: Db): Promise<AuditResult> {
  const cursor = db
    .collection<LedgerBlock>("ledger_blocks")
    .find({})
    .sort({ sequenceIndex: 1 });
  let expectedSequenceIndex = 0;
  let previousHash = "GENESIS";

  try {
    for await (const block of cursor) {
      if (block.sequenceIndex !== expectedSequenceIndex) {
        return invalidBlock(block, expectedSequenceIndex);
      }
      if (block.previousHash !== previousHash) {
        return invalidBlock(block, expectedSequenceIndex);
      }
      const expectedHash = expectedBlockHash(block, previousHash);
      if (!expectedHash || block.blockHash !== expectedHash) {
        return {
          valid: false,
          corruptedSequenceIndex: block.sequenceIndex,
          expectedHash: expectedHash ?? "UNVERIFIABLE",
          actualHash: typeof block.blockHash === "string" ? block.blockHash : "MISSING"
        };
      }
      previousHash = block.blockHash;
      expectedSequenceIndex += 1;
    }
  } finally {
    await cursor.close();
  }

  return { valid: true, verifiedBlocks: expectedSequenceIndex };
}
