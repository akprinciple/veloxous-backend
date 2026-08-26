import express, { Request, Response } from 'express';
import { pool, withTransaction } from '../db/db';
import { ValuationService } from '../services/swap/valuation.service';
import { SwapTimeoutWorker } from '../workers/swap-timeout.worker';
import { v4 as uuidv4 } from 'uuid';

declare global {
  namespace Express {
    interface Request {
      user?: {
        id: string;
        email?: string;
      };
    }
  }
}

const swapsRouter = express.Router();
const valuationService = new ValuationService();
const swapTimeoutWorker = new SwapTimeoutWorker();

// Helper to check if user is authenticated
function requireAuth(req: Request, res: Response, next: Function) {
  if (!req.user?.id) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  next();
}

// Propose a swap
swapsRouter.post('/', requireAuth, async (req: Request, res: Response) => {
  const { listing_b_id } = req.body;
  const userA = req.user!.id;

  if (!listing_b_id) {
    res.status(400).json({ error: 'Missing listing_b_id' });
    return;
  }

  try {
    // Get user A's listing (the one they want to swap away)
    const userListingResult = await pool.query(
      `SELECT id, owner_id, current_swap_id, is_locked 
       FROM listings 
       WHERE owner_id = $1 AND deleted_at IS NULL 
       ORDER BY created_at DESC LIMIT 1`,
      [userA]
    );

    if (userListingResult.rows.length === 0) {
      res.status(400).json({ error: 'You do not have an active listing to swap' });
      return;
    }

    const listingA = userListingResult.rows[0];

    // Check listing A availability
    if (listingA.is_locked || listingA.current_swap_id) {
      res.status(409).json({ error: 'Your listing is locked in another swap' });
      return;
    }

    // Get listing B details
    const targetListingResult = await pool.query(
      `SELECT id, owner_id, current_swap_id, is_locked 
       FROM listings 
       WHERE id = $1 AND deleted_at IS NULL`,
      [listing_b_id]
    );

    if (targetListingResult.rows.length === 0) {
      res.status(404).json({ error: 'Target listing not found' });
      return;
    }

    const listingB = targetListingResult.rows[0];

    if (listingB.owner_id === userA) {
      res.status(400).json({ error: 'Cannot swap with your own listing' });
      return;
    }

    if (listingB.is_locked || listingB.current_swap_id) {
      res.status(409).json({ error: 'Target listing is locked in another swap' });
      return;
    }

    // Create swap
    const swapId = uuidv4();
    const swapResult = await pool.query(
      `INSERT INTO swaps (id, listing_a_id, listing_b_id, proposer_id, counterparty_id, state)
       VALUES ($1, $2, $3, $4, $5, 'proposed')
       RETURNING *`,
      [swapId, listingA.id, listingB.id, userA, listingB.owner_id]
    );

    // Lock both listings to this swap
    await pool.query(
      `UPDATE listings 
       SET is_locked = TRUE, current_swap_id = $1 
       WHERE id IN ($2, $3)`,
      [swapId, listingA.id, listingB.id]
    );

    res.status(201).json(swapResult.rows[0]);
  } catch (error: any) {
    console.error('Error proposing swap:', error);
    res.status(500).json({ error: error.message });
  }
});

