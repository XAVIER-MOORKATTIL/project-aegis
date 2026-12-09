import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";

const API_BASE_URL = (import.meta.env.VITE_API_URL || "http://localhost:4000").replace(/\/$/, "");
const POLL_INTERVAL_MS = 4000;
const RACE_REQUEST_COUNT = 20;

interface HealthResponse {
  status: string;
  topology: {
    type: string;
    replicaSetName: string;
    isWritablePrimary: boolean;
    primaryAvailable: boolean;
    supportsMultiDocumentTransactions: boolean;
  };
  verifiedIndexNames: string[];
  uptimeSeconds: number;
}

type AuditResponse =
  | { valid: true; verifiedBlocks: number }
  | {
      valid: false;
      corruptedSequenceIndex: number;
      expectedHash: string;
      actualHash: string;
    };

interface Account {
  accountId: string;
  ownerName: string;
  balanceCents: number;
}

interface LedgerBlock {
  sequenceIndex: number;
  previousHash: string;
  blockHash: string;
  eventType: string;
  payload: Record<string, unknown>;
}

interface TransferReceipt {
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

interface TransferInput {
  fromAccountId: string;
  toAccountId: string;
  amountCents: number;
}

interface RaceResult {
  idempotencyKey: string;
  succeeded: number;
  deduplicated: number;
  failed: number;
  uniqueReceipts: number;
  singleTransferConfirmed: boolean;
  errors: string[];
}

async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE_URL}${path}`, init);
  const responseText = await response.text();
  let body: unknown = null;
  if (responseText) {
    try {
      body = JSON.parse(responseText) as unknown;
    } catch {
      body = null;
    }
  }

  if (!response.ok) {
    const message =
      typeof body === "object" &&
      body !== null &&
      "error" in body &&
      typeof body.error === "string"
        ? body.error
        : `Request failed with HTTP ${response.status}.`;
    throw new Error(message);
  }
  return body as T;
}

function createIdempotencyKey(): string {
  return `aegis-${window.crypto.randomUUID()}`;
}

function formatCents(cents: number | bigint): string {
  const value = typeof cents === "bigint" ? cents : BigInt(cents);
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const dollars = (absolute / 100n).toLocaleString("en-US");
  const remainder = (absolute % 100n).toString().padStart(2, "0");
  return `${negative ? "-" : ""}$${dollars}.${remainder}`;
}

function truncateHash(value: string): string {
  if (value.length <= 24) {
    return value;
  }
  return `${value.slice(0, 12)}…${value.slice(-8)}`;
}

function centsInput(value: string, allowZero: boolean): number | null {
  if (!/^\d+$/.test(value)) {
    return null;
  }
  const cents = Number(value);
  if (!Number.isSafeInteger(cents) || (!allowZero && cents === 0)) {
    return null;
  }
  return cents;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "The request could not be completed.";
}

export default function App() {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [audit, setAudit] = useState<AuditResponse | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [blocks, setBlocks] = useState<LedgerBlock[]>([]);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(true);

  const [accountId, setAccountId] = useState("");
  const [ownerName, setOwnerName] = useState("");
  const [initialBalanceCents, setInitialBalanceCents] = useState("");
  const [accountBusy, setAccountBusy] = useState(false);
  const [accountNotice, setAccountNotice] = useState<string | null>(null);

  const [fromAccountId, setFromAccountId] = useState("");
  const [toAccountId, setToAccountId] = useState("");
  const [amountCents, setAmountCents] = useState("");
  const [idempotencyKey, setIdempotencyKey] = useState(createIdempotencyKey);
  const [transferBusy, setTransferBusy] = useState(false);
  const [transferNotice, setTransferNotice] = useState<string | null>(null);
  const [lastReceipt, setLastReceipt] = useState<TransferReceipt | null>(null);

  const [raceBusy, setRaceBusy] = useState(false);
  const [raceResult, setRaceResult] = useState<RaceResult | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [nextHealth, nextAudit, nextAccounts, nextBlocks] = await Promise.all([
        apiRequest<HealthResponse>("/api/health"),
        apiRequest<AuditResponse>("/api/audit/verify"),
        apiRequest<Account[]>("/api/accounts"),
        apiRequest<LedgerBlock[]>("/api/ledger/blocks")
      ]);
      setHealth(nextHealth);
      setAudit(nextAudit);
      setAccounts(nextAccounts);
      setBlocks(nextBlocks);
      setSnapshotError(null);
      setLastUpdated(new Date().toLocaleTimeString());
    } catch (error) {
      setSnapshotError(errorMessage(error));
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    if (accounts.length === 0) {
      setFromAccountId("");
      setToAccountId("");
      return;
    }
    if (!accounts.some((account) => account.accountId === fromAccountId)) {
      setFromAccountId(accounts[0].accountId);
    }
    const distinctDestination = accounts.find(
      (account) => account.accountId !== fromAccountId
    )?.accountId;
    if (
      !accounts.some((account) => account.accountId === toAccountId) ||
      toAccountId === fromAccountId
    ) {
      setToAccountId(distinctDestination ?? "");
    }
  }, [accounts, fromAccountId, toAccountId]);

  const totalBalanceCents = useMemo(
    () => accounts.reduce((total, account) => total + BigInt(account.balanceCents), 0n),
    [accounts]
  );
  const transferCount = useMemo(
    () => blocks.filter((block) => block.eventType === "transfer").length,
    [blocks]
  );

  async function handleCreateAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAccountNotice(null);
    const balance = centsInput(initialBalanceCents, true);
    if (balance === null) {
      setAccountNotice("Initial balance must be a non-negative integer number of cents.");
      return;
    }

    setAccountBusy(true);
    try {
      const created = await apiRequest<Account>("/api/accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accountId: accountId.trim(),
          ownerName: ownerName.trim(),
          balanceCents: balance
        })
      });
      setAccountNotice(`Account ${created.accountId} created with its ledger entry.`);
      setAccountId("");
      setOwnerName("");
      setInitialBalanceCents("");
      await refresh();
    } catch (error) {
      setAccountNotice(errorMessage(error));
    } finally {
      setAccountBusy(false);
    }
  }

  function readTransferInput(): TransferInput | null {
    const amount = centsInput(amountCents, false);
    if (!fromAccountId || !toAccountId || fromAccountId === toAccountId) {
      setTransferNotice("Choose two different existing accounts.");
      return null;
    }
    if (amount === null) {
      setTransferNotice("Transfer amount must be a positive integer number of cents.");
      return null;
    }
    return { fromAccountId, toAccountId, amountCents: amount };
  }

  async function submitTransfer(key: string, input: TransferInput): Promise<TransferReceipt> {
    return apiRequest<TransferReceipt>("/api/transfers", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": key
      },
      body: JSON.stringify(input)
    });
  }

  async function handleTransfer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setTransferNotice(null);
    setLastReceipt(null);
    const input = readTransferInput();
    if (!input) {
      return;
    }
    if (!idempotencyKey.trim()) {
      setTransferNotice("Enter an Idempotency-Key or generate one.");
      return;
    }

    setTransferBusy(true);
    try {
      const receipt = await submitTransfer(idempotencyKey.trim(), input);
      setLastReceipt(receipt);
      setTransferNotice("Transfer committed; receipt is cached under this key.");
      await refresh();
    } catch (error) {
      setTransferNotice(errorMessage(error));
    } finally {
      setTransferBusy(false);
    }
  }

  async function handleRace() {
    setRaceResult(null);
    setTransferNotice(null);
    const input = readTransferInput();
    if (!input) {
      return;
    }

    const beforeFrom = accounts.find((account) => account.accountId === input.fromAccountId);
    const beforeTo = accounts.find((account) => account.accountId === input.toAccountId);
    const raceKey = createIdempotencyKey();
    setRaceBusy(true);

    try {
      const outcomes = await Promise.all(
        Array.from({ length: RACE_REQUEST_COUNT }, async () => {
          try {
            const receipt = await submitTransfer(raceKey, input);
            return { ok: true as const, receipt };
          } catch (error) {
            return { ok: false as const, error: errorMessage(error) };
          }
        })
      );
      const successful = outcomes.filter(
        (outcome): outcome is Extract<(typeof outcomes)[number], { ok: true }> => outcome.ok
      );
      const receipts = new Set(
        successful.map((outcome) => `${outcome.receipt.sequenceIndex}:${outcome.receipt.blockHash}`)
      );
      const afterAccounts = await apiRequest<Account[]>("/api/accounts");
      const afterFrom = afterAccounts.find((account) => account.accountId === input.fromAccountId);
      const afterTo = afterAccounts.find((account) => account.accountId === input.toAccountId);
      const singleTransferConfirmed =
        receipts.size === 1 &&
        beforeFrom !== undefined &&
        beforeTo !== undefined &&
        afterFrom !== undefined &&
        afterTo !== undefined &&
        beforeFrom.balanceCents - afterFrom.balanceCents === input.amountCents &&
        afterTo.balanceCents - beforeTo.balanceCents === input.amountCents;

      setRaceResult({
        idempotencyKey: raceKey,
        succeeded: successful.length,
        deduplicated: Math.max(0, successful.length - receipts.size),
        failed: outcomes.length - successful.length,
        uniqueReceipts: receipts.size,
        singleTransferConfirmed,
        errors: outcomes
          .filter((outcome): outcome is Extract<(typeof outcomes)[number], { ok: false }> => !outcome.ok)
          .slice(0, 3)
          .map((outcome) => outcome.error)
      });
      await refresh();
    } catch (error) {
      setTransferNotice(`Race run failed: ${errorMessage(error)}`);
    } finally {
      setRaceBusy(false);
    }
  }

  const chainStatus = audit?.valid === false
    ? "tampered"
    : health?.status === "ok" && audit?.valid === true && !snapshotError
      ? "intact"
      : "unknown";

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="#" aria-label="Project AEGIS home">
          <span className="brand-mark">A</span>
          <span className="brand-copy">
            <strong>PROJECT AEGIS</strong>
            <small>ENGINEERING CONTROL PLANE</small>
          </span>
        </a>
        <div className="topbar-meta">
          <span className="live-indicator"><i /> LIVE MONITOR</span>
          <span className="updated-at">
            {lastUpdated ? `Synced ${lastUpdated}` : "Connecting to Atlas"}
          </span>
          <button className="icon-button" onClick={() => void refresh()} disabled={refreshing}>
            <span className={refreshing ? "refresh-icon spinning" : "refresh-icon"}>↻</span>
            Refresh
          </button>
        </div>
      </header>

      <section className="page-heading">
        <div>
          <p className="eyebrow">LEDGER &amp; INTEGRITY MONITOR</p>
          <h1>Control the chain.<br /><span>Prove every move.</span></h1>
          <p className="heading-copy">
            Real-time visibility into replica-set health, account balances, and tamper-evident
            ledger activity.
          </p>
        </div>
        <div className="heading-ornament" aria-hidden="true">
          <span className="orbit orbit-one" />
          <span className="orbit orbit-two" />
          <span className="orbit-core">AEGIS</span>
        </div>
      </section>

      <section className="status-grid" aria-label="Cluster and integrity status">
        <div className={`integrity-banner ${chainStatus}`}>
          <div className="integrity-icon">{chainStatus === "intact" ? "✓" : chainStatus === "tampered" ? "!" : "…"}</div>
          <div className="integrity-copy">
            <span className="eyebrow">CRYPTOGRAPHIC AUDIT</span>
            <strong>
              {chainStatus === "intact"
                ? "HASH CHAIN INTACT"
                : chainStatus === "tampered"
                  ? `TAMPER DETECTED AT BLOCK #${audit?.valid === false ? audit.corruptedSequenceIndex : "?"}`
                  : "INTEGRITY STATUS UNAVAILABLE"}
            </strong>
            <small>
              {chainStatus === "intact"
                ? `${audit?.valid ? audit.verifiedBlocks : 0} blocks verified from genesis to tip`
                : chainStatus === "tampered" && audit?.valid === false
                  ? `Expected ${truncateHash(audit.expectedHash)} · found ${truncateHash(audit.actualHash)}`
                  : snapshotError ?? "Waiting for live API and audit responses"}
            </small>
          </div>
          {chainStatus === "intact" && (
            <span className="integrity-pill">VERIFIED</span>
          )}
        </div>

        <div className="cluster-card">
          <div className="cluster-head">
            <span className="eyebrow">ATLAS CLUSTER</span>
            <span className={`connection-pill ${health?.status === "ok" ? "connected" : "disconnected"}`}>
              <i /> {health?.status === "ok" ? "CONNECTED" : "OFFLINE"}
            </span>
          </div>
          <strong className="replica-name">
            {health?.topology.replicaSetName ?? "Awaiting topology"}
          </strong>
          <div className="cluster-meta">
            <span><b>Topology</b>{health?.topology.type ?? "—"}</span>
            <span><b>Primary</b>{health?.topology.isWritablePrimary ? "Writable" : "Unavailable"}</span>
            <span><b>Transactions</b>{health?.topology.supportsMultiDocumentTransactions ? "Enabled" : "—"}</span>
          </div>
        </div>
      </section>

      {snapshotError && (
        <div className="inline-alert" role="status">
          <strong>Snapshot refresh failed.</strong> {snapshotError}
        </div>
      )}

      <section className="metric-grid" aria-label="Ledger summary">
        <article className="metric-card">
          <span className="metric-label">LIVE ACCOUNTS</span>
          <strong>{accounts.length.toLocaleString()}</strong>
          <small>Atlas documents</small>
          <span className="metric-mark">A</span>
        </article>
        <article className="metric-card">
          <span className="metric-label">LEDGER BLOCKS</span>
          <strong>{blocks.length.toLocaleString()}</strong>
          <small>{audit?.valid ? "Sequence verified" : "Awaiting verification"}</small>
          <span className="metric-mark">#</span>
        </article>
        <article className="metric-card">
          <span className="metric-label">COMMITTED TRANSFERS</span>
          <strong>{transferCount.toLocaleString()}</strong>
          <small>Immutable transfer events</small>
          <span className="metric-mark">↗</span>
        </article>
        <article className="metric-card balance-metric">
          <span className="metric-label">TOTAL ACCOUNT BALANCE</span>
          <strong>{formatCents(totalBalanceCents)}</strong>
          <small>Exact integer cents · live snapshot</small>
          <span className="metric-mark">$</span>
        </article>
      </section>

      <section className="console-grid">
        <article className="panel">
          <div className="panel-heading">
            <div className="section-index">01</div>
            <div>
              <p className="eyebrow">ACCOUNT REGISTRY</p>
              <h2>Account console</h2>
            </div>
          </div>
          <form className="form-stack" onSubmit={handleCreateAccount}>
            <label>
              Account ID
              <input
                value={accountId}
                onChange={(event) => setAccountId(event.target.value)}
                placeholder="e.g. acct-north-01"
                maxLength={128}
                required
              />
            </label>
            <label>
              Owner name
              <input
                value={ownerName}
                onChange={(event) => setOwnerName(event.target.value)}
                placeholder="Account holder"
                maxLength={200}
                required
              />
            </label>
            <label>
              Initial balance <span className="unit-hint">INTEGER CENTS</span>
              <input
                type="number"
                min="0"
                step="1"
                inputMode="numeric"
                value={initialBalanceCents}
                onChange={(event) => setInitialBalanceCents(event.target.value)}
                placeholder="250000"
                required
              />
            </label>
            <button className="primary-button" type="submit" disabled={accountBusy}>
              {accountBusy ? "Committing to Atlas…" : "Create account"}
              <span>→</span>
            </button>
            {accountNotice && <p className="form-notice" role="status">{accountNotice}</p>}
          </form>

          <div className="subsection-title">
            <span>LIVE ACCOUNTS</span><span>{accounts.length} records</span>
          </div>
          <div className="account-list">
            {accounts.length === 0 ? (
              <div className="empty-state">No accounts in Atlas yet. Create one to begin.</div>
            ) : accounts.map((account) => (
              <div className="account-row" key={account.accountId}>
                <span className="account-avatar">{account.accountId.slice(0, 1).toUpperCase()}</span>
                <span className="account-identity">
                  <strong>{account.accountId}</strong>
                  <small>{account.ownerName}</small>
                </span>
                <span className="account-balance">
                  <strong>{formatCents(account.balanceCents)}</strong>
                  <small>{account.balanceCents.toLocaleString()}¢</small>
                </span>
              </div>
            ))}
          </div>
        </article>

        <article className="panel transfer-panel">
          <div className="panel-heading">
            <div className="section-index">02</div>
            <div>
              <p className="eyebrow">ATOMIC VALUE MOVEMENT</p>
              <h2>Transfer console</h2>
            </div>
            <span className="transaction-chip">ACID</span>
          </div>
          <form className="form-stack" onSubmit={handleTransfer}>
            <div className="form-row">
              <label>
                From account
                <select
                  value={fromAccountId}
                  onChange={(event) => setFromAccountId(event.target.value)}
                  disabled={accounts.length === 0}
                  required
                >
                  {accounts.length === 0 && <option value="">Create an account first</option>}
                  {accounts.map((account) => (
                    <option key={account.accountId} value={account.accountId}>
                      {account.accountId} · {formatCents(account.balanceCents)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                To account
                <select
                  value={toAccountId}
                  onChange={(event) => setToAccountId(event.target.value)}
                  disabled={accounts.length < 2}
                  required
                >
                  {accounts.length < 2 && <option value="">Need another account</option>}
                  {accounts.filter((account) => account.accountId !== fromAccountId).map((account) => (
                    <option key={account.accountId} value={account.accountId}>
                      {account.accountId} · {formatCents(account.balanceCents)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label>
              Transfer amount <span className="unit-hint">INTEGER CENTS</span>
              <input
                type="number"
                min="1"
                step="1"
                inputMode="numeric"
                value={amountCents}
                onChange={(event) => setAmountCents(event.target.value)}
                placeholder="1250"
                required
              />
            </label>
            <label>
              Idempotency-Key
              <div className="key-input">
                <input
                  value={idempotencyKey}
                  onChange={(event) => setIdempotencyKey(event.target.value)}
                  placeholder="Custom key or generate one"
                  maxLength={256}
                  required
                />
                <button type="button" className="quiet-button" onClick={() => setIdempotencyKey(createIdempotencyKey())}>
                  Generate
                </button>
              </div>
              <small className="field-hint">Reuse this key to safely replay the same transfer.</small>
            </label>
            <button className="primary-button transfer-button" type="submit" disabled={transferBusy || raceBusy || accounts.length < 2}>
              {transferBusy ? "Executing transaction…" : "Execute transfer"}
              <span>↗</span>
            </button>
            {transferNotice && <p className="form-notice" role="status">{transferNotice}</p>}
            {lastReceipt && (
              <div className="receipt-box">
                <span className="receipt-check">✓</span>
                <div>
                  <strong>Receipt committed · block #{lastReceipt.sequenceIndex}</strong>
                  <small>{formatCents(lastReceipt.amountCents)} · {truncateHash(lastReceipt.blockHash)}</small>
                </div>
              </div>
            )}
          </form>
        </article>
      </section>

      <section className="panel race-panel">
        <div className="race-copy">
          <div className="panel-heading">
            <div className="section-index amber">03</div>
            <div>
              <p className="eyebrow">IDEMPOTENCY STRESS CHECK</p>
              <h2>Concurrent race-condition launcher</h2>
            </div>
          </div>
          <p>
            Fires 20 parallel requests with one fresh Idempotency-Key and the transfer parameters
            above. One committed receipt should account for one balance movement.
          </p>
        </div>
        <button className="race-button" onClick={() => void handleRace()} disabled={raceBusy || accounts.length < 2}>
          <span className="race-button-icon">⚡</span>
          {raceBusy ? "Dispatching 20 requests…" : "Fire 20 Simultaneous Duplicate Requests"}
        </button>
        {raceResult && (
          <div className="race-results">
            <div className="race-key">
              <span>SHARED IDEMPOTENCY KEY</span>
              <code>{raceResult.idempotencyKey}</code>
            </div>
            <div className="race-stat"><strong>{raceResult.succeeded}</strong><span>HTTP successes</span></div>
            <div className="race-stat"><strong>{raceResult.deduplicated}</strong><span>cached duplicates</span></div>
            <div className="race-stat"><strong>{raceResult.failed}</strong><span>failed</span></div>
            <div className={`race-verdict ${raceResult.singleTransferConfirmed ? "confirmed" : "unconfirmed"}`}>
              {raceResult.singleTransferConfirmed
                ? "✓ One receipt · balance delta confirms exactly one transfer"
                : `${raceResult.uniqueReceipts} unique receipt(s) · balance delta not confirmed`}
            </div>
            {raceResult.errors.map((error, index) => (
              <p className="race-error" key={`${index}-${error}`}>{error}</p>
            ))}
          </div>
        )}
      </section>

      <section className="panel ledger-panel">
        <div className="ledger-heading">
          <div className="panel-heading">
            <div className="section-index">04</div>
            <div>
              <p className="eyebrow">APPEND-ONLY EVENT STREAM</p>
              <h2>Immutable ledger explorer</h2>
            </div>
          </div>
          <div className="ledger-meta">
            <span><i className="green-dot" /> LIVE FROM ATLAS</span>
            <span>{blocks.length} {blocks.length === 1 ? "BLOCK" : "BLOCKS"}</span>
          </div>
        </div>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>SEQUENCE</th>
                <th>EVENT</th>
                <th>PREVIOUS HASH</th>
                <th>BLOCK HASH</th>
                <th>PAYLOAD</th>
              </tr>
            </thead>
            <tbody>
              {blocks.map((block) => (
                <tr key={`${block.sequenceIndex}-${block.blockHash}`}>
                  <td><span className="sequence-badge">#{block.sequenceIndex}</span></td>
                  <td><span className={`event-tag ${block.eventType}`}>{block.eventType.replace("_", " ")}</span></td>
                  <td><code className="hash-text" title={block.previousHash}>{truncateHash(block.previousHash)}</code></td>
                  <td><code className="hash-text full-hash" title={block.blockHash}>{block.blockHash}</code></td>
                  <td><pre className="payload">{JSON.stringify(block.payload, null, 2)}</pre></td>
                </tr>
              ))}
              {blocks.length === 0 && (
                <tr>
                  <td colSpan={5}>
                    <div className="empty-ledger">
                      <span className="empty-ledger-mark">∅</span>
                      <strong>Ledger is awaiting its genesis block</strong>
                      <small>Create the first account to establish the chain.</small>
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <footer className="ledger-footer">
          <span>SEQUENCE ORDER · SHA-256 LINKED</span>
          <span>Auto-refreshes every {POLL_INTERVAL_MS / 1000}s</span>
        </footer>
      </section>

      <footer className="app-footer">
        <span>PROJECT AEGIS <b>·</b> LEDGER &amp; INTEGRITY MONITOR</span>
        <span>API <code>{API_BASE_URL}</code> <b>·</b> {health ? `UP ${health.uptimeSeconds}s` : "CONNECTING"}</span>
      </footer>
    </main>
  );
}
