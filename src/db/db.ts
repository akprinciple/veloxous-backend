    CREATE TABLE IF NOT EXISTS listings (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      owner_id VARCHAR(64) NOT NULL,
      title VARCHAR(255) NOT NULL,
      description TEXT NOT NULL,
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