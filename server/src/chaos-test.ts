import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPairSync, sign as signMessage } from "node:crypto";
import dotenv from "dotenv";
import { Long, MongoClient, type Document } from "mongodb";

dotenv.config({
  path: resolve(dirname(fileURLToPath(import.meta.url)), "../../.env")
});

const API_BASE_URL = "http://localhost:4000";
const CONCURRENCY_REQUESTS = 25;
const OVERDRAFT_REQUESTS = 10;

interface ApiResponse<T> {
  status: number;
  body: T;
}

interface TransferReceipt {
  idempotencyKey: string;
  sequenceIndex: number;
  blockHash: string;
  amountCents: number;
}

interface AccountSnapshot {
  accountId: string;
  balanceCents: number;
}

interface LedgerSnapshot {
  sequenceIndex: number;
  blockHash: string;
  eventType: string;
  payload: Record<string, unknown>;
}

interface AuditValid {
  valid: true;
  verifiedBlocks: number;
}

interface AuditInvalid {
  valid: false;
  corruptedSequenceIndex: number;
  expectedHash: string;
  actualHash: string;
}

type AuditResult = AuditValid | AuditInvalid;
type ProofStatus = "PASS" | "FAIL";

interface ProofResult {
  status: ProofStatus;
  details: string;
}

interface VerificationSummary {
  timestamp: string;
  currentGitCommitSha: string;
  overallStatus: ProofStatus;
  proofs: {
    concurrency: ProofResult;
    overdraft: ProofResult;
    tamperDetection: ProofResult;
    signedSummary: ProofResult;
  };
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : "Unknown failure";
  return message.replace(/mongodb(?:\+srv)?:\/\/\S+/gi, "[redacted MongoDB URI]");
}

async function requestJson<T>(
  path: string,
  init?: RequestInit
): Promise<ApiResponse<T>> {
  const response = await fetch(`${API_BASE_URL}${path}`, {
    ...init,
    signal: AbortSignal.timeout(60_000)
  });
  const text = await response.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = text;
    }
  }
  return { status: response.status, body: body as T };
}

async function getJson<T>(path: string): Promise<T> {
  const response = await requestJson<T>(path);
  assert(response.status === 200, `GET ${path} returned HTTP ${response.status}.`);
  return response.body;
}

function getAccount(accounts: AccountSnapshot[], accountId: string): AccountSnapshot {
  const account = accounts.find((candidate) => candidate.accountId === accountId);
  assert(account, `Test account ${accountId} was not returned by the API.`);
  return account;
}

function getGitCommitSha(workspaceRoot: string): string {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: workspaceRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
  } catch {
    return "unavailable (workspace is not a Git repository)";
  }
}

function readCents(value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return value;
  }
  if (Long.isLong(value)) {
    const cents = value.toNumber();
    assert(Number.isSafeInteger(cents), "Ledger amount is outside the safe integer range.");
    return cents;
  }
  throw new Error("The selected historical block has an invalid amountCents value.");
}

async function run(): Promise<void> {
  const startedAt = new Date().toISOString();
  const workspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const commitSha = getGitCommitSha(workspaceRoot);
  const runId = crypto.randomUUID();
  const accountPrefix = `aegis-chaos-${runId}`;
  const sourceAccountId = `${accountPrefix}-source`;
  const destinationAccountId = `${accountPrefix}-destination`;
  const concurrencyKey = `${accountPrefix}-same-key`;

  const proofs: VerificationSummary["proofs"] = {
    concurrency: { status: "FAIL", details: "Not run." },
    overdraft: { status: "FAIL", details: "Not run." },
    tamperDetection: { status: "FAIL", details: "Not run." },
    signedSummary: { status: "FAIL", details: "Not run." }
  };
  const uri = process.env.MONGODB_URI?.trim();
  let client: MongoClient | null = null;
  let activeProof: keyof VerificationSummary["proofs"] = "concurrency";
  let runError: string | null = null;
  let cleanupError: string | null = null;

  console.log(`Chaos test run: ${runId}`);
  console.log(`API: ${API_BASE_URL}`);
  console.log(`Git commit: ${commitSha}`);

  try {
    assert(uri, "MONGODB_URI is missing from the workspace root .env file.");
    const health = await getJson<{ status: string }>("/api/health");
    assert(health.status === "ok", "The live API health check is not healthy.");
    const auditBefore = await getJson<AuditResult>("/api/audit/verify");
    assert(auditBefore.valid, "The existing ledger is already corrupted; no test writes were made.");

    client = new MongoClient(uri);
    await client.connect();
    const db = client.db();

    const sourceCreate = await requestJson("/api/accounts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        accountId: sourceAccountId,
        ownerName: "AEGIS Chaos Test Source",
        balanceCents: 100_000
      })
    });
    assert(sourceCreate.status === 201, `Source account creation returned HTTP ${sourceCreate.status}.`);
    const destinationCreate = await requestJson("/api/accounts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        accountId: destinationAccountId,
        ownerName: "AEGIS Chaos Test Destination",
        balanceCents: 0
      })
    });
    assert(
      destinationCreate.status === 201,
      `Destination account creation returned HTTP ${destinationCreate.status}.`
    );

    activeProof = "concurrency";
    const blocksBeforeConcurrency = await getJson<LedgerSnapshot[]>("/api/ledger/blocks");
    const concurrencyResponses = await Promise.all(
      Array.from({ length: CONCURRENCY_REQUESTS }, () =>
        requestJson<TransferReceipt>("/api/transfers", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": concurrencyKey
          },
          body: JSON.stringify({
            fromAccountId: sourceAccountId,
            toAccountId: destinationAccountId,
            amountCents: 10_000
          })
        })
      )
    );
    assert(
      concurrencyResponses.every((response) => response.status === 201),
      `Only ${concurrencyResponses.filter((response) => response.status === 201).length}/${CONCURRENCY_REQUESTS} duplicate requests returned HTTP 201.`
    );
    const concurrencyReceipts = concurrencyResponses.map((response) => response.body);
    const serializedReceipt = JSON.stringify(concurrencyReceipts[0]);
    assert(
      concurrencyReceipts.every((receipt) => JSON.stringify(receipt) === serializedReceipt),
      "Concurrent duplicate requests did not return the exact same receipt."
    );
    assert(
      concurrencyReceipts.every((receipt) => receipt.idempotencyKey === concurrencyKey),
      "A concurrency response returned an unexpected idempotency key."
    );

    const blocksAfterConcurrency = await getJson<LedgerSnapshot[]>("/api/ledger/blocks");
    const concurrencyBlockDelta = blocksAfterConcurrency.length - blocksBeforeConcurrency.length;
    const accountsAfterConcurrency = await getJson<AccountSnapshot[]>("/api/accounts");
    const concurrencySource = getAccount(accountsAfterConcurrency, sourceAccountId);
    const concurrencyDestination = getAccount(accountsAfterConcurrency, destinationAccountId);
    assert(concurrencySource.balanceCents === 90_000, "Concurrency proof source balance was not $900.00.");
    assert(
      concurrencyDestination.balanceCents === 10_000,
      "Concurrency proof destination balance was not $100.00."
    );
    assert(concurrencyBlockDelta === 1, `Expected one block, observed ${concurrencyBlockDelta}.`);
    proofs.concurrency = {
      status: "PASS",
      details: `${CONCURRENCY_REQUESTS}/${CONCURRENCY_REQUESTS} requests returned the exact same receipt; balances are 90000/10000 cents and ledger delta is 1 block.`
    };
    console.log("[1/4] Concurrency Proof: PASS");

    activeProof = "overdraft";
    const overdraftResponses = await Promise.all(
      Array.from({ length: OVERDRAFT_REQUESTS }, (_, index) =>
        requestJson<{ error?: string; idempotencyKey?: string }>("/api/transfers", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": `${accountPrefix}-overdraft-${index}`
          },
          body: JSON.stringify({
            fromAccountId: sourceAccountId,
            toAccountId: destinationAccountId,
            amountCents: 50_000
          })
        })
      )
    );
    const overdraftSuccesses = overdraftResponses.filter((response) => response.status === 201);
    const overdraftFailures = overdraftResponses.filter((response) =>
      response.status === 409 || response.status === 400
    );
    assert(overdraftSuccesses.length === 1, `Expected one overdraft transfer success, got ${overdraftSuccesses.length}.`);
    assert(overdraftFailures.length === 9, `Expected nine clean overdraft failures, got ${overdraftFailures.length}.`);
    assert(
      overdraftResponses.every((response) => response.status === 201 || response.status === 409 || response.status === 400),
      "An overdraft request returned an unexpected HTTP status."
    );
    const accountsAfterOverdraft = await getJson<AccountSnapshot[]>("/api/accounts");
    const overdraftSource = getAccount(accountsAfterOverdraft, sourceAccountId);
    const overdraftDestination = getAccount(accountsAfterOverdraft, destinationAccountId);
    assert(overdraftSource.balanceCents === 40_000, "Overdraft proof source balance was not $400.00.");
    assert(overdraftDestination.balanceCents === 60_000, "Overdraft proof destination balance was not $600.00.");
    proofs.overdraft = {
      status: "PASS",
      details: `1/${OVERDRAFT_REQUESTS} transfer succeeded; 9 returned HTTP 409/400; balances are 40000/60000 cents.`
    };
    console.log("[2/4] Overdraft Proof: PASS");

    activeProof = "tamperDetection";
    const historicalBlock = await db
      .collection<Document>("ledger_blocks")
      .findOne({ idempotencyKey: concurrencyKey });
    assert(historicalBlock, "Could not find the concurrency transfer block to tamper with.");
    const originalAmountCents = readCents(historicalBlock.amountCents);
    const corruptedSequenceIndex = historicalBlock.sequenceIndex;
    assert(Number.isSafeInteger(corruptedSequenceIndex), "Historical block has an invalid sequenceIndex.");
    const corruptedAmountCents = originalAmountCents + 1;
    assert(Number.isSafeInteger(corruptedAmountCents), "Tampered amount exceeds the safe integer range.");
    let tamperApplied = false;
    let tamperFailure: unknown = null;
    let restorationFailure: unknown = null;

    try {
      const update = await db.collection("ledger_blocks").updateOne(
        { _id: historicalBlock._id, blockHash: historicalBlock.blockHash },
        { $set: { amountCents: Long.fromNumber(corruptedAmountCents) } }
      );
      assert(update.matchedCount === 1, "Could not modify the selected historical block.");
      tamperApplied = true;

      const tamperedAudit = await getJson<AuditResult>("/api/audit/verify");
      assert(!tamperedAudit.valid, "Audit did not detect the modified ledger block.");
      assert(
        tamperedAudit.corruptedSequenceIndex === corruptedSequenceIndex,
        `Audit reported block #${tamperedAudit.corruptedSequenceIndex}, expected #${corruptedSequenceIndex}.`
      );
    } catch (error) {
      tamperFailure = error;
    } finally {
      if (tamperApplied) {
        try {
          const restoration = await db.collection("ledger_blocks").updateOne(
            { _id: historicalBlock._id, blockHash: historicalBlock.blockHash },
            { $set: { amountCents: Long.fromNumber(originalAmountCents) } }
          );
          assert(restoration.matchedCount === 1, "Could not restore the historical block amount.");
          const restoredAudit = await getJson<AuditResult>("/api/audit/verify");
          assert(restoredAudit.valid, "Ledger did not verify after restoring the historical block.");
        } catch (error) {
          restorationFailure = error;
        }
      }
    }
    assert(
      restorationFailure === null,
      `Tamper test restoration failed: ${safeError(restorationFailure)}`
    );
    assert(tamperFailure === null, safeError(tamperFailure));
    proofs.tamperDetection = {
      status: "PASS",
      details: `Audit flagged the modified amountCents at block #${corruptedSequenceIndex}; original value restored and chain re-verified.`
    };
    console.log("[3/4] Tamper Detection Proof: PASS (record restored)");
  } catch (error) {
    runError = safeError(error);
    const currentProof = proofs[activeProof];
    if (currentProof.status !== "PASS") {
      currentProof.details = `FAIL: ${runError}`;
    }
    for (const [name, proof] of Object.entries(proofs)) {
      if (name !== activeProof && proof.status !== "PASS" && proof.details === "Not run.") {
        proof.details = "FAIL: not run because an earlier proof failed.";
      }
    }
    console.error(`[${activeProof}] FAIL: ${runError}`);
  } finally {
    if (client) {
      try {
        await client.close();
      } catch {
        cleanupError = "MongoDB client shutdown failed.";
      }
    }
  }

  if (cleanupError) {
    runError = runError ? `${runError}; ${cleanupError}` : cleanupError;
    proofs.tamperDetection.status = "FAIL";
    proofs.tamperDetection.details = `${proofs.tamperDetection.details} ${cleanupError}`;
  }
  if (runError && proofs.signedSummary.details === "Not run.") {
    proofs.signedSummary.details = "FAIL: summary created with one or more failed proofs.";
  } else {
    proofs.signedSummary.status = "PASS";
    proofs.signedSummary.details = "Verification summary signed with an ephemeral Ed25519 keypair.";
  }

  const proofStatuses = [
    proofs.concurrency.status,
    proofs.overdraft.status,
    proofs.tamperDetection.status,
    proofs.signedSummary.status
  ];
  const summary: VerificationSummary = {
    timestamp: startedAt,
    currentGitCommitSha: commitSha,
    overallStatus: proofStatuses.every((status) => status === "PASS") ? "PASS" : "FAIL",
    proofs
  };

  let signature: { algorithm: string; publicKeyPem: string; signatureBase64: string } | null = null;
  try {
    const keyPair = generateKeyPairSync("ed25519");
    const canonicalSummary = JSON.stringify(summary);
    signature = {
      algorithm: "Ed25519",
      publicKeyPem: keyPair.publicKey.export({ type: "spki", format: "pem" }).toString(),
      signatureBase64: signMessage(null, Buffer.from(canonicalSummary, "utf8"), keyPair.privateKey).toString("base64")
    };
  } catch {
    summary.proofs.signedSummary.status = "FAIL";
    summary.proofs.signedSummary.details = "Could not generate the Ed25519 summary signature.";
    summary.overallStatus = "FAIL";
  }

  console.log("[4/4] Signed Verification Summary:");
  console.log(JSON.stringify({ ...summary, signature }, null, 2));
  if (summary.overallStatus !== "PASS") {
    process.exitCode = 1;
  }
}

void run();
