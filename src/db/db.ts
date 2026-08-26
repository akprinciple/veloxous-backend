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
      escrow_transaction_id VARCHAR(64) CHECK (escrow_transaction_id IS NULL OR (LENGTH(escrow_transaction_id) <= 64 AND escrow_transaction_id ~ '^[a-zA-Z0-9_-]+$')),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      status_changed_at TIMESTAMP WITH TIME ZONE,
      status_changed_by VARCHAR(64)
    );