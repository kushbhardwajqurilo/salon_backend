import dns from 'dns';
dns.setServers(['8.8.8.8', '8.8.4.4', '1.1.1.1']);

import mongoose from 'mongoose';
import dotenv from 'dotenv';
dotenv.config();

const uri = process.env.MONGO_URI || 'mongodb+srv://kushbhardwaj8800:g38VQcYIESBTWQRR@kushcluster.hinejtf.mongodb.net/?retryWrites=false';

const TEST_DB_PREFIXES = [
  's_erp_test_',
  'incentives_test_',
  'holiday_month_sim_',
];

const EXACT_TEST_DBS = new Set([
  'salon_erp_billing_test',
]);

const PROTECTED_DBS = new Set(['admin', 'local', 'config', 'saloon_erp_test']);

try {
  const parsedUri = new URL(uri.replace(/^mongodb\+srv:\/\//, 'https://').replace(/^mongodb:\/\//, 'http://'));
  const activeDb = decodeURIComponent(parsedUri.pathname.replace(/^\//, ''));
  if (activeDb) PROTECTED_DBS.add(activeDb);
} catch {
  // Ignore URL parse errors; static PROTECTED_DBS still applies
}

const isDryRun = process.argv.includes('--dry-run');

function isEphemeralTestDb(name) {
  if (PROTECTED_DBS.has(name)) return false;
  return (
    EXACT_TEST_DBS.has(name) ||
    TEST_DB_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}

async function cleanupTestDatabases() {
  try {
    console.log('Connecting to MongoDB Atlas cluster...');
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 15000 });
    console.log('Connected successfully!');

    const admin = mongoose.connection.db.admin();
    const dbsInfo = await admin.listDatabases();

    console.log(
      `\n--- Scanning for ephemeral test databases (${isDryRun ? 'DRY RUN' : 'DELETE MODE'}) ---`
    );
    let droppedCount = 0;
    let freedCollections = 0;

    for (const dbInfo of dbsInfo.databases) {
      if (isEphemeralTestDb(dbInfo.name)) {
        const db = mongoose.connection.client.db(dbInfo.name);
        const cols = await db.listCollections().toArray();
        if (isDryRun) {
          console.log(`[DRY RUN] Would drop: ${dbInfo.name} (${cols.length} collections)`);
        } else {
          console.log(`Dropping test database: ${dbInfo.name} (${cols.length} collections)...`);
          await db.dropDatabase();
        }
        droppedCount++;
        freedCollections += cols.length;
      }
    }

    if (isDryRun) {
      console.log(`\n[DRY RUN] Would drop ${droppedCount} test databases and free ${freedCollections} collections.`);
    } else {
      console.log(`\nSuccessfully dropped ${droppedCount} test databases.`);
      console.log(`Freed ${freedCollections} collections!`);
    }

    // Verify current state
    const afterDbs = await admin.listDatabases();
    let remainingCols = 0;
    console.log('\n=== CURRENT CLUSTER STATE ===');
    for (const dbInfo of afterDbs.databases) {
      const db = mongoose.connection.client.db(dbInfo.name);
      const cols = await db.listCollections().toArray();
      console.log(`Database: ${dbInfo.name.padEnd(25)} | Collections: ${cols.length.toString().padStart(4)}`);
      remainingCols += cols.length;
    }
    console.log(`=== TOTAL REMAINING COLLECTIONS: ${remainingCols} of 500 max allowed ===\n`);

    await mongoose.disconnect();
  } catch (err) {
    console.error('Error during cleanup:', err);
    process.exit(1);
  }
}

cleanupTestDatabases();