// Accept a swap
swapsRouter.post('/:swapId/accept', requireAuth, async (req: Request, res: Response) => {
  const { swapId } = req.params;
  const userId = req.user!.id;

  try {
    const result = await withTransaction(async (client) => {
      // 1. Get swap with FOR UPDATE to lock row
      const swapResult = await client.query(
        `SELECT * FROM swaps 
         WHERE id = $1 AND state IN ('proposed', 'countered')
         FOR UPDATE`,
        [swapId]
      );

      if (swapResult.rows.length === 0) {
        throw new Error('Swap not found or not in acceptable state');
      }

      const swap = swapResult.rows[0];

      // 2. Verify authorization
      const isProposer = swap.proposer_id === userId;
      const isCounterparty = swap.counterparty_id === userId;
      const canAcceptFromProposed = swap.state === 'proposed' && isCounterparty;
      const canAcceptFromCountered = swap.state === 'countered' && isProposer;

      if (!canAcceptFromProposed && !canAcceptFromCountered) {
        throw new Error('Not authorized to accept this swap');
      }

      // 3. Get both listings with FOR UPDATE to lock rows
      const listingsResult = await client.query(
        `SELECT * FROM listings 
         WHERE id IN ($1, $2) AND deleted_at IS NULL
         FOR UPDATE`,
        [swap.listing_a_id, swap.listing_b_id]
      );

      if (listingsResult.rows.length !== 2) {
        throw new Error('One or both listings no longer available');
      }

      const listingA = listingsResult.rows.find(l => l.id === swap.listing_a_id);
      const listingB = listingsResult.rows.find(l => l.id === swap.listing_b_id);

      // 4. Verify listings are still locked to this swap and available
      if (!listingA || !listingB || 
          listingA.current_swap_id !== swapId || 
          listingB.current_swap_id !== swapId ||
          !listingA.is_locked || 
          !listingB.is_locked) {
        throw new Error('Listings are no longer locked to this swap');
      }

      // 5. Calculate collateral
      const collateral = await valuationService.calculateCollateral(
        client,
        swap.listing_a_id,
        swap.listing_b_id
      );

      // 6. Update swap to agreed state
      const updateResult = await client.query(
        `UPDATE swaps 
         SET state = 'agreed', 
             agreed_at = NOW(),
             party_a_collateral_amount = $1,
             party_b_collateral_amount = $2,
             top_up_amount = $3,
             top_up_recipient = $4,
             value_mismatch = $5
         WHERE id = $6
         RETURNING *`,
        [
          collateral.partyACollateral,
          collateral.partyBCollateral,
          collateral.topUpAmount,
          collateral.topUpRecipient,
          collateral.valueMismatch,
          swapId
        ]
      );

      // 7. Schedule timeout monitoring
      await swapTimeoutWorker.scheduleSwapMonitoring(swapId);

      return {
        swap: updateResult.rows[0],
        collateral
      };
    });

    res.json({
      ...result.swap,
      value_mismatch: result.collateral.valueMismatch,
      top_up_suggested: result.collateral.topUpAmount !== null
    });
  } catch (error: any) {
    console.error('Error accepting swap:', error);

    if (error.message.includes('Not authorized')) {
      res.status(400).json({ error: error.message });
    } else if (error.message.includes('no longer available') || 
               error.message.includes('no longer locked')) {
      res.status(409).json({ error: error.message });
    } else if (error.message.includes('not found')) {
      res.status(404).json({ error: error.message });
    } else {
      res.status(500).json({ error: error.message });
    }
  }
});

// Counter a swap
swapsRouter.post('/:swapId/counter', requireAuth, async (req: Request, res: Response) => {
  const { swapId } = req.params;
  const { message, new_terms } = req.body;
  const userId = req.user!.id;

  if (!message) {
    res.status(400).json({ error: 'Message is required' });
    return;
  }

  try {
    const result = await withTransaction(async (client) => {
      // Get swap with FOR UPDATE
      const swapResult = await client.query(
        `SELECT * FROM swaps 
         WHERE id = $1 AND state = 'proposed'
         FOR UPDATE`,
        [swapId]
      );

      if (swapResult.rows.length === 0) {
        throw new Error('Swap not found or not in proposed state');
      }

      const swap = swapResult.rows[0];

      if (swap.counterparty_id !== userId) {
        throw new Error('Only counterparty can counter a swap proposal');
      }

      // Update swap to countered state
      const updateResult = await client.query(
        `UPDATE swaps 
         SET state = 'countered', 
             counter_offer_details = $1,
             updated_at = NOW()
         WHERE id = $2
         RETURNING *`,
        [JSON.stringify({ message, new_terms }), swapId]
      );

      return updateResult.rows[0];
    });

    res.json(result);
  } catch (error: any) {
    console.error('Error countering swap:', error);

    if (error.message.includes('Only counterparty')) {
      res.status(400).json({ error: error.message });
    } else if (error.message.includes('not found')) {
      res.status(404).json({ error: error.message });
    } else {
      res.status(500).json({ error: error.message });
    }
  }
});

// Reject a swap
swapsRouter.post('/:swapId/reject', requireAuth, async (req: Request, res: Response) => {
  const { swapId } = req.params;
  const userId = req.user!.id;

  try {
    await withTransaction(async (client) => {
      // Get swap with FOR UPDATE
      const swapResult = await client.query(
        `SELECT * FROM swaps 
         WHERE id = $1 AND state = 'proposed'
         FOR UPDATE`,
        [swapId]
      );

      if (swapResult.rows.length === 0) {
        throw new Error('Swap not found or not in proposed state');
      }

      const swap = swapResult.rows[0];

      if (swap.counterparty_id !== userId) {
        throw new Error('Only counterparty can reject a swap proposal');
      }

      // Update swap to rejected state
      await client.query(
        `UPDATE swaps SET state = 'rejected', updated_at = NOW() WHERE id = $1`,
        [swapId]
      );

      // Unlock both listings
      await client.query(
        `UPDATE listings 
         SET is_locked = FALSE, current_swap_id = NULL 
         WHERE id IN ($1, $2)`,
        [swap.listing_a_id, swap.listing_b_id]
      );
    });

    res.json({ status: 'rejected' });
  } catch (error: any) {
    console.error('Error rejecting swap:', error);

    if (error.message.includes('Only counterparty')) {
      res.status(400).json({ error: error.message });
    } else if (error.message.includes('not found')) {
      res.status(404).json({ error: error.message });
    } else {
      res.status(500).json({ error: error.message });
    }
  }
});

