import { PoolClient } from "pg";

export interface CollateralCalculation {
  partyACollateral: number;
  partyBCollateral: number;
  topUpAmount: number | null;
  topUpRecipient: string | null;
  valueMismatch: boolean;
}

export class ValuationService {
  private readonly VALUE_DISPARITY_THRESHOLD = 0.5; // 50%
  private readonly FALLBACK_VALUES: Record<string, number> = {
    "iphone-13": 800,
    "iphone-14": 900,
    "macbook-pro-14": 1500,
    "samsung-s23": 700,
    "default": 500
  };

  async calculateCollateral(
    client: PoolClient,
    listingAId: string,
    listingBId: string
  ): Promise<CollateralCalculation> {
    // This method should be called within a transaction where listings are already locked
    // to ensure consistent reads

    // 1. Fetch listings with FOR UPDATE to ensure we're reading the latest committed data
    const listingsQuery = await client.query(
      `SELECT id, owner_id, device_type, estimated_value 
       FROM listings 
       WHERE id IN ($1, $2) 
       FOR UPDATE`, // Lock the rows we're reading
      [listingAId, listingBId]
    );

    if (listingsQuery.rows.length !== 2) {
      throw new Error("One or both listings not found");
    }

    const listingA = listingsQuery.rows.find(r => r.id === listingAId);
    const listingB = listingsQuery.rows.find(r => r.id === listingBId);

    if (!listingA || !listingB) {
      throw new Error("One or both listings not found");
    }

    // 2. Get or estimate values
    const valueA = await this.getValueForListing(client, listingA);
    const valueB = await this.getValueForListing(client, listingB);

    // 3. Determine collateral amounts
    const partyACollateral = valueB; // Party A (listing A owner) deposits value of listing B
    const partyBCollateral = valueA; // Party B (listing B owner) deposits value of listing A

    // 4. Check for value disparity
    const minValue = Math.min(valueA, valueB);
    const maxValue = Math.max(valueA, valueB);
    const ratio = minValue / maxValue;
    const valueMismatch = ratio < this.VALUE_DISPARITY_THRESHOLD;

    // 5. Calculate top-up if needed
    let topUpAmount: number | null = null;
    let topUpRecipient: string | null = null;
    
    if (valueMismatch) {
      topUpAmount = maxValue - minValue;
      topUpRecipient = valueA > valueB ? listingA.owner_id : listingB.owner_id;
    }

    return {
      partyACollateral,
      partyBCollateral,
      topUpAmount,
      topUpRecipient,
      valueMismatch
    };
  }

  private async getValueForListing(
    client: PoolClient,
    listing: { device_type: string; estimated_value: number | null }
  ): Promise<number> {
    // If listing has estimated value, use it
    if (listing.estimated_value !== null) {
      return listing.estimated_value;
    }

    // Otherwise, try to get historical average
    const historicalAverage = await this.getHistoricalAverage(client, listing.device_type);
    if (historicalAverage !== null) {
      return historicalAverage;
    }

    // Fallback to device-specific or default value
    return this.FALLBACK_VALUES[listing.device_type] || this.FALLBACK_VALUES["default"];
  }

  private async getHistoricalAverage(
    client: PoolClient,
    deviceType: string
  ): Promise<number | null> {
    const result = await client.query(
      `SELECT AVG(estimated_value) as avg_value 
       FROM listings 
       WHERE device_type = $1 
         AND estimated_value IS NOT NULL 
         AND deleted_at IS NULL`,
      [deviceType]
    );

    return result.rows[0]?.avg_value ? parseFloat(result.rows[0].avg_value) : null;
  }
}