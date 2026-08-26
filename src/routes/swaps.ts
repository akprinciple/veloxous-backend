import express, { Request, Response } from "express";
import { withTransaction } from "../db/db";
import { ValuationService } from "../services/swap/valuation.service";
import { SwapTimeoutWorker } from "../workers/swap-timeout.worker";

export const swapsRouter = express.Router();
const valuationService = new ValuationService();
const swapTimeoutWorker = new SwapTimeoutWorker();

// Accept swap endpoint
swapsRouter.post("/:swapId/accept", async (req: Request, res: Response) => {
  const swapId = req.params.swapId;
  const userId = req.headers["x-user-id"] as string;

  if (!userId) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  try {
    const result = await withTransaction(async (client) => {
      // 1. Lock swap row with FOR UPDATE to prevent concurrent modifications
      const swapQuery = await client.query(
        `SELECT s.*, l1.id as listing1_id, l2.id as listing2_id 
         FROM swaps s
         JOIN listings l1 ON s.listing_id_1 = l1.id
         JOIN listings l2 ON s.listing_id_2 = l2.id
         WHERE s.id = $1 
         FOR UPDATE SKIP LOCKED`, // SKIP LOCKED allows other transactions to skip locked rows
        [swapId]
      );

      if (swapQuery.rows.length === 0) {
        // Row is locked by another transaction or doesn't exist
        throw new Error("Swap not found or currently being processed by another request");
      }

      const swap = swapQuery.rows[0];

      // 2. Validate swap state and user authorization
      if (swap.status !== "proposed" && swap.status !== "countered") {
        throw new Error(`Swap cannot be accepted from state: ${swap.status}`);
      }

      const isAuthorized = userId === swap.initiator_id || userId === swap.recipient_id;
      if (!isAuthorized) {
        throw new Error("Not authorized to accept this swap");
      }

      // 3. Lock both listings with FOR UPDATE to prevent concurrent modifications
      const listingsQuery = await client.query(
        `SELECT id, is_locked, current_swap_id 
         FROM listings 
         WHERE id IN ($1, $2) 
         FOR UPDATE`, // Lock both listing rows
        [swap.listing_id_1, swap.listing_id_2]
      );

      const listing1 = listingsQuery.rows.find(r => r.id === swap.listing_id_1);
      const listing2 = listingsQuery.rows.find(r => r.id === swap.listing_id_2);

      if (!listing1 || !listing2) {
        throw new Error("One or both listings not found");
      }

      if (listing1.is_locked || listing2.is_locked) {
        throw new Error("One or both listings are already locked");
      }

      if (listing1.current_swap_id && listing1.current_swap_id !== swapId) {
        throw new Error(`Listing ${listing1.id} is locked by another swap`);
      }

      if (listing2.current_swap_id && listing2.current_swap_id !== swapId) {
        throw new Error(`Listing ${listing2.id} is locked by another swap`);
      }

      // 4. Calculate collateral amounts
      const collateralResult = await valuationService.calculateCollateral(
        client,
        swap.listing_id_1,
        swap.listing_id_2
      );

      // 5. Update swap with version check for optimistic concurrency control
      const updateResult = await client.query(
        `UPDATE swaps 
         SET status = 'agreed', 
             agreed_at = NOW(), 
             party_a_collateral_amount = $1, 
             party_b_collateral_amount = $2, 
             top_up_amount = $3, 
             top_up_recipient = $4,
             version = version + 1,
             updated_at = NOW()
         WHERE id = $5 AND version = $6
         RETURNING *`,
        [
          collateralResult.partyACollateral,
          collateralResult.partyBCollateral,
          collateralResult.topUpAmount,
          collateralResult.topUpRecipient,
          swapId,
          swap.version
        ]
      );

      if (updateResult.rows.length === 0) {
        // Version mismatch - another transaction already updated this swap
        throw new Error("Swap state changed during acceptance. Please retry.");
      }

      const updatedSwap = updateResult.rows[0];

      // 6. Lock the listings by updating is_locked and current_swap_id
      await client.query(
        `UPDATE listings 
         SET is_locked = TRUE, 
             current_swap_id = $1,
             updated_at = NOW()
         WHERE id IN ($2, $3)`,
        [swapId, swap.listing_id_1, swap.listing_id_2]
      );

      // 7. Schedule timeout monitoring
      await swapTimeoutWorker.scheduleSwapMonitoring(swapId);

      return {
        ...updatedSwap,
        valueMismatch: collateralResult.valueMismatch,
        topUpSuggested: collateralResult.topUpAmount !== null
      };
    });

    return res.status(200).json(result);
  } catch (error: any) {
    console.error("Swap acceptance error:", error);

    // Return appropriate HTTP status codes
    if (error.message.includes("Swap not found")) {
      return res.status(404).json({ error: "Swap not found" });
    }
    if (error.message.includes("cannot be accepted")) {
      return res.status(400).json({ error: error.message });
    }
    if (error.message.includes("Not authorized")) {
      return res.status(403).json({ error: error.message });
    }
    if (error.message.includes("already locked") || 
        error.message.includes("locked by another swap") ||
        error.message.includes("Swap state changed")) {
      return res.status(409).json({ error: error.message });
    }

    return res.status(500).json({ error: "Internal server error" });
  }
});

// Other swap routes (propose, counter, reject, etc.) would follow similar patterns
// with appropriate locking mechanisms