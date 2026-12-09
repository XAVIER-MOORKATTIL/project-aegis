# Project Aegis

## Live Production Deployment

- **Live Control Plane (Vercel):** https://project-aegis-rho.vercel.app
- **Live API Health Check (Render):** https://project-aegis-api-80lr.onrender.com/api/health

```text
Browser
  -> Vercel Control Plane
  -> Render Express API
  -> MongoDB Atlas Replica Set
```

**Four verified invariants:** Boot Gatekeeper; Atomic Idempotency;
Integer-Cent ACID Transfers; SHA-256 Hash-Chain Audit.

Full-stack TypeScript monorepo with an Express/MongoDB API and a Vite/React
client.

## Architecture

### Boot Gatekeeper

The API loads `MONGODB_URI` from the workspace-root `.env` and refuses to bind
an HTTP port if the URI is absent, Atlas cannot be reached, or the database
does not report replica-set transaction support. Startup runs the `hello`
topology check (falling back to `isMaster`) and creates then verifies the
unique account, idempotency-key, ledger-sequence, and block-hash indexes before
Express starts listening.

### Atlas ACID escrow

Account creation and its ledger event commit in one MongoDB transaction.
Transfers claim the unique `Idempotency-Key` as their first transactional
write, then atomically debit and credit BSON 64-bit integer cent balances,
append the ledger event, and cache the receipt. Duplicate requests return the
original cached receipt; a failed/overdraft transaction commits no partial
balance or ledger changes.

### SHA-256 integrity chain

Ledger blocks are append-only application records ordered by `sequenceIndex`.
The first account establishes the genesis block with `previousHash: "GENESIS"`;
later account events and transfers link to the previous block hash. Transfer
hashes use the exact concatenation documented below. `GET /api/audit/verify`
streams Atlas blocks from genesis, verifies sequence and previous-hash links,
and recomputes each block hash.

### Chaos verification

Run `npm run chaos-test --workspace=@aegis/server` while the API and Atlas are
available. The script runs four proofs:

1. **Concurrency:** 25 simultaneous transfers sharing one idempotency key
   return one receipt, append one block, and move exactly $100.00.
2. **Overdraft:** 10 simultaneous $500.00 transfers from a $900.00 test balance
   produce one success and nine clean HTTP 409/400 failures.
3. **Tamper detection:** the script changes `amountCents` on its test transfer
   block, verifies the exact corrupted sequence is reported, then restores the
   original value and confirms the chain verifies again.
4. **Signed report:** an Ed25519-signed summary includes the commit SHA,
   timestamp, and PASS/FAIL result for every proof. Its keypair is ephemeral;
   the report includes the public key for signature verification.

The chaos script writes uniquely named test accounts and successful transfers
to the configured Atlas database; those account and transfer records remain
after the run. Only the temporary tamper-test edit is restored.

## Requirements

- Node.js 20 or newer
- An Atlas connection URI in the root `.env` file:

  ```dotenv
  MONGODB_URI=mongodb+srv://...
  PORT=3000
  ```

The URI is loaded only by the server and is excluded from version control.
At startup the server verifies replica-set transaction support and creates
unique indexes on the account, idempotency, and ledger identifier fields before
opening its HTTP listener. Existing duplicate values will prevent startup.

## Commands

- `npm install` — install all workspace dependencies
- `npm run dev` — run the API and client together
- `npm run build` — build both workspaces
- `npm run typecheck` — type-check both workspaces
- `npm start` — run the boot-gated API
- `npm run chaos-test --workspace=@aegis/server` — run the four live Atlas
  verification proofs described above

The API health endpoint is `GET /api/health`. It reports the live replica-set
topology, verified index names, and server uptime.

## Ledger API

- `GET /api/accounts` returns the live account identifiers, owners, and integer
  balances for the control panel.
- `GET /api/ledger/blocks` returns every ledger block in sequence order for the
  immutable explorer.
- `POST /api/accounts` accepts `{ "accountId", "ownerName", "balanceCents" }`.
  Balances must be non-negative safe integer cents and are persisted as BSON
  64-bit integers. Account insertion and its genesis/account-created ledger
  block are committed together.
- `POST /api/transfers` requires an `Idempotency-Key` header and accepts
  `{ "fromAccountId", "toAccountId", "amountCents" }`. Transfers are performed
  in MongoDB transactions, with atomic balance updates and a cached receipt
  stored under the idempotency key.
- `GET /api/audit/verify` streams the ledger from MongoDB and verifies sequence,
  previous-hash links, and block hashes.

Transfer block hashes are SHA-256 of the UTF-8 concatenation
`previousHash + fromAccountId + toAccountId + amountCents + idempotencyKey +
sequenceIndex`. Genesis and account-created blocks use the analogous
`previousHash + eventType + accountId + ownerName + balanceCents +
sequenceIndex` concatenation.
