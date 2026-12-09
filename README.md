# Project Aegis

Full-stack TypeScript monorepo with an Express/MongoDB API and a Vite/React
client.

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
