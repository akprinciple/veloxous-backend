import { Pool, PoolClient } from "pg";
import dotenv from "dotenv";

dotenv.config();

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

// Helper for atomic database transactions
export async function withTransaction<T>(
  callback: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function initDb() {
  await pool.query(`
    CREATE EXTENSION IF NOT EXISTS pgcrypto;

    CREATE TABLE IF NOT EXISTS indexer_state (
      key VARCHAR(50) PRIMARY KEY,
      last_processed_ledger INTEGER NOT NULL
    );

    INSERT INTO indexer_state (key, last_processed_ledger)
    VALUES ('soroban_escrow_events', 0)
    ON CONFLICT (key) DO NOTHING;

    CREATE TABLE IF NOT EXISTS escrow_transactions (
      id SERIAL PRIMARY KEY,
      transaction_id VARCHAR(64) UNIQUE NOT NULL,
      event_type VARCHAR(50) NOT NULL,
      amount NUMERIC,
      party VARCHAR(64),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS failed_events (
      id SERIAL PRIMARY KEY,
      transaction_id VARCHAR(64) NOT NULL,
      raw_xdr TEXT NOT NULL,
      error_message TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS repair_requests (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id VARCHAR(64) NOT NULL,
      technician_id VARCHAR(64) NOT NULL,
      device_type VARCHAR(100) NOT NULL,
      description TEXT NOT NULL,
      status VARCHAR(30) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'quoted', 'accepted', 'in_progress', 'completed', 'cancelled')),
      total_quote NUMERIC(12, 2),
      escrow_funded BOOLEAN DEFAULT FALSE,
      escrow_transaction_id VARCHAR(64),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_repair_requests_user_id ON repair_requests(user_id);
    CREATE INDEX IF NOT EXISTS idx_repair_requests_technician_id ON repair_requests(technician_id);
    CREATE INDEX IF NOT EXISTS idx_repair_requests_status ON repair_requests(status);

    CREATE TABLE IF NOT EXISTS repair_milestones (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      repair_id UUID NOT NULL REFERENCES repair_requests(id) ON DELETE CASCADE,
      milestone_number INTEGER NOT NULL,
      title VARCHAR(200) NOT NULL,
      description TEXT,
      amount NUMERIC(12, 2) NOT NULL,
      status VARCHAR(30) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'in_progress', 'completed', 'approved', 'paid')),
      completed_at TIMESTAMP WITH TIME ZONE,
      approved_at TIMESTAMP WITH TIME ZONE,
      paid_at TIMESTAMP WITH TIME ZONE,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(repair_id, milestone_number)
    );

    CREATE INDEX IF NOT EXISTS idx_repair_milestones_repair_id ON repair_milestones(repair_id);
    CREATE INDEX IF NOT EXISTS idx_repair_milestones_status ON repair_milestones(status);

    CREATE TABLE IF NOT EXISTS auth_challenges (
      hash VARCHAR(64) PRIMARY KEY,
      expires_at TIMESTAMP NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_auth_challenges_expires_at ON auth_challenges(expires_at);

    CREATE TABLE IF NOT EXISTS listings (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      owner_id VARCHAR(64) NOT NULL,
      title VARCHAR(255),
      description TEXT,
      category VARCHAR(50) NOT NULL,
      condition VARCHAR(50) NOT NULL,
      price NUMERIC(12, 2) NOT NULL,
      image_urls TEXT[] NOT NULL DEFAULT '{}',
      device_type VARCHAR(100),
      estimated_value NUMERIC(12, 2),
      trust_score NUMERIC(5, 2) DEFAULT 100.0,
      is_locked BOOLEAN DEFAULT FALSE,
      current_swap_id UUID,
      owner_email VARCHAR(255),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      deleted_at TIMESTAMP WITH TIME ZONE DEFAULT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_listings_owner_id ON listings(owner_id);
    CREATE INDEX IF NOT EXISTS idx_listings_category ON listings(category);
    CREATE INDEX IF NOT EXISTS idx_listings_deleted_at ON listings(deleted_at);

    -- Add swaps table with version column for optimistic concurrency control
    CREATE TABLE IF NOT EXISTS swaps (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      initiator_id VARCHAR(64) NOT NULL,
      recipient_id VARCHAR(64) NOT NULL,
      listing_id_1 UUID NOT NULL REFERENCES listings(id),
      listing_id_2 UUID NOT NULL REFERENCES listings(id),
      status VARCHAR(30) NOT NULL DEFAULT 'proposed'
        CHECK (status IN ('proposed', 'countered', 'agreed', 'collateralized', 'shipped', 'completed', 'rejected')),
      agreed_at TIMESTAMP WITH TIME ZONE,
      party_a_collateral_amount NUMERIC(12, 2),
      party_b_collateral_amount NUMERIC(12, 2),
      top_up_amount NUMERIC(12, 2),
      top_up_recipient VARCHAR(64),
      version INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_swaps_initiator_id ON swaps(initiator_id);
    CREATE INDEX IF NOT EXISTS idx_swaps_recipient_id ON swaps(recipient_id);
    CREATE INDEX IF NOT EXISTS idx_swaps_listing_id_1 ON swaps(listing_id_1);
    CREATE INDEX IF NOT EXISTS idx_swaps_listing_id_2 ON swaps(listing_id_2);
    CREATE INDEX IF NOT EXISTS idx_swaps_status ON swaps(status);
  `);
}