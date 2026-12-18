import { z } from "zod";

export const MAX_PAISE_AMOUNT = 10_000_000_000; // ₹10 Crore (100,000,000.00 INR)

const businessDateRegex = /^\d{4}-\d{2}-\d{2}$/;
const objectIdRegex = /^[0-9a-fA-F]{24}$/;

const paiseIntSchema = (min = 0, label = "Amount") =>
  z
    .number({
      required_error: `${label} in paise is required`,
      invalid_type_error: `${label} in paise must be an integer`,
    })
    .int(`${label} must be an integer in paise`)
    .refine((v) => Number.isSafeInteger(v), `${label} must be a safe integer`)
    .refine((v) => v >= min, `${label} must be at least ${min} paise`)
    .refine(
      (v) => v <= MAX_PAISE_AMOUNT,
      `${label} cannot exceed ${MAX_PAISE_AMOUNT} paise (₹10 Crore)`
    );

export const getSystemTotalsQuerySchema = z.object({
  query: z.object({
    businessDate: z.string().regex(businessDateRegex, "businessDate must be YYYY-MM-DD"),
  }),
});

export const submitDayClosureSchema = z.object({
  body: z
    .object({
      businessDate: z.string().regex(businessDateRegex, "businessDate must be YYYY-MM-DD"),
      physicalCounts: z.object({
        cash: z.number().min(0, "Cash count must be non-negative"),
        card: z.number().min(0, "Card count must be non-negative"),
        upi: z.number().min(0, "UPI count must be non-negative"),
        other: z.number().min(0, "Other count must be non-negative").optional().default(0),
      }),
      discrepancyReason: z.string().trim().optional(),
      physicalCountsPaise: z.unknown().optional(),
    })
    .superRefine((data, ctx) => {
      if (data.physicalCountsPaise !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["physicalCountsPaise"],
          message:
            "Provide physicalCounts for legacy /day-closure, or use /cash-register/close for physicalCountsPaise; never mix both.",
        });
      }
    }),
});

export const cashRegisterStatusQuerySchema = z.object({
  query: z.object({
    businessDate: z.string().regex(businessDateRegex, "businessDate must be YYYY-MM-DD"),
  }),
});

export const initializeCashRegisterSchema = z.object({
  body: z.object({
    businessDate: z.string().regex(businessDateRegex, "businessDate must be YYYY-MM-DD"),
    initialOpeningCashPaise: paiseIntSchema(0, "Initial opening cash"),
    notes: z.string().trim().max(500).optional().default(""),
    idempotencyKey: z.string().trim().min(1).max(200).optional(),
  }),
});

export const openCashRegisterSchema = z.object({
  body: z.object({
    businessDate: z.string().regex(businessDateRegex, "businessDate must be YYYY-MM-DD"),
    physicalOpeningCashPaise: paiseIntSchema(0, "Physical opening cash"),
    openingDiscrepancyReason: z.string().trim().max(500).optional().default(""),
    managerOverrideReason: z.string().trim().max(500).optional().default(""),
    idempotencyKey: z.string().trim().min(1).max(200).optional(),
  }),
});

export const createCashMovementSchema = z.object({
  body: z.object({
    businessDate: z.string().regex(businessDateRegex, "businessDate must be YYYY-MM-DD"),
    type: z.enum(["transfer_to_safe", "bank_deposit", "owner_withdrawal"]),
    amountPaise: paiseIntSchema(1, "Cash movement amount"),
    destination: z.string().trim().min(2, "Destination is required").max(200),
    reason: z.string().trim().min(3, "Reason is required").max(500),
    referenceNumber: z.string().trim().max(120).optional().default(""),
    receiptAttachmentUrl: z.string().trim().max(500).optional().default(""),
    receiverConfirmation: z
      .object({
        confirmed: z.boolean().default(false),
        receiverName: z.string().trim().max(120).optional().default(""),
        confirmedByName: z.string().trim().max(120).optional().default(""),
        confirmationNote: z.string().trim().max(300).optional().default(""),
      })
      .superRefine((value, ctx) => {
        if (value.confirmed && value.receiverName.trim().length < 2) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["receiverName"],
            message: "Receiver name is required when confirming receipt",
          });
        }
      })
      .optional(),
    idempotencyKey: z.string().trim().min(1, "idempotencyKey is required").max(200),
  }),
});

export const listCashMovementsQuerySchema = z.object({
  query: z.object({
    businessDate: z.string().regex(businessDateRegex, "businessDate must be YYYY-MM-DD"),
  }),
});

export const confirmCashMovementReceiverSchema = z.object({
  params: z.object({
    movementId: z.string().regex(objectIdRegex, "movementId must be a valid ObjectId"),
  }),
  body: z.object({
    receiverName: z.string().trim().min(2, "Receiver name is required").max(120),
    confirmationNote: z.string().trim().max(300).optional().default(""),
    idempotencyKey: z.string().trim().min(1).max(200),
  }),
});

export const submitCashRegisterCloseSchema = z.object({
  body: z
    .object({
      businessDate: z.string().regex(businessDateRegex, "businessDate must be YYYY-MM-DD"),
      physicalCountsPaise: z.object({
        cashPaise: paiseIntSchema(0, "Physical cash count"),
        cardPaise: paiseIntSchema(0, "Physical card count"),
        upiPaise: paiseIntSchema(0, "Physical UPI count"),
        otherPaise: paiseIntSchema(0, "Physical other count").optional().default(0),
      }),
      discrepancyReason: z.string().trim().max(500).optional().default(""),
      idempotencyKey: z.string().trim().min(1).max(200).optional(),
      physicalCounts: z.unknown().optional(),
    })
    .superRefine((data, ctx) => {
      if (data.physicalCounts !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["physicalCounts"],
          message:
            "Provide physicalCountsPaise for /cash-register/close, or use legacy /day-closure for physicalCounts; never mix both.",
        });
      }
    }),
});

export const approveDayClosureSchema = z.object({
  params: z.object({
    id: z.string().regex(objectIdRegex, "Valid DayClosure ID required"),
  }),
  body: z.object({
    managerNotes: z.string().trim().optional().default(""),
  }),
});

export const returnForCorrectionSchema = z.object({
  params: z.object({
    id: z.string().regex(objectIdRegex, "Valid DayClosure ID required"),
  }),
  body: z.object({
    reason: z
      .string()
      .trim()
      .min(10, "Correction reason must be at least 10 characters")
      .max(500),
  }),
});

export const reopenDayClosureSchema = z.object({
  params: z.object({
    id: z.string().regex(objectIdRegex, "Valid DayClosure ID required"),
  }),
  body: z.object({
    reason: z
      .string()
      .trim()
      .min(10, "Reopen reason must be at least 10 characters")
      .max(500),
  }),
});

export const resolveCarryForwardDriftSchema = z.object({
  params: z.object({
    id: z.string().regex(objectIdRegex, "Valid DayClosure ID required"),
  }),
  body: z.object({
    resolutionNote: z
      .string()
      .trim()
      .min(10, "Resolution note must be at least 10 characters")
      .max(500),
  }),
});

export const correctOpeningCashSchema = z.object({
  params: z.object({
    id: z.string().regex(objectIdRegex, "Valid DayClosure ID required"),
  }),
  body: z.object({
    correctedOpeningCashPaise: paiseIntSchema(0, "Corrected opening cash"),
    correctionReason: z
      .string()
      .trim()
      .min(10, "Correction reason must be at least 10 characters")
      .max(500),
  }),
});

export const listDayClosuresQuerySchema = z.object({
  query: z.object({
    page: z.string().regex(/^\d+$/).transform(Number).optional().default("1"),
    limit: z.string().regex(/^\d+$/).transform(Number).optional().default("20"),
    startDate: z.string().regex(businessDateRegex).optional(),
    endDate: z.string().regex(businessDateRegex).optional(),
    status: z
      .enum(["open", "submitted", "correction_required", "approved", "reopened"])
      .optional(),
    reconciliationResult: z.enum(["balanced", "discrepant"]).optional(),
  }),
});

export const getOperatingProfitQuerySchema = z.object({
  query: z.object({
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "startDate must be YYYY-MM-DD"),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "endDate must be YYYY-MM-DD"),
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  }),
});

export const getBranchPerformanceQuerySchema = z.object({
  query: z.object({
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "startDate must be YYYY-MM-DD"),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "endDate must be YYYY-MM-DD"),
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  }),
});

export const getTransactionsQuerySchema = z.object({
  query: z.object({
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    type: z.enum([
      "all",
      "customer_payment",
      "customer_refund",
      "expense",
      "petty_cash",
      "payroll_payment",
      "supplier_payment"
    ]).optional().default("all"),
    method: z.enum([
      "all",
      "cash",
      "card",
      "upi",
      "bank_transfer",
      "cheque",
      "other"
    ]).optional().default("all"),
    search: z.string().trim().optional(),
    minAmount: z.string().regex(/^\d+(\.\d+)?$/).transform(Number).optional(),
    maxAmount: z.string().regex(/^\d+(\.\d+)?$/).transform(Number).optional(),
    page: z.string().regex(/^\d+$/).transform(Number).optional().default("1"),
    limit: z.string().regex(/^\d+$/).transform(Number).optional().default("20"),
  }),
});

export const getAuditHistoryQuerySchema = z.object({
  query: z.object({
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    entityType: z
      .enum(["all", "day_closure", "cash_movement", "expense", "petty_cash"])
      .optional()
      .default("all"),
    page: z.string().regex(/^\d+$/).transform(Number).optional().default("1"),
    limit: z.string().regex(/^\d+$/).transform(Number).optional().default("20"),
  }),
});

export const getReportsQuerySchema = z.object({
  query: z.object({
    reportType: z.enum([
      "pnl_statement",
      "tender_reconciliation",
      "expense_breakdown",
      "revenue_streams"
    ]),
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "startDate must be YYYY-MM-DD"),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "endDate must be YYYY-MM-DD"),
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    format: z.enum(["json", "csv"]).optional().default("json"),
  }),
});
