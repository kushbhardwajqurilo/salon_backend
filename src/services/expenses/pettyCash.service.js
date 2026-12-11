import { PettyCashTransaction } from "../../models/expenses/pettyCash.model.js";
import { Sequence } from "../../models/sequence/sequence.model.js";
import { AppError } from "../../utils/errors.js";

/**
 * Shared Imprest Petty Cash Treasury Service.
 * Used by both Expenses (ad-hoc branch payouts) and Procurement (petty_cash supplier settlements).
 */
export class PettyCashService {
  static async getNextTransactionNumber(organizationId) {
    const today = new Date();
    const dateStr = today.toISOString().slice(0, 10).replace(/-/g, "");
    const sequenceKey = `PC_${organizationId.toString()}_${dateStr}`;

    const seqDoc = await Sequence.findOneAndUpdate(
      { key: sequenceKey },
      { $inc: { seq: 1 } },
      { returnDocument: "after", upsert: true }
    );

    const paddedNumber = String(seqDoc.seq).padStart(4, "0");
    return `PC-${dateStr}-${paddedNumber}`;
  }

  /**
   * Atomically disburse cash from the branch petty cash drawer inside an active MongoDB session.
   */
  static async disburse({
    organizationId,
    branchId,
    amount,
    type = "expense_payout",
    linkedExpenseId = null,
    linkedSupplierPaymentId = null,
    description = "",
    userId,
    idempotencyKey = null,
    transactionDate = new Date(),
    session,
  }) {
    if (!branchId) {
      throw new AppError("BranchId is required for petty cash disbursement", 400);
    }
    if (!amount || amount <= 0) {
      throw new AppError("Disbursement amount must be greater than zero", 400);
    }

    const txNumber = await PettyCashService.getNextTransactionNumber(organizationId);

    const [payout] = await PettyCashTransaction.create(
      [
        {
          organizationId,
          branchId,
          transactionNumber: txNumber,
          type,
          amount,
          linkedExpenseId,
          linkedSupplierPaymentId,
          description,
          idempotencyKey,
          recordedBy: userId,
          transactionDate,
        },
      ],
      session ? { session } : undefined
    );

    return payout;
  }
}
