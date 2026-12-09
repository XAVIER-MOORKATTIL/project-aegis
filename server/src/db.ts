import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MongoClient, type Db, type Document } from "mongodb";
import dotenv from "dotenv";

dotenv.config({
  path: resolve(dirname(fileURLToPath(import.meta.url)), "../../.env")
});

const requiredIndexes = [
  {
    collection: "accounts",
    name: "uq_accounts_accountId",
    key: { accountId: 1 }
  },
  {
    collection: "idempotency_records",
    name: "uq_idempotency_records_idempotencyKey",
    key: { idempotencyKey: 1 }
  },
  {
    collection: "ledger_blocks",
    name: "uq_ledger_blocks_sequenceIndex",
    key: { sequenceIndex: 1 }
  },
  {
    collection: "ledger_blocks",
    name: "uq_ledger_blocks_blockHash",
    key: { blockHash: 1 }
  }
] as const;

export interface ClusterTopologyStatus {
  type: "replicaSet";
  replicaSetName: string;
  isWritablePrimary: boolean;
  primaryAvailable: boolean;
  supportsMultiDocumentTransactions: true;
}

export interface DatabaseConnection {
  db: Db;
  client: MongoClient;
  verifiedIndexNames: string[];
}

async function readHello(db: Db): Promise<Document> {
  try {
    return await db.admin().command({ hello: 1 });
  } catch {
    try {
      return await db.admin().command({ isMaster: 1 });
    } catch {
      throw new Error("MongoDB rejected both hello and isMaster topology checks.");
    }
  }
}

export async function getTransactionTopology(db: Db): Promise<ClusterTopologyStatus> {
  const topology = await readHello(db);
  if (typeof topology.setName !== "string" || topology.setName.length === 0) {
    throw new Error(
      "MongoDB is not a replica set; multi-document transactions require a replica set."
    );
  }
  if (typeof topology.logicalSessionTimeoutMinutes !== "number") {
    throw new Error(
      "MongoDB does not report logical session support required for transactions."
    );
  }
  if (typeof topology.maxWireVersion !== "number" || topology.maxWireVersion < 7) {
    throw new Error(
      "MongoDB server version does not support replica-set transactions; wire protocol version 7 or newer is required."
    );
  }

  return {
    type: "replicaSet",
    replicaSetName: topology.setName,
    isWritablePrimary: topology.isWritablePrimary === true || topology.ismaster === true,
    primaryAvailable: typeof topology.primary === "string",
    supportsMultiDocumentTransactions: true
  };
}

async function createAndVerifyIndexes(db: Db): Promise<string[]> {
  const verified: string[] = [];

  for (const index of requiredIndexes) {
    try {
      await db.collection(index.collection).createIndex(index.key, {
        name: index.name,
        unique: true
      });
    } catch {
      throw new Error(
        `Could not create required unique index "${index.name}". Check index permissions and remove duplicate or missing identifier values.`
      );
    }

    let indexes: Document[];
    try {
      indexes = await db.collection(index.collection).listIndexes().toArray();
    } catch {
      throw new Error(`Could not verify required index "${index.name}".`);
    }

    const actual = indexes.find((candidate) => candidate.name === index.name);
    const keys = Object.entries(index.key);
    const matchesKey =
      actual !== undefined &&
      Object.keys(actual.key).length === keys.length &&
      keys.every(([field, direction]) => actual.key[field] === direction);

    if (!actual || actual.unique !== true || !matchesKey) {
      throw new Error(`Required index "${index.name}" is missing or has an unexpected definition.`);
    }
    verified.push(index.name);
  }

  return verified;
}

export async function connectDatabase(): Promise<DatabaseConnection> {
  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) {
    throw new Error(
      "MONGODB_URI is missing. Add it to the workspace root .env file before starting the server."
    );
  }

  const client = new MongoClient(uri);
  try {
    await client.connect();
  } catch {
    throw new Error(
      "Could not connect to MongoDB. Check MONGODB_URI, Atlas network access, DNS, and credentials."
    );
  }

  const db = client.db();
  try {
    await getTransactionTopology(db);
    const verifiedIndexNames = await createAndVerifyIndexes(db);
    return { client, db, verifiedIndexNames };
  } catch (error) {
    await client.close();
    throw error;
  }
}
