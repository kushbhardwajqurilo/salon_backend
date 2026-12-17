export const CANONICAL_PERMISSIONS = [
  {
    name: "dashboard.view",
    module: "Dashboard",
    action: "View",
    description: "View daily revenue summaries, appointment counts, and attendance stats."
  },
  {
    name: "users.view",
    module: "Users",
    action: "View",
    description: "View user authentication profiles."
  },
  {
    name: "users.create",
    module: "Users",
    action: "Create",
    description: "Create user authentication logins and assign roles."
  },
  {
    name: "users.update",
    module: "Users",
    action: "Update",
    description: "Update user statuses (suspend, lock/unlock, edit details)."
  },
  {
    name: "users.delete",
    module: "Users",
    action: "Delete",
    description: "Permanently delete user logins."
  },
  {
    name: "roles.view",
    module: "Roles & Permissions",
    action: "View",
    description: "View role definitions and assigned permission keys."
  },
  {
    name: "roles.create",
    module: "Roles & Permissions",
    action: "Create",
    description: "Register new user roles."
  },
  {
    name: "roles.update",
    module: "Roles & Permissions",
    action: "Update",
    description: "Update permissions assigned to a role.",
    dependencies: [
      {
        anyOf: ["roles.view"],
        type: "advisory",
        reason: "The /roles UI requires roles.view to load roles before editing; API-only updates require only roles.update.",
        unavailableImpact: "The /roles page will not be accessible in the UI without roles.view."
      }
    ]
  },
  {
    name: "roles.delete",
    module: "Roles & Permissions",
    action: "Delete",
    description: "Delete user roles."
  },
  {
    name: "organizations.view",
    module: "Organizations",
    action: "View",
    description: "View organization details, logo, and core setup."
  },
  {
    name: "organizations.update",
    module: "Organizations",
    action: "Update",
    description: "Update primary corporate details."
  },
  {
    name: "branches.view",
    module: "Branches",
    action: "View",
    description: "View lists and details of physical branches."
  },
  {
    name: "branches.create",
    module: "Branches",
    action: "Create",
    description: "Register a new branch location."
  },
  {
    name: "branches.update",
    module: "Branches",
    action: "Update",
    description: "Update branch hours, address, and status."
  },
  {
    name: "branches.delete",
    module: "Branches",
    action: "Delete",
    description: "Disable or archive a physical location."
  },
  {
    name: "customers.view",
    module: "Customers",
    action: "View",
    description: "View customer profile records, preferences, and notes."
  },
  {
    name: "customers.create",
    module: "Customers",
    action: "Create",
    description: "Add a new customer record."
  },
  {
    name: "customers.update",
    module: "Customers",
    action: "Update",
    description: "Edit customer profiles and notes."
  },
  {
    name: "customers.delete",
    module: "Customers",
    action: "Delete",
    description: "Permanently delete customer profiles."
  },
  {
    name: "customers.export",
    module: "Customers",
    action: "Export",
    description: "Export customer profile lists and service history records for reporting/data portability."
  },
  {
    name: "customers.edit",
    module: "Customers",
    action: "Edit",
    description: "Edit customer profile details."
  },
  {
    name: "appointments.view",
    module: "Appointments",
    action: "View",
    description: "View calendar availability and appointment records."
  },
  {
    name: "appointments.create",
    module: "Appointments",
    action: "Create",
    description: "Create standard advance bookings or walk-ins."
  },
  {
    name: "appointments.reschedule",
    module: "Appointments",
    action: "Reschedule",
    description: "Modify appointment booking dates or times."
  },
  {
    name: "appointments.assign_staff",
    module: "Appointments",
    action: "Assign Staff",
    description: "Assign or reallocate stylists/beauticians to appointments."
  },
  {
    name: "appointments.update_status",
    module: "Appointments",
    action: "Update Status",
    description: "Track appointment check-in, execution, and completion."
  },
  {
    name: "appointments.cancel",
    module: "Appointments",
    action: "Cancel",
    description: "Cancel scheduled appointments."
  },
  {
    name: "appointments.delete",
    module: "Appointments",
    action: "Delete",
    description: "Permanently delete appointments."
  },
  {
    name: "appointments.edit",
    module: "Appointments",
    action: "Edit",
    description: "Edit scheduled appointments."
  },
  {
    name: "appointments.reminders.send",
    module: "Appointments",
    action: "Send Reminder",
    description: "Manually trigger or send appointment reminder notifications."
  },
  {
    name: "appointments.force_early_start",
    module: "Appointments",
    action: "Force Early Start",
    description: "Authorize starting an appointment earlier than 15 minutes before its scheduled start."
  },
  {
    name: "employees.view",
    module: "Employees",
    action: "View",
    description: "View employee HR profiles, schedules, and rosters."
  },
  {
    name: "employees.create",
    module: "Employees",
    action: "Create",
    description: "Register new employee profiles."
  },
  {
    name: "employees.update",
    module: "Employees",
    action: "Update",
    description: "Modify employee HR details, rosters, or branch allocations."
  },
  {
    name: "employees.delete",
    module: "Employees",
    action: "Delete",
    description: "Offboard or delete employee records."
  },
  {
    name: "employees.assign_branch",
    module: "Employees",
    action: "Assign Branch",
    description: "Link branches to employee profiles."
  },
  {
    name: "employees.assign_service",
    module: "Employees",
    action: "Assign Service",
    description: "Link service capabilities to employee profiles."
  },
  {
    name: "employees.leaves.view",
    module: "Employees & Leaves",
    action: "View",
    description: "View employee leave balances and history."
  },
  {
    name: "employees.leaves.manage",
    module: "Employees & Leaves",
    action: "Manage",
    description: "Manage leave requests (submit on behalf of staff, approve, or reject). This single permission intentionally covers the entire leave lifecycle authorization boundary."
  },
  {
    name: "attendance.view",
    module: "Attendance",
    action: "View",
    description: "View check-in records and shift rosters."
  },
  {
    name: "attendance.punch",
    module: "Attendance",
    action: "Punch",
    description: "Check-in or check-out of shifts (self or manager-assisted)."
  },
  {
    name: "attendance.adjust",
    module: "Attendance",
    action: "Adjust",
    description: "Correct shift times or approve missing punch events."
  },
  {
    name: "payroll.view",
    module: "Salary / Payroll",
    action: "View",
    description: "View salary configurations, historical payroll runs, and payslips."
  },
  {
    name: "payroll.structure.manage",
    module: "Salary / Payroll",
    action: "Manage Structure",
    description: "Create and revise employee base salary structures."
  },
  {
    name: "payroll.calculate",
    module: "Salary / Payroll",
    action: "Calculate",
    description: "Initialize payroll periods and compute wages from attendance/leaves."
  },
  {
    name: "payroll.approve",
    module: "Salary / Payroll",
    action: "Approve",
    description: "Authorize and approve verified draft payroll runs."
  },
  {
    name: "payroll.disburse",
    module: "Salary / Payroll",
    action: "Disburse",
    description: "Record and disburse finalized salary payments."
  },
  {
    name: "payroll.adjust",
    module: "Salary / Payroll",
    action: "Adjust",
    description: "Add authorized adjustment line items to draft payroll records."
  },
  {
    name: "payroll.reverse",
    module: "Salary / Payroll",
    action: "Reverse",
    description: "Execute audited reversals/corrections of paid payroll records."
  },
  {
    name: "payroll.export",
    module: "Salary / Payroll",
    action: "Export",
    description: "Download and export payslip PDFs and payroll reports."
  },
  {
    name: "services.view",
    module: "Services",
    action: "View",
    description: "View catalog services, base pricing, and duration setup."
  },
  {
    name: "services.create",
    module: "Services",
    action: "Create",
    description: "Register a new service definition."
  },
  {
    name: "services.update",
    module: "Services",
    action: "Update",
    description: "Update service base prices, local pricing rules, durations, and tax/GST attributes."
  },
  {
    name: "services.delete",
    module: "Services",
    action: "Delete",
    description: "Delete or archive a service category/item."
  },
  {
    name: "subscriptions.view",
    module: "Subscriptions",
    action: "View",
    description: "View customer subscriptions, balances, and redemption history."
  },
  {
    name: "subscriptions.configure",
    module: "Subscriptions",
    action: "Configure",
    description: "Update subscription metadata, permitted branches, or cancel subscriptions."
  },
  {
    name: "subscriptions.sell",
    module: "Subscriptions",
    action: "Sell",
    description: "Purchase or assign subscriptions with customer-specific pricing."
  },
  {
    name: "subscriptions.redeem",
    module: "Subscriptions",
    action: "Redeem",
    description: "Send OTP and record subscription entitlement redemptions."
  },
  {
    name: "subscriptions.otp_manual_override",
    module: "Subscriptions",
    action: "OTP Manual Override",
    description: "Authorize manual override of customer OTP verification during invoice subscription consumption with a mandatory reason and full audit trail."
  },
  {
    name: "memberships.view",
    module: "Memberships",
    action: "View",
    description: "View customer memberships, tiers, and benefit histories."
  },
  {
    name: "memberships.configure",
    module: "Memberships",
    action: "Configure",
    description: "Create, update, or deactivate membership plan templates and tier discount rules."
  },
  {
    name: "memberships.sell",
    module: "Memberships",
    action: "Sell",
    description: "Purchase or assign memberships during checkout or from customer profile."
  },
  {
    name: "coupons.view",
    module: "Coupons",
    action: "View",
    description: "Browse promotional and referral coupons."
  },
  {
    name: "coupons.configure",
    module: "Coupons",
    action: "Configure",
    description: "Create, update, or expire coupons, including branch exclusions."
  },
  {
    name: "coupons.apply",
    module: "Coupons",
    action: "Apply",
    description: "Validate and apply coupon discounts during POS checkout."
  },
  {
    name: "billing.create",
    module: "Billing & POS",
    action: "Create",
    description: "Create draft invoices from appointments."
  },
  {
    name: "billing.view",
    module: "Billing & POS",
    action: "View",
    description: "View invoices, checkout history, and draft lists."
  },
  {
    name: "billing.checkout",
    module: "Billing & POS",
    action: "Checkout",
    description: "Generate invoice details, apply discounts, and complete checkout."
  },
  {
    name: "billing.attribution.correct",
    module: "Billing & POS",
    action: "Correct sales attribution",
    description: "Correct seller or renewal-handler attribution on draft invoice lines with an audited reason."
  },
  {
    name: "billing.void",
    module: "Billing & POS",
    action: "Void",
    description: "Cancel or void finalized checkout invoices."
  },
  {
    name: "payments.view",
    module: "Payments",
    action: "View",
    description: "View checkout receipts and outstanding debt registers."
  },
  {
    name: "payments.receive",
    module: "Payments",
    action: "Receive",
    description: "Record transaction payments (Cash, UPI, Card) and resolve outstanding alerts."
  },
  {
    name: "payments.refund",
    module: "Payments",
    action: "Refund",
    description: "Issue client refunds."
  },
  {
    name: "expenses.view",
    module: "Expenses",
    action: "View",
    description: "View daily operational expense logs."
  },
  {
    name: "expenses.create",
    module: "Expenses",
    action: "Create",
    description: "Record operational expenses (petty cash, electricity, rent)."
  },
  {
    name: "expenses.update",
    module: "Expenses",
    action: "Update",
    description: "Modify logged expense details."
  },
  {
    name: "expenses.delete",
    module: "Expenses",
    action: "Delete",
    description: "Delete expense items."
  },
  {
    name: "finance.view",
    module: "Finance",
    action: "View",
    description: "Access corporate cash flow logs, net profits, and consolidated tax ledgers."
  },
  {
    name: "finance.cash_register.view",
    module: "Finance",
    action: "View Cash Register",
    description: "View active branch Main Cash Register status, daily cash movements, and branch closure history."
  },
  {
    name: "finance.create",
    module: "Finance",
    action: "Submit Day Closure",
    description: "Submit end-of-day register drawer reconciliation."
  },
  {
    name: "finance.edit",
    module: "Finance",
    action: "Reconcile Discrepancies",
    description: "Manager sign-off on day closure and cash drawer discrepancies."
  },
  {
    name: "finance.transactions.view",
    module: "Finance",
    action: "View Transactions",
    description: "Search and inspect unified financial transactions across billing, expenses, payroll, and suppliers."
  },
  {
    name: "finance.audit.view",
    module: "Finance",
    action: "View Audit History",
    description: "View financial approval logs, register reconciliations, and cash movement audit history."
  },
  {
    name: "finance.reports.export",
    module: "Finance",
    action: "Export Reports",
    description: "Download financial summaries, P&L statements, and reconciliation reports."
  },
  {
    name: "finance.gst_report",
    module: "Finance",
    action: "Export GST",
    description: "Generate and download tax/GST reports."
  },
  {
    name: "inventory.view",
    module: "Inventory",
    action: "View",
    description: "Monitor stock counts, low-stock warnings, and consumption histories."
  },
  {
    name: "inventory.consume",
    module: "Inventory",
    action: "Log Consumption",
    description: "Log internal product consumption by stylists during service delivery."
  },
  {
    name: "inventory.adjust",
    module: "Inventory",
    action: "Adjust",
    description: "Overwrite/update inventory count values during audits (damage/theft adjustments)."
  },
  {
    name: "inventory.transfer",
    module: "Inventory",
    action: "Transfer",
    description: "Authorize and track physical stock transfers between different branches."
  },
  {
    name: "inventory.stocktake",
    module: "Inventory",
    action: "Stocktake",
    description: "Log periodic physical inventory reconciliation reports (stock auditing)."
  },
  {
    name: "procurement.suppliers.view",
    module: "Procurement",
    action: "View Suppliers",
    description: "View supplier records and contract details."
  },
  {
    name: "procurement.suppliers.manage",
    module: "Procurement",
    action: "Manage Suppliers",
    description: "Create, edit, and archive supplier records."
  },
  {
    name: "procurement.orders.view",
    module: "Procurement",
    action: "View Orders",
    description: "View purchase orders and supply bills."
  },
  {
    name: "procurement.orders.create",
    module: "Procurement",
    action: "Create Orders",
    description: "Draft and issue purchase orders to suppliers."
  },
  {
    name: "procurement.orders.update",
    module: "Procurement",
    action: "Update Orders",
    description: "Change order status (e.g., mark as received, update items)."
  },
  {
    name: "procurement.invoices.manage",
    module: "Procurement",
    action: "Manage Invoices",
    description: "Log and match supplier invoices against POs."
  },
  {
    name: "procurement.payments.manage",
    module: "Procurement",
    action: "Manage Payments",
    description: "Track and record payables/payments made to suppliers."
  },
  {
    name: "incentives.view",
    module: "Incentives",
    action: "View Own Incentives",
    description: "View own staff incentive accruals, schemes, and monthly summaries."
  },
  {
    name: "incentives.view.all",
    module: "Incentives",
    action: "View All Incentives",
    description: "View incentives, schemes, obligations, and payout batches across all staff."
  },
  {
    name: "incentives.rules.manage",
    module: "Incentives",
    action: "Manage Incentive Rules",
    description: "Create, configure, and assign incentive schemes and calculation tiers."
  },
  {
    name: "incentives.approve",
    module: "Incentives",
    action: "Approve Incentive Payouts",
    description: "Approve and lock monthly incentive payout batches and manual overrides."
  },
  {
    name: "incentives.payout.sync",
    module: "Incentives",
    action: "Sync Incentive Payouts",
    description: "Synchronize finalized incentive payout batches with payroll."
  },
  {
    name: "incentives.fulfillment.confirm",
    module: "Incentives",
    action: "Confirm Service Fulfillment",
    description: "Confirm physical service fulfillment for subscription or pending redemptions."
  },
  {
    name: "incentives.fulfillment.correct",
    module: "Incentives",
    action: "Correct Fulfillment Status",
    description: "Correct or rectify service fulfillment status and commission eligibility."
  },
  {
    name: "loyalty.view",
    module: "Loyalty",
    action: "View",
    description: "View rules, configurations, and point balances."
  },
  {
    name: "loyalty.configure",
    module: "Loyalty",
    action: "Configure",
    description: "Edit reward tiers, point multipliers, and expiration rules."
  },
  {
    name: "loyalty.adjust",
    module: "Loyalty",
    action: "Adjust Points",
    description: "Manually award or deduct points for support resolutions."
  },
  {
    name: "reports.revenue.view",
    module: "Reports",
    action: "View Revenue",
    description: "View financial revenue reports and projections."
  },
  {
    name: "reports.performance.view",
    module: "Reports",
    action: "View Performance",
    description: "View employee service hours, commissions, and performance analytics."
  },
  {
    name: "reports.retention.view",
    module: "Reports",
    action: "View Retention",
    description: "View customer visit frequency and retention trends."
  },
  {
    name: "reports.inventory.view",
    module: "Reports",
    action: "View Inventory",
    description: "View stock movements, valuation, and consumption velocities."
  },
  {
    name: "reports.services.view",
    module: "Reports",
    action: "View Services",
    description: "View popular services and service performance analytics."
  },
  {
    name: "whatsapp.config.update",
    module: "WhatsApp",
    action: "Configure",
    description: "Configure API credentials, webhook status, and automatic notifications."
  },
  {
    name: "notifications.templates.update",
    module: "Notifications",
    action: "Update Templates",
    description: "Modify templates for transactional notifications."
  },
  {
    name: "notifications.templates.view",
    module: "Notifications",
    action: "View Templates",
    description: "View notification templates and preview rendered content."
  },
  {
    name: "notifications.automations.manage",
    module: "Notifications",
    action: "Manage Automations",
    description: "Create, update, pause, and delete notification automations."
  },
  {
    name: "campaigns.send",
    module: "Campaigns",
    action: "Send Campaigns",
    description: "Launch bulk SMS, email, or WhatsApp promo campaigns."
  },
  {
    name: "campaigns.view",
    module: "Campaigns",
    action: "View Campaigns",
    description: "View performance and list of marketing campaigns."
  },
  {
    name: "settings.view",
    module: "Settings",
    action: "View",
    description: "View general configurations and metadata schemas."
  },
  {
    name: "settings.update",
    module: "Settings",
    action: "Update",
    description: "Modify global business metadata, GST schedules, or local configurations."
  },
  {
    name: "settings.backups",
    module: "Settings",
    action: "Manage Backups",
    description: "Trigger manual database dumps or download backups."
  },
  {
    name: "logs.view",
    module: "Settings",
    action: "View Logs",
    description: "Retrieve system audit logs and action histories."
  }
];

/**
 * Canonical bidirectional permission aliases.
 * Permanent mapping to guarantee zero downtime and full backward compatibility
 * between legacy "customers.edit" and canonical "customers.update".
 */
export const PERMISSION_ALIASES = Object.freeze({
  "customers.update": ["customers.update", "customers.edit"],
  "customers.edit": ["customers.edit", "customers.update"],
});

/**
 * Authoritative conditional dependency resolvers.
 * Each resolver evaluates a conditionId against organization-specific context.
 * Unresolved conditions safely return { active: null, source: "unresolved" }.
 */
export const CONDITION_RESOLVERS = Object.freeze({
  subscription_completion_workflow: () => ({
    active: true,
    source: "route_contract",
  }),
  invoice_coupon_workflow: () => ({
    active: true,
    source: "route_contract",
  }),
  cash_register_operations: () => ({
    active: true,
    source: "route_contract",
  }),
});

export const resolveCondition = (conditionId, context = {}) => {
  if (!conditionId || typeof CONDITION_RESOLVERS[conditionId] !== "function") {
    return { active: null, source: "unresolved" };
  }
  try {
    const result = CONDITION_RESOLVERS[conditionId](context);
    if (!result || typeof result.active !== "boolean") {
      return { active: null, source: "unresolved" };
    }
    return { active: result.active, source: result.source || "resolver" };
  } catch {
    return { active: null, source: "unresolved" };
  }
};

/**
 * Approved permission dependency edges keyed by canonical permission name.
 * Stored as a lookup map merged onto CANONICAL_PERMISSIONS entries at runtime
 * so CANONICAL_PERMISSIONS remains the sole canonical registry.
 */
const APPROVED_DEPENDENCY_EDGES = Object.freeze({
  "appointments.create": [
    {
      anyOf: ["appointments.view"],
      type: "advisory",
      reason: "Optional schedule visibility; booking uses scoped availability and server-side conflict validation.",
      unavailableImpact: "Full branch appointment list is not visible."
    },
    {
      anyOf: ["employees.leaves.view"],
      type: "advisory",
      reason: "Optional HR leave visibility; staff availability already accounts for approved leaves.",
      unavailableImpact: "Detailed employee leave records are not visible."
    }
  ],
  "appointments.assign_staff": [
    {
      anyOf: ["employees.view"],
      type: "advisory",
      reason: "Optional full staff profile visibility; staff assignment can use a scoped eligible-staff lookup.",
      unavailableImpact: "Full employee profiles are not visible."
    }
  ],
  "appointments.update_status": [
    {
      anyOf: ["subscriptions.redeem"],
      type: "conditional",
      conditionId: "subscription_completion_workflow",
      reason: "Required only when completing an appointment using a customer subscription.",
      unavailableImpact: "Completing appointments with subscription redemption will return 403."
    }
  ],
  "billing.checkout": [
    {
      anyOf: ["coupons.apply"],
      type: "conditional",
      conditionId: "invoice_coupon_workflow",
      reason: "Required only when applying or removing coupons on an invoice.",
      unavailableImpact: "Coupon controls on the invoice page will be unavailable."
    },
    {
      anyOf: ["payments.receive"],
      type: "advisory",
      reason: "Checkout does not grant payment-recording authority; recording a payment requires payments.receive.",
      unavailableImpact: "Recording payments on finalized invoices will be unavailable."
    }
  ],
  "finance.create": [
    {
      anyOf: ["finance.view", "finance.cash_register.view"],
      type: "conditional",
      conditionId: "cash_register_operations",
      reason: "Cash-register create operations require either finance.view or finance.cash_register.view.",
      unavailableImpact: "Cash-register open, movement, close, and day-closure actions will return 403."
    }
  ],
  "finance.edit": [
    {
      anyOf: ["finance.view", "finance.cash_register.view"],
      type: "conditional",
      conditionId: "cash_register_operations",
      reason: "Cash-register initialize and day-closure review actions require either finance.view or finance.cash_register.view.",
      unavailableImpact: "Cash-register initialize and day-closure review actions will return 403."
    }
  ]
});

const CANONICAL_BY_NAME = new Map(
  CANONICAL_PERMISSIONS.map((perm) => [perm.name, perm])
);

export const isCanonicalPermission = (permissionName) =>
  CANONICAL_BY_NAME.has(permissionName);

const getEdgesForPermission = (permissionName) => {
  const entry = CANONICAL_BY_NAME.get(permissionName);
  if (entry?.dependencies?.length) return entry.dependencies;
  return APPROVED_DEPENDENCY_EDGES[permissionName] || [];
};

export const resolvePermissionDependencies = (permissionName, context = {}) => {
  const grouped = { mandatory: [], conditional: [], advisory: [] };
  const edges = getEdgesForPermission(permissionName);

  for (const edge of edges) {
    const resolvedAnyOf = (edge.anyOf || []).map((key) => {
      const target = CANONICAL_BY_NAME.get(key);
      return {
        key,
        name: target ? `${target.module}: ${target.action}` : key,
      };
    });

    const descriptor = {
      anyOf: resolvedAnyOf,
      reason: edge.reason,
      ...(edge.unavailableImpact ? { unavailableImpact: edge.unavailableImpact } : {}),
    };

    if (edge.type === "conditional") {
      const evaluated = resolveCondition(edge.conditionId, context);
      grouped.conditional.push({
        ...descriptor,
        conditionId: edge.conditionId,
        conditionActive: evaluated.active,
        conditionSource: evaluated.source,
      });
    } else if (edge.type === "mandatory") {
      grouped.mandatory.push(descriptor);
    } else {
      grouped.advisory.push(descriptor);
    }
  }

  return grouped;
};

export const validateDependencyRegistry = () => {
  const errors = [];
  const validTypes = new Set(["mandatory", "conditional", "advisory"]);

  for (const perm of CANONICAL_PERMISSIONS) {
    const edges = getEdgesForPermission(perm.name);
    const seenEdges = new Set();

    for (const edge of edges) {
      if (!validTypes.has(edge.type)) {
        errors.push(`Invalid dependency type '${edge.type}' on '${perm.name}'`);
      }
      if (!Array.isArray(edge.anyOf) || edge.anyOf.length === 0) {
        errors.push(`Empty anyOf on '${perm.name}'`);
        continue;
      }
      if (edge.type === "conditional" && !CONDITION_RESOLVERS[edge.conditionId]) {
        errors.push(`Unregistered conditionId '${edge.conditionId}' on '${perm.name}'`);
      }

      const sig = `${edge.type}:${[...edge.anyOf].sort().join("|")}:${edge.conditionId || ""}`;
      if (seenEdges.has(sig)) {
        errors.push(`Duplicate dependency '${sig}' on '${perm.name}'`);
      }
      seenEdges.add(sig);

      for (const targetKey of edge.anyOf) {
        if (targetKey === perm.name) {
          errors.push(`Self-dependency on '${perm.name}'`);
        }
        if (!CANONICAL_BY_NAME.has(targetKey)) {
          errors.push(`Unknown dependency key '${targetKey}' on '${perm.name}'`);
        }
      }
    }
  }

  // Cycle detection on mandatory edges
  const visiting = new Set();
  const visited = new Set();
  const hasMandatoryCycle = (node) => {
    if (visiting.has(node)) return true;
    if (visited.has(node)) return false;
    visiting.add(node);
    const mandatoryEdges = getEdgesForPermission(node).filter((e) => e.type === "mandatory");
    for (const edge of mandatoryEdges) {
      for (const dep of edge.anyOf || []) {
        if (hasMandatoryCycle(dep)) return true;
      }
    }
    visiting.delete(node);
    visited.add(node);
    return false;
  };

  for (const perm of CANONICAL_PERMISSIONS) {
    if (hasMandatoryCycle(perm.name)) {
      errors.push(`Mandatory dependency cycle detected involving '${perm.name}'`);
    }
  }

  return errors;
};

export const validatePermissionSetDependencies = (permissionNames = [], context = {}) => {
  const effectiveSet = new Set();
  for (const name of permissionNames) {
    effectiveSet.add(name);
    const aliases = PERMISSION_ALIASES[name] || [];
    for (const alias of aliases) {
      effectiveSet.add(alias);
    }
  }

  const missingDependencies = [];

  for (const parentKey of permissionNames) {
    const deps = resolvePermissionDependencies(parentKey, context);

    const checkEdges = (edges, type) => {
      for (const edge of edges) {
        if (type === "conditional" && edge.conditionActive !== true) {
          continue;
        }
        const anyOfKeys = (edge.anyOf || []).map((item) => item.key);
        const satisfied = anyOfKeys.some((reqKey) => {
          if (effectiveSet.has(reqKey)) return true;
          const aliases = PERMISSION_ALIASES[reqKey] || [];
          return aliases.some((alias) => effectiveSet.has(alias));
        });

        if (!satisfied) {
          missingDependencies.push({
            parentKey,
            anyOf: anyOfKeys,
            type,
            ...(edge.conditionId ? { conditionId: edge.conditionId } : {}),
            reason: edge.reason,
          });
        }
      }
    };

    checkEdges(deps.mandatory, "mandatory");
    checkEdges(deps.conditional, "conditional");
  }

  return missingDependencies;
};