// Generate transaction XDR for collateral deposit
swapsRouter.get('/:swapId/transaction', requireAuth, async (req: Request, res: Response) => {
  const { swapId } = req.params;
  const userId = req.user!.id;
  const stellarPublicKey = req.headers['x-stellar-public-key'] as string;

  if (!stellarPublicKey) {
    res.status(400).json({ error: 'x-stellar-public-key header required' });
    return;
  }

  try {
    const swapResult = await pool.query(
      `SELECT * FROM swaps WHERE id = $1 AND state = 'agreed'`,
      [swapId]
    );

    if (swapResult.rows.length === 0) {
      res.status(404).json({ error: 'Swap not found or not in agreed state' });
      return;
    }

    const swap = swapResult.rows[0];

    // Verify user is participant
    if (swap.proposer_id !== userId && swap.counterparty_id !== userId) {
      res.status(403).json({ error: 'Not authorized to generate transaction for this swap' });
      return;
    }

    // Determine required collateral amount
    const requiredCollateral = swap.proposer_id === userId 
      ? swap.party_a_collateral_amount 
      : swap.party_b_collateral_amount;

    // In a real implementation, this would call SorobanService
    // For now, return mock data
    res.json({
      swap_id: swapId,
      required_collateral: requiredCollateral,
      xdr: 'mock-xdr-string',
      sequence_number: '1234567890'
    });
  } catch (error: any) {
    console.error('Error generating transaction:', error);
    res.status(500).json({ error: error.message });
  }
});

// Mark swap as collateralized
swapsRouter.post('/:swapId/collateralized', async (req: Request, res: Response) => {
  const { swapId } = req.params;

  try {
    const result = await pool.query(
      `UPDATE swaps SET state = 'collateralized', updated_at = NOW() 
       WHERE id = $1 AND state = 'agreed'
       RETURNING *`,
      [swapId]
    );

    if (result.rows.length === 0) {
      res.status(404).json({ error: 'Swap not found or not in agreed state' });
      return;
    }

    res.json({ status: 'collateralized' });
  } catch (error: any) {
    console.error('Error marking swap as collateralized:', error);
    res.status(500).json({ error: error.message });
  }
});

// Mark swap as shipped
swapsRouter.post('/:swapId/shipped', requireAuth, async (req: Request, res: Response) => {
  const { swapId } = req.params;
  const userId = req.user!.id;

  try {
    const swapResult = await pool.query(
      `SELECT * FROM swaps 
       WHERE id = $1 AND state = 'collateralized'`,
      [swapId]
    );

    if (swapResult.rows.length === 0) {
      res.status(404).json({ error: 'Swap not found or not in collateralized state' });
      return;
    }

    const swap = swapResult.rows[0];

    if (swap.proposer_id !== userId) {
      res.status(403).json({ error: 'Only proposer can mark swap as shipped' });
      return;
    }

    await pool.query(
      `UPDATE swaps SET state = 'shipped', updated_at = NOW() WHERE id = $1`,
      [swapId]
    );

    res.json({ status: 'shipped' });
  } catch (error: any) {
    console.error('Error marking swap as shipped:', error);
    res.status(500).json({ error: error.message });
  }
});

// Complete swap
swapsRouter.post('/:swapId/complete', requireAuth, async (req: Request, res: Response) => {
  const { swapId } = req.params;
  const userId = req.user!.id;

  try {
    await withTransaction(async (client) => {
      const swapResult = await client.query(
        `SELECT * FROM swaps 
         WHERE id = $1 AND state = 'shipped'`,
        [swapId]
      );

      if (swapResult.rows.length === 0) {
        throw new Error('Swap not found or not in shipped state');
      }

      const swap = swapResult.rows[0];

      if (swap.proposer_id !== userId) {
        throw new Error('Only proposer can complete swap');
      }

      // Update swap to completed
      await client.query(
        `UPDATE swaps SET state = 'completed', updated_at = NOW() WHERE id = $1`,
        [swapId]
      );

      // Unlock both listings
      await client.query(
        `UPDATE listings 
         SET is_locked = FALSE, current_swap_id = NULL 
         WHERE id IN ($1, $2)`,
        [swap.listing_a_id, swap.listing_b_id]
      );
    });

    res.json({ status: 'completed' });
  } catch (error: any) {
    console.error('Error completing swap:', error);

    if (error.message.includes('Only proposer')) {
      res.status(403).json({ error: error.message });
    } else if (error.message.includes('not found')) {
      res.status(404).json({ error: error.message });
    } else {
      res.status(500).json({ error: error.message });
    }
  }
});

export default swapsRouter;